// Diff-Scoped Deterministic Micro-Mutation Proof Engine (`foundry task close --mutate` / `foundry verify --mutate`).
// Parses added/modified executable lines since `baseRef` using `blankRegions` (so comments, regexes,
// and string interiors are never corrupted), deterministically samples up to 8 single-operator or
// scalar-value mutants across touched source files, and runs `verify[]` in an isolated temporary
// worktree to detect hollow test oracles (`0` killed mutants). Zero runtime dependencies; zero dynamic `import()`.
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, extname, join, resolve } from 'node:path';
import { blankRegions, isTestFile, readProjectCheckSettings } from './code-checks.mjs';
import { gitExec } from './host-adapter.mjs';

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

export function collectFileMutants(sourceText, rel, changedLines = null) {
  const src = String(sourceText ?? '');
  if (!src) return [];
  const ext = extname(rel).toLowerCase();
  const isTs = TS_EXTS.has(ext);
  const isPy = ext === '.py';
  const allowAnyArith = DYNAMIC_ARITH_EXTS.has(ext);
  const blanked = blankRegions(src, rel, { stripComments: true, stripStrings: true });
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
    openWorktree = null,
    closeWorktree = null,
    runStep = null,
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
      survivors: [],
    };
  }

  const absRoot = resolve(root);
  const headCommit = (gitExec(['rev-parse', 'HEAD^{commit}'], absRoot) ?? '').trim();
  if (!headCommit || typeof openWorktree !== 'function' || typeof closeWorktree !== 'function' || typeof runStep !== 'function') {
    return {
      result: 'unavailable',
      total_candidates: totalCandidates,
      evaluated: 0,
      killed: 0,
      survived: 0,
      timed_out: 0,
      score: null,
      hollow: false,
      survivors: [],
    };
  }

  const stepBudgetMs =
    typeof baselineDurationMs === 'number' && baselineDurationMs > 0
      ? Math.max(2_500, Math.min(timeoutMs, Math.trunc(baselineDurationMs * 4 + 2_000)))
      : Math.max(1_000, Math.min(timeoutMs, 30_000));

  const tmpParent = mkdtempSync(join(tmpdir(), 'foundry-mutatewt-'));
  const wtDir = join(tmpParent, 'wt');
  let killed = 0;
  let survived = 0;
  let timedOut = 0;
  const survivors = [];

  try {
    openWorktree(absRoot, wtDir, headCommit);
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

    const originals = new Map();
    for (const m of mutants) {
      if (!originals.has(m.file)) {
        originals.set(m.file, readFileSync(join(wtDir, m.file), 'utf8'));
      }
    }

    for (const m of mutants) {
      const orig = originals.get(m.file);
      const mutated = `${orig.slice(0, m.start)}${m.to}${orig.slice(m.end)}`;
      const targetFile = join(wtDir, m.file);
      writeFileSync(targetFile, mutated, 'utf8');
      let outcome = 'survived';
      try {
        for (const cmd of commands) {
          const run = runStep(cmd, wtDir, stepBudgetMs);
          if (run.timed_out) {
            outcome = 'timed_out';
            break;
          }
          if (!run.ok) {
            outcome = 'killed';
            break;
          }
        }
      } finally {
        writeFileSync(targetFile, orig, 'utf8');
      }

      if (outcome === 'killed') {
        killed++;
      } else if (outcome === 'timed_out') {
        timedOut++;
      } else {
        survived++;
        survivors.push({ file: m.file, line: m.line, col: m.col, kind: m.kind, from: m.from, to: m.to });
      }
    }
  } finally {
    closeWorktree(absRoot, wtDir);
    rmSync(tmpParent, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    gitExec(['worktree', 'prune'], absRoot, 10000);
  }

  const evaluated = mutants.length;
  const score = Number((killed / evaluated).toFixed(3));
  const hollow = threshold !== null ? score < threshold : killed === 0;
  const result = hollow ? 'hollow-oracle' : 'proven';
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
    survivors,
    ...(hollow
      ? {
          error:
            threshold !== null
              ? `Diff micro-mutation score ${score} (${killed}/${evaluated} killed) is below required minimum ${threshold}; surviving mutants: ${summaryList}`
              : `verify[] passed on all ${evaluated} diff micro-mutants (0/${evaluated} killed), indicating a hollow or existence-only test oracle; surviving mutants: ${summaryList}`,
        }
      : {}),
  };
}
