// Concolic Probe Extractor (`blankRegions` + C# interpolated literal blanking) and
// Checkout-Free Diff Hunk Ablation Engine (`foundry-stokeswt-*/wt`) for Stokes Differential Contracts.
// Roadmap-independent; zero external dependencies; zero dynamic import().
import {
  constants as fsConstants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { gitExec } from '../host-adapter.mjs';
import {
  blankCodeRegions,
  isMutableSourceFile,
  parseUnifiedDiffHunks,
  revertUnifiedHunk,
} from '../mutator.mjs';
import { createCowSandbox, DEFAULT_IGNORE_DIRS } from './sandbox.mjs';
import { DEFAULT_STOKES_TIMEOUT_MS } from './sigma.mjs';

const WINDOWS = process.platform === 'win32';

export const DEFAULT_MAX_CONCOLIC_CONSTANTS = 256;
export const DEFAULT_MAX_CONCOLIC_FILE_BYTES = 2 * 1024 * 1024;
export const DEFAULT_MAX_ABLATION_HUNKS = 16;
export const STOKES_WORKTREE_PREFIX = 'foundry-stokeswt-';

const POLYGLOT_TOP_CACHE_DIRS = ['node_modules', '.venv', 'venv', '.pixi', 'vendor'];
const WORKSPACE_CONTAINERS = ['packages', 'apps', 'libs', 'services'];

function compareCodepoint(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function realOrResolve(targetPath) {
  const abs = resolve(String(targetPath));
  try {
    return realpathSync.native(abs);
  } catch {
    return abs;
  }
}

function isInsideRoot(rootAbs, targetAbs) {
  const cmpRoot = WINDOWS ? rootAbs.toLowerCase() : rootAbs;
  const cmpTarget = WINDOWS ? targetAbs.toLowerCase() : targetAbs;
  const rel = relative(cmpRoot, cmpTarget);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !rel.startsWith('../') && !isAbsolute(rel));
}

function makeMulberry32(seed) {
  let a = seed >>> 0;
  return function nextRandom() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function seedFromString(str) {
  let h = 2166136261 >>> 0;
  const s = String(str ?? '');
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

// ---------------------------------------------------------------------------
// 1. blankRegions-Backed Concolic Extraction (with C# Interpolated Blanking)
// ---------------------------------------------------------------------------

function unquoteSourceLiteral(raw) {
  if (!raw || raw.length < 2) return null;
  const q = raw[0];
  if ((q !== '"' && q !== "'") || raw[raw.length - 1] !== q) return null;
  if (q === '"') {
    try {
      return JSON.parse(raw);
    } catch {
      return raw.slice(1, -1);
    }
  }
  return raw.slice(1, -1).replace(/\\'/g, "'").replace(/\\\\/g, '\\');
}

function extractRawStringAt(sourceText, quoteIdx) {
  const q = sourceText[quoteIdx];
  if (q !== '"' && q !== "'") return null;
  let j = quoteIdx + 1;
  while (j < sourceText.length) {
    const ch = sourceText[j];
    if (ch === '\\') {
      j += 2;
      continue;
    }
    if (ch === q) {
      return unquoteSourceLiteral(sourceText.slice(quoteIdx, j + 1));
    }
    if (ch === '\n') return null;
    j++;
  }
  return null;
}

export function extractConcolicConstants(sourceText, rel = 'file.js', { maxConstants = DEFAULT_MAX_CONCOLIC_CONSTANTS } = {}) {
  const src = String(sourceText ?? '');
  if (!src) {
    return {
      ok: true,
      file: rel,
      numbers: [],
      boundary_neighbors: [],
      strings: [],
      branch_sites: 0,
    };
  }

  const blanked = blankCodeRegions(src, rel, { stripComments: true, stripStrings: true });
  if (blanked.length !== src.length) {
    return {
      ok: false,
      code: 'BLANK_LENGTH_MISMATCH',
      file: rel,
      message: `blankCodeRegions length mismatch for ${rel}`,
    };
  }

  const cap = Math.max(8, Math.min(2048, Math.trunc(Number(maxConstants) || DEFAULT_MAX_CONCOLIC_CONSTANTS)));
  const numSet = new Set();
  const strSet = new Set();
  let branchSites = 0;

  const addNum = (raw) => {
    if (numSet.size >= cap) return;
    const n = Number(raw);
    if (Number.isFinite(n)) numSet.add(Object.is(n, -0) ? 0 : n);
  };
  const addStr = (val) => {
    if (strSet.size >= cap || typeof val !== 'string' || val.length > 128) return;
    strSet.add(val);
  };

  // 1. Relational / equality comparisons with numeric constants on RHS or LHS
  const numCmpRhs = /(?:===|!==|==|!=|<=|>=|<|>)\s*([+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?)(?![\w.])/g;
  for (const m of blanked.matchAll(numCmpRhs)) {
    branchSites++;
    addNum(m[1]);
  }
  const numCmpLhs = /(?<![\w.])([+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?)\s*(?:===|!==|==|!=|<=|>=|<|>)/g;
  for (const m of blanked.matchAll(numCmpLhs)) {
    branchSites++;
    addNum(m[1]);
  }

  // 2. Switch `case <num>:` and modulo `% <num>`
  for (const m of blanked.matchAll(/\bcase\s+([+-]?\d+(?:\.\d+)?)\s*:/g)) {
    branchSites++;
    addNum(m[1]);
  }
  for (const m of blanked.matchAll(/%\s*([1-9]\d*)(?![\w.])/g)) {
    branchSites++;
    addNum(m[1]);
  }

  // 3. String comparisons in executable code: operator lives in `blanked`, literal recovered from `src` at same index!
  const strCmpRhs = /(?:===|!==|==|!=)\s*(["'])/g;
  for (const m of blanked.matchAll(strCmpRhs)) {
    branchSites++;
    const quoteIdx = m.index + m[0].length - 1;
    const val = extractRawStringAt(src, quoteIdx);
    if (val !== null) addStr(val);
  }
  const strCaseRe = /\bcase\s+(["'])/g;
  for (const m of blanked.matchAll(strCaseRe)) {
    branchSites++;
    const quoteIdx = m.index + m[0].length - 1;
    const val = extractRawStringAt(src, quoteIdx);
    if (val !== null) addStr(val);
  }
  const strMethodRe = /\.(?:startsWith|endsWith|includes|Equals|StartsWith|EndsWith|Contains)\s*\(\s*(["'])/g;
  for (const m of blanked.matchAll(strMethodRe)) {
    branchSites++;
    const quoteIdx = m.index + m[0].length - 1;
    const val = extractRawStringAt(src, quoteIdx);
    if (val !== null) addStr(val);
  }

  const numbers = [...numSet].sort((a, b) => a - b);
  const neighborSet = new Set();
  for (const n of numbers) {
    if (Number.isInteger(n)) {
      neighborSet.add(n - 1);
      neighborSet.add(n);
      neighborSet.add(n + 1);
    } else {
      const eps = Math.max(1e-6, Math.abs(n) * 1e-4);
      neighborSet.add(Number((n - eps).toPrecision(12)));
      neighborSet.add(n);
      neighborSet.add(Number((n + eps).toPrecision(12)));
    }
  }
  const boundaryNeighbors = [...neighborSet].sort((a, b) => a - b);
  const strings = [...strSet].sort(compareCodepoint);

  return {
    ok: true,
    file: rel,
    numbers,
    boundary_neighbors: boundaryNeighbors,
    strings,
    branch_sites: branchSites,
  };
}

export function generateDomainProbes(
  domainSpec,
  concolic = { numbers: [], boundary_neighbors: [], strings: [] },
  { seed = 1337, maxSamples = 12 } = {}
) {
  const cap = Math.max(2, Math.min(256, Math.trunc(Number(maxSamples) || 12)));
  const rng = makeMulberry32(typeof seed === 'number' ? seed : seedFromString(seed));
  const kind = domainSpec?.kind;

  if (kind === 'bool') {
    return [false, true];
  }

  if (kind === 'oneof') {
    const vals = Array.isArray(domainSpec.values) ? [...domainSpec.values] : [];
    const concolicStrs = new Set(concolic?.strings || []);
    const concolicNums = new Set(concolic?.numbers || []);
    const prioritized = vals.filter((v) => concolicStrs.has(v) || concolicNums.has(v));
    const rest = vals.filter((v) => !prioritized.includes(v));
    return [...prioritized, ...rest].slice(0, cap);
  }

  if (kind === 'int') {
    const { min, max } = domainSpec;
    const out = [];
    const seen = new Set();
    const push = (v) => {
      if (out.length >= cap) return;
      const iv = Math.trunc(v);
      if (!Number.isFinite(iv) || iv < min || iv > max || seen.has(iv)) return;
      seen.add(iv);
      out.push(iv);
    };
    push(min);
    push(max);
    if (min + 1 <= max) push(min + 1);
    if (max - 1 >= min) push(max - 1);
    if (min <= 0 && max >= 0) push(0);
    push(Math.floor((min + max) / 2));

    for (const c of concolic?.boundary_neighbors || []) {
      if (Number.isInteger(c)) push(c);
    }
    const span = max - min + 1;
    let attempts = 0;
    while (out.length < cap && out.length < span && attempts < cap * 8) {
      attempts++;
      const pick = min + Math.floor(rng() * span);
      push(pick);
    }
    return out;
  }

  if (kind === 'num') {
    const { min, max } = domainSpec;
    const out = [];
    const seen = new Set();
    const push = (v) => {
      if (out.length >= cap) return;
      if (!Number.isFinite(v) || v < min || v > max) return;
      const norm = Object.is(v, -0) ? 0 : Number(v.toPrecision(12));
      if (seen.has(norm)) return;
      seen.add(norm);
      out.push(norm);
    };
    push(min);
    push(max);
    push((min + max) / 2);
    if (min <= 0 && max >= 0) push(0);
    for (const c of concolic?.boundary_neighbors || []) push(c);
    while (out.length < cap) {
      push(min + rng() * (max - min));
    }
    return out;
  }

  if (kind === 'str') {
    const { minLen, maxLen } = domainSpec;
    const out = [];
    const seen = new Set();
    const push = (s) => {
      if (out.length >= cap || typeof s !== 'string') return;
      if (s.length < minLen || s.length > maxLen || seen.has(s)) return;
      seen.add(s);
      out.push(s);
    };
    for (const s of concolic?.strings || []) push(s);
    const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789_-';
    const makeRand = (len) => {
      let s = '';
      for (let i = 0; i < len; i++) s += alphabet[Math.floor(rng() * alphabet.length)];
      return s;
    };
    push('a'.repeat(minLen));
    push('z'.repeat(Math.min(maxLen, Math.max(minLen, 1))));
    if (maxLen > minLen) push(makeRand(Math.min(maxLen, minLen + 4)));
    let guard = 0;
    while (out.length < cap && guard < cap * 6) {
      guard++;
      const targetLen = minLen + Math.floor(rng() * (Math.min(maxLen, minLen + 32) - minLen + 1));
      push(makeRand(targetLen));
    }
    return out;
  }

  if (kind === 'list') {
    const itemProbes = generateDomainProbes(domainSpec.item, concolic, { seed: seedFromString(`${seed}:item`), maxSamples: Math.max(4, cap) });
    const out = [];
    const { minLen, maxLen } = domainSpec;
    const lengths = [...new Set([minLen, Math.min(maxLen, minLen + 1), Math.min(maxLen, Math.floor((minLen + maxLen) / 2)), Math.min(maxLen, minLen + 4)])];
    for (const len of lengths) {
      if (out.length >= cap) break;
      const arr = [];
      for (let i = 0; i < len; i++) arr.push(itemProbes[i % itemProbes.length]);
      out.push(arr);
    }
    while (out.length < Math.min(cap, 6)) {
      const len = minLen + Math.floor(rng() * (Math.min(maxLen, minLen + 6) - minLen + 1));
      const arr = [];
      for (let i = 0; i < len; i++) arr.push(itemProbes[Math.floor(rng() * itemProbes.length)]);
      out.push(arr);
    }
    return out;
  }

  if (kind === 'delta') {
    const baseProbes = generateDomainProbes(domainSpec.base, concolic, { seed, maxSamples: cap });
    return baseProbes.map((base) => ({
      base,
      perturbed: typeof base === 'number' ? Number((base + domainSpec.step).toPrecision(12)) : base,
      step: domainSpec.step,
    }));
  }

  return [];
}

export function extractRepoConcolicProbes(
  repoRoot,
  sourceFiles = [],
  domainMap = {},
  { seed = 1337, maxSamples = 12, maxFileBytes = DEFAULT_MAX_CONCOLIC_FILE_BYTES, maxConstants = DEFAULT_MAX_CONCOLIC_CONSTANTS } = {}
) {
  if (!repoRoot) {
    return { ok: false, code: 'REPO_ROOT_REQUIRED', message: 'extractRepoConcolicProbes requires repoRoot' };
  }
  const rootReal = realOrResolve(repoRoot);
  const numSet = new Set();
  const neighborSet = new Set();
  const strSet = new Set();
  const perFile = [];
  let totalBranchSites = 0;

  const cleanFiles = [
    ...new Set(
      (sourceFiles || [])
        .map((f) => String(f || '').trim().replace(/\\/g, '/').replace(/^\.\//, ''))
        .filter(Boolean)
    ),
  ].sort(compareCodepoint);

  for (const rel of cleanFiles) {
    if (isAbsolute(rel) || /^[A-Za-z]:/.test(rel) || rel.split('/').some((seg) => seg === '..')) {
      return { ok: false, code: 'PATH_ESCAPE', message: `Concolic source path escapes repoRoot: ${rel}` };
    }
    const abs = resolve(rootReal, rel);
    if (!isInsideRoot(rootReal, abs)) {
      return { ok: false, code: 'PATH_ESCAPE', message: `Concolic source path escapes repoRoot: ${rel}` };
    }
    if (!existsSync(abs)) {
      return { ok: false, code: 'SOURCE_NOT_FOUND', message: `Concolic source file not found: ${rel}` };
    }
    const realFile = realOrResolve(abs);
    if (!isInsideRoot(rootReal, realFile)) {
      return { ok: false, code: 'PATH_ESCAPE', message: `Concolic source symlink escapes repoRoot: ${rel}` };
    }
    const st = statSync(realFile);
    if (!st.isFile()) continue;
    if (st.size > maxFileBytes) continue;

    const text = readFileSync(realFile, 'utf8');
    const ext = extractConcolicConstants(text, rel, { maxConstants });
    if (!ext.ok) return ext;
    totalBranchSites += ext.branch_sites;
    for (const n of ext.numbers) numSet.add(n);
    for (const nb of ext.boundary_neighbors) neighborSet.add(nb);
    for (const s of ext.strings) strSet.add(s);
    perFile.push({
      file: rel,
      branch_sites: ext.branch_sites,
      numbers_count: ext.numbers.length,
      strings_count: ext.strings.length,
    });
  }

  const aggregated = {
    numbers: [...numSet].sort((a, b) => a - b),
    boundary_neighbors: [...neighborSet].sort((a, b) => a - b),
    strings: [...strSet].sort(compareCodepoint),
    branch_sites: totalBranchSites,
  };

  const domainProbes = {};
  const domainKeys = Object.keys(domainMap || {}).sort(compareCodepoint);
  for (let i = 0; i < domainKeys.length; i++) {
    const key = domainKeys[i];
    domainProbes[key] = generateDomainProbes(domainMap[key], aggregated, {
      seed: seedFromString(`${seed}:${key}`),
      maxSamples,
    });
  }

  // Build aligned probe assignment vectors across all domain variables
  const vectors = [];
  if (domainKeys.length > 0) {
    const vectorCount = Math.min(
      maxSamples,
      Math.max(...domainKeys.map((k) => domainProbes[k].length))
    );
    for (let i = 0; i < vectorCount; i++) {
      const vec = {};
      for (const k of domainKeys) {
        const list = domainProbes[k];
        if (list.length > 0) vec[k] = list[i % list.length];
      }
      vectors.push(vec);
    }
  }

  return {
    ok: true,
    concolic: aggregated,
    files: perFile,
    domain_probes: domainProbes,
    vectors,
  };
}

// ---------------------------------------------------------------------------
// 2. Checkout-Free Diff Hunk Ablation in `foundry-stokeswt-*/wt`
// ---------------------------------------------------------------------------

function copyFileCow(src, dst) {
  mkdirSync(dirname(dst), { recursive: true });
  try {
    copyFileSync(src, dst, fsConstants.COPYFILE_FICLONE);
  } catch {
    copyFileSync(src, dst);
  }
}

function unlinkJunctionSafe(linkPath) {
  try {
    if (!lstatSync(linkPath).isSymbolicLink()) return;
  } catch {
    return;
  }
  try {
    unlinkSync(linkPath);
  } catch {
    try {
      rmdirSync(linkPath);
    } catch {
      /* ignore */
    }
  }
}

function walkRepoFiles(baseDir, relDir = '', out = []) {
  let entries = [];
  try {
    entries = readdirSync(join(baseDir, relDir), { withFileTypes: true });
  } catch {
    return out;
  }
  for (const ent of entries) {
    const rel = relDir ? `${relDir}/${ent.name}` : ent.name;
    if (ent.isDirectory()) {
      if (DEFAULT_IGNORE_DIRS.has(ent.name)) continue;
      walkRepoFiles(baseDir, rel, out);
    } else if (ent.isFile()) {
      if (!relDir && ent.name === 'ROADMAP.jsonl') continue;
      if (/^ROADMAP\.jsonl\.backup-/.test(rel)) continue;
      out.push(rel);
    }
  }
  return out;
}

function tryLinkCacheJunction(srcDir, dstDir, linkedJunctions, junctionRealpaths) {
  if (!existsSync(srcDir) || existsSync(dstDir)) return;
  try {
    if (!statSync(srcDir).isDirectory()) return;
    const realSrc = realOrResolve(srcDir);
    mkdirSync(dirname(dstDir), { recursive: true });
    symlinkSync(realSrc, dstDir, WINDOWS ? 'junction' : 'dir');
    linkedJunctions.push(dstDir);
    junctionRealpaths.push(realSrc);
  } catch {
    /* optional cache junction */
  }
}

/**
 * Prepares a checkout-free isolated workspace at `<tmpdir>/foundry-stokeswt-<rand>/wt`.
 * Never invokes `git checkout` or mutates the host repository. Links polyglot dependency
 * caches as junctions and returns their resolved `junctionRealpaths` so Node `--permission`
 * sandboxes can grant `--allow-fs-read=<realpath>`.
 */
export function prepareCleanAblationWorkspace(
  repoRoot,
  { prefix = STOKES_WORKTREE_PREFIX, linkCaches = true } = {}
) {
  const repoReal = realOrResolve(repoRoot);
  if (!existsSync(repoReal) || !statSync(repoReal).isDirectory()) {
    const err = new Error(`Ablation repoRoot does not exist or is not a directory: ${repoRoot}`);
    err.code = 'REPO_ROOT_MISSING';
    throw err;
  }

  const tmpParent = realOrResolve(mkdtempSync(join(tmpdir(), prefix)));
  const wtDir = join(tmpParent, 'wt');
  const linkedJunctions = [];
  const junctionRealpaths = [];
  let disposed = false;

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    for (const lp of linkedJunctions.slice().reverse()) unlinkJunctionSafe(lp);
    linkedJunctions.length = 0;
    try {
      rmSync(tmpParent, { recursive: true, force: true, maxRetries: 10, retryDelay: 120 });
    } catch {
      /* best-effort cleanup */
    }
  };

  try {
    mkdirSync(wtDir, { recursive: true });
    for (const rel of walkRepoFiles(repoReal)) {
      copyFileCow(join(repoReal, rel), join(wtDir, rel));
    }

    if (linkCaches) {
      for (const name of POLYGLOT_TOP_CACHE_DIRS) {
        tryLinkCacheJunction(join(repoReal, name), join(wtDir, name), linkedJunctions, junctionRealpaths);
      }
      if (existsSync(join(repoReal, 'Cargo.toml'))) {
        tryLinkCacheJunction(join(repoReal, 'target'), join(wtDir, 'target'), linkedJunctions, junctionRealpaths);
      }
      if (['build.gradle', 'build.gradle.kts', 'settings.gradle', 'settings.gradle.kts'].some((f) => existsSync(join(repoReal, f)))) {
        tryLinkCacheJunction(join(repoReal, '.gradle'), join(wtDir, '.gradle'), linkedJunctions, junctionRealpaths);
      }
      if (existsSync(join(repoReal, 'nuget.config')) || existsSync(join(repoReal, 'NuGet.Config'))) {
        tryLinkCacheJunction(join(repoReal, 'packages'), join(wtDir, 'packages'), linkedJunctions, junctionRealpaths);
      }
      for (const container of WORKSPACE_CONTAINERS) {
        const srcContainer = join(repoReal, container);
        const wtContainer = join(wtDir, container);
        if (!existsSync(srcContainer) || !existsSync(wtContainer)) continue;
        let subEntries = [];
        try {
          subEntries = readdirSync(wtContainer, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const sub of subEntries) {
          if (!sub.isDirectory()) continue;
          for (const dep of ['node_modules', '.venv', 'venv', 'vendor']) {
            tryLinkCacheJunction(
              join(srcContainer, sub.name, dep),
              join(wtContainer, sub.name, dep),
              linkedJunctions,
              junctionRealpaths
            );
          }
        }
      }
    }

    return {
      tmpParent,
      wtDir,
      junctionRealpaths: [...new Set(junctionRealpaths)],
      dispose,
    };
  } catch (err) {
    dispose();
    throw err;
  }
}

function sampleHunksDeterministically(byFile, maxHunks) {
  const cap = Math.max(1, Math.min(128, Math.trunc(Number(maxHunks) || DEFAULT_MAX_ABLATION_HUNKS)));
  const files = [...byFile.keys()].filter((f) => (byFile.get(f)?.length ?? 0) > 0).sort(compareCodepoint);
  if (!files.length) return [];
  const total = files.reduce((acc, f) => acc + byFile.get(f).length, 0);
  if (total <= cap) return files.flatMap((f) => byFile.get(f));

  const quotas = new Map(files.map((f) => [f, 0]));
  let remaining = cap;
  while (remaining > 0) {
    let progressed = false;
    for (const f of files) {
      if (remaining <= 0) break;
      const cur = quotas.get(f);
      if (cur < byFile.get(f).length) {
        quotas.set(f, cur + 1);
        remaining--;
        progressed = true;
      }
    }
    if (!progressed) break;
  }
  const sampled = [];
  for (const f of files) {
    const list = byFile.get(f);
    const q = quotas.get(f);
    const picked = new Set();
    for (let k = 0; k < q; k++) {
      let idx = Math.floor((k * list.length) / q);
      while (picked.has(idx) && idx + 1 < list.length) idx++;
      picked.add(idx);
    }
    for (const idx of [...picked].sort((a, b) => a - b)) sampled.push(list[idx]);
  }
  return sampled;
}

export function collectDiffHunks(
  repoRoot,
  { baseRef = 'HEAD', changedFiles = null, maxHunks = DEFAULT_MAX_ABLATION_HUNKS } = {}
) {
  const absRoot = resolve(repoRoot);
  let candidates = changedFiles;
  if (!Array.isArray(candidates)) {
    const diffWork = gitExec(['diff', '--no-ext-diff', '--name-only', '--no-renames', '--relative', '-z', baseRef, '--', '.'], absRoot) ?? '';
    const diffIdx = gitExec(['diff', '--no-ext-diff', '--cached', '--name-only', '--no-renames', '--relative', '-z', baseRef, '--', '.'], absRoot) ?? '';
    const untracked = gitExec(['ls-files', '--others', '--exclude-standard', '-z', '--', '.'], absRoot) ?? '';
    candidates = [...new Set([...diffWork.split('\0'), ...diffIdx.split('\0'), ...untracked.split('\0')].filter(Boolean))];
  }

  const eligible = [
    ...new Set(candidates.map((f) => String(f || '').trim().replace(/\\/g, '/').replace(/^\.\//, '')).filter(Boolean)),
  ]
    .filter((rel) => isMutableSourceFile(absRoot, rel) && existsSync(join(absRoot, rel)))
    .sort(compareCodepoint);

  const byFile = new Map();
  let totalHunks = 0;

  for (const rel of eligible) {
    const absPath = join(absRoot, rel);
    let currentText;
    try {
      currentText = readFileSync(absPath, 'utf8');
    } catch {
      continue;
    }

    const existedAtBase = gitExec(['cat-file', '-e', `${baseRef}:./${rel}`], absRoot) !== null;
    if (!existedAtBase) {
      byFile.set(rel, [
        {
          id: `${rel}:new-file`,
          file: rel,
          kind: 'new-file',
          newStart: 1,
          newCount: currentText.split('\n').length,
          ablatedText: null, // delete file on ablation
        },
      ]);
      totalHunks++;
      continue;
    }

    const diffRaw = gitExec(['diff', '--no-ext-diff', '-U0', '--no-color', baseRef, '--', rel], absRoot);
    if (!diffRaw) continue;
    const hunks = parseUnifiedDiffHunks(diffRaw);
    const valid = [];
    for (const h of hunks) {
      const rev = revertUnifiedHunk(currentText, h);
      if (!rev.ok || rev.text === currentText) continue;
      valid.push({
        id: `${rel}:hunk-${h.index}@+${h.newStart},${h.newCount}`,
        file: rel,
        kind: 'hunk',
        index: h.index,
        oldStart: h.oldStart,
        oldCount: h.oldCount,
        newStart: h.newStart,
        newCount: h.newCount,
        header: h.header,
        ablatedText: rev.text,
      });
    }
    if (valid.length > 0) {
      byFile.set(rel, valid);
      totalHunks += valid.length;
    }
  }

  return {
    total_hunks: totalHunks,
    hunks: sampleHunksDeterministically(byFile, maxHunks),
  };
}

export async function runDiffHunkAblation(
  repoRoot,
  {
    baseRef = 'HEAD',
    changedFiles = null,
    hunks: explicitHunks = null,
    evaluate,
    maxHunks = DEFAULT_MAX_ABLATION_HUNKS,
    minSensitivity = null,
    timeoutMs = DEFAULT_STOKES_TIMEOUT_MS,
    linkCaches = true,
  } = {}
) {
  const started = Date.now();
  if (typeof evaluate !== 'function') {
    return {
      ok: false,
      result: 'unavailable',
      code: 'ABLATION_EVALUATOR_MISSING',
      reason: 'evaluator-missing',
      inconclusive: true,
      control_passed: false,
      total_hunks: 0,
      evaluated: 0,
      sensitive: 0,
      insensitive: 0,
      timed_out: 0,
      score: null,
      insensitive_hunks: [],
      duration_ms: Date.now() - started,
    };
  }

  const collected = Array.isArray(explicitHunks)
    ? { total_hunks: explicitHunks.length, hunks: explicitHunks }
    : collectDiffHunks(repoRoot, { baseRef, changedFiles, maxHunks });

  if (collected.hunks.length === 0) {
    return {
      ok: true,
      result: 'no-hunks',
      inconclusive: false,
      control_passed: null,
      total_hunks: 0,
      evaluated: 0,
      sensitive: 0,
      insensitive: 0,
      timed_out: 0,
      score: null,
      insensitive_hunks: [],
      duration_ms: Date.now() - started,
    };
  }

  let ws;
  try {
    ws = prepareCleanAblationWorkspace(repoRoot, { prefix: STOKES_WORKTREE_PREFIX, linkCaches });
  } catch (err) {
    return {
      ok: false,
      result: 'unavailable',
      code: err?.code || 'ABLATION_WORKSPACE_FAILED',
      reason: 'workspace-unavailable',
      error: err?.message || String(err),
      inconclusive: true,
      control_passed: false,
      total_hunks: collected.total_hunks,
      evaluated: 0,
      sensitive: 0,
      insensitive: 0,
      timed_out: 0,
      score: null,
      insensitive_hunks: [],
      duration_ms: Date.now() - started,
    };
  }

  try {
    const sandboxOpts = {
      repoRoot: ws.wtDir,
      linkCaches,
      extraReadRoots: ws.junctionRealpaths,
    };

    // Mandatory unablated control baseline inside `foundry-stokeswt-*/wt`:
    // If the unablated tree cannot pass in the isolated workspace, fail closed as `unavailable`
    // rather than falsely classifying broken-environment failures as causal sensitivity!
    let controlRes;
    try {
      controlRes = await evaluate({
        wtDir: ws.wtDir,
        junctionRealpaths: ws.junctionRealpaths,
        mode: 'control',
        hunk: null,
        timeoutMs,
        sandboxOpts,
      });
    } catch (err) {
      controlRes = { ok: false, error: err?.message || String(err) };
    }

    if (!controlRes?.ok) {
      return {
        ok: false,
        result: 'unavailable',
        code: 'ABLATION_CONTROL_FAILED',
        reason: controlRes?.timed_out ? 'control-timed-out' : 'control-failed',
        error: controlRes?.error || 'Unablated control baseline failed inside foundry-stokeswt-*/wt',
        inconclusive: true,
        control_passed: false,
        worktree_prefix: STOKES_WORKTREE_PREFIX,
        junction_realpaths: ws.junctionRealpaths,
        total_hunks: collected.total_hunks,
        evaluated: 0,
        sensitive: 0,
        insensitive: 0,
        timed_out: 0,
        score: null,
        insensitive_hunks: [],
        duration_ms: Date.now() - started,
      };
    }

    let sensitive = 0;
    let insensitive = 0;
    let timedOut = 0;
    const insensitiveHunks = [];
    const hunkResults = [];

    for (const hunk of collected.hunks) {
      const targetPath = join(ws.wtDir, hunk.file);
      const existed = existsSync(targetPath);
      const originalBytes = existed ? readFileSync(targetPath) : null;

      try {
        if (hunk.ablatedText === null) {
          rmSync(targetPath, { force: true });
        } else {
          mkdirSync(dirname(targetPath), { recursive: true });
          writeFileSync(targetPath, hunk.ablatedText, 'utf8');
        }

        let res;
        try {
          res = await evaluate({
            wtDir: ws.wtDir,
            junctionRealpaths: ws.junctionRealpaths,
            mode: 'ablation',
            hunk,
            timeoutMs,
            sandboxOpts,
          });
        } catch (err) {
          res = { ok: false, error: err?.message || String(err) };
        }

        if (res?.timed_out) {
          timedOut++;
          hunkResults.push({ id: hunk.id, file: hunk.file, kind: hunk.kind, outcome: 'timed-out' });
        } else if (!res?.ok) {
          sensitive++;
          hunkResults.push({ id: hunk.id, file: hunk.file, kind: hunk.kind, outcome: 'sensitive' });
        } else {
          insensitive++;
          insensitiveHunks.push({ id: hunk.id, file: hunk.file, kind: hunk.kind, newStart: hunk.newStart, newCount: hunk.newCount });
          hunkResults.push({ id: hunk.id, file: hunk.file, kind: hunk.kind, outcome: 'insensitive' });
        }
      } finally {
        if (existed && originalBytes !== null) {
          mkdirSync(dirname(targetPath), { recursive: true });
          writeFileSync(targetPath, originalBytes);
        } else {
          rmSync(targetPath, { force: true });
        }
      }
    }

    const evaluated = collected.hunks.length;
    const decided = sensitive + insensitive;
    const allTimedOut = decided === 0 && timedOut > 0;
    const score = decided > 0 ? Number((sensitive / decided).toFixed(3)) : null;
    const threshold =
      minSensitivity !== null && minSensitivity !== undefined && Number.isFinite(Number(minSensitivity))
        ? Number(minSensitivity)
        : null;
    const hollow = allTimedOut ? false : threshold !== null ? score < threshold : sensitive === 0;
    const result = allTimedOut ? 'timed-out' : hollow ? 'insensitive' : 'proven';

    return {
      ok: result === 'proven',
      ...(hollow ? { code: 'HOLLOW_STOKES_CONTRACT', error: `Diff hunk ablation sensitivity ${score} (${sensitive}/${decided} sensitive hunks)` } : {}),
      ...(allTimedOut ? { code: 'ABLATION_TIMED_OUT', error: `All ${timedOut} diff hunk ablations timed out` } : {}),
      result,
      inconclusive: allTimedOut,
      hollow,
      control_passed: true,
      worktree_prefix: STOKES_WORKTREE_PREFIX,
      junction_realpaths: ws.junctionRealpaths,
      total_hunks: collected.total_hunks,
      evaluated,
      sensitive,
      insensitive,
      timed_out: timedOut,
      score,
      insensitive_hunks: insensitiveHunks,
      hunks: hunkResults,
      duration_ms: Date.now() - started,
    };
  } finally {
    ws.dispose();
  }
}

/**
 * Builds Node `--permission` CLI flags for executing inside `foundry-stokeswt-<rand>/wt`
 * with read access to both `wtDir` and all linked dependency `junctionRealpaths`.
 */
export function buildNodePermissionArgs(wtDir, junctionRealpaths = [], { extraReadRoots = [], allowChildProcess = false } = {}) {
  const absWt = realOrResolve(wtDir);
  const readRoots = [
    ...new Set([
      absWt,
      ...junctionRealpaths.filter(Boolean).map((p) => realOrResolve(p)),
      ...extraReadRoots.filter(Boolean).map((p) => realOrResolve(p)),
    ]),
  ];
  const args = ['--no-warnings', '--permission'];
  for (const r of readRoots) args.push(`--allow-fs-read=${r}`);
  args.push(`--allow-fs-write=${absWt}`);
  if (allowChildProcess) args.push('--allow-child-process');
  return args;
}

/**
 * Convenience helper to run a command inside `foundry-stokeswt-<rand>/wt` with Node `--permission`
 * granting read access to both the ablation workspace and its linked `junctionRealpaths`.
 */
export async function execInAblationSandbox(wtDir, junctionRealpaths, cmd, opts = {}) {
  const sbx = createCowSandbox({
    repoRoot: wtDir,
    linkCaches: opts.linkCaches !== false,
    extraReadRoots: [...(junctionRealpaths || []), ...(opts.extraReadRoots || [])],
    allowNet: Boolean(opts.allowNet),
    allowLoopback: Boolean(opts.allowLoopback),
    useNodePermission: opts.useNodePermission !== false,
    useRuntimeHook: opts.useRuntimeHook !== false,
  });
  try {
    return await sbx.exec(cmd, opts);
  } finally {
    sbx.dispose();
  }
}
