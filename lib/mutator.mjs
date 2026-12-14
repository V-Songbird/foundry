// Diff-Scoped Deterministic Micro-Mutation Proof Engine (`foundry task close --mutate` / `foundry verify --mutate`).
// Parses added/modified executable lines since `baseRef` using `blankRegions` (so comments, regexes,
// and string interiors are never corrupted), deterministically samples up to 8 single-operator or
// scalar-value mutants across touched source files, and runs `verify[]` in an isolated temporary
// worktree to detect hollow test oracles (`0` killed mutants). Zero runtime dependencies; zero dynamic `import()`.
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, extname, join, resolve } from 'node:path';
import { blankRegions, isTestFile, readProjectCheckSettings } from './code-checks.mjs';
import { gitExec, unlinkTempJunctions, withSignalCleanup, writeWorktreeOwner } from './host-adapter.mjs';

export const DEFAULT_MAX_MUTANTS = 8;
export const MAX_ALLOWED_MUTANTS = 64;

const MUTABLE_CODE_EXTS = new Set([
  '.js', '.mjs', '.cjs', '.jsx',
  '.ts', '.mts', '.cts', '.tsx',
  '.py', '.go', '.rs',
  '.java', '.kt', '.kts', '.cs',
  '.rb', '.php', '.c', '.cc', '.cpp', '.h', '.hpp', '.swift',
]);

const TS_EXTS = new Set(['.ts', '.mts', '.cts', '.tsx']);
const DYNAMIC_ARITH_EXTS = new Set(['.js', '.mjs', '.cjs', '.jsx', '.py']);

const SKIP_DECLARATION_LINE_RE =
  /^(?:import\b|export\s+(?:type|interface|declare)\b|declare\b|from\s+\S+\s+import\b|type\s+[A-Za-z_$]|interface\s+[A-Za-z_$]|package\s+|use\s+|mod\s+|#include\b|#pragma\b|using\s+|@[A-Za-z_])/;

export function isMutableSourceFile(root, rel) {
  const norm = String(rel || '').replace(/\\/g, '/').replace(/^\.\//, '');
  if (!norm || /\.d\.[^/]+$/i.test(norm)) return false;
  const ext = extname(norm).toLowerCase();
  if (!MUTABLE_CODE_EXTS.has(ext)) return false;
  if (isTestFile(root, norm)) return false;
  if (/(?:^|\/)(?:tests?|__tests__|specs?|fixtures?|evals?)\//i.test(norm)) return false;
  if (/(?:^|\/)(?:test_[^/]+|[^/]+_test\.[^/]+|[^/]+\.(?:test|spec)\.[^/]+)$/i.test(norm)) return false;
  return true;
}

export function parseUnifiedChangedLines(diffText) {
  const lines = new Set();
  const src = String(diffText || '');
  for (const m of src.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)) {
    const start = Number(m[1]);
    const count = m[2] === undefined ? 1 : Number(m[2]);
    for (let k = 0; k < count; k++) lines.add(start + k);
  }
  return lines;
}

export function parseUnifiedDiffHunks(diffText) {
  const hunks = [];
  const raw = String(diffText || '').replace(/\r\n/g, '\n');
  if (!raw) return hunks;
  const lines = raw.split('\n');
  let cur = null;
  let lastTag = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/.exec(line);
    if (header) {
      if (cur) hunks.push(cur);
      cur = {
        index: hunks.length,
        oldStart: Number(header[1]),
        oldCount: header[2] === undefined ? 1 : Number(header[2]),
        newStart: Number(header[3]),
        newCount: header[4] === undefined ? 1 : Number(header[4]),
        header: line,
        contextLabel: header[5].trim(),
        removedLines: [],
        addedLines: [],
        rawLines: [],
        noNewlineAtOldEof: false,
        noNewlineAtNewEof: false,
      };
      lastTag = null;
      continue;
    }
    if (!cur) continue;
    if (line.startsWith('diff --git ') || line.startsWith('--- ') || line.startsWith('+++ ')) {
      hunks.push(cur);
      cur = null;
      lastTag = null;
      continue;
    }
    if (line.startsWith('\\ No newline at end of file')) {
      if (lastTag === '-') cur.noNewlineAtOldEof = true;
      else if (lastTag === '+') cur.noNewlineAtNewEof = true;
      continue;
    }
    if (line.startsWith('-')) {
      cur.removedLines.push(line.slice(1));
      cur.rawLines.push(line);
      lastTag = '-';
    } else if (line.startsWith('+')) {
      cur.addedLines.push(line.slice(1));
      cur.rawLines.push(line);
      lastTag = '+';
    } else if (line.startsWith(' ')) {
      cur.rawLines.push(line);
      lastTag = ' ';
    }
  }
  if (cur) hunks.push(cur);
  return hunks;
}

export function revertUnifiedHunk(newText, hunk) {
  if (!hunk || typeof hunk !== 'object') {
    return { ok: false, code: 'INVALID_HUNK', message: 'Hunk must be an object' };
  }
  const src = String(newText ?? '');
  const usesCrlf = src.includes('\r\n');
  const eol = usesCrlf ? '\r\n' : '\n';
  const hadTrailingNewline = src.endsWith('\n');
  const norm = src.replace(/\r\n/g, '\n');
  const fileLines = norm === '' ? [] : hadTrailingNewline ? norm.slice(0, -1).split('\n') : norm.split('\n');

  const expectedNew = [];
  const replacementOld = [];
  if (Array.isArray(hunk.rawLines) && hunk.rawLines.length > 0) {
    for (const rl of hunk.rawLines) {
      if (rl.startsWith(' ')) {
        expectedNew.push(rl.slice(1));
        replacementOld.push(rl.slice(1));
      } else if (rl.startsWith('+')) {
        expectedNew.push(rl.slice(1));
      } else if (rl.startsWith('-')) {
        replacementOld.push(rl.slice(1));
      }
    }
  } else {
    expectedNew.push(...(hunk.addedLines || []));
    replacementOld.push(...(hunk.removedLines || []));
  }

  const startIdx = hunk.newCount === 0 ? Math.max(0, hunk.newStart) : Math.max(0, hunk.newStart - 1);
  if (startIdx > fileLines.length || startIdx + expectedNew.length > fileLines.length) {
    return {
      ok: false,
      code: 'HUNK_OUT_OF_RANGE',
      message: `Hunk +${hunk.newStart},${hunk.newCount} exceeds file length (${fileLines.length} lines)`,
    };
  }
  for (let i = 0; i < expectedNew.length; i++) {
    if (fileLines[startIdx + i] !== expectedNew[i]) {
      return {
        ok: false,
        code: 'HUNK_MISMATCH',
        message: `Hunk +${hunk.newStart},${hunk.newCount} line mismatch at offset ${i}`,
      };
    }
  }

  const outLines = [...fileLines.slice(0, startIdx), ...replacementOld, ...fileLines.slice(startIdx + expectedNew.length)];
  if (outLines.length === 0) return { ok: true, text: '' };
  const trailingNl = hunk.noNewlineAtOldEof ? false : hunk.noNewlineAtNewEof ? true : hadTrailingNewline;
  return { ok: true, text: outLines.join(eol) + (trailingNl ? eol : '') };
}

/**
 * Blanks C# comments, normal/verbatim/raw strings, AND the literal text portions of C# interpolated
 * strings (`$"..."`, `$@"..."`, `@$"..."`, `$"""..."""`, `$$"""..."""`), while preserving executable
 * expressions inside `{...}` interpolation holes (and blanking any inner strings/comments inside them).
 * Preserves exact character length and newline offsets (`out.length === src.length`).
 */
export function blankCsInterpolatedLiterals(sourceText) {
  const src = String(sourceText ?? '');
  if (!src) return '';
  const len = src.length;
  const out = src.split('');
  const blankSpan = (from, to) => {
    const start = Math.max(0, from);
    const end = Math.min(len, to);
    for (let k = start; k < end; k++) {
      if (out[k] !== '\n') out[k] = ' ';
    }
  };

  const scanCharLiteral = (i) => {
    let j = i + 1;
    while (j < len) {
      const c = src.charCodeAt(j);
      if (c === 92 /* \\ */) {
        j += 2;
        continue;
      }
      if (c === 39 /* ' */) {
        blankSpan(i + 1, j);
        return j + 1;
      }
      if (c === 10) return i + 1;
      j++;
    }
    return len;
  };

  const scanNormalString = (i) => {
    let j = i + 1;
    while (j < len) {
      const c = src.charCodeAt(j);
      if (c === 92 /* \\ */) {
        j += 2;
        continue;
      }
      if (c === 34 /* " */) {
        blankSpan(i + 1, j);
        return j + 1;
      }
      if (c === 10) {
        blankSpan(i + 1, j);
        return j;
      }
      j++;
    }
    blankSpan(i + 1, len);
    return len;
  };

  const scanVerbatimString = (i) => {
    // src[i] === '@' && src[i + 1] === '"'
    let j = i + 2;
    while (j < len) {
      if (src.charCodeAt(j) === 34) {
        if (src.charCodeAt(j + 1) === 34) {
          j += 2;
          continue;
        }
        blankSpan(i + 2, j);
        return j + 1;
      }
      j++;
    }
    blankSpan(i + 2, len);
    return len;
  };

  const scanRawString = (i) => {
    // src[i...] starts with 3+ '"'
    let width = 0;
    while (i + width < len && src.charCodeAt(i + width) === 34) width++;
    const delim = '"'.repeat(width);
    const close = src.indexOf(delim, i + width);
    if (close === -1) {
      blankSpan(i + width, len);
      return len;
    }
    blankSpan(i + width, close);
    return close + width;
  };

  const scanInterpolationExpr = (startIdx, braceCount) => {
    let j = startIdx;
    let braceDepth = 0;
    let parenDepth = 0;
    let bracketDepth = 0;
    let ternaryDepth = 0;
    const closeBraces = '}'.repeat(braceCount);

    while (j < len) {
      const c = src.charCodeAt(j);
      const next = src.charCodeAt(j + 1);
      // Comments inside interpolation expression
      if (c === 47 && next === 47) {
        const nl = src.indexOf('\n', j + 2);
        const end = nl === -1 ? len : nl;
        blankSpan(j, end);
        j = end;
        continue;
      }
      if (c === 47 && next === 42) {
        const close = src.indexOf('*/', j + 2);
        const end = close === -1 ? len : close + 2;
        blankSpan(j, end);
        j = end;
        continue;
      }
      // Nested interpolated/verbatim/raw/normal strings & chars inside expression
      const nested = tryScanCsStringOrComment(j);
      if (nested !== -1) {
        j = nested;
        continue;
      }
      if (c === 40 /* ( */) parenDepth++;
      else if (c === 41 /* ) */ && parenDepth > 0) parenDepth--;
      else if (c === 91 /* [ */) bracketDepth++;
      else if (c === 93 /* ] */ && bracketDepth > 0) bracketDepth--;
      else if (c === 63 /* ? */ && braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
        // Ignore null-coalescing `??` and null-conditional `?.` / `?[`
        if (next !== 63 && next !== 46 && next !== 91 && src.charCodeAt(j - 1) !== 63) {
          ternaryDepth++;
        }
      } else if (c === 58 /* : */ && braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
        if (ternaryDepth > 0) {
          ternaryDepth--;
        } else {
          // Format specifier `:...` inside interpolation hole -> blank up to closing braces
          const fmtStart = j;
          while (j < len && !src.startsWith(closeBraces, j)) j++;
          blankSpan(fmtStart, j);
          if (src.startsWith(closeBraces, j)) {
            blankSpan(j, j + braceCount);
            return j + braceCount;
          }
          return len;
        }
      } else if (c === 123 /* { */) {
        braceDepth++;
      } else if (c === 125 /* } */) {
        if (braceDepth > 0) {
          braceDepth--;
        } else if (src.startsWith(closeBraces, j)) {
          blankSpan(j, j + braceCount);
          return j + braceCount;
        }
      }
      j++;
    }
    return len;
  };

  const scanInterpolatedString = (prefixStart, quoteStart, { verbatim = false, rawQuotes = 0, dollarCount = 1 }) => {
    blankSpan(prefixStart, quoteStart + (rawQuotes || 1));
    let j = quoteStart + (rawQuotes || 1);
    const rawDelim = rawQuotes >= 3 ? '"'.repeat(rawQuotes) : null;
    const openBraces = '{'.repeat(dollarCount);

    while (j < len) {
      const c = src.charCodeAt(j);
      if (rawDelim) {
        if (src.startsWith(rawDelim, j)) {
          blankSpan(j, j + rawQuotes);
          return j + rawQuotes;
        }
        if (c === 123 /* { */) {
          let run = 0;
          while (src.charCodeAt(j + run) === 123) run++;
          if (run >= dollarCount) {
            const literalLeading = run - dollarCount;
            blankSpan(j, j + run);
            j = scanInterpolationExpr(j + literalLeading + dollarCount, dollarCount);
            continue;
          }
          blankSpan(j, j + run);
          j += run;
          continue;
        }
        blankSpan(j, j + 1);
        j++;
        continue;
      }

      if (verbatim) {
        if (c === 34 /* " */) {
          if (src.charCodeAt(j + 1) === 34) {
            blankSpan(j, j + 2);
            j += 2;
            continue;
          }
          blankSpan(j, j + 1);
          return j + 1;
        }
      } else {
        if (c === 92 /* \\ */) {
          blankSpan(j, Math.min(len, j + 2));
          j += 2;
          continue;
        }
        if (c === 34 /* " */) {
          blankSpan(j, j + 1);
          return j + 1;
        }
        if (c === 10) return j;
      }

      if (c === 123 /* { */) {
        if (src.charCodeAt(j + 1) === 123) {
          blankSpan(j, j + 2);
          j += 2;
          continue;
        }
        blankSpan(j, j + openBraces.length);
        j = scanInterpolationExpr(j + 1, 1);
        continue;
      }
      if (c === 125 /* } */ && src.charCodeAt(j + 1) === 125) {
        blankSpan(j, j + 2);
        j += 2;
        continue;
      }
      blankSpan(j, j + 1);
      j++;
    }
    return len;
  };

  const tryScanCsStringOrComment = (i) => {
    const c = src.charCodeAt(i);
    const next = src.charCodeAt(i + 1);
    if (c === 47 && next === 47) {
      const nl = src.indexOf('\n', i + 2);
      const end = nl === -1 ? len : nl;
      blankSpan(i, end);
      return end;
    }
    if (c === 47 && next === 42) {
      const close = src.indexOf('*/', i + 2);
      const end = close === -1 ? len : close + 2;
      blankSpan(i, end);
      return end;
    }
    // Raw interpolated `$$$"""..."""`, verbatim interpolated `$@"..."`, or normal interpolated `$"..."`
    if (c === 36 /* $ */) {
      let dCount = 0;
      while (i + dCount < len && src.charCodeAt(i + dCount) === 36) dCount++;
      const afterD = src.charCodeAt(i + dCount);
      if (dCount === 1 && afterD === 64 /* @ */ && src.charCodeAt(i + 2) === 34) {
        return scanInterpolatedString(i, i + 2, { verbatim: true, dollarCount: 1 });
      }
      if (afterD === 34 /* " */) {
        let qCount = 0;
        while (i + dCount + qCount < len && src.charCodeAt(i + dCount + qCount) === 34) qCount++;
        if (qCount >= 3) {
          return scanInterpolatedString(i, i + dCount, { rawQuotes: qCount, dollarCount: dCount });
        }
        if (dCount === 1) {
          return scanInterpolatedString(i, i + 1, { verbatim: false, dollarCount: 1 });
        }
      }
      return -1;
    }
    // `@$"..."` or `@"..."`
    if (c === 64 /* @ */) {
      if (next === 36 /* $ */ && src.charCodeAt(i + 2) === 34) {
        return scanInterpolatedString(i, i + 2, { verbatim: true, dollarCount: 1 });
      }
      if (next === 34) {
        return scanVerbatimString(i);
      }
      return -1;
    }
    if (c === 34 /* " */) {
      if (next === 34 && src.charCodeAt(i + 2) === 34) {
        return scanRawString(i);
      }
      return scanNormalString(i);
    }
    if (c === 39 /* ' */) {
      return scanCharLiteral(i);
    }
    return -1;
  };

  let idx = 0;
  while (idx < len) {
    const jumped = tryScanCsStringOrComment(idx);
    if (jumped !== -1) {
      idx = jumped;
      continue;
    }
    idx++;
  }
  return out.join('');
}

export function blankCodeRegions(sourceText, rel, opts = {}) {
  const src = String(sourceText ?? '');
  if (!src) return '';
  const ext = extname(String(rel || '')).toLowerCase();
  if (ext === '.cs' && opts.stripComments !== false && opts.stripStrings !== false) {
    return blankCsInterpolatedLiterals(src);
  }
  return blankRegions(src, rel, { stripComments: true, stripStrings: true, ...opts });
}

export function collectFileMutants(sourceText, rel, changedLines = null) {
  const src = String(sourceText ?? '');
  if (!src) return [];
  const ext = extname(rel).toLowerCase();
  const isTs = TS_EXTS.has(ext);
  const isPy = ext === '.py';
  const allowAnyArith = DYNAMIC_ARITH_EXTS.has(ext);
  const blanked = blankCodeRegions(src, rel, { stripComments: true, stripStrings: true });
  if (blanked.length !== src.length) return [];

  let rustTestCutoff = src.length;
  if (ext === '.rs') {
    const cfgMatch = /#\s*\[\s*cfg\s*\(\s*test\s*\)\s*\]/.exec(blanked);
    if (cfgMatch) rustTestCutoff = cfgMatch.index;
  }

  const rawLines = src.split('\n');
  const blankedLines = blanked.split('\n');
  const mutants = [];
  let lineOffset = 0;

  const pushMutant = (lineNo, col, from, to, kind) => {
    const start = lineOffset + col;
    const end = start + from.length;
    if (start >= rustTestCutoff) return false;
    if (src.slice(start, end) !== from) return false;
    if (mutants.some((m) => m.start === start && m.end === end)) return false;
    mutants.push({ file: rel, line: lineNo, col: col + 1, start, end, from, to, kind });
    return true;
  };

  for (let idx = 0; idx < rawLines.length; idx++) {
    const lineNo = idx + 1;
    const rawLine = rawLines[idx];
    const bLine = blankedLines[idx] ?? '';
    if (lineOffset >= rustTestCutoff) break;

    if (!changedLines || changedLines.has(lineNo)) {
      const trimmed = bLine.trim();
      if (trimmed && !SKIP_DECLARATION_LINE_RE.test(trimmed)) {
        let emittedOnLine = 0;

        // 1. Equality operators (`===` <-> `!==`, `==` <-> `!=`)
        for (const m of bLine.matchAll(/!==|===|!=|==/g)) {
          const tok = m[0];
          const col = m.index;
          const prev = bLine[col - 1] || '';
          const next = bLine[col + tok.length] || '';
          if (tok === '===' && prev !== '=' && next !== '=') {
            if (pushMutant(lineNo, col, '===', '!==', 'equality')) emittedOnLine++;
          } else if (tok === '!==' && next !== '=') {
            if (pushMutant(lineNo, col, '!==', '===', 'equality')) emittedOnLine++;
          } else if (tok === '==' && !/[!<>=]/.test(prev) && !/[=>]/.test(next)) {
            if (pushMutant(lineNo, col, '==', '!=', 'equality')) emittedOnLine++;
          } else if (tok === '!=' && next !== '=') {
            if (pushMutant(lineNo, col, '!=', '==', 'equality')) emittedOnLine++;
          }
        }

        // 2. Logical operators (`&&` <-> `||`, Python `and` <-> `or`)
        for (const m of bLine.matchAll(/&&|\|\|/g)) {
          const tok = m[0];
          const col = m.index;
          const prev = bLine[col - 1] || '';
          const next = bLine[col + 2] || '';
          if (tok === '&&' && prev !== '&' && next !== '&' && next !== '=') {
            if (pushMutant(lineNo, col, '&&', '||', 'logical')) emittedOnLine++;
          } else if (tok === '||' && prev !== '|' && next !== '|' && next !== '=') {
            if (pushMutant(lineNo, col, '||', '&&', 'logical')) emittedOnLine++;
          }
        }
        if (isPy) {
          for (const m of bLine.matchAll(/\b(and|or)\b/g)) {
            const tok = m[1];
            if (pushMutant(lineNo, m.index, tok, tok === 'and' ? 'or' : 'and', 'logical')) emittedOnLine++;
          }
        }

        // 3. Relational operators (`>=` -> `<`, `<=` -> `>`, space-bounded `<` -> `>=`, `>` -> `<=`)
        for (const m of bLine.matchAll(/>=|<=|(?<=[\w)\]])\s+[<>]\s+(?=[\w([$+-])/g)) {
          const full = m[0];
          const col = m.index;
          if (full === '>=' || full === '<=') {
            const prev = bLine[col - 1] || '';
            const next = bLine[col + 2] || '';
            if (!/[!<>=]/.test(prev) && !/[=>]/.test(next)) {
              if (pushMutant(lineNo, col, full, full === '>=' ? '<' : '>', 'relational')) emittedOnLine++;
            }
          } else {
            const opRelIdx = full.indexOf('<') !== -1 ? full.indexOf('<') : full.indexOf('>');
            const op = full[opRelIdx];
            const opCol = col + opRelIdx;
            if (pushMutant(lineNo, opCol, op, op === '<' ? '>=' : '<=', 'relational')) emittedOnLine++;
          }
        }

        // 4. Boolean literals (`true` <-> `false`, Python `True` <-> `False`)
        const boolRe = isPy ? /(?<![.\w$])(True|False)(?![\w$])/g : /(?<![.\w$])(true|false)(?![\w$])/g;
        for (const m of bLine.matchAll(boolRe)) {
          const tok = m[1];
          const col = m.index;
          const after = bLine.slice(col + tok.length);
          if (/^\s*:/.test(after)) continue;
          if (isTs) {
            const before = bLine.slice(0, col);
            if (!/(?:return|=|\(|!|&&|\|\||,|\?)\s*$/.test(before)) continue;
          }
          const flipped = tok === 'true' ? 'false' : tok === 'false' ? 'true' : tok === 'True' ? 'False' : 'True';
          if (pushMutant(lineNo, col, tok, flipped, 'boolean')) emittedOnLine++;
        }

        // 5. Binary arithmetic (`+` <-> `-` when space-bounded after expression token)
        for (const m of bLine.matchAll(/(?<=[\w)\]])\s+([+-])\s+(?=[\w([$])/g)) {
          const op = m[1];
          const opCol = m.index + m[0].indexOf(op);
          const rhs = bLine.slice(m.index + m[0].length);
          if (!allowAnyArith && !/^\d/.test(rhs)) continue;
          if (pushMutant(lineNo, opCol, op, op === '+' ? '-' : '+', 'arithmetic')) emittedOnLine++;
        }

        // 6. Assigned or returned scalar literals (`= 2` -> `= 0`, `= 0` -> `= 1`, `return "x"` -> `return ""`)
        for (const m of bLine.matchAll(/(?:(?<![!<>=])=(?![=>])|:=|\breturn)\s*(-?\d+(?:\.\d+)?)\b/g)) {
          const num = m[1];
          const numCol = m.index + m[0].lastIndexOf(num);
          const replacement = num === '0' || num === '0.0' || num === '-0' ? '1' : '0';
          if (pushMutant(lineNo, numCol, num, replacement, 'scalar')) emittedOnLine++;
        }

        if (emittedOnLine === 0 && !/\brequire\s*\(/.test(bLine)) {
          const strMatch = /(?:(?<![!<>=])=(?![=>])|:=|\breturn)\s*(["'])([^"'\\\r\n]+)\1/.exec(rawLine);
          if (strMatch) {
            const quote = strMatch[1];
            const lit = `${quote}${strMatch[2]}${quote}`;
            const litCol = strMatch.index + strMatch[0].lastIndexOf(lit);
            const blankSlice = bLine.slice(litCol, litCol + lit.length);
            if (blankSlice === ' '.repeat(lit.length)) {
              pushMutant(lineNo, litCol, lit, `${quote}${quote}`, 'scalar-string');
            }
          }
        }
      }
    }

    lineOffset += rawLine.length + 1;
  }

  return mutants;
}

export function sampleMutantsDeterministically(mutantsByFile, maxMutants = DEFAULT_MAX_MUTANTS) {
  const cap = Math.max(1, Math.min(MAX_ALLOWED_MUTANTS, Math.trunc(Number(maxMutants) || DEFAULT_MAX_MUTANTS)));
  const files = [...mutantsByFile.keys()].filter((f) => (mutantsByFile.get(f)?.length ?? 0) > 0).sort();
  if (!files.length) return [];

  const totalAvailable = files.reduce((acc, f) => acc + mutantsByFile.get(f).length, 0);
  if (totalAvailable <= cap) {
    return files.flatMap((f) => mutantsByFile.get(f));
  }

  const quotas = new Map(files.map((f) => [f, 0]));
  let remaining = cap;
  while (remaining > 0) {
    let progressed = false;
    for (const f of files) {
      if (remaining <= 0) break;
      const cur = quotas.get(f);
      if (cur < mutantsByFile.get(f).length) {
        quotas.set(f, cur + 1);
        remaining--;
        progressed = true;
      }
    }
    if (!progressed) break;
  }

  const sampled = [];
  for (const f of files) {
    const list = mutantsByFile.get(f);
    const q = quotas.get(f);
    if (q <= 0) continue;
    const chosenIndices = new Set();
    for (let k = 0; k < q; k++) {
      let idx = Math.floor((k * list.length) / q);
      while (chosenIndices.has(idx) && idx + 1 < list.length) idx++;
      chosenIndices.add(idx);
    }
    for (const idx of [...chosenIndices].sort((a, b) => a - b)) {
      sampled.push(list[idx]);
    }
  }
  return sampled;
}

export function collectDiffMutants(root, { baseRef = 'HEAD', changedFiles = [], maxMutants = DEFAULT_MAX_MUTANTS } = {}) {
  const absRoot = resolve(root);
  const eligibleFiles = [...new Set(changedFiles.map((f) => String(f || '').replace(/\\/g, '/').replace(/^\.\//, '')))]
    .filter((rel) => isMutableSourceFile(absRoot, rel) && existsSync(join(absRoot, rel)))
    .sort();

  const byFile = new Map();
  let totalCandidates = 0;

  for (const rel of eligibleFiles) {
    let sourceText;
    try {
      sourceText = readFileSync(join(absRoot, rel), 'utf8');
    } catch {
      continue;
    }
    const existedAtBase = gitExec(['cat-file', '-e', `${baseRef}:./${rel}`], absRoot) !== null;
    let changedLines = null;
    if (existedAtBase) {
      const diffRaw = gitExec(['diff', '--no-ext-diff', '-U0', '--no-color', baseRef, '--', rel], absRoot);
      if (diffRaw === null) continue;
      changedLines = parseUnifiedChangedLines(diffRaw);
      if (changedLines.size === 0) continue;
    }
    const fileMutants = collectFileMutants(sourceText, rel, changedLines);
    if (fileMutants.length > 0) {
      byFile.set(rel, fileMutants);
      totalCandidates += fileMutants.length;
    }
  }

  return {
    total_candidates: totalCandidates,
    mutants: sampleMutantsDeterministically(byFile, maxMutants),
  };
}

export function formatMutationClaim(mutation) {
  if (!mutation || typeof mutation !== 'object') return 'unavailable';
  if (mutation.result === 'timed-out' || mutation.result === 'unavailable') return String(mutation.result);
  const decided = Number(mutation.killed ?? 0) + Number(mutation.survived ?? 0);
  if (decided > 0) return `${mutation.killed}/${decided}`;
  if (Number(mutation.evaluated) > 0) return `${mutation.killed}/${mutation.evaluated}`;
  return String(mutation.result || 'no-mutants');
}

function resolveMaxMutants(explicitMax) {
  const raw = explicitMax ?? process.env.FOUNDRY_MUTATE_MAX;
  if (raw !== undefined && String(raw).trim() !== '') {
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 1) return Math.min(MAX_ALLOWED_MUTANTS, Math.trunc(n));
  }
  return DEFAULT_MAX_MUTANTS;
}

function resolveMinMutationScore(root, explicitMin) {
  const cfg = readProjectCheckSettings(root);
  const raw = explicitMin ?? process.env.FOUNDRY_MUTATION_MIN_SCORE ?? cfg?.mutation_min_score;
  if (raw !== undefined && raw !== null && String(raw).trim() !== '') {
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 0 && n <= 1) return n;
  }
  return null;
}

function runCommandsSequential(commands, cwd, budgetMs, runStep) {
  for (const cmd of commands) {
    const run = runStep(cmd, cwd, budgetMs);
    if (run.timed_out) return 'timeout';
    if (!run.ok) return 'fail';
  }
  return 'pass';
}

function copyChangedOverlay(absRoot, wtDir, changedFiles) {
  for (const rel of changedFiles) {
    const srcPath = join(absRoot, rel);
    const dstPath = join(wtDir, rel);
    if (!existsSync(srcPath)) {
      rmSync(dstPath, { force: true });
    } else {
      mkdirSync(dirname(dstPath), { recursive: true });
      copyFileSync(srcPath, dstPath);
    }
  }
}

export function evaluateDiffMutations(
  root,
  {
    baseRef = 'HEAD',
    changedFiles = [],
    commands = [],
    timeoutMs = 30_000,
    baselineDurationMs = null,
    maxMutants = undefined,
    minScore = undefined,
    noRed = null,
    inPlace = false,
    openWorktree = null,
    closeWorktree = null,
    runStep = null,
    runBatch = null,
    getJobLimit = null,
  } = {}
) {
  if (noRed) {
    return {
      result: 'none-declared',
      reason: String(noRed),
      total_candidates: 0,
      evaluated: 0,
      killed: 0,
      survived: 0,
      timed_out: 0,
      score: null,
      hollow: false,
      inconclusive: false,
      survivors: [],
    };
  }

  const cap = resolveMaxMutants(maxMutants);
  const threshold = resolveMinMutationScore(root, minScore);
  const { total_candidates: totalCandidates, mutants } = collectDiffMutants(root, {
    baseRef,
    changedFiles,
    maxMutants: cap,
  });

  if (mutants.length === 0) {
    return {
      result: 'no-mutants',
      total_candidates: 0,
      evaluated: 0,
      killed: 0,
      survived: 0,
      timed_out: 0,
      score: null,
      hollow: false,
      inconclusive: false,
      survivors: [],
    };
  }

  const unavailable = (reason = null) => ({
    result: 'unavailable',
    ...(reason ? { reason } : {}),
    total_candidates: totalCandidates,
    evaluated: 0,
    killed: 0,
    survived: 0,
    timed_out: 0,
    score: null,
    hollow: false,
    inconclusive: true,
    survivors: [],
  });

  const absRoot = resolve(root);
  const controlBudgetMs = Math.max(1_000, timeoutMs);
  const stepBudgetMs =
    typeof baselineDurationMs === 'number' && baselineDurationMs > 0
      ? Math.max(2_500, Math.min(timeoutMs, Math.trunc(baselineDurationMs * 4 + 2_000)))
      : controlBudgetMs;

  let killed = 0;
  let survived = 0;
  let timedOut = 0;
  const survivors = [];

  const recordOutcome = (m, outcome) => {
    if (outcome === 'fail') {
      killed++;
    } else if (outcome === 'timeout') {
      timedOut++;
    } else {
      survived++;
      survivors.push({ file: m.file, line: m.line, col: m.col, kind: m.kind, from: m.from, to: m.to });
    }
  };

  if (inPlace) {
    if (typeof runStep !== 'function') return unavailable('runner-unavailable');
    const controlOutcome = runCommandsSequential(commands, absRoot, controlBudgetMs, runStep);
    if (controlOutcome !== 'pass') {
      return unavailable(controlOutcome === 'timeout' ? 'control-timed-out' : 'control-failed');
    }

    const originalBytes = new Map();
    const originalText = new Map();
    for (const m of mutants) {
      if (!originalBytes.has(m.file)) {
        const targetFile = join(absRoot, m.file);
        const buf = readFileSync(targetFile);
        originalBytes.set(m.file, buf);
        originalText.set(m.file, buf.toString('utf8'));
      }
    }
    const restoreAll = () => {
      for (const [rel, buf] of originalBytes.entries()) {
        writeFileSync(join(absRoot, rel), buf);
      }
    };
    withSignalCleanup(restoreAll, () => {
      for (const m of mutants) {
        const orig = originalText.get(m.file);
        const targetFile = join(absRoot, m.file);
        writeFileSync(targetFile, `${orig.slice(0, m.start)}${m.to}${orig.slice(m.end)}`, 'utf8');
        let outcome = 'pass';
        try {
          outcome = runCommandsSequential(commands, absRoot, stepBudgetMs, runStep);
        } finally {
          writeFileSync(targetFile, originalBytes.get(m.file));
        }
        recordOutcome(m, outcome);
      }
    });
  } else {
    const headCommit = (gitExec(['rev-parse', 'HEAD^{commit}'], absRoot) ?? '').trim();
    if (!headCommit || typeof openWorktree !== 'function' || typeof closeWorktree !== 'function' || typeof runStep !== 'function') {
      return unavailable('worktree-unavailable');
    }

    const tmpParent = mkdtempSync(join(tmpdir(), 'foundry-mutatewt-'));
    writeWorktreeOwner(tmpParent, absRoot);
    const opened = [];
    const cleanupWorktrees = () => {
      for (const wtDir of opened) {
        try {
          closeWorktree(absRoot, wtDir);
        } catch {
          /* continue closing remaining worktrees */
        }
      }
      unlinkTempJunctions(tmpParent);
      try {
        rmSync(tmpParent, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      } catch {
        /* best-effort temp cleanup */
      }
      gitExec(['worktree', 'prune'], absRoot, 10000);
    };

    const earlyResult = withSignalCleanup(cleanupWorktrees, () => {
      const wt0 = join(tmpParent, '0', 'wt');
      mkdirSync(dirname(wt0), { recursive: true });
      opened.push(wt0);
      openWorktree(absRoot, wt0, headCommit);
      copyChangedOverlay(absRoot, wt0, changedFiles);

      // Mandatory unmutated control baseline inside the temp worktree: if the worktree cannot
      // pass unmutated verify[] (e.g. missing ignored local deps), every mutant would fail and
      // falsely produce score 1.0. Fail closed as `unavailable` instead.
      const controlOutcome = runCommandsSequential(commands, wt0, controlBudgetMs, runStep);
      if (controlOutcome !== 'pass') {
        return unavailable(controlOutcome === 'timeout' ? 'control-timed-out' : 'control-failed');
      }

      const requestedWorkers =
        typeof getJobLimit === 'function' ? Math.trunc(Number(getJobLimit(mutants.length)) || 1) : 1;
      const workerCount =
        typeof runBatch === 'function' && mutants.length > 1
          ? Math.max(1, Math.min(4, mutants.length, requestedWorkers))
          : 1;

      const worktrees = [wt0];
      for (let k = 1; k < workerCount; k++) {
        const wtK = join(tmpParent, String(k), 'wt');
        mkdirSync(dirname(wtK), { recursive: true });
        opened.push(wtK);
        openWorktree(absRoot, wtK, headCommit);
        copyChangedOverlay(absRoot, wtK, changedFiles);
        worktrees.push(wtK);
      }

      const originals = new Map();
      for (const m of mutants) {
        if (!originals.has(m.file)) {
          originals.set(m.file, readFileSync(join(wt0, m.file), 'utf8'));
        }
      }

      if (workerCount <= 1) {
        for (const m of mutants) {
          const orig = originals.get(m.file);
          const targetFile = join(wt0, m.file);
          writeFileSync(targetFile, `${orig.slice(0, m.start)}${m.to}${orig.slice(m.end)}`, 'utf8');
          let outcome = 'pass';
          try {
            outcome = runCommandsSequential(commands, wt0, stepBudgetMs, runStep);
          } finally {
            writeFileSync(targetFile, orig, 'utf8');
          }
          recordOutcome(m, outcome);
        }
      } else {
        for (let offset = 0; offset < mutants.length; offset += workerCount) {
          const wave = mutants.slice(offset, offset + workerCount);
          const specs = [];
          try {
            for (let j = 0; j < wave.length; j++) {
              const m = wave[j];
              const orig = originals.get(m.file);
              const targetFile = join(worktrees[j], m.file);
              writeFileSync(targetFile, `${orig.slice(0, m.start)}${m.to}${orig.slice(m.end)}`, 'utf8');
              specs.push({ name: String(offset + j), cwd: worktrees[j], commands, timeoutMs: stepBudgetMs });
            }
            const batchRes = runBatch(specs, wave.length);
            for (let j = 0; j < wave.length; j++) {
              const m = wave[j];
              const spec = specs[j];
              let outcome;
              if (!batchRes || !(spec.name in batchRes)) {
                outcome = runCommandsSequential(commands, worktrees[j], stepBudgetMs, runStep);
              } else if (batchRes[spec.name] === true) {
                outcome = 'pass';
              } else if (batchRes[spec.name] === false) {
                outcome = 'fail';
              } else {
                // Timed out under concurrent load: retry once alone so contention is not mistaken for a hang.
                outcome = runCommandsSequential(commands, worktrees[j], stepBudgetMs, runStep);
              }
              recordOutcome(m, outcome);
            }
          } finally {
            for (let j = 0; j < wave.length; j++) {
              const m = wave[j];
              writeFileSync(join(worktrees[j], m.file), originals.get(m.file), 'utf8');
            }
          }
        }
      }
      return null;
    });
    if (earlyResult) return earlyResult;
  }

  const evaluated = mutants.length;
  const decided = killed + survived;
  const allTimedOut = decided === 0 && timedOut > 0;
  const score = decided > 0 ? Number((killed / decided).toFixed(3)) : null;
  const hollow = allTimedOut ? false : threshold !== null ? score < threshold : killed === 0;
  const inconclusive = allTimedOut;
  const result = allTimedOut ? 'timed-out' : hollow ? 'hollow-oracle' : 'proven';
  const summaryList = survivors
    .slice(0, 4)
    .map((s) => `${s.file}:${s.line} (${s.from} -> ${s.to})`)
    .join(', ');

  return {
    result,
    total_candidates: totalCandidates,
    evaluated,
    killed,
    survived,
    timed_out: timedOut,
    score,
    hollow,
    inconclusive,
    survivors,
    ...(hollow
      ? {
          error:
            threshold !== null
              ? `Diff micro-mutation score ${score} (${killed}/${decided} killed) is below required minimum ${threshold}; surviving mutants: ${summaryList}`
              : `verify[] passed on all ${decided} completed diff micro-mutants (0/${decided} killed), indicating a hollow or existence-only test oracle; surviving mutants: ${summaryList}`,
        }
      : {}),
  };
}
