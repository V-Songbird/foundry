// Markdown Reference Checker (`foundry doctor --refs`)
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { gitExec } from './host-adapter.mjs';
import { isInstructionFile } from './unicode-guard.mjs';

export const SKIP_DIRS = new Set([
  '.git', 'node_modules', 'dist', 'build', 'out', 'target', 'coverage',
  '.next', '.nuxt', '.svelte-kit', '.turbo', '__pycache__', '.venv', 'venv',
  '.private', '.claude', '.codex', '.foundry', '.idea', '.impeccable',
]);

function githubSlug(raw) {
  const plain = String(raw || '')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/<[^>]+>/g, '')
    .replace(/`([^`]*)`/g, '$1');
  return plain
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, '')
    .replace(/ /g, '-');
}

function stripBlockquotePrefix(line) {
  let depth = 0;
  let rest = String(line ?? '');
  while (true) {
    const m = /^[ \t]{0,3}>[ \t]?/.exec(rest);
    if (!m) break;
    depth++;
    rest = rest.slice(m[0].length);
  }
  return { depth, rest };
}

function findFrontmatterCloseLine(lines) {
  if (lines[0]?.trim() !== '---') return -1;
  for (let k = 1; k < lines.length; k++) {
    const t = lines[k].trim();
    if (t === '---' || t === '...') return k;
  }
  return -1;
}

function advanceFenceState(line, fence) {
  const { depth, rest } = stripBlockquotePrefix(line);
  const activeFence = fence && depth < fence.quoteDepth ? null : fence;
  if (!activeFence) {
    const open = /^\s*(`{3,}|~{3,})(.*)$/.exec(rest);
    if (!open) return { inFence: false, fence: null };
    const char = open[1][0];
    if (char === '`' && open[2].includes('`')) {
      return { inFence: false, fence: null };
    }
    return { inFence: true, fence: { char, len: open[1].length, quoteDepth: depth } };
  }
  const close = /^\s*(`{3,}|~{3,})[ \t]*$/.exec(rest);
  if (close && close[1][0] === activeFence.char && close[1].length >= activeFence.len) {
    return { inFence: true, fence: null };
  }
  return { inFence: true, fence: activeFence };
}

function maskInlineCodeSpans(line) {
  const src = String(line ?? '');
  if (!src.includes('`')) return src;
  const out = src.split('');
  let i = 0;
  while (i < src.length) {
    if (src[i] === '\\' && i + 1 < src.length) {
      i += 2;
      continue;
    }
    if (src[i] !== '`') {
      i++;
      continue;
    }
    let openEnd = i;
    while (openEnd < src.length && src[openEnd] === '`') openEnd++;
    const tickLen = openEnd - i;
    let j = openEnd;
    let closeStart = -1;
    while (j < src.length) {
      if (src[j] !== '`') {
        j++;
        continue;
      }
      let runEnd = j;
      while (runEnd < src.length && src[runEnd] === '`') runEnd++;
      if (runEnd - j === tickLen) {
        closeStart = j;
        break;
      }
      j = runEnd;
    }
    if (closeStart === -1) {
      i = openEnd;
      continue;
    }
    for (let k = i; k < closeStart + tickLen; k++) {
      if (out[k] !== '\n') out[k] = ' ';
    }
    i = closeStart + tickLen;
  }
  return out.join('');
}

function extractMarkdownLinkTargets(maskedLine) {
  const targets = [];
  const s = String(maskedLine ?? '');
  let idx = 0;
  while (idx < s.length) {
    const open = s.indexOf('](', idx);
    if (open === -1) break;
    if (open > 0 && s[open - 1] === '\\') {
      idx = open + 2;
      continue;
    }
    let p = open + 2;
    while (p < s.length && (s[p] === ' ' || s[p] === '\t')) p++;
    if (p >= s.length) break;

    let dest = '';
    if (s[p] === '<') {
      p++;
      const start = p;
      while (p < s.length && s[p] !== '>' && s[p] !== '<' && s[p] !== '\n') {
        if (s[p] === '\\' && p + 1 < s.length) p += 2;
        else p++;
      }
      if (p >= s.length || s[p] !== '>') {
        idx = open + 2;
        continue;
      }
      dest = s.slice(start, p).replace(/\\([<>\\])/g, '$1').trim();
      p++;
    } else {
      const start = p;
      let parenDepth = 0;
      while (p < s.length && s[p] !== ' ' && s[p] !== '\t' && s[p] !== '\n') {
        if (s[p] === '\\' && p + 1 < s.length) {
          p += 2;
          continue;
        }
        if (s[p] === '(') {
          parenDepth++;
          p++;
          continue;
        }
        if (s[p] === ')') {
          if (parenDepth === 0) break;
          parenDepth--;
          p++;
          continue;
        }
        p++;
      }
      if (parenDepth !== 0) {
        idx = open + 2;
        continue;
      }
      dest = s.slice(start, p).replace(/\\([()])/g, '$1');
    }

    while (p < s.length && (s[p] === ' ' || s[p] === '\t')) p++;
    if (p < s.length && (s[p] === '"' || s[p] === "'" || s[p] === '(')) {
      const closeQuote = s[p] === '(' ? ')' : s[p];
      p++;
      while (p < s.length && s[p] !== closeQuote) {
        if (s[p] === '\\' && p + 1 < s.length) p += 2;
        else p++;
      }
      if (p >= s.length || s[p] !== closeQuote) {
        idx = open + 2;
        continue;
      }
      p++;
      while (p < s.length && (s[p] === ' ' || s[p] === '\t')) p++;
    }

    if (p < s.length && s[p] === ')') {
      if (dest) targets.push(dest);
      idx = p + 1;
    } else {
      idx = open + 2;
    }
  }
  return targets;
}

function collectAnchors(mdText) {
  const set = new Set();
  const seen = new Map();
  const lines = String(mdText || '').split(/\r?\n/);
  const fmCloseLine = findFrontmatterCloseLine(lines);
  let fence = null;
  for (let i = fmCloseLine !== -1 ? fmCloseLine + 1 : 0; i < lines.length; i++) {
    const line = lines[i];
    const nextFence = advanceFenceState(line, fence);
    fence = nextFence.fence;
    if (nextFence.inFence) continue;
    const { rest } = stripBlockquotePrefix(line);
    const h = /^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/.exec(rest);
    if (h) {
      const base = githubSlug(h[1]);
      if (base) {
        const count = seen.get(base) || 0;
        seen.set(base, count + 1);
        set.add(count === 0 ? base : `${base}-${count}`);
      }
    }
    const masked = maskInlineCodeSpans(line);
    for (const m of masked.matchAll(/<a\s+[^>]*(?:id|name)=["']([^"']+)["']/gi)) set.add(m[1]);
    for (const m of masked.matchAll(/\{#([\w-]+)\}/g)) set.add(m[1]);
  }
  return set;
}

function walkMdFiles(root, relDir = '', out = []) {
  let entries;
  try {
    entries = readdirSync(join(root, relDir), { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const rel = relDir ? `${relDir}/${e.name}` : e.name;
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name) && e.name !== '.private') walkMdFiles(root, rel, out);
    } else if (e.isFile() && /\.md$/i.test(e.name)) {
      out.push(rel);
    }
  }
  return out;
}

function listVisibleRepoFiles(root, predicate, fallbackWalk) {
  const raw = gitExec(['ls-files', '--cached', '--others', '--exclude-standard', '-z'], root);
  if (raw !== null) {
    return [...new Set(raw.split('\0').filter(Boolean))]
      .filter((rel) => predicate(rel) && existsSync(join(root, rel)))
      .sort();
  }
  return fallbackWalk(root).sort();
}

function unquoteYamlScalar(raw) {
  let s = String(raw ?? '').trim();
  if (!s) return '';
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1).trim();
  }
  const commentIdx = s.search(/\s+#/);
  if (commentIdx !== -1) s = s.slice(0, commentIdx).trim();
  return s;
}

function extractFrontmatterRelatedFiles(lines) {
  if (!lines.length || lines[0].trim() !== '---') return [];
  let fmEnd = -1;
  for (let i = 1; i < lines.length; i++) {
    const t = lines[i].trim();
    if (t === '---' || t === '...') {
      fmEnd = i;
      break;
    }
  }
  if (fmEnd === -1) return [];

  const items = [];
  for (let i = 1; i < fmEnd; i++) {
    const m = /^related_files\s*:\s*(.*)$/.exec(lines[i]);
    if (!m) continue;
    const rawRest = m[1].trim();
    if (rawRest.startsWith('[')) {
      let combined = rawRest;
      let endLine = i;
      while (!combined.includes(']') && endLine + 1 < fmEnd) {
        combined += ` ${lines[++endLine].trim()}`;
      }
      const closeIdx = combined.indexOf(']');
      const inner = closeIdx !== -1 ? combined.slice(1, closeIdx) : combined.slice(1);
      const tokenRe = /"([^"]*)"|'([^']*)'|([^,]+)/g;
      for (const tok of inner.matchAll(tokenRe)) {
        const val = (tok[1] ?? tok[2] ?? unquoteYamlScalar(tok[3])).trim();
        if (val && val !== 'null' && val !== '~') items.push({ path: val, line: i + 1 });
      }
      i = endLine;
      continue;
    }
    const scalar = unquoteYamlScalar(rawRest);
    if (scalar && scalar !== '|' && scalar !== '>') {
      if (scalar !== 'null' && scalar !== '~' && scalar !== '[]') {
        items.push({ path: scalar, line: i + 1 });
      }
      continue;
    }
    for (let j = i + 1; j < fmEnd; j++) {
      const sub = lines[j];
      if (/^\s*(?:#|$)/.test(sub)) continue;
      const itemMatch = /^\s+-\s+(.+)$/.exec(sub);
      if (itemMatch) {
        const val = unquoteYamlScalar(itemMatch[1]);
        if (val && val !== 'null' && val !== '~') items.push({ path: val, line: j + 1 });
        i = j;
        continue;
      }
      if (/^\S/.test(sub)) break;
    }
  }
  return items;
}

function resolveCaseExactPath(baseDir, rawTargetPath, dirEntriesCache) {
  const getEntries = (d) => {
    const key = resolve(d);
    if (!dirEntriesCache.has(key)) {
      try {
        dirEntriesCache.set(key, readdirSync(key));
      } catch {
        dirEntriesCache.set(key, null);
      }
    }
    return dirEntriesCache.get(key);
  };

  const norm = String(rawTargetPath || '').replace(/\\/g, '/').replace(/\/+$/, '');
  if (!norm) return { exists: existsSync(baseDir), mismatch: false, actualAbs: resolve(baseDir), expectedRel: '' };
  if (isAbsolute(norm) && !norm.startsWith('/')) {
    const abs = resolve(norm);
    return { exists: existsSync(abs), mismatch: false, actualAbs: abs, expectedRel: norm };
  }
  const leadingSlash = norm.startsWith('/');
  const relSource = leadingSlash ? norm.slice(1) : norm;
  const parts = relSource.split('/');
  let cur = resolve(baseDir);
  let mismatch = false;
  const expectedParts = [];

  for (const seg of parts) {
    if (!seg) continue;
    if (seg === '.') {
      expectedParts.push('.');
      continue;
    }
    if (seg === '..') {
      cur = dirname(cur);
      expectedParts.push('..');
      continue;
    }
    const entries = getEntries(cur);
    if (!entries) return { exists: false, mismatch: false, actualAbs: null, expectedRel: null };
    if (entries.includes(seg)) {
      cur = join(cur, seg);
      expectedParts.push(seg);
      continue;
    }
    const ciHit = entries.find((e) => e.toLowerCase() === seg.toLowerCase());
    if (ciHit) {
      mismatch = true;
      cur = join(cur, ciHit);
      expectedParts.push(ciHit);
      continue;
    }
    return { exists: false, mismatch: false, actualAbs: null, expectedRel: null };
  }

  return {
    exists: existsSync(cur),
    mismatch,
    actualAbs: cur,
    expectedRel: `${leadingSlash ? '/' : ''}${expectedParts.join('/')}`,
  };
}

export function checkMarkdownRefs(projectDir, { trackedOnly = false } = {}) {
  const root = resolve(projectDir);
  const files = trackedOnly
    ? (() => {
        const raw = gitExec(['ls-files', '-z'], root);
        if (raw === null) return listVisibleRepoFiles(root, (rel) => /\.md$/i.test(rel), walkMdFiles);
        return [...new Set(raw.split('\0').filter(Boolean))]
          .filter((rel) => /\.md$/i.test(rel) && existsSync(join(root, rel)))
          .sort();
      })()
    : listVisibleRepoFiles(root, (rel) => /\.md$/i.test(rel), walkMdFiles);
  const anchorCache = new Map();
  const dirEntriesCache = new Map();
  const getAnchors = (abs) => {
    if (!anchorCache.has(abs)) {
      anchorCache.set(abs, collectAnchors(readFileSync(abs, 'utf8')));
    }
    return anchorCache.get(abs);
  };

  const findings = [];
  const mdEdges = new Map();
  const relByNormAbs = new Map();
  for (const rel of files) {
    relByNormAbs.set(resolve(root, rel).replace(/\\/g, '/').toLowerCase(), rel);
  }

  for (const rel of files) {
    const abs = join(root, rel);
    const edges = new Set();
    mdEdges.set(rel, edges);
    const text = readFileSync(abs, 'utf8');
    const lines = text.split(/\r?\n/);

    // 1. YAML frontmatter related_files validation (repo-root-relative + case-exact)
    for (const item of extractFrontmatterRelatedFiles(lines)) {
      if (/^(?:https?:|mailto:)/i.test(item.path)) continue;
      const cleanRel = item.path.split('#')[0].replace(/:\d+(?:-\d+)?$/, '').trim();
      if (!cleanRel || /[*?[\]{}]/.test(cleanRel)) continue;
      const baseForItem = cleanRel.startsWith('./') || cleanRel.startsWith('../') ? dirname(abs) : root;
      const res = resolveCaseExactPath(baseForItem, cleanRel, dirEntriesCache);
      if (!res.exists) {
        findings.push({
          code: 'BROKEN_RELATED_FILE',
          file: rel,
          line: item.line,
          target: item.path,
          message: `Frontmatter related_files target does not exist: ${item.path}`,
        });
      } else if (res.mismatch) {
        findings.push({
          code: 'CASE_MISMATCH',
          file: rel,
          line: item.line,
          target: item.path,
          expected: res.expectedRel,
          message: `Frontmatter related_files path casing mismatch: '${item.path}' vs '${res.expectedRel}'`,
        });
      }
    }

    // 2. Markdown links, HTML href/src, case-exact filesystem targets, and heading anchors
    let fence = null;
    const fmCloseLine = findFrontmatterCloseLine(lines);
    const instructionFile = isInstructionFile(abs, root);

    for (let i = fmCloseLine !== -1 ? fmCloseLine + 1 : 0; i < lines.length; i++) {
      const line = lines[i];
      const nextFence = advanceFenceState(line, fence);
      fence = nextFence.fence;
      if (nextFence.inFence) continue;

      const maskedLine = maskInlineCodeSpans(line);
      if (instructionFile && maskedLine.includes('<!--')) {
        findings.push({
          code: 'INSTRUCTION_HTML_COMMENT',
          file: rel,
          line: i + 1,
          message: 'Dormant HTML comment in an instruction file: readers of the rendered file never see it, while agents may still read or drop it. Make it visible text or delete it.',
        });
      }
      const targets = [
        ...extractMarkdownLinkTargets(maskedLine),
        ...[...maskedLine.matchAll(/<(?:a|img)\b[^>]*?\b(?:href|src)=["']([^"']+)["']/gi)].map((m) => m[1]),
      ];

      for (const rawTarget of targets) {
        if (!rawTarget || /^(?:https?:|mailto:|tel:|data:|javascript:|customization:|conversation:|file:)/i.test(rawTarget)) {
          continue;
        }
        const [pathPart, hashPart] = rawTarget.split('#');
        const cleanPath = pathPart ? decodeURIComponent(pathPart).replace(/:\d+(?:-\d+)?$/, '') : '';
        let targetAbs = abs;

        if (cleanPath) {
          const linkBase = cleanPath.startsWith('/') ? root : dirname(abs);
          const resolved = resolveCaseExactPath(linkBase, cleanPath, dirEntriesCache);
          if (!resolved.exists) {
            findings.push({
              code: 'BROKEN_LINK',
              file: rel,
              line: i + 1,
              target: rawTarget,
              message: `Link target does not exist: ${rawTarget}`,
            });
            continue;
          }
          if (resolved.mismatch) {
            findings.push({
              code: 'CASE_MISMATCH',
              file: rel,
              line: i + 1,
              target: rawTarget,
              expected: resolved.expectedRel,
              message: `Link path casing mismatch: '${cleanPath}' vs '${resolved.expectedRel}'`,
            });
          }
          targetAbs = resolved.actualAbs;
          const targetRel = relByNormAbs.get(resolve(targetAbs).replace(/\\/g, '/').toLowerCase());
          if (targetRel) edges.add(targetRel);
        }

        if (hashPart && /\.md$/i.test(targetAbs) && statSync(targetAbs).isFile()) {
          const slug = decodeURIComponent(hashPart).toLowerCase();
          const anchors = getAnchors(targetAbs);
          if (!anchors.has(slug) && !anchors.has(decodeURIComponent(hashPart))) {
            findings.push({
              code: 'BROKEN_ANCHOR',
              file: rel,
              line: i + 1,
              message: `Heading anchor #${hashPart} not found in ${cleanPath || rel}`,
            });
          }
        }
      }
    }
  }

  // 3. Slim Docs reachability check: public canonical topic/API guides under docs/{knowledge,apis}/ must be reachable from root entrypoints
  const ROOT_ENTRYPOINTS = new Set([
    'readme.md',
    'agents.md',
    'claude.md',
    'gemini.md',
    'contributing.md',
    'security.md',
  ]);
  const seeds = files.filter((rel) => !rel.includes('/') && ROOT_ENTRYPOINTS.has(rel.toLowerCase()));
  if (seeds.length > 0) {
    const reachable = new Set(seeds);
    const queue = [...seeds];
    while (queue.length > 0) {
      const cur = queue.shift();
      for (const next of mdEdges.get(cur) || []) {
        if (!reachable.has(next)) {
          reachable.add(next);
          queue.push(next);
        }
      }
    }
    for (const rel of files) {
      const normRel = rel.replace(/\\/g, '/');
      if (
        /^docs\/(?:knowledge|apis)\/.+\.md$/i.test(normRel) &&
        !/\/private\//i.test(normRel) &&
        !reachable.has(rel)
      ) {
        findings.push({
          code: 'UNLINKED_PUBLIC_DOC',
          file: rel,
          line: 1,
          target: rel,
          message: `Public guide '${rel}' is not reachable via Markdown links from any root guide (AGENTS.md, README.md, CLAUDE.md, GEMINI.md, CONTRIBUTING.md).`,
        });
      }
    }
  }

  return { ok: findings.length === 0, scanned: files.length, findings };
}
