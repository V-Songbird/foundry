// Pull-Only Blob-SHA-Cached Blast-Radius / Symbol Impact & Compact Symbol Map (`foundry impact [--map]`)
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path, { basename, extname, isAbsolute, join, posix, relative, resolve } from 'node:path';
import { blankRegions, globToRegExp, matchScope } from './code-checks.mjs';
import { SKIP_DIRS } from './doctor-refs.mjs';
import { gitExec, pluginDataDir, repoHash, safeWriteFileSync } from './host-adapter.mjs';
import { withoutHidden } from './unicode-guard.mjs';

const WINDOWS = process.platform === 'win32';
const SOURCE_EXT_RE = /\.(?:js|mjs|cjs|jsx|ts|tsx|mts|cts|py|rs|go)$/i;
const OUTLINE_EXT_RE = /\.(?:js|mjs|cjs|jsx|ts|tsx|mts|cts|py|rs|go|md)$/i;
const TEST_FILE_RE = /(?:^|\/)(?:tests?|__tests__)\/|[._](?:test|spec)\.|(?:^|\/)test_[^/]+\.py$|_test\.(?:py|go)$|(?:^|\/)tests\/.*\.rs$/i;
const IMPACT_INDEX_VERSION = 2;

function walkCodeFiles(root, relDir = '', out = []) {
  let entries;
  try {
    entries = readdirSync(join(root, relDir), { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const rel = relDir ? `${relDir}/${e.name}` : e.name;
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name) && e.name !== '.private') walkCodeFiles(root, rel, out);
    } else if (e.isFile() && SOURCE_EXT_RE.test(e.name)) {
      out.push(rel);
    }
  }
  return out;
}

function gitBlobShaForBuffer(buf) {
  return createHash('sha1').update(`blob ${buf.length}\0`).update(buf).digest('hex');
}

function impactCachePath(root) {
  return join(pluginDataDir(), 'impact', `${repoHash(root)}.json`);
}

function extractLocalSpecifiers(rel, text) {
  if (/\.py$/i.test(rel)) {
    const clean = blankRegions(text, rel, { stripComments: true, stripStrings: true });
    const specs = [];
    for (const line of clean.split(/\r?\n/)) {
      const fm = /^\s*from\s+(\.+[A-Za-z0-9_.]*|[A-Za-z_][A-Za-z0-9_.]*)\s+import\b/.exec(line);
      if (fm) specs.push(`py:${fm[1]}`);
      const im = /^\s*import\s+([A-Za-z_][A-Za-z0-9_.,\s]*)/.exec(line);
      if (im) {
        for (const part of im[1].split(',')) {
          const mod = part.trim().split(/\s+as\s+/)[0].trim();
          if (mod) specs.push(`py:${mod}`);
        }
      }
    }
    return [...new Set(specs)];
  }
  const clean = blankRegions(text, rel, { stripComments: true, stripStrings: true, keepImportStrings: true });
  const specs = [
    ...clean.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|\bimport\s+)['"](\.[^'"\n]+)['"]/g),
  ].map((m) => m[1]);
  return [...new Set(specs)];
}

function extractExportedSymbols(rel, text) {
  const symbols = new Set();
  if (/\.py$/i.test(rel)) {
    const clean = blankRegions(text, rel, { stripComments: true, stripStrings: true });
    for (const m of clean.matchAll(/^(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(|^class\s+([A-Za-z_][A-Za-z0-9_]*)\b/gm)) {
      const name = m[1] || m[2];
      if (name && !name.startsWith('_')) symbols.add(name);
    }
    return [...symbols].sort();
  }
  if (/\.rs$/i.test(rel)) {
    const clean = blankRegions(text, rel, { stripComments: true, stripStrings: true });
    for (const m of clean.matchAll(/^pub(?:\([^)]*\))?\s+(?:async\s+)?(?:unsafe\s+)?(?:const\s+)?(?:fn|struct|enum|trait|mod|type)\s+([A-Za-z_][A-Za-z0-9_]*)\b/gm)) {
      if (m[1]) symbols.add(m[1]);
    }
    return [...symbols].sort();
  }
  if (/\.go$/i.test(rel)) {
    const clean = blankRegions(text, rel, { stripComments: true, stripStrings: true });
    for (const m of clean.matchAll(/^func\s+(?:\([^)]+\)\s*)?([A-Z][A-Za-z0-9_]*)\s*\(|^type\s+([A-Z][A-Za-z0-9_]*)\b/gm)) {
      const name = m[1] || m[2];
      if (name) symbols.add(name);
    }
    return [...symbols].sort();
  }
  const clean = blankRegions(text, rel, { stripComments: true, stripStrings: true });
  for (const m of clean.matchAll(/\bexport\s+(?:async\s+)?(?:function\*?|class|const|let|var|type|interface|enum)\s+([A-Za-z_$][\w$]*)/g)) {
    symbols.add(m[1]);
  }
  for (const m of clean.matchAll(/\bexport\s*\{([^}]+)\}/g)) {
    for (const part of m[1].split(',')) {
      const tok = part.trim().replace(/^type\s+/, '');
      if (!tok) continue;
      const alias = tok.split(/\s+as\s+/).map((s) => s.trim()).filter(Boolean);
      const exported = alias.at(-1);
      if (exported && /^[A-Za-z_$][\w$]*$/.test(exported)) symbols.add(exported);
    }
  }
  if (/\bexport\s+default\b/.test(clean)) symbols.add('default');
  return [...symbols].sort();
}

function compactLabel(raw, maxLen = 40) {
  const s = String(raw ?? '').replace(/\s+/g, ' ').trim();
  return s.length > maxLen ? `${s.slice(0, maxLen - 1)}…` : s;
}

function selectSpreadEntries(entries, maxEntries) {
  if (entries.length <= maxEntries) return entries;
  if (maxEntries <= 1) return entries.slice(0, maxEntries);
  const picked = [];
  const last = entries.length - 1;
  for (let i = 0; i < maxEntries; i++) {
    const idx = Math.round((i * last) / (maxEntries - 1));
    picked.push(entries[idx]);
  }
  return picked;
}

export function extractOutline(rel, text) {
  const src = String(text ?? '');
  if (!src) return { lines: 0, entries: [] };
  const rawLines = src.split(/\r?\n/);
  const lines = rawLines.length;
  const entries = [];

  if (/\.md$/i.test(rel)) {
    let fence = null;
    for (let i = 0; i < rawLines.length; i++) {
      const line = rawLines[i];
      const fm = /^\s*(`{3,}|~{3,})/.exec(line);
      if (fm) {
        if (!fence) fence = fm[1][0];
        else if (fm[1][0] === fence) fence = null;
        continue;
      }
      if (fence) continue;
      const hm = /^(#{1,3})\s+(.+?)\s*#*$/.exec(line);
      if (hm) entries.push(`${compactLabel(hm[2], 44)}:${i + 1}`);
    }
    return { lines, entries };
  }

  if (/\.py$/i.test(rel)) {
    let triple = null;
    for (let i = 0; i < rawLines.length; i++) {
      const line = rawLines[i];
      const tq = line.match(/"""|'''/g);
      if (tq) {
        for (const tok of tq) {
          if (!triple) triple = tok;
          else if (triple === tok) triple = null;
        }
        continue;
      }
      if (triple || /^\s*#/.test(line)) continue;
      const m = /^(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(|^class\s+([A-Za-z_][A-Za-z0-9_]*)\b/.exec(line);
      if (m) entries.push(`${m[1] || m[2]}:${i + 1}`);
    }
    return { lines, entries };
  }

  // Fast single-pass line scanner tracking /* ... */ block comments (avoids O(chars) array allocation on hot hooks)
  const isRs = /\.rs$/i.test(rel);
  const isGo = /\.go$/i.test(rel);
  const isTest = TEST_FILE_RE.test(rel);
  const constFallback = [];
  let inBlockComment = false;

  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i];
    if (inBlockComment) {
      if (line.includes('*/')) inBlockComment = false;
      continue;
    }
    const trimmed = line.trimStart();
    if (trimmed.startsWith('/*')) {
      if (!trimmed.includes('*/')) inBlockComment = true;
      continue;
    }
    if (trimmed.startsWith('//') || !line || line[0] === ' ' || line[0] === '\t') {
      if (line.includes('/*') && !line.includes('*/') && !trimmed.startsWith('//')) inBlockComment = true;
      continue;
    }

    if (isRs) {
      const m =
        /^(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?(?:const\s+)?(?:extern\s+(?:"[^"]*"\s+)?)?(?:fn|struct|enum|trait|mod)\s+([A-Za-z_][A-Za-z0-9_]*)\b/.exec(
          line
        );
      if (m) {
        entries.push(`${m[1]}:${i + 1}`);
        continue;
      }
      const im = /^impl(?:<[^>]*>)?\s+([A-Za-z_][\w:<>]*(?:\s+for\s+[A-Za-z_][\w:<>]*)?)/.exec(line);
      if (im) entries.push(`impl ${compactLabel(im[1], 32)}:${i + 1}`);
      continue;
    }

    if (isGo) {
      const m = /^func\s+(?:\([^)]+\)\s*)?([A-Za-z_][A-Za-z0-9_]*)\s*\(|^type\s+([A-Za-z_][A-Za-z0-9_]*)\s+(?:struct|interface)\b/.exec(
        line
      );
      if (m) entries.push(`${m[1] || m[2]}:${i + 1}`);
      continue;
    }

    const m =
      /^(?:export\s+(?:default\s+)?)?(?:async\s+)?function\*?\s+([A-Za-z_$][\w$]*)\s*\(/.exec(line) ||
      /^(?:export\s+(?:default\s+)?)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)\b/.exec(line) ||
      /^(?:export\s+)?(?:type|interface|enum)\s+([A-Za-z_$][\w$]*)\b/.exec(line) ||
      /^(?:export\s+)?(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/.exec(line);
    if (m) {
      entries.push(`${m[1]}:${i + 1}`);
      continue;
    }
    if (isTest && /^(?:describe|test|it)\s*\(/.test(line)) {
      const tm = /^(?:describe|test|it)\s*\(\s*(['"`])([^'"`]+)\1/.exec(line);
      if (tm) {
        entries.push(`${compactLabel(tm[2], 36)}:${i + 1}`);
        continue;
      }
    }
    const cm = /^export\s+(?:const|let|var)\s+([A-Za-z_$][\w$]*)\b/.exec(line);
    if (cm) constFallback.push(`${cm[1]}:${i + 1}`);
  }

  if (entries.length < 4 && constFallback.length) {
    const merged = [...entries, ...constFallback].sort((a, b) => Number(a.split(':').at(-1)) - Number(b.split(':').at(-1)));
    return { lines, entries: merged };
  }
  return { lines, entries };
}

function resolveSpecifierInVisibleSet(fromRel, spec, visibleSet) {
  if (spec.startsWith('py:')) {
    const pyMod = spec.slice(3);
    const fromDir = posix.dirname(fromRel);
    if (pyMod.startsWith('.')) {
      let dots = 0;
      while (pyMod[dots] === '.') dots++;
      let baseDir = fromDir === '.' ? '' : fromDir;
      for (let i = 1; i < dots; i++) {
        baseDir = baseDir.includes('/') ? posix.dirname(baseDir) : '';
      }
      const rest = pyMod.slice(dots).replace(/\./g, '/');
      const prefix = [baseDir, rest].filter(Boolean).join('/');
      for (const cand of [`${prefix}.py`, `${prefix}/__init__.py`]) {
        if (visibleSet.has(cand)) return cand;
      }
      return null;
    }
    const relPath = pyMod.replace(/\./g, '/');
    for (const cand of [`${relPath}.py`, `${relPath}/__init__.py`, `src/${relPath}.py`, `src/${relPath}/__init__.py`]) {
      if (visibleSet.has(cand)) return cand;
    }
    return null;
  }

  const fromDir = posix.dirname(fromRel);
  const joined = posix.normalize(fromDir === '.' ? spec : `${fromDir}/${spec}`);
  if (joined.startsWith('..')) return null;
  const candidates = [
    joined,
    `${joined}.mjs`,
    `${joined}.js`,
    `${joined}.ts`,
    `${joined}.tsx`,
    `${joined}.mts`,
    `${joined}.cjs`,
    `${joined}.cts`,
    `${joined}.jsx`,
    `${joined}/index.mjs`,
    `${joined}/index.js`,
    `${joined}/index.ts`,
    `${joined}/index.tsx`,
  ];
  // TypeScript ESM projects frequently import './foo.js' or './foo.mjs' for './foo.ts' / './foo.mts'
  if (/\.(?:m?js|cjs)$/i.test(joined)) {
    const stem = joined.replace(/\.(?:m?js|cjs)$/i, '');
    candidates.push(`${stem}.ts`, `${stem}.tsx`, `${stem}.mts`, `${stem}.cts`);
  }
  for (const c of candidates) {
    if (visibleSet.has(c)) return c;
  }
  return null;
}

export function loadAndRefreshImpactIndex(root) {
  const cacheFile = impactCachePath(root);
  let prevFiles = {};
  if (existsSync(cacheFile)) {
    try {
      const parsed = JSON.parse(readFileSync(cacheFile, 'utf8'));
      if (parsed?.version === IMPACT_INDEX_VERSION && parsed.files && typeof parsed.files === 'object') {
        prevFiles = parsed.files;
      }
    } catch {
      prevFiles = {};
    }
  }

  const lsStageRaw = gitExec(['ls-files', '-s', '-z'], root);
  const indexBlobs = new Map();
  let visibleFiles = [];
  const diskBuffers = new Map();

  if (lsStageRaw !== null) {
    for (const rec of lsStageRaw.split('\0').filter(Boolean)) {
      const tab = rec.indexOf('\t');
      if (tab === -1) continue;
      const meta = rec.slice(0, tab).trim().split(/\s+/);
      const rel = rec.slice(tab + 1);
      if (meta[1] && rel) indexBlobs.set(rel, meta[1]);
    }
    const dirtyRaw = gitExec(['diff-files', '--name-only', '-z'], root) ?? '';
    const dirtySet = new Set(dirtyRaw.split('\0').filter(Boolean));
    const untrackedRaw = gitExec(['ls-files', '--others', '--exclude-standard', '-z'], root) ?? '';
    const allCandidates = [...new Set([...indexBlobs.keys(), ...untrackedRaw.split('\0').filter(Boolean)])];
    visibleFiles = allCandidates
      .filter((rel) => SOURCE_EXT_RE.test(rel) && existsSync(join(root, rel)))
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

    for (const rel of visibleFiles) {
      if (dirtySet.has(rel) || !indexBlobs.has(rel)) {
        try {
          const buf = readFileSync(join(root, rel));
          diskBuffers.set(rel, buf);
          indexBlobs.set(rel, gitBlobShaForBuffer(buf));
        } catch {
          /* unreadable */
        }
      }
    }
  } else {
    visibleFiles = walkCodeFiles(root).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (const rel of visibleFiles) {
      try {
        const buf = readFileSync(join(root, rel));
        diskBuffers.set(rel, buf);
        indexBlobs.set(rel, gitBlobShaForBuffer(buf));
      } catch {
        /* unreadable */
      }
    }
  }

  const nextFiles = {};
  let hits = 0;
  let misses = 0;

  for (const rel of visibleFiles) {
    const blobSha = indexBlobs.get(rel);
    if (!blobSha) continue;
    const cached = prevFiles[rel];
    if (
      cached &&
      cached.blob_sha === blobSha &&
      Array.isArray(cached.specifiers) &&
      Array.isArray(cached.symbols) &&
      Array.isArray(cached.outline) &&
      Number.isInteger(cached.lines)
    ) {
      nextFiles[rel] = cached;
      hits++;
      continue;
    }
    let text;
    try {
      const buf = diskBuffers.get(rel) ?? readFileSync(join(root, rel));
      text = buf.toString('utf8');
    } catch {
      continue;
    }
    const outline = extractOutline(rel, text);
    nextFiles[rel] = {
      blob_sha: blobSha,
      specifiers: extractLocalSpecifiers(rel, text),
      symbols: extractExportedSymbols(rel, text),
      lines: outline.lines,
      outline: outline.entries,
    };
    misses++;
  }

  if (misses > 0 || Object.keys(prevFiles).length !== Object.keys(nextFiles).length || !existsSync(cacheFile)) {
    safeWriteFileSync(
      cacheFile,
      JSON.stringify({
        version: IMPACT_INDEX_VERSION,
        updated_at: new Date().toISOString(),
        files: nextFiles,
      })
    );
  }

  return {
    visibleFiles,
    files: nextFiles,
    cache: {
      hits,
      misses,
      total_files: visibleFiles.length,
      cache_file: cacheFile,
    },
  };
}

export function computeImpact(projectDir, targetFileOrFiles, { cwd = projectDir } = {}) {
  const root = resolve(projectDir);
  const baseCwd = resolve(cwd || root);
  const rawList = Array.isArray(targetFileOrFiles)
    ? targetFileOrFiles
    : String(targetFileOrFiles ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);

  const missing = [];
  const outside = [];
  const prelimTargets = [];
  const rootDrive = path.parse(root).root.toLowerCase();

  for (const rawTarget of rawList) {
    const abs = resolve(baseCwd, rawTarget);
    let isFile = false;
    try {
      isFile = existsSync(abs) && statSync(abs).isFile();
    } catch {
      isFile = false;
    }
    if (!isFile) {
      missing.push(rawTarget);
      continue;
    }
    if (path.parse(abs).root.toLowerCase() !== rootDrive) {
      outside.push(rawTarget);
      continue;
    }
    const alignedAbs =
      WINDOWS && /^[A-Za-z]:/.test(abs) && /^[A-Za-z]:/.test(root) ? `${root[0]}${abs.slice(1)}` : abs;
    const rel = relative(root, alignedAbs).replace(/\\/g, '/');
    if (!rel || rel === '..' || rel.startsWith('../') || isAbsolute(rel)) {
      outside.push(rawTarget);
      continue;
    }
    prelimTargets.push(rel);
  }

  if (missing.length || outside.length) {
    const code = missing.length ? 'TARGET_NOT_FOUND' : 'TARGET_OUTSIDE_REPO';
    const parts = [];
    if (missing.length) parts.push(`Target file not found: ${missing.join(', ')}`);
    if (outside.length) parts.push(`Target file outside repository root: ${outside.join(', ')}`);
    return {
      ok: false,
      code,
      ...(missing.length ? { missing } : {}),
      ...(outside.length ? { outside } : {}),
      error: parts.join('; '),
    };
  }

  const { visibleFiles, files, cache } = loadAndRefreshImpactIndex(root);
  const visibleSet = new Set(visibleFiles);
  const targets = [
    ...new Set(
      prelimTargets.map((rel) =>
        visibleSet.has(rel)
          ? rel
          : WINDOWS
            ? (visibleFiles.find((v) => v.toLowerCase() === rel.toLowerCase()) ?? rel)
            : rel
      )
    ),
  ];
  const resolvedImportsByFile = new Map();

  for (const rel of visibleFiles) {
    const entry = files[rel];
    if (!entry) continue;
    const resolved = entry.specifiers
      .map((spec) => resolveSpecifierInVisibleSet(rel, spec, visibleSet))
      .filter(Boolean);
    resolvedImportsByFile.set(rel, resolved);
  }

  const unionCallers = new Set();
  const unionTests = new Set();
  const perTarget = [];

  for (const targetRel of targets) {
    const directCallers = [];
    const relatedTests = [];
    for (const rel of visibleFiles) {
      if (rel === targetRel) continue;
      const imports = resolvedImportsByFile.get(rel) || [];
      if (imports.includes(targetRel)) {
        directCallers.push(rel);
        unionCallers.add(rel);
        if (TEST_FILE_RE.test(rel)) {
          relatedTests.push(rel);
          unionTests.add(rel);
        }
      }
    }
    const stem = basename(targetRel, extname(targetRel)).replace(/\.(?:test|spec)$/, '').replace(/^test_/, '');
    for (const rel of visibleFiles) {
      if (TEST_FILE_RE.test(rel) && (basename(rel).startsWith(stem) || basename(rel).includes(stem)) && !relatedTests.includes(rel)) {
        relatedTests.push(rel);
        unionTests.add(rel);
      }
    }
    perTarget.push({
      target: targetRel,
      blob_sha: files[targetRel]?.blob_sha ?? null,
      exported_symbols: files[targetRel]?.symbols ?? [],
      direct_callers: directCallers.sort(),
      related_tests: relatedTests.sort(),
    });
  }

  return {
    ok: true,
    target: targets[0] ?? null,
    targets,
    exported_symbols:
      perTarget.length === 1
        ? perTarget[0].exported_symbols
        : Object.fromEntries(perTarget.map((p) => [p.target, p.exported_symbols])),
    direct_callers: [...unionCallers].sort(),
    related_tests: [...unionTests].sort(),
    ...(perTarget.length > 1 ? { per_target: perTarget } : {}),
    cache,
  };
}

function normalizeMapPattern(raw, root, baseCwd) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return null;
  if (/[*?[\]{}]/.test(trimmed)) {
    return trimmed.replace(/\\/g, '/').replace(/^\.\//, '');
  }
  const abs = isAbsolute(trimmed) ? resolve(trimmed) : resolve(baseCwd, trimmed);
  if (path.parse(abs).root.toLowerCase() === path.parse(root).root.toLowerCase()) {
    const alignedAbs =
      WINDOWS && /^[A-Za-z]:/.test(abs) && /^[A-Za-z]:/.test(root) ? `${root[0]}${abs.slice(1)}` : abs;
    const rel = relative(root, alignedAbs).replace(/\\/g, '/');
    if (rel && rel !== '.' && rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel)) {
      return rel.replace(/\/+$/, '');
    }
  }
  return trimmed.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
}

/**
 * Pull-only compact symbol map (`foundry impact --map [files|globs]`) and bounded mini-map
 * for `foundry task start` `planned_touches`. Expands globs safely against the repo's visible
 * source index with strict file, symbol, and character caps.
 */
export function computeImpactMap(
  projectDir,
  targetsOrGlobs = [],
  { cwd = projectDir, maxFiles = 40, maxSymbolsPerFile = 12, maxChars = 4000 } = {}
) {
  const root = resolve(projectDir);
  const baseCwd = resolve(cwd || root);
  const rawList = (Array.isArray(targetsOrGlobs) ? targetsOrGlobs : String(targetsOrGlobs ?? '').split(','))
    .map((s) => String(s ?? '').trim())
    .filter(Boolean);

  const { visibleFiles, files, cache } = loadAndRefreshImpactIndex(root);
  let matched = visibleFiles;

  if (rawList.length > 0) {
    const patterns = rawList.map((raw) => normalizeMapPattern(raw, root, baseCwd)).filter(Boolean);
    const matchedSet = new Set();
    for (const pat of patterns) {
      const isGlob = /[*?[\]{}]/.test(pat);
      const re = isGlob ? globToRegExp(pat) : null;
      for (const rel of visibleFiles) {
        if (isGlob ? (re.test(rel) || matchScope(pat, rel)) : matchScope(pat, rel)) {
          matchedSet.add(rel);
        }
      }
    }
    matched = [...matchedSet].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  }

  const symbolMap = {};
  const outlineMap = {};
  let included = 0;
  let usedChars = 2;
  let truncated = false;

  for (const rel of matched) {
    if (included >= maxFiles) {
      truncated = true;
      break;
    }
    const allSyms = files[rel]?.symbols ?? [];
    const clippedSyms = allSyms.slice(0, maxSymbolsPerFile);
    if (allSyms.length > maxSymbolsPerFile) truncated = true;
    const entryCost = rel.length + 6 + clippedSyms.reduce((acc, s) => acc + s.length + 3, 0);
    if (included > 0 && usedChars + entryCost > maxChars) {
      truncated = true;
      break;
    }
    symbolMap[rel] = clippedSyms;
    const allOut = files[rel]?.outline ?? [];
    outlineMap[rel] = {
      lines: files[rel]?.lines ?? 0,
      entries: allOut.slice(0, maxSymbolsPerFile),
      ...(allOut.length > maxSymbolsPerFile ? { total_entries: allOut.length } : {}),
    };
    usedChars += entryCost;
    included++;
  }

  return {
    ok: true,
    total_matched: matched.length,
    included,
    truncated,
    files: symbolMap,
    outlines: outlineMap,
    cache,
  };
}

export function buildPlannedTouchesMiniMap(projectDir, plannedTouches = []) {
  const patterns = Array.isArray(plannedTouches) ? plannedTouches.filter((p) => typeof p === 'string' && p.trim()) : [];
  if (!patterns.length) return null;
  const res = computeImpactMap(projectDir, patterns, {
    cwd: projectDir,
    maxFiles: 12,
    maxSymbolsPerFile: 10,
    maxChars: 1500,
  });
  if (res.included === 0) return null;
  return {
    total_matched: res.total_matched,
    included: res.included,
    truncated: res.truncated,
    files: res.files,
    outlines: res.outlines,
  };
}

/**
 * Zero-subprocess bounded line-indexed outline for concrete planned_touches files exceeding minLines.
 * Used by SessionStart, PreCompact, and task start/widen so frontier agents jump directly to Read offset/limit.
 */
export function buildScopeOutlines(
  projectDir,
  plannedTouches = [],
  { minLines = 150, maxFiles = 6, maxEntriesPerFile = 15, maxChars = 1200, maxFileBytes = 1048576 } = {}
) {
  const patterns = Array.isArray(plannedTouches) ? plannedTouches.filter((p) => typeof p === 'string' && p.trim()) : [];
  if (!patterns.length) return [];
  const root = resolve(projectDir);
  const rootDrive = path.parse(root).root.toLowerCase();
  const seen = new Set();
  const out = [];
  let usedChars = 0;

  for (const raw of patterns) {
    if (out.length >= maxFiles) break;
    const trimmed = raw.trim().replace(/\\/g, '/').replace(/^\.\//, '');
    if (!trimmed || /[*?[\]{}]/.test(trimmed) || !OUTLINE_EXT_RE.test(trimmed)) continue;
    const abs = resolve(root, trimmed);
    if (path.parse(abs).root.toLowerCase() !== rootDrive) continue;
    const alignedAbs =
      WINDOWS && /^[A-Za-z]:/.test(abs) && /^[A-Za-z]:/.test(root) ? `${root[0]}${abs.slice(1)}` : abs;
    const rel = relative(root, alignedAbs).replace(/\\/g, '/');
    if (!rel || rel === '..' || rel.startsWith('../') || isAbsolute(rel)) continue;
    const key = WINDOWS ? rel.toLowerCase() : rel;
    if (seen.has(key)) continue;
    seen.add(key);

    let st;
    try {
      st = statSync(abs);
    } catch {
      continue;
    }
    if (!st.isFile() || st.size <= 0 || st.size > maxFileBytes) continue;

    let text;
    try {
      text = readFileSync(abs, 'utf8');
    } catch {
      continue;
    }
    const { lines, entries } = extractOutline(rel, text);
    if (lines <= minLines || entries.length === 0) continue;

    const clipped = selectSpreadEntries(entries, maxEntriesPerFile);
    const more = entries.length - clipped.length;
    const suffix = more > 0 ? ` (+${more} more)` : '';
    const lineCost = rel.length + 16 + clipped.join(', ').length + suffix.length;
    if (out.length > 0 && usedChars + lineCost > maxChars) break;
    out.push({ file: rel, lines, entries: clipped, total_entries: entries.length });
    usedChars += lineCost;
  }
  return out;
}

export function formatScopeOutlineBlock(projectDir, plannedTouches = [], opts = {}) {
  const maxChars = opts.maxChars ?? 1200;
  const items = buildScopeOutlines(projectDir, plannedTouches, { ...opts, maxChars });
  if (!items.length) return '';
  const clean = withoutHidden();
  const lines = ['Scope outlines (jump with Read offset/limit):'];
  let totalLen = lines[0].length;
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const rel = clean(`outline[${i}].file`, item.file);
    const syms = item.entries.map((e, j) => clean(`outline[${i}].entry[${j}]`, e));
    const more = item.total_entries > item.entries.length ? ` (+${item.total_entries - item.entries.length} more)` : '';
    const row = `- ${rel} (${item.lines}L): ${syms.join(', ')}${more}`;
    if (lines.length > 1 && totalLen + row.length + 1 > maxChars) break;
    lines.push(row);
    totalLen += row.length + 1;
  }
  return lines.length > 1 ? lines.join('\n') : '';
}
