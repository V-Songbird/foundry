// Pure Proof, Verification, Worktree & Diff-Mutation Engine (`lib/proof.mjs`).
// Zero dependency on ROADMAP.jsonl or lib/ledger.mjs so ticketless `foundry commit`
// and `foundry verify --commit` work in any Git repository.
// Zero runtime dependencies; zero dynamic `import()`.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import path, { basename, dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkGitIntegrity, isTestFile, OLDER_ARCHIVE_RE } from './code-checks.mjs';
import { isFailureDetailLine, isFailureHeaderLine, isKeepLine } from './compressor.mjs';
import {
  canonicalPath,
  gitExec,
  pluginDataDir,
  POLYGLOT_TOP_CACHE_DIRS,
  repoHash,
  resolveLedgerRoot,
  safeWriteFileSync,
  unlinkOneJunction,
  unlinkTempJunctions,
  unlinkWorktreeJunctions,
  WORKSPACE_CONTAINERS,
  WORKSPACE_DEP_DIRS,
  withSignalCleanup,
  writeWorktreeOwner,
} from './host-adapter.mjs';
import { collectDiffMutants, evaluateDiffMutations, formatMutationClaim } from './mutator.mjs';

export { collectDiffMutants, formatMutationClaim };

export const MIN_VERIFY_TIMEOUT_MS = 1_000;
export const MAX_VERIFY_TIMEOUT_MS = 86_400_000;
export const DEFAULT_VERIFY_TIMEOUT_MS = 300_000;
const VERIFY_OUTPUT_TAIL_CHARS = 2_000;
// eslint-disable-next-line no-control-regex -- strip ANSI CSI/OSC sequences from bounded verify output
export const VERIFY_ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*(?:\x07|\x1b\\)/g;

export const normCmd = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();

const PURE_DIR_CHANGE_RE = /^(?:cd|pushd|Set-Location|sl)(?:\s+\/[dD])?\s+(?:(?![;&|\r\n]).)+$/i;

export function splitCommandSteps(verifyOrAccept) {
  if (Array.isArray(verifyOrAccept)) {
    return verifyOrAccept.map((s) => String(s || '').trim()).filter(Boolean);
  }
  const raw = typeof verifyOrAccept === 'string' ? verifyOrAccept.trim() : '';
  if (!raw) return [];
  const rawParts = [];
  let start = 0;
  let quote = null;
  let parenDepth = 0;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (quote) {
      if (c === '\\' && quote !== "'") i++;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      quote = c;
      continue;
    }
    if (c === '(') {
      parenDepth++;
      continue;
    }
    if (c === ')' && parenDepth > 0) {
      parenDepth--;
      continue;
    }
    if (parenDepth === 0 && c === '&' && raw[i + 1] === '&') {
      const part = raw.slice(start, i).trim();
      if (part) rawParts.push(part);
      start = i + 2;
      i++;
    }
  }
  const tail = raw.slice(start).trim();
  if (tail) rawParts.push(tail);

  const steps = [];
  let dirPrefix = '';
  let dirConsumed = true;
  for (const part of rawParts) {
    if (PURE_DIR_CHANGE_RE.test(part)) {
      dirPrefix = dirPrefix ? `${dirPrefix} && ${part}` : part;
      dirConsumed = false;
      continue;
    }
    steps.push(dirPrefix ? `${dirPrefix} && ${part}` : part);
    dirConsumed = true;
  }
  if (dirPrefix && !dirConsumed) {
    steps.push(dirPrefix);
  }
  return steps;
}

export function isSharedLedgerPath(relPath) {
  const norm = String(relPath || '').replace(/\\/g, '/');
  return (
    norm === 'ROADMAP.jsonl' ||
    norm === '.foundry' ||
    norm.startsWith('.foundry/') ||
    /^ROADMAP\.jsonl\.backup-/.test(norm) ||
    OLDER_ARCHIVE_RE.test(norm)
  );
}

const DOC_ASSET_EXTS = new Set([
  '.md', '.mdx', '.txt', '.rst', '.adoc',
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.ico', '.bmp', '.pdf',
  '.woff', '.woff2', '.ttf', '.otf', '.eot',
  '.mp3', '.wav', '.ogg', '.mp4', '.webm',
]);
const DOC_BASENAMES = new Set(['LICENSE', 'NOTICE', 'CHANGELOG', 'README', 'AUTHORS']);

export function isPureDocsOrAssetsDiff(root, changedFiles) {
  const list = (changedFiles || []).map((f) => String(f || '').replace(/\\/g, '/').replace(/^\.\//, '')).filter(Boolean);
  if (!list.length) return false;
  return list.every((rel) => {
    if (rel.startsWith('.github/') || isTestPath(root, rel)) return false;
    const ext = extname(rel).toLowerCase();
    if (ext) return DOC_ASSET_EXTS.has(ext);
    return DOC_BASENAMES.has(basename(rel).toUpperCase());
  });
}

export function resolveVerifyTimeoutMs(flagVal, envVal = process.env.FOUNDRY_VERIFY_TIMEOUT_MS) {
  if (flagVal !== undefined) {
    if (flagVal === true || String(flagVal).trim() === '') {
      const err = new Error('--timeout-ms requires a numeric duration in milliseconds (1000..86400000)');
      err.code = 'USAGE_ERROR';
      throw err;
    }
    const parsed = Number(flagVal);
    if (!Number.isFinite(parsed) || parsed < MIN_VERIFY_TIMEOUT_MS || parsed > MAX_VERIFY_TIMEOUT_MS) {
      const err = new Error(
        `--timeout-ms must be between ${MIN_VERIFY_TIMEOUT_MS} and ${MAX_VERIFY_TIMEOUT_MS} ms, got ${JSON.stringify(flagVal)}`
      );
      err.code = 'USAGE_ERROR';
      throw err;
    }
    return Math.trunc(parsed);
  }
  if (envVal !== undefined && String(envVal).trim() !== '') {
    const parsed = Number(envVal);
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.min(MAX_VERIFY_TIMEOUT_MS, Math.max(MIN_VERIFY_TIMEOUT_MS, Math.trunc(parsed)));
    }
  }
  return DEFAULT_VERIFY_TIMEOUT_MS;
}

export function boundVerifyOutput(raw, maxChars = VERIFY_OUTPUT_TAIL_CHARS) {
  const cleaned = String(raw ?? '')
    .replace(VERIFY_ANSI_RE, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .trimEnd();
  if (cleaned.length <= maxChars) return cleaned;
  let sliceStart = cleaned.length - maxChars;
  const nextNl = cleaned.indexOf('\n', sliceStart);
  if (nextNl !== -1 && nextNl - sliceStart <= 120) {
    sliceStart = nextNl + 1;
  }
  const headText = cleaned.slice(0, sliceStart);
  const headLines = headText.split('\n');
  const firstFailIdx = headLines.findIndex((line) => isKeepLine(line) || isFailureHeaderLine(line));
  if (firstFailIdx !== -1 && maxChars >= 800) {
    const snippetLines = [];
    let snippetLen = 0;
    const maxSnippet = Math.min(700, Math.floor(maxChars * 0.4));
    for (let i = firstFailIdx; i < Math.min(headLines.length, firstFailIdx + 7); i++) {
      const line = headLines[i];
      if (i > firstFailIdx && !isKeepLine(line) && !isFailureHeaderLine(line) && !isFailureDetailLine(line) && !/^\s+/.test(line)) {
        break;
      }
      if (snippetLen + line.length + 1 > maxSnippet) break;
      snippetLines.push(line);
      snippetLen += line.length + 1;
    }
    if (snippetLines.length) {
      const snippet = snippetLines.join('\n');
      const tailBudget = Math.max(200, maxChars - snippet.length - 40);
      let adjStart = cleaned.length - tailBudget;
      const adjNl = cleaned.indexOf('\n', adjStart);
      if (adjNl !== -1 && adjNl - adjStart <= 120) adjStart = adjNl + 1;
      const tail = cleaned.slice(adjStart);
      return `${snippet}\n...[truncated ${Math.max(0, adjStart - snippet.length)} chars]\n${tail}`;
    }
  }
  const tail = cleaned.slice(sliceStart);
  return `...[truncated ${sliceStart} chars]\n${tail}`;
}

const VERIFY_RUNNER = fileURLToPath(new URL('./verify-runner.mjs', import.meta.url));
const PROOF_RUNNER = fileURLToPath(new URL('./proof-runner.mjs', import.meta.url));

function stripStokesHmacEnv(baseEnv = process.env) {
  const out = {};
  for (const [key, val] of Object.entries(baseEnv || {})) {
    if (key.toUpperCase() === 'STOKES_SIGMA_HMAC_KEY') continue;
    out[key] = val;
  }
  return out;
}

// Same shape as spawnSync's result. A runner that dies or prints no result is a failure, never a pass.
function spawnViaVerifyRunner(command, cwd, timeoutMs, env) {
  const cleanEnv = stripStokesHmacEnv(env ?? process.env);
  const res = spawnSync(process.execPath, [VERIFY_RUNNER], {
    env: cleanEnv,
    input: JSON.stringify({ command, cwd, timeoutMs, augmentEnv: env === undefined }),
    encoding: 'utf8',
    timeout: timeoutMs + 10_000,
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
  });
  try {
    const run = JSON.parse(res.stdout);
    const error = run.timed_out ? { code: 'ETIMEDOUT' } : run.error ? new Error(run.error) : undefined;
    return { status: run.status, stdout: run.stdout, stderr: run.stderr, error };
  } catch {
    const error = res.error?.code === 'ETIMEDOUT' ? res.error : new Error(`verify runner failed: ${res.error?.message || res.stderr || `exit ${res.status}`}`);
    return { status: null, stdout: '', stderr: '', error };
  }
}

// Runs a shell command with a deadline, in spawnSync's result shape (error.code ETIMEDOUT on timeout).
// Kills the whole process tree at the deadline on both Windows (taskkill /T) and POSIX (process group).
export function spawnShellBounded(command, cwd, timeoutMs, env) {
  return spawnViaVerifyRunner(command, cwd, timeoutMs, env);
}

export function buildVerifyEnv(cwd, baseEnv = process.env) {
  const { NODE_TEST_CONTEXT: _nested, ...rawEnv } = baseEnv;
  const env = stripStokesHmacEnv(rawEnv);
  if (!cwd) return env;
  const absCwd = resolve(cwd);
  const binDirs = [];
  const win = process.platform === 'win32';
  let detectedVenv = null;
  for (const venvName of ['.venv', 'venv', '.pixi/envs/default']) {
    const cand = join(absCwd, venvName, win ? 'Scripts' : 'bin');
    if (existsSync(cand)) {
      binDirs.push(cand);
      if (!detectedVenv && (venvName === '.venv' || venvName === 'venv')) {
        detectedVenv = join(absCwd, venvName);
      }
    }
  }
  const nmBin = join(absCwd, 'node_modules', '.bin');
  if (existsSync(nmBin)) binDirs.push(nmBin);
  if (binDirs.length > 0) {
    const pathKeys = Object.keys(env).filter((k) => k.toLowerCase() === 'path');
    const pathKey = pathKeys[0] || 'PATH';
    const sep = win ? ';' : ':';
    const existingRaw = pathKeys.map((k) => env[k]).filter(Boolean).join(sep);
    for (const k of pathKeys.slice(1)) delete env[k];
    const seen = new Set(binDirs.map((d) => (win ? d.toLowerCase() : d)));
    const tail = existingRaw
      .split(sep)
      .filter((p) => p && !seen.has(win ? p.toLowerCase() : p));
    env[pathKey] = [...binDirs, ...tail].join(sep);
  }
  if (detectedVenv) env.VIRTUAL_ENV = detectedVenv;
  return env;
}

export function runBoundedVerifyCommand(command, cwd, timeoutMs = DEFAULT_VERIFY_TIMEOUT_MS) {
  // An inherited NODE_TEST_CONTEXT makes `node --test` exit 0 on failing tests.
  const env = buildVerifyEnv(cwd);
  const started = Date.now();
  const res = spawnShellBounded(command, cwd, timeoutMs, env);
  const durationMs = Date.now() - started;
  const timedOut = res.error?.code === 'ETIMEDOUT';
  const exitCode = typeof res.status === 'number' ? res.status : timedOut ? 124 : 1;
  const ok = !res.error && res.status === 0;
  const errFallback = !res.stderr && res.error && !timedOut ? res.error.message : '';
  return {
    ok,
    exit_code: exitCode,
    timed_out: timedOut,
    timeout_ms: timeoutMs,
    duration_ms: durationMs,
    stdout: boundVerifyOutput(res.stdout),
    stderr: boundVerifyOutput(res.stderr || errFallback),
  };
}

// Runs commands in order: true when all pass, false at the first failure, null at the first timeout.
export function runVerifyJob(commands, cwd, timeoutMs) {
  for (const cmd of commands) {
    const run = runBoundedVerifyCommand(cmd, cwd, timeoutMs);
    if (!run.ok) return run.timed_out ? null : false;
  }
  return true;
}

/**
 * Working-tree + committed changes digest anchored at `baseHead`.
 * Intermediate `git commit` calls change `head` and remain visible in `diff baseHead`,
 * preventing scope or verification bypasses.
 */
export function treeState(root, baseHead = null) {
  const headRaw = gitExec(['rev-parse', 'HEAD'], root);
  if (headRaw === null) {
    return { available: false, base_head: baseHead, head: null, digest: null, changedFiles: [] };
  }
  const head = headRaw.trim();
  const base = baseHead && gitExec(['cat-file', '-e', `${baseHead}^{commit}`], root) !== null ? baseHead : head;
  const changedRaw = gitExec(['diff', '--no-ext-diff', '--name-only', '--no-renames', '--relative', '-z', base, '--', '.'], root) ?? '';
  const cachedRaw = gitExec(['diff', '--no-ext-diff', '--cached', '--name-only', '--no-renames', '--relative', '-z', base, '--', '.'], root) ?? '';
  const freshRaw = gitExec(['ls-files', '--others', '--exclude-standard', '-z', '--', '.'], root) ?? '';
  const hiddenFiles = checkGitIntegrity(root).hiddenFiles;

  const changedFiles = [
    ...new Set([...changedRaw.split('\0'), ...cachedRaw.split('\0'), ...freshRaw.split('\0'), ...hiddenFiles].filter(Boolean)),
  ]
    .filter((rel) => !isSharedLedgerPath(rel))
    .sort();

  const indexModes = new Map();
  if (changedFiles.length > 0) {
    const CHUNK = 200;
    for (let offset = 0; offset < changedFiles.length; offset += CHUNK) {
      const batch = changedFiles.slice(offset, offset + CHUNK);
      const stageRaw = gitExec(['ls-files', '-s', '-z', '--', ...batch], root) ?? '';
      for (const rec of stageRaw.split('\0').filter(Boolean)) {
        const tab = rec.indexOf('\t');
        if (tab === -1) continue;
        const mode = rec.slice(0, tab).trim().split(/\s+/)[0];
        const rel = rec.slice(tab + 1);
        if (mode && rel) indexModes.set(rel, mode);
      }
    }
  }

  const hash = createHash('sha256');
  hash.update(`BASE:${base}\nHEAD:${head}\n`);
  for (const rel of changedFiles) {
    const full = resolve(root, rel);
    try {
      if (existsSync(full) && lstatSync(full).isFile()) {
        const contentSha = createHash('sha256').update(readFileSync(full)).digest('hex');
        const modeSuffix = indexModes.get(rel) === '100755' ? ':100755' : '';
        hash.update(`F:${rel}${modeSuffix}:${contentSha}\n`);
      } else {
        hash.update(`D:${rel}\n`);
      }
    } catch {
      hash.update(`U:${rel}\n`);
    }
  }
  return {
    available: true,
    base_head: base,
    head,
    digest: hash.digest('hex').slice(0, 16),
    changedFiles,
  };
}

export function baselineTreeSha(root, baseRef = 'HEAD') {
  const raw = gitExec(['rev-parse', `${baseRef}^{tree}`], root);
  return raw ? raw.trim() : null;
}

function baselineCacheFilePath(root, baseTreeSha, command) {
  const cmdKey = createHash('sha256').update(normCmd(command)).digest('hex').slice(0, 16);
  return join(pluginDataDir(), 'baseline', `${repoHash(resolveLedgerRoot(root))}-${String(baseTreeSha).slice(0, 24)}-${cmdKey}.json`);
}

export function readBaselineCache(root, baseTreeSha, command) {
  if (!baseTreeSha || !command) return null;
  const file = baselineCacheFilePath(root, baseTreeSha, command);
  if (!existsSync(file)) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    if (parsed?.timed_out === true) return null;
    if (parsed?.base_head_tree_sha === baseTreeSha && parsed?.command === normCmd(command)) {
      return parsed;
    }
  } catch {
    /* ignore corrupt cache */
  }
  return null;
}

function isWorkingTreeCleanAtTree(root, baseTreeSha) {
  const headTree = baselineTreeSha(root, 'HEAD');
  if (!headTree || headTree !== baseTreeSha) return false;
  const statusRaw = gitExec(['status', '--porcelain', '-z', '--untracked-files=normal'], root);
  if (statusRaw === null) return false;
  const tokens = statusRaw.split('\0').filter(Boolean);
  for (let i = 0; i < tokens.length; i++) {
    const rec = tokens[i];
    const xy = rec.slice(0, 2);
    const rel = rec.slice(3);
    if (xy[0] === 'R' || xy[0] === 'C' || xy[1] === 'R' || xy[1] === 'C') {
      const origRel = tokens[++i] || '';
      if (!isSharedLedgerPath(origRel)) return false;
    }
    if (rel && !isSharedLedgerPath(rel)) return false;
  }
  return true;
}

const TEMP_WORKTREE_LINKS = new Map();
const WINDOWS = process.platform === 'win32';

function wtMapKey(wtDir) {
  const real = canonicalPath(wtDir);
  return WINDOWS ? real.toLowerCase() : real;
}

function tryLinkCacheDir(srcDir, dstDir, created) {
  if (!existsSync(srcDir) || existsSync(dstDir)) return;
  try {
    if (!statSync(srcDir).isDirectory()) return;
    mkdirSync(dirname(dstDir), { recursive: true });
    symlinkSync(srcDir, dstDir, 'junction');
    created.push(dstDir);
  } catch {
    /* optional junction */
  }
}

// A detached temporary worktree of `commit`, with 6-ecosystem dependency caches linked in when present.
export function openTempWorktree(root, wtDir, commit) {
  if (gitExec(['worktree', 'add', '--detach', '--quiet', wtDir, commit], root, 30000) === null) {
    throw new Error(`Unable to create temporary detached worktree for ${commit}`);
  }
  const absWt = resolve(wtDir);
  const key = wtMapKey(absWt);
  const created = [];
  TEMP_WORKTREE_LINKS.set(key, created);
  try {
    const candidateRoots = [...new Set([resolve(root), resolveLedgerRoot(root)])];

    for (const relName of POLYGLOT_TOP_CACHE_DIRS) {
      const src = candidateRoots.map((r) => join(r, relName)).find((p) => existsSync(p));
      if (src) tryLinkCacheDir(src, join(absWt, relName), created);
    }

    for (const srcRoot of candidateRoots) {
      if (existsSync(join(srcRoot, 'Cargo.toml'))) {
        tryLinkCacheDir(join(srcRoot, 'target'), join(absWt, 'target'), created);
      }
      if (['build.gradle', 'build.gradle.kts', 'settings.gradle', 'settings.gradle.kts'].some((f) => existsSync(join(srcRoot, f)))) {
        tryLinkCacheDir(join(srcRoot, '.gradle'), join(absWt, '.gradle'), created);
      }
      if (existsSync(join(srcRoot, 'nuget.config')) || existsSync(join(srcRoot, 'NuGet.Config'))) {
        tryLinkCacheDir(join(srcRoot, 'packages'), join(absWt, 'packages'), created);
      }
      for (const container of WORKSPACE_CONTAINERS) {
        const wtContainer = join(absWt, container);
        const srcContainer = join(srcRoot, container);
        if (!existsSync(wtContainer) || !existsSync(srcContainer)) continue;
        let subEntries = [];
        try {
          subEntries = readdirSync(wtContainer, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const entry of subEntries) {
          if (!entry.isDirectory()) continue;
          for (const depDir of WORKSPACE_DEP_DIRS) {
            tryLinkCacheDir(join(srcContainer, entry.name, depDir), join(wtContainer, entry.name, depDir), created);
          }
        }
      }
    }
  } catch (err) {
    closeTempWorktree(root, wtDir);
    throw err;
  }
}

export function closeTempWorktree(root, wtDir) {
  const absWt = resolve(wtDir);
  const key = wtMapKey(absWt);
  const recorded = TEMP_WORKTREE_LINKS.get(key) ?? [];
  TEMP_WORKTREE_LINKS.delete(key);
  for (const linkPath of recorded.slice().reverse()) {
    unlinkOneJunction(linkPath);
  }
  unlinkWorktreeJunctions(absWt);
  const removed = gitExec(['worktree', 'remove', '--force', wtDir], root, 30000);
  if (existsSync(wtDir)) {
    try {
      rmSync(wtDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch {
      /* best-effort cleanup */
    }
  }
  if (removed === null || existsSync(wtDir)) {
    gitExec(['worktree', 'prune'], root, 10000);
  }
}

// How many proof jobs run at once; 1 runs them one by one in this process. Under 4 cores it stays
// floor(cores / 4), so a small box is sequential; from 4 cores at least two run together, up to half
// the cores. A positive integer in FOUNDRY_PROOF_JOBS wins (1 forces sequential); the job count caps all.
export function proofJobLimit(jobCount, cores = availableParallelism(), override = process.env.FOUNDRY_PROOF_JOBS) {
  const forced = /^\d+$/.test(String(override ?? '').trim()) ? Number(String(override).trim()) : 0;
  const wanted = forced > 0 ? forced : cores >= 4 ? Math.max(2, Math.floor(cores / 2)) : Math.floor(cores / 4);
  return Math.max(1, Math.min(jobCount, wanted));
}

function withInPlaceRestore(restore, fn) {
  return withSignalCleanup(restore, fn);
}

const SNAPSHOT_CHUNK_PATHS = 200;
const BATCH_CAT_MAX_ITEMS = 256;
const BATCH_CAT_MAX_BYTES = 32 * 1024 * 1024;

function readBaseTreeMetadataBatch(absRoot, baseCommit, paths) {
  const metaByPath = new Map();
  for (let offset = 0; offset < paths.length; offset += SNAPSHOT_CHUNK_PATHS) {
    const batch = paths.slice(offset, offset + SNAPSHOT_CHUNK_PATHS);
    const lsRes = spawnSync(
      'git',
      ['--no-replace-objects', '--literal-pathspecs', 'ls-tree', '-l', '-t', '-z', baseCommit, '--', ...batch],
      {
        cwd: absRoot,
        encoding: 'utf8',
        windowsHide: true,
        maxBuffer: 16 * 1024 * 1024,
        env: { ...process.env, GIT_NO_REPLACE_OBJECTS: '1' },
      }
    );
    if (lsRes.status !== 0 || lsRes.error) {
      throw new Error(`Unable to inspect base tree ${baseCommit} for --in-place proof`);
    }
    for (const rec of String(lsRes.stdout || '').split('\0')) {
      if (!rec) continue;
      const tab = rec.indexOf('\t');
      if (tab === -1) continue;
      const meta = rec.slice(0, tab).trim().split(/\s+/);
      const rel = rec.slice(tab + 1);
      if (meta.length >= 3 && rel) {
        metaByPath.set(rel, {
          mode: meta[0],
          type: meta[1],
          oid: meta[2],
          size: Number.parseInt(meta[3] ?? '0', 10) || 0,
        });
      }
    }
  }
  return metaByPath;
}

function readBlobsBatch(absRoot, baseCommit, entries) {
  const byOid = new Map();
  const unique = [];
  for (const item of entries) {
    if (!byOid.has(item.oid)) {
      byOid.set(item.oid, null);
      unique.push(item);
    }
  }

  let idx = 0;
  while (idx < unique.length) {
    const chunk = [];
    let chunkBytes = 0;
    while (idx < unique.length && chunk.length < BATCH_CAT_MAX_ITEMS) {
      const next = unique[idx];
      const nextBytes = Math.max(0, next.size) + 128;
      if (chunk.length > 0 && chunkBytes + nextBytes > BATCH_CAT_MAX_BYTES) break;
      chunk.push(next);
      chunkBytes += nextBytes;
      idx++;
    }
    const maxBuffer = Math.max(64 * 1024 * 1024, chunkBytes + 4 * 1024 * 1024);
    const catRes = spawnSync('git', ['--no-replace-objects', 'cat-file', '--batch'], {
      cwd: absRoot,
      input: Buffer.from(`${chunk.map((c) => c.oid).join('\n')}\n`, 'utf8'),
      encoding: 'buffer',
      windowsHide: true,
      maxBuffer,
      env: { ...process.env, GIT_NO_REPLACE_OBJECTS: '1' },
    });
    if (catRes.status !== 0 || catRes.error || !Buffer.isBuffer(catRes.stdout)) {
      throw new Error(`Unable to read base blobs at ${baseCommit} for --in-place proof`);
    }
    const out = catRes.stdout;
    let pos = 0;
    for (const item of chunk) {
      const nl = out.indexOf(0x0a, pos);
      if (nl === -1) {
        throw new Error(`Unable to read base blob ${baseCommit}:${item.rel} for --in-place proof`);
      }
      const hdr = out.subarray(pos, nl).toString('utf8');
      const parts = hdr.split(' ');
      const size = parts.length === 3 && parts[0] === item.oid && parts[1] === 'blob' ? Number(parts[2]) : Number.NaN;
      if (!Number.isInteger(size) || size < 0 || nl + 1 + size > out.length) {
        throw new Error(`Unable to read base blob ${baseCommit}:${item.rel} for --in-place proof`);
      }
      byOid.set(item.oid, Buffer.from(out.subarray(nl + 1, nl + 1 + size)));
      pos = nl + 1 + size + 1;
    }
  }
  return byOid;
}

export function captureInPlaceSnapshots(absRoot, baseCommit, extraPaths = []) {
  const diffHead = gitExec(['diff', '--no-ext-diff', '--name-only', '--no-renames', '--relative', '-z', baseCommit, 'HEAD', '--', '.'], absRoot) ?? '';
  const diffWork = gitExec(['diff', '--no-ext-diff', '--name-only', '--no-renames', '--relative', '-z', baseCommit, '--', '.'], absRoot) ?? '';
  const diffIdx = gitExec(['diff', '--no-ext-diff', '--cached', '--name-only', '--no-renames', '--relative', '-z', baseCommit, '--', '.'], absRoot) ?? '';
  const untrackedRaw = gitExec(['ls-files', '--others', '--exclude-standard', '-z', '--', '.'], absRoot) ?? '';
  const untrackedBefore = new Set(untrackedRaw.split('\0').filter(Boolean));
  const candidateFiles = [
    ...new Set(
      [...diffHead.split('\0'), ...diffWork.split('\0'), ...diffIdx.split('\0'), ...untrackedBefore, ...extraPaths]
        .map((p) => String(p || '').replace(/\\/g, '/').replace(/^\.\//, ''))
        .filter(Boolean)
    ),
  ].filter((rel) => !isSharedLedgerPath(rel));

  const pending = [];
  for (const rel of candidateFiles) {
    const full = join(absRoot, rel);
    let curSnap = { exists: false, kind: 'absent', bytes: null, mode: null, target: null };
    let skipEntry = false;
    try {
      const st = lstatSync(full);
      if (st.isSymbolicLink()) {
        curSnap = { exists: true, kind: 'symlink', bytes: null, mode: null, target: readlinkSync(full) };
      } else if (st.isFile()) {
        curSnap = { exists: true, kind: 'file', bytes: readFileSync(full), mode: st.mode, target: null };
      } else {
        // Directory, submodule, or special entry: never overwrite or delete during --in-place proof.
        skipEntry = true;
      }
    } catch (err) {
      if (err?.code !== 'ENOENT') skipEntry = true;
    }
    if (!skipEntry) pending.push({ rel, curSnap });
  }

  const metaByPath = pending.length ? readBaseTreeMetadataBatch(absRoot, baseCommit, pending.map((p) => p.rel)) : new Map();
  const blobRequests = [];
  for (const item of pending) {
    const meta = metaByPath.get(item.rel);
    if (!meta || meta.mode === '160000' || meta.mode === '040000' || meta.type !== 'blob') continue;
    blobRequests.push({ rel: item.rel, oid: meta.oid, size: meta.size });
  }
  const blobByOid = blobRequests.length ? readBlobsBatch(absRoot, baseCommit, blobRequests) : new Map();

  const managedFiles = [];
  const currentSnapshot = new Map();
  const baseSnapshot = new Map();
  for (const { rel, curSnap } of pending) {
    const meta = metaByPath.get(rel);
    if (meta && (meta.mode === '160000' || meta.mode === '040000')) continue;
    let baseSnap = { exists: false, kind: 'absent', bytes: null, mode: null, target: null };
    if (meta && meta.type === 'blob') {
      const blobBuf = blobByOid.get(meta.oid);
      if (!Buffer.isBuffer(blobBuf)) {
        throw new Error(`Unable to read base blob ${baseCommit}:${rel} for --in-place proof`);
      }
      if (meta.mode === '120000') {
        baseSnap = { exists: true, kind: 'symlink', bytes: null, mode: null, target: blobBuf.toString('utf8') };
      } else {
        baseSnap = { exists: true, kind: 'file', bytes: blobBuf, mode: meta.mode === '100755' ? 0o755 : null, target: null };
      }
    }
    managedFiles.push(rel);
    currentSnapshot.set(rel, curSnap);
    baseSnapshot.set(rel, baseSnap);
  }

  const applyOverlay = (overlay) => {
    const ovSet = overlay === null ? null : new Set(overlay);
    for (const rel of managedFiles) {
      const snap = ovSet === null || ovSet.has(rel) ? currentSnapshot.get(rel) : baseSnapshot.get(rel);
      const full = join(absRoot, rel);
      if (!snap?.exists) {
        rmSync(full, { force: true });
      } else if (snap.kind === 'symlink') {
        rmSync(full, { force: true });
        mkdirSync(dirname(full), { recursive: true });
        symlinkSync(snap.target, full);
      } else {
        try {
          if (lstatSync(full).isSymbolicLink()) rmSync(full, { force: true });
        } catch {
          /* absent */
        }
        mkdirSync(dirname(full), { recursive: true });
        writeFileSync(full, snap.bytes);
        if (snap.mode) {
          try {
            chmodSync(full, snap.mode);
          } catch {
            /* ignore POSIX mode on Windows */
          }
        }
      }
    }
  };

  const restore = () => {
    applyOverlay(null);
    const untrackedAfterRaw = gitExec(['ls-files', '--others', '--exclude-standard', '-z', '--', '.'], absRoot) ?? '';
    for (const rel of untrackedAfterRaw.split('\0').filter(Boolean)) {
      if (!untrackedBefore.has(rel) && !isSharedLedgerPath(rel)) {
        rmSync(join(absRoot, rel), { force: true, recursive: true });
      }
    }
  };

  return { applyOverlay, restore };
}

function runProofJobsInPlace(root, { baseRef, commands, timeoutMs }, jobs) {
  const absRoot = resolve(root);
  const baseCommit = (gitExec(['rev-parse', `${baseRef}^{commit}`], absRoot) ?? '').trim();
  if (!baseCommit) throw new Error(`git baseline ${baseRef} unavailable`);
  const extraPaths = Object.values(jobs).flatMap((ov) => (Array.isArray(ov) ? ov : []));
  const { applyOverlay, restore } = captureInPlaceSnapshots(absRoot, baseCommit, extraPaths);
  return withInPlaceRestore(restore, () => {
    const results = {};
    for (const [name, overlay] of Object.entries(jobs)) {
      applyOverlay(overlay);
      results[name] = runVerifyJob(commands, absRoot, timeoutMs);
    }
    return results;
  });
}

// Runs `commands` once per job and returns { <name>: true | false | null }, null when it timed out.
// A job is a list of files to copy from root over a temporary worktree of baseRef (a missing file is
// deleted there), or null to run in root itself. Never cached. Git work stays serial here; only the
// commands run at once, through one proof-runner.mjs process (see proofJobLimit). A job that timed
// out beside others runs once more alone, so contention is not taken for a hang.
export function runProofJobs(root, { baseRef, commands, timeoutMs, inPlace = false }, jobs) {
  if (!jobs || Object.keys(jobs).length === 0) return {};
  if (inPlace) return runProofJobsInPlace(root, { baseRef, commands, timeoutMs }, jobs);
  const baseCommit = (gitExec(['rev-parse', `${baseRef}^{commit}`], root) ?? '').trim();
  if (!baseCommit) throw new Error(`git baseline ${baseRef} unavailable`);
  const tmpParent = mkdtempSync(join(tmpdir(), 'foundry-basewt-'));
  writeWorktreeOwner(tmpParent, root);
  const opened = [];
  const specs = [];
  const cleanupWorktrees = () => {
    for (const wtDir of opened) {
      try {
        closeTempWorktree(root, wtDir);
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
    gitExec(['worktree', 'prune'], root, 10000);
  };
  return withSignalCleanup(cleanupWorktrees, () => {
    for (const [name, overlay] of Object.entries(jobs)) {
      let cwd = resolve(root);
      if (overlay) {
        cwd = join(tmpParent, String(specs.length), 'wt');
        mkdirSync(dirname(cwd), { recursive: true });
        opened.push(cwd);
        openTempWorktree(root, cwd, baseCommit);
        for (const rel of overlay) {
          const source = join(resolve(root), rel);
          if (!existsSync(source)) {
            rmSync(join(cwd, rel), { force: true });
            continue;
          }
          mkdirSync(dirname(join(cwd, rel)), { recursive: true });
          copyFileSync(source, join(cwd, rel));
        }
      }
      specs.push({ name, cwd, commands, timeoutMs });
    }
    const limit = proofJobLimit(specs.length);
    if (limit > 1) {
      const res = spawnSync(process.execPath, [PROOF_RUNNER], {
        env: stripStokesHmacEnv(process.env),
        input: JSON.stringify({ jobs: specs, limit }),
        encoding: 'utf8',
        windowsHide: true,
        maxBuffer: 16 * 1024 * 1024,
      });
      try {
        const results = JSON.parse(res.stdout);
        if (specs.every((spec) => typeof results[spec.name] === 'boolean' || results[spec.name] === null)) {
          for (const spec of specs) if (results[spec.name] === null) results[spec.name] = runVerifyJob(commands, spec.cwd, timeoutMs);
          return results;
        }
      } catch {
        /* the runner died: fall through and run one by one */
      }
    }
    return Object.fromEntries(specs.map((spec) => [spec.name, runVerifyJob(commands, spec.cwd, timeoutMs)]));
  });
}

export function evaluateBaselineVerification(
  root,
  { baseRef = 'HEAD', commands = [], timeoutMs = DEFAULT_VERIFY_TIMEOUT_MS, refresh = false, inPlace = false } = {}
) {
  const baseCommitRaw = gitExec(['rev-parse', `${baseRef}^{commit}`], root);
  const baseTreeSha = baselineTreeSha(root, baseRef);
  if (!baseCommitRaw || !baseTreeSha) {
    return {
      available: false,
      reason: 'git baseline unavailable',
      base_ref: baseRef,
      base_head_tree_sha: null,
      timeout_ms: timeoutMs,
      all_passed: false,
      steps: [],
    };
  }
  const baseCommit = baseCommitRaw.trim();
  const stepsList = splitCommandSteps(commands);
  const resolvedByCmd = new Map();
  const misses = [];

  for (const cmd of stepsList) {
    const key = normCmd(cmd);
    if (!key || resolvedByCmd.has(key)) continue;
    const hit = !refresh ? readBaselineCache(root, baseTreeSha, key) : null;
    if (hit) {
      resolvedByCmd.set(key, { ...hit, command: cmd, cached: true });
    } else {
      misses.push({ raw: cmd, key });
    }
  }

  if (misses.length > 0) {
    const runMissesIn = (evalDir, mode) => {
      for (const item of misses) {
        const run = runBoundedVerifyCommand(item.raw, evalDir, timeoutMs);
        const entry = {
          base_head_tree_sha: baseTreeSha,
          base_ref: baseRef,
          command: item.key,
          ok: run.ok,
          exit_code: run.exit_code,
          timed_out: run.timed_out,
          stdout: run.stdout,
          stderr: run.stderr,
          evaluated_in: mode,
          evaluated_at: new Date().toISOString(),
        };
        if (!run.timed_out) {
          safeWriteFileSync(baselineCacheFilePath(root, baseTreeSha, item.key), JSON.stringify(entry));
        }
        resolvedByCmd.set(item.key, { ...entry, command: item.raw, cached: false });
      }
    };

    if (isWorkingTreeCleanAtTree(root, baseTreeSha)) {
      runMissesIn(root, 'in_place');
    } else if (inPlace) {
      const absRoot = resolve(root);
      const { applyOverlay, restore } = captureInPlaceSnapshots(absRoot, baseCommit);
      withInPlaceRestore(restore, () => {
        applyOverlay([]);
        runMissesIn(absRoot, 'in_place');
      });
    } else {
      const tmpParent = mkdtempSync(join(tmpdir(), 'foundry-basewt-'));
      writeWorktreeOwner(tmpParent, root);
      const wtDir = join(tmpParent, 'wt');
      withSignalCleanup(
        () => {
          try {
            closeTempWorktree(root, wtDir);
          } catch {
            /* best-effort worktree removal */
          }
          unlinkTempJunctions(tmpParent);
          try {
            rmSync(tmpParent, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
          } catch {
            /* best-effort temp cleanup */
          }
          gitExec(['worktree', 'prune'], root, 10000);
        },
        () => {
          openTempWorktree(root, wtDir, baseCommit);
          runMissesIn(wtDir, 'detached_worktree');
        }
      );
    }
  }

  const steps = stepsList.map((cmd) => {
    const rec = resolvedByCmd.get(normCmd(cmd));
    const ok = Boolean(rec?.ok);
    return {
      command: cmd,
      ok,
      exit_code: rec?.exit_code ?? 0,
      timed_out: Boolean(rec?.timed_out),
      cached: Boolean(rec?.cached),
      evaluated_in: rec?.evaluated_in ?? 'cache',
      ...(!ok ? { stdout: rec?.stdout ?? '', stderr: rec?.stderr ?? '' } : {}),
      evaluated_at: rec?.evaluated_at ?? null,
    };
  });

  return {
    available: true,
    base_ref: baseRef,
    base_head_tree_sha: baseTreeSha,
    timeout_ms: timeoutMs,
    all_passed: steps.every((s) => s.ok),
    steps,
  };
}

export const isTestPath = (root, rel) => isTestFile(root, rel) || /(?:^|\/)(?:tests?|__tests__|specs?)\//i.test(rel);

function runMutationBatch(specs, limit) {
  const res = spawnSync(process.execPath, [PROOF_RUNNER], {
    env: stripStokesHmacEnv(process.env),
    input: JSON.stringify({ jobs: specs, limit }),
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
  });
  try {
    const parsed = JSON.parse(res.stdout);
    if (
      parsed &&
      typeof parsed === 'object' &&
      specs.every((spec) => typeof parsed[spec.name] === 'boolean' || parsed[spec.name] === null)
    ) {
      return parsed;
    }
  } catch {
    /* fall through to sequential */
  }
  return null;
}

export function runDiffMutationProof(root, opts = {}) {
  const inPlace = Boolean(opts.inPlace);
  return evaluateDiffMutations(root, {
    ...opts,
    inPlace,
    openWorktree: openTempWorktree,
    closeWorktree: closeTempWorktree,
    runStep: runBoundedVerifyCommand,
    runBatch: inPlace ? null : runMutationBatch,
    getJobLimit: inPlace ? () => 1 : (count) => Math.min(4, proofJobLimit(count)),
  });
}

export function commandNamesFile(cmd, rel) {
  const normRel = String(rel || '').replace(/\\/g, '/').replace(/^\.\//, '');
  if (!normRel) return false;
  const base = basename(normRel);
  const text = String(cmd || '');
  const candidates = [
    ...(text.match(/[A-Za-z0-9_./\\:-]+/g) ?? []),
    ...[...text.matchAll(/"([^"]+)"|'([^']+)'/g)].map((m) => m[1] ?? m[2] ?? ''),
  ];
  for (const raw of candidates) {
    const cleaned = raw.split('::')[0].replace(/\\/g, '/').replace(/[:;,]+$/, '');
    if (!cleaned) continue;
    const tok = path.posix.normalize(cleaned).replace(/^\.\//, '');
    if (!tok || tok === '.') continue;
    if (tok === normRel || tok.endsWith(`/${normRel}`)) return true;
    if (!tok.includes('/') && tok === base) return true;
  }
  return false;
}

// Verifies an owner-authored acceptance oracle fails on `baseRef` before sealing it (KF11).
export function verifyAcceptanceOracleRed(
  root,
  { files = [], baseRef = 'HEAD', commands = [], timeoutMs = DEFAULT_VERIFY_TIMEOUT_MS, inPlace = false } = {}
) {
  const cleanFiles = [...new Set((files || []).map((f) => String(f || '').replace(/\\/g, '/').replace(/^\.\//, '')).filter(Boolean))];
  const steps = splitCommandSteps(commands);
  if (!cleanFiles.length || !steps.length) {
    return { ok: false, code: 'USAGE_ERROR', error: 'Acceptance oracle verification requires at least one file and one verify command.' };
  }
  const baseCommit = (gitExec(['rev-parse', '--verify', '--quiet', `${baseRef}^{commit}`], root) ?? '').trim();
  if (!baseCommit) {
    return {
      ok: false,
      code: 'ORACLE_CHECK_FAILED',
      base_ref: baseRef,
      files: cleanFiles,
      error: `Git baseline '${baseRef}' is unavailable for acceptance oracle verification.`,
    };
  }
  let ran = null;
  try {
    ran = runProofJobs(root, { baseRef: baseCommit, commands: steps, timeoutMs, inPlace }, { accept: cleanFiles });
  } catch (err) {
    return {
      ok: false,
      code: 'ORACLE_CHECK_FAILED',
      base_ref: baseCommit,
      files: cleanFiles,
      error: `Failed to run acceptance oracle against base_head ${baseCommit.slice(0, 12)}: ${err?.message || String(err)}`,
    };
  }
  if (ran?.accept === true) {
    return {
      ok: false,
      code: 'ORACLE_NOT_RED',
      base_ref: baseCommit,
      files: cleanFiles,
      error: `Acceptance oracle already passes on base_head ${baseCommit.slice(0, 12)}; an acceptance oracle must fail on the baseline before sealing.`,
      fix: 'Write an assertion in the acceptance test that fails against the current baseline, then re-run foundry seal --accept.',
    };
  }
  if (ran?.accept === null) {
    return {
      ok: false,
      code: 'ORACLE_CHECK_FAILED',
      timed_out: true,
      base_ref: baseCommit,
      files: cleanFiles,
      error: `Acceptance oracle timed out after ${timeoutMs} ms against base_head ${baseCommit.slice(0, 12)}.`,
      fix: 'Increase --timeout-ms or speed up the acceptance command, then re-run foundry seal --accept.',
    };
  }
  return { ok: true, base_head: baseCommit, files: cleanFiles, commands: steps };
}

// The two proofs of task close and ticketless commit, run in one round of temporary worktrees of base_head.
//
// Red: verify[] on base_head plus the changed test files and any changed file verify[] names.
// Passing there means the contract does not depend on the change. A failure counts as proof only
// when the plain base passes in the same kind of worktree (or when an owner-sealed acceptance oracle
// is new on base_head and control passes in the same worktree); otherwise the base may simply be
// unable to run there (missing dependencies).
//
// Frozen: verify[] on the task's code with the test files that existed at base_head put back as
// they were. A failure means the change moved what the tests expect. It is proof only when the
// whole tree passes in the same kind of worktree; otherwise the receipt says unavailable.
// Either way edited tests need a declared reason to close.
export function proveChange(
  root,
  task,
  { noRed = null, why = '', inPlace = false, oracleFiles = [] },
  changedFiles,
  timeoutMs,
  extraJobs = {}
) {
  const opts = { baseRef: task.base_head || 'HEAD', commands: task.verify, timeoutMs, inPlace };
  const oracleSet = new Set(
    (oracleFiles || []).map((f) => String(f || '').replace(/\\/g, '/').replace(/^\.\//, '')).filter(Boolean)
  );
  const overlaid = changedFiles.filter(
    (rel) =>
      existsSync(join(resolve(root), rel)) &&
      (oracleSet.has(rel) || isTestPath(root, rel) || opts.commands.some((cmd) => commandNamesFile(cmd, rel)))
  );
  const hasNewOracle =
    oracleSet.size > 0 &&
    [...oracleSet].some((rel) => overlaid.includes(rel) && gitExec(['cat-file', '-e', `${opts.baseRef}:./${rel}`], root) === null);
  const files = changedFiles.filter(
    (rel) => isTestPath(root, rel) && gitExec(['cat-file', '-e', `${opts.baseRef}:./${rel}`], root) !== null
  );
  const kept = changedFiles.filter((rel) => !files.includes(rel));
  let lastRunError = null;
  const run = (jobs) => {
    try {
      return runProofJobs(root, opts, jobs);
    } catch (err) {
      lastRunError = err?.message || String(err);
      return null;
    }
  };
  const ran = run({
    ...extraJobs,
    ...(noRed
      ? {}
      : {
          red: overlaid,
          ...(overlaid.length
            ? { plain: [], ...(hasNewOracle ? { control: changedFiles } : {}) }
            : { control: changedFiles }),
        }),
    ...(files.length ? { frozen: kept } : {}),
  });

  // A run cut off by the timeout (null) shows nothing about the old code.
  let red = { result: 'unavailable', overlaid, ...(lastRunError ? { reason: lastRunError } : {}) };
  if (noRed) red = { result: 'none-declared', reason: String(noRed) };
  else if (ran?.red) red = { result: 'not-discriminating', overlaid };
  else if (
    ran &&
    (ran.red === null ||
      (overlaid.length
        ? hasNewOracle
          ? ran.plain === null && ran.control === null
          : ran.plain === null
        : ran.control === null))
  ) {
    red = { result: 'timed-out', overlaid };
  } else if (ran) {
    if (overlaid.length) {
      const okOracleControl = hasNewOracle && ran.control === true;
      red = {
        result: ran.plain || okOracleControl ? 'proven' : 'base-fails',
        overlaid,
      };
    } else {
      red = {
        result: ran.control ? 'proven-red-base' : 'base-fails',
        overlaid,
      };
    }
  }

  // A verify[] that names one of the task's files runs those files, so an edited old test it does not
  // name was never run by the frozen proof.
  const names = (rel) => opts.commands.some((cmd) => commandNamesFile(cmd, rel));
  const unverified = changedFiles.some(names) ? files.filter((rel) => !names(rel)) : [];
  const unnamed = unverified.length ? { unverified } : {};
  let frozen = { result: 'unchanged' };
  if (files.length && ran?.frozen) frozen = { result: 'held', files, ...unnamed };
  else if (files.length) {
    // A failure of a concurrent run must not pass for a moved expectation: once more, beside the control.
    // A timeout already ran again alone.
    const again = ran?.frozen === null ? { frozen: null } : (run({ frozen: kept, control: changedFiles }) ?? {});
    const cut = again.frozen === null || again.control === null ? { timed_out: true } : {};
    const result = again.control && !cut.timed_out ? 'changed' : 'unavailable';
    if (again.frozen) frozen = { result: 'held', files, ...unnamed };
    else if (why) frozen = { result, ...cut, reason: why, files, ...unnamed };
    else frozen = { result: 'behaviour-changed', unchecked: result === 'unavailable', ...cut, files, ...unnamed };
  }
  return { red, frozen, ran: ran ?? {} };
}
