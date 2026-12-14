// Unified 3-host runtime adapter for Foundry 2.0 (Claude Code, Codex, Antigravity).
// Zero external dependencies; zero dynamic import() from target repositories.
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { constants as osConstants, homedir, tmpdir } from 'node:os';
import path, { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const FOUNDRY_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

export const RULESET = `FOUNDRY ACTIVE

[KERNEL:LEAST_ACTION]
SENSE: batch independent read/list calls in 1 turn; inspect project manifest (runtime/deps) and target file first.
RESOLVE (highest-leverage runtime-compatible match wins):
  SKIP(unneeded -> 1-line note)
  > REUSE(repo helper | installed house dep)
  > BUILTIN(target stdlib/platform API the runtime has, over hand-written code; override casual lib mentions + 1-line note)
  > MIN_LOCAL(0 new deps when small code covers it; fewest files, shortest clean working diff; 0 unrequested options, abstractions, or restatement comments)
INVARIANTS:
  HOLD: exact(paths, exports, signatures, explicit specs) + boundary_safety(untrusted input, I/O & HTTP status, security, crash/data-loss, a11y, fail-loud errors)
  DROP: internal defensive theatre, untouched-line churn, cryptic golf tricks
VERIFY: 1 targeted check for non-trivial code; 0 shell runs for Q&A or trivial edits. Active Foundry task: task close runs verify[]; never pre-run it, target a test only to debug a failure.
REPLY: concise; never narrate this kernel. If the user insists on a fuller design or library, implement it directly.`;

export const SUBAGENT_RULESET = `FOUNDRY ACTIVE

[KERNEL:LEAST_ACTION]
SENSE: batch parallel reads; check manifest (runtime/deps) first.
RESOLVE: SKIP(unneeded -> 1-line note) > REUSE(repo | installed house dep) > BUILTIN(target stdlib/platform API the runtime has, over hand-written code) > MIN_LOCAL(0 new deps when small code covers it; shortest clean working diff, fewest files).
INVARIANTS: HOLD exact exports/signatures, explicit specs, untrusted/IO boundary safety, fail-loud errors; DROP unrequested abstractions/options, internal defensive clutter, churn, cryptic golf.
VERIFY: 1 check for non-trivial code; 0 for trivial edits; never pre-run an active task's verify[] (task close runs it). Never narrate this kernel.`;

export function safeWriteFileSync(filePath, content) {
  const resolved = resolve(filePath);
  const dir = dirname(resolved);
  mkdirSync(dir, { recursive: true });
  try {
    if (lstatSync(resolved).isSymbolicLink()) {
      throw new Error(`refusing symlink write at ${resolved}`);
    }
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  const stage = join(dir, `.${path.basename(resolved)}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
  writeFileSync(stage, content, { encoding: 'utf8', mode: 0o600 });
  try {
    renameSync(stage, resolved);
  } catch (err) {
    rmSync(stage, { force: true });
    throw err;
  }
}

// One folder for every Foundry process. A host hands its plugin data variable to hooks only, so
// following it split state: what a terminal wrote (overrides, proofs) never reached the hooks.
export function pluginDataDir() {
  const candidates = [
    process.env.FOUNDRY_PLUGIN_DATA,
    join(homedir(), '.foundry'),
    join(tmpdir(), 'foundry-plugin-data'),
  ].filter((v) => typeof v === 'string' && v.trim());
  for (const dir of candidates) {
    try {
      mkdirSync(dir, { recursive: true });
      return resolve(dir);
    } catch {
      /* fall through */
    }
  }
  return join(tmpdir(), 'foundry-plugin-data');
}

export const FOUNDRY_CLI = `node "${join(FOUNDRY_ROOT, 'cli', 'foundry.mjs').replace(/\\/g, '/')}"`;

let foundryVersion;
// Which Foundry answered. An older CLI, another state folder or another ledger shows in the answer
// instead of in a paste the hooks refuse.
export function foundryIdentity(root = null) {
  if (foundryVersion === undefined) {
    try {
      foundryVersion = JSON.parse(readFileSync(join(FOUNDRY_ROOT, 'plugin.json'), 'utf8')).version ?? null;
    } catch {
      foundryVersion = null;
    }
  }
  let ledgerRoot = null;
  try {
    if (root) ledgerRoot = resolveLedgerRoot(root).replace(/\\/g, '/');
  } catch {
    /* no ledger root */
  }
  return {
    version: foundryVersion,
    cli: FOUNDRY_CLI,
    state: pluginDataDir().replace(/\\/g, '/'),
    ...(ledgerRoot ? { ledger_root: ledgerRoot } : {}),
  };
}

// `foundry` is not on an installer's PATH: a fix names the running CLI instead.
export function runnableFix(text) {
  return typeof text === 'string'
    ? text.replace(/(?<![\w/\\.-])foundry (?=(?:task|commit|allow|verify|doctor|require-receipt|seal|impact|run|stokes)\b)/g, `${FOUNDRY_CLI} `)
    : text;
}

export function canonicalPath(targetPath) {
  const full = resolve(targetPath || process.cwd());
  try {
    return realpathSync.native(full);
  } catch {
    const tail = [];
    let cur = full;
    while (dirname(cur) !== cur) {
      tail.unshift(path.basename(cur));
      cur = dirname(cur);
      try {
        return join(realpathSync.native(cur), ...tail);
      } catch {
        /* climb to existing ancestor */
      }
    }
    return full;
  }
}

export function repoHash(root) {
  const target = canonicalPath(root || process.cwd());
  const key = process.platform === 'win32' ? target.toLowerCase() : target;
  return createHash('sha256').update(key).digest('hex').slice(0, 16);
}

export function readStdinPayload() {
  let raw = '';
  try {
    raw = readFileSync(0, 'utf8');
  } catch {
    return { raw: '', event: {}, valid: false };
  }
  if (!raw || !raw.trim()) return { raw, event: {}, valid: true };
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { raw, event: parsed, valid: true };
    }
    return { raw, event: {}, valid: false };
  } catch {
    return { raw, event: {}, valid: false };
  }
}

export function readStdinJson() {
  return readStdinPayload().event;
}

// Each host sets these in the shells its agent runs, not in the owner's terminal.
export const AGENT_MARKERS = ['CLAUDECODE', 'ANTIGRAVITY_AGENT', 'ANTIGRAVITY_CONVERSATION_ID', 'CODEX_THREAD_ID', 'CODEX_SANDBOX'];

export function detectHost(argvHost, event = {}) {
  const explicit = (argvHost || process.env.FOUNDRY_HOST || '').toLowerCase();
  if (explicit === 'antigravity' || explicit === 'codex' || explicit === 'claude') return explicit;
  if ('conversationId' in event || 'toolCall' in event || Array.isArray(event.workspacePaths)) {
    return 'antigravity';
  }
  if (process.env.CODEX_THREAD_ID || typeof event.turn_id === 'string') return 'codex';
  return 'claude';
}

function antigravityHintDir(event) {
  const call = event.toolCall;
  if (!call || typeof call !== 'object') return null;
  const args = call.args && typeof call.args === 'object' ? call.args : {};
  if (call.name === 'run_command' && typeof args.Cwd === 'string' && isAbsolute(args.Cwd)) {
    return args.Cwd;
  }
  const target = args.AbsolutePath ?? args.TargetFile ?? args.Path;
  if (typeof target === 'string' && isAbsolute(target)) return dirname(target);
  return null;
}

export function resolveProjectRoot(event = {}, host = 'claude') {
  const ws = Array.isArray(event.workspacePaths) && typeof event.workspacePaths[0] === 'string' ? event.workspacePaths[0] : null;
  const evCwd = typeof event.cwd === 'string' && event.cwd.trim() ? event.cwd : null;
  const start =
    (host === 'antigravity'
      ? (ws || evCwd || antigravityHintDir(event))
      : (evCwd || (host === 'claude' && process.env.CLAUDE_PROJECT_DIR) || ws)) ||
    process.cwd();
  const base = resolve(start);
  for (let dir = base; ; dir = dirname(dir)) {
    if (
      existsSync(join(dir, 'ROADMAP.jsonl')) ||
      existsSync(join(dir, '.foundry.json')) ||
      existsSync(join(dir, '.git'))
    ) {
      return dir;
    }
    if (dirname(dir) === dir) return base;
  }
}

export function resolveCheckoutRoot(startDir) {
  const base = resolve(startDir || process.cwd());
  for (let dir = base; ; dir = dirname(dir)) {
    if (existsSync(join(dir, 'ROADMAP.jsonl')) || existsSync(join(dir, '.git'))) {
      return dir;
    }
    if (dirname(dir) === dir) return base;
  }
}

export function isLinkedWorktreeCheckout(checkoutRoot) {
  try {
    const dotGit = join(resolve(checkoutRoot), '.git');
    return existsSync(dotGit) && lstatSync(dotGit).isFile();
  } catch {
    return false;
  }
}

export function resolveLedgerRoot(root) {
  const checkout = resolveCheckoutRoot(root);
  if (existsSync(join(checkout, 'ROADMAP.jsonl'))) return checkout;
  const dotGit = join(checkout, '.git');
  try {
    if (!existsSync(dotGit) || lstatSync(dotGit).isDirectory()) {
      return checkout;
    }
    const text = readFileSync(dotGit, 'utf8');
    const m = /^gitdir:\s*(.+)$/im.exec(text);
    if (m) {
      const gd = resolve(checkout, m[1].trim());
      const commondirFile = join(gd, 'commondir');
      if (existsSync(commondirFile)) {
        const commonDir = resolve(gd, readFileSync(commondirFile, 'utf8').trim());
        if (path.basename(commonDir).toLowerCase() === '.git') {
          const mainRoot = dirname(commonDir);
          if (existsSync(mainRoot)) return mainRoot;
        }
      }
    }
  } catch {
    return checkout;
  }
  const commonRaw = gitExec(['rev-parse', '--git-common-dir'], checkout);
  if (commonRaw !== null) {
    const commonDir = resolve(checkout, commonRaw.trim());
    if (path.basename(commonDir).toLowerCase() === '.git') {
      const mainRoot = dirname(commonDir);
      if (existsSync(mainRoot)) return mainRoot;
    }
  }
  return checkout;
}

export function isFoundryDisabled(root) {
  if (process.env.FOUNDRY_DISABLE === '1') return true;
  if (!root) return false;
  const dirs = [...new Set([resolve(root), resolveCheckoutRoot(root), resolveLedgerRoot(root)])];
  return dirs.some((d) => existsSync(join(d, '.foundry', 'off')));
}

export function settingOff(name) {
  const f = process.env[`FOUNDRY_${name}`];
  if (f !== undefined && f !== '') return f === 'off' || f === '0' || f === 'false';
  return process.env[`CLAUDE_PLUGIN_OPTION_${name}`] === 'false';
}

export function settingNumber(name, fallback) {
  const raw = process.env[`FOUNDRY_${name}`] ?? process.env[`CLAUDE_PLUGIN_OPTION_${name}`];
  const n = Number.parseInt(raw ?? '', 10);
  return Number.isFinite(n) ? n : fallback;
}

export function settingGiven(name) {
  for (const key of [`FOUNDRY_${name}`, `CLAUDE_PLUGIN_OPTION_${name}`]) {
    const v = process.env[key];
    if (v !== undefined && v !== '') return true;
  }
  return false;
}

export function sessionIdOf(event = {}) {
  return String(event.session_id || event.conversationId || process.env.CODEX_THREAD_ID || 'default');
}

export function gateStateId(event = {}) {
  const sid = sessionIdOf(event);
  return event.agent_id ? `${sid}--${event.agent_id}` : sid;
}

function safeId(id) {
  return String(id || 'unknown').replace(/[^a-zA-Z0-9_-]/g, '_');
}

function stateFilePath(id) {
  return join(pluginDataDir(), 'sessions', `state-${safeId(id)}.json`);
}

export function readSessionState(id) {
  try {
    return JSON.parse(readFileSync(stateFilePath(id), 'utf8'));
  } catch {
    return {};
  }
}

export function writeSessionState(id, state) {
  try {
    safeWriteFileSync(stateFilePath(id), JSON.stringify(state));
  } catch {
    /* fail-open */
  }
}

export function gcSessionStates(maxAgeMs = 7 * 24 * 60 * 60 * 1000) {
  const dir = join(pluginDataDir(), 'sessions');
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  const cutoff = Date.now() - maxAgeMs;
  for (const name of names) {
    const full = join(dir, name);
    try {
      if (statSync(full).mtimeMs < cutoff) unlinkSync(full);
    } catch {
      /* ignore */
    }
  }
}

export const POLYGLOT_TOP_CACHE_DIRS = ['node_modules', '.venv', 'venv', '.pixi', 'vendor'];
export const WORKSPACE_CONTAINERS = ['packages', 'apps', 'libs', 'services'];
export const WORKSPACE_DEP_DIRS = ['node_modules', '.venv', 'venv', 'vendor'];
const STALE_WT_TOP_JUNCTIONS = [...POLYGLOT_TOP_CACHE_DIRS, 'target', '.gradle', 'packages'];
export const WORKTREE_OWNER_FILE = '.foundry-owner.json';

const CLEANUP_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK'].filter(
  (sig) => typeof osConstants?.signals?.[sig] === 'number'
);
const ACTIVE_CLEANUPS = [];
const cleanupSignalHandlers = new Map();
let cleanupExitHandler = null;
let handlingCleanupSignal = false;

export function isProcessAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function runActiveCleanupsLifo() {
  for (let i = ACTIVE_CLEANUPS.length - 1; i >= 0; i--) {
    const entry = ACTIVE_CLEANUPS[i];
    if (entry.done) continue;
    entry.done = true;
    try {
      entry.fn();
    } catch {
      /* continue running remaining cleanups */
    }
  }
}

function detachCleanupListeners() {
  for (const [sig, handler] of cleanupSignalHandlers.entries()) {
    process.off(sig, handler);
  }
  cleanupSignalHandlers.clear();
  if (cleanupExitHandler) {
    process.off('exit', cleanupExitHandler);
    cleanupExitHandler = null;
  }
}

function ensureCleanupListeners() {
  if (cleanupSignalHandlers.size === 0) {
    for (const sig of CLEANUP_SIGNALS) {
      const handler = () => {
        if (handlingCleanupSignal) return;
        handlingCleanupSignal = true;
        try {
          runActiveCleanupsLifo();
        } finally {
          detachCleanupListeners();
          const code = osConstants?.signals?.[sig];
          process.exit(typeof code === 'number' ? 128 + code : 1);
        }
      };
      cleanupSignalHandlers.set(sig, handler);
      process.on(sig, handler);
    }
  }
  if (!cleanupExitHandler) {
    cleanupExitHandler = () => {
      runActiveCleanupsLifo();
    };
    process.on('exit', cleanupExitHandler);
  }
}

// Registers a cleanup callback on the shared LIFO signal/exit stack.
// Returns `{ run, unregister }` so callers can either execute cleanup once or detach when already clean.
export function registerSignalCleanup(cleanupFn) {
  const entry = { fn: typeof cleanupFn === 'function' ? cleanupFn : () => {}, done: false };
  ACTIVE_CLEANUPS.push(entry);
  ensureCleanupListeners();
  const unregister = () => {
    const idx = ACTIVE_CLEANUPS.lastIndexOf(entry);
    if (idx !== -1) ACTIVE_CLEANUPS.splice(idx, 1);
    if (!handlingCleanupSignal && ACTIVE_CLEANUPS.length === 0) {
      detachCleanupListeners();
    }
  };
  const run = () => {
    unregister();
    if (!entry.done) {
      entry.done = true;
      entry.fn();
    }
  };
  return { run, unregister };
}

// Runs `fn` with a LIFO cleanup stack registered on process signals and exit, so nested
// temp-worktree or in-place proofs unwind cleanly without leaking listeners or worktrees.
export function withSignalCleanup(cleanupFn, fn) {
  const handle = registerSignalCleanup(cleanupFn);
  try {
    return fn();
  } finally {
    handle.run();
  }
}

export function writeWorktreeOwner(parentDir, repoRoot = null, { gitWorktree = true } = {}) {
  if (!parentDir) return;
  try {
    writeFileSync(
      join(parentDir, WORKTREE_OWNER_FILE),
      JSON.stringify({
        pid: process.pid,
        repo: repoRoot ? canonicalPath(repoRoot) : null,
        git_worktree: Boolean(repoRoot && gitWorktree),
        created_at: Date.now(),
      }),
      'utf8'
    );
  } catch {
    /* best-effort owner metadata */
  }
}

function readWorktreeOwner(parentDir) {
  try {
    const parsed = JSON.parse(readFileSync(join(parentDir, WORKTREE_OWNER_FILE), 'utf8'));
    if (!parsed || typeof parsed !== 'object') return null;
    return {
      pid: typeof parsed.pid === 'number' ? parsed.pid : null,
      repo: typeof parsed.repo === 'string' && parsed.repo.trim() ? parsed.repo.trim() : null,
      gitWorktree: parsed.git_worktree !== false,
    };
  } catch {
    return null;
  }
}

export function unlinkOneJunction(linkPath) {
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

export function unlinkWorktreeJunctions(wtRoot) {
  if (!wtRoot) return;
  for (const container of WORKSPACE_CONTAINERS) {
    const containerDir = join(wtRoot, container);
    let isLink = false;
    try {
      isLink = lstatSync(containerDir).isSymbolicLink();
    } catch {
      continue;
    }
    if (isLink) continue; // Top-level `packages` junction (e.g. NuGet): unlink below without recursing into target.
    try {
      for (const pkg of readdirSync(containerDir, { withFileTypes: true })) {
        if (!pkg.isDirectory()) continue;
        for (const dep of WORKSPACE_DEP_DIRS) {
          unlinkOneJunction(join(containerDir, pkg.name, dep));
        }
      }
    } catch {
      /* ignore */
    }
  }
  for (const top of STALE_WT_TOP_JUNCTIONS) {
    unlinkOneJunction(join(wtRoot, top));
  }
}

export function unlinkTempJunctions(parentDir) {
  const wtRoots = [join(parentDir, 'wt'), join(parentDir, 'work')];
  try {
    for (const sub of readdirSync(parentDir, { withFileTypes: true })) {
      if (sub.isDirectory()) {
        wtRoots.push(join(parentDir, sub.name, 'wt'), join(parentDir, sub.name, 'work'));
      }
    }
  } catch {
    /* ignore */
  }
  for (const wtRoot of wtRoots) {
    unlinkWorktreeJunctions(wtRoot);
  }
}

const STALE_PROOF_DIR_RE = /^foundry-(?:basewt|verifywt|mutatewt|stokeswt|stokes-sbx|stokes-wal)-/;
const GIT_WORKTREE_DIR_RE = /^foundry-(?:basewt|verifywt|mutatewt)-/;

export function sweepStaleProofWorktrees(maxAgeMs = 24 * 60 * 60 * 1000, tempRoot = tmpdir()) {
  let entries;
  try {
    entries = readdirSync(tempRoot, { withFileTypes: true });
  } catch {
    return 0;
  }
  const cutoff = Date.now() - maxAgeMs;
  let swept = 0;
  const pruneRepos = new Set();
  for (const e of entries) {
    if (!e.isDirectory() || !STALE_PROOF_DIR_RE.test(e.name)) continue;
    const full = join(tempRoot, e.name);
    try {
      const owner = readWorktreeOwner(full);
      const deadOwner = Boolean(owner && Number.isSafeInteger(owner.pid) && owner.pid > 0 && !isProcessAlive(owner.pid));
      if (!deadOwner && statSync(full).mtimeMs >= cutoff) continue;
      unlinkTempJunctions(full);
      rmSync(full, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      if (deadOwner && owner?.repo && owner.gitWorktree && GIT_WORKTREE_DIR_RE.test(e.name)) {
        pruneRepos.add(owner.repo);
      }
      swept++;
    } catch {
      /* ignore active or locked temp folder */
    }
  }
  for (const repo of pruneRepos) {
    if (existsSync(repo)) gitExec(['worktree', 'prune'], repo, 5000);
  }
  return swept;
}

const TAIL_BYTES = 512 * 1024;
export function readTailLines(filePath, maxBytes = TAIL_BYTES) {
  if (!filePath || !existsSync(filePath)) return [];
  const fd = openSync(filePath, 'r');
  try {
    const size = fstatSync(fd).size;
    const start = Math.max(0, size - maxBytes);
    const buf = Buffer.alloc(size - start);
    readSync(fd, buf, 0, buf.length, start);
    let lines = buf.toString('utf8').split('\n');
    if (start > 0) lines = lines.slice(1);
    return lines.filter((l) => l.trim());
  } finally {
    closeSync(fd);
  }
}

// Matches on the kernel marker shared by both rulesets (or the legacy ladder line for resumed sessions).
const LEGACY_RULESET_MARKER = 'Cut before adding. Apply the first rung that holds:';

export function transcriptHasRuleset(event = {}) {
  const tp = event.transcript_path || event.transcriptPath;
  if (typeof tp !== 'string' || !tp || !existsSync(tp)) return false;
  const needles = [Buffer.from(RULESET.split('\n')[2], 'utf8'), Buffer.from(LEGACY_RULESET_MARKER, 'utf8')];
  const minNeedle = Math.min(...needles.map((n) => n.length));
  const overlap = Math.max(...needles.map((n) => n.length));
  const chunkSize = 256 * 1024;
  let fd;
  try {
    fd = openSync(tp, 'r');
    const size = Math.min(fstatSync(fd).size, 32 * 1024 * 1024);
    if (size < minNeedle) return false;
    const buf = Buffer.allocUnsafe(chunkSize + overlap);
    let carry = 0;
    let offset = 0;
    while (offset < size) {
      const toRead = Math.min(chunkSize, size - offset);
      const n = readSync(fd, buf, carry, toRead, offset);
      if (n <= 0) break;
      const windowLen = carry + n;
      const view = buf.subarray(0, windowLen);
      if (needles.some((needle) => view.includes(needle))) return true;
      carry = Math.min(overlap, windowLen);
      buf.copy(buf, 0, windowLen - carry, windowLen);
      offset += n;
    }
    return false;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

const AG_USER_NEEDLE = Buffer.from('USER_INPUT', 'utf8');
const AG_SYS_NEEDLE = Buffer.from('SYSTEM_MESSAGE', 'utf8');

function antigravityHomeDir(env = process.env) {
  return env.ANTIGRAVITY_HOME || env.ANTIGRAVITY_APP_DATA_DIR || join(homedir(), '.gemini', 'antigravity');
}

function resolveAntigravityLogFile(rawPath, conversationId = null) {
  if (typeof rawPath === 'string' && rawPath.trim()) {
    const p = resolve(rawPath);
    if (existsSync(p)) {
      try {
        if (statSync(p).isFile()) return p;
      } catch {
        return null;
      }
      for (const name of ['transcript.jsonl', 'transcript_full.jsonl']) {
        const candidate = join(p, '.system_generated', 'logs', name);
        if (existsSync(candidate)) return candidate;
      }
    }
  }
  if (typeof conversationId === 'string' && /^[A-Za-z0-9._-]+$/.test(conversationId)) {
    const convDir = join(antigravityHomeDir(), 'brain', conversationId);
    if (existsSync(convDir)) {
      for (const name of ['transcript.jsonl', 'transcript_full.jsonl']) {
        const candidate = join(convDir, '.system_generated', 'logs', name);
        if (existsSync(candidate)) return candidate;
      }
    }
  }
  return null;
}

function findLastAntigravityTurnBoundary(
  rawPath,
  { conversationId = null, chunkBytes = 256 * 1024, maxScanBytes = 16 * 1024 * 1024 } = {}
) {
  const filePath = resolveAntigravityLogFile(rawPath, conversationId);
  if (!filePath) return null;
  let fd;
  try {
    fd = openSync(filePath, 'r');
    const size = fstatSync(fd).size;
    if (size <= 0) return null;
    const baseChunk = Math.max(4096, chunkBytes);
    const maxSingleLine = Math.max(baseChunk, 2 * 1024 * 1024);
    let cursorEnd = size;
    let windowBytes = baseChunk;
    let scannedBytes = 0;

    while (cursorEnd > 0 && scannedBytes <= maxScanBytes) {
      const chunkStart = Math.max(0, cursorEnd - windowBytes);
      const len = cursorEnd - chunkStart;
      const buf = Buffer.allocUnsafe(len);
      const bytesRead = readSync(fd, buf, 0, len, chunkStart);
      if (bytesRead <= 0) break;

      let scanStart = 0;
      if (chunkStart > 0) {
        const searchArea = buf.subarray(0, Math.max(0, bytesRead - 1));
        const firstNl = searchArea.indexOf(0x0a);
        if (firstNl === -1) {
          if (windowBytes < maxSingleLine) {
            windowBytes = Math.min(maxSingleLine, windowBytes * 2);
            continue;
          }
          scannedBytes += bytesRead;
          cursorEnd = chunkStart;
          windowBytes = baseChunk;
          continue;
        }
        scanStart = firstNl + 1;
      }

      const slice = buf.subarray(scanStart, bytesRead);
      if (slice.includes(AG_USER_NEEDLE) || slice.includes(AG_SYS_NEEDLE)) {
        let lastKey = null;
        let pos = 0;
        while (pos < slice.length) {
          const nl = slice.indexOf(0x0a, pos);
          const end = nl === -1 ? slice.length : nl;
          const lineOffset = chunkStart + scanStart + pos;
          const rawLine = slice.toString('utf8', pos, end).trim();
          pos = nl === -1 ? slice.length : nl + 1;
          if (!rawLine) continue;
          try {
            const row = JSON.parse(rawLine);
            const isBoundary =
              row.type === 'USER_INPUT' ||
              (row.type === 'SYSTEM_MESSAGE' && row.source !== 'SYSTEM_SDK');
            if (isBoundary) {
              const stepPart = typeof row.step_index === 'number' ? `s${row.step_index}-` : '';
              lastKey = `ag-turn-${stepPart}b${lineOffset}`;
            }
          } catch {
            /* skip malformed line */
          }
        }
        if (lastKey) return lastKey;
      }

      if (chunkStart === 0) break;
      const nextEnd = chunkStart + scanStart;
      scannedBytes += cursorEnd - nextEnd;
      cursorEnd = nextEnd;
      windowBytes = baseChunk;
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

export function turnKeyOf(event = {}, host = 'claude') {
  if (typeof event.prompt_id === 'string' && event.prompt_id) return event.prompt_id;
  if (typeof event.turn_id === 'string' && event.turn_id) return event.turn_id;
  if (host === 'antigravity') {
    const rawInv = event.invocationNum ?? event.invocation_num;
    const hasInv =
      (typeof rawInv === 'number' && Number.isFinite(rawInv)) ||
      (typeof rawInv === 'string' && rawInv.trim() !== '');
    const inv = hasInv ? String(rawInv).trim() : null;
    const boundary = findLastAntigravityTurnBoundary(event.transcriptPath || event.transcript_path, {
      conversationId: event.conversationId || event.conversation_id || null,
    });
    if (inv !== null && boundary) return `ag-inv-${inv}-${boundary}`;
    if (inv !== null) return `ag-inv-${inv}`;
    if (boundary) return boundary;
    if (typeof event.lastUserInput === 'string' && event.lastUserInput.trim()) {
      return `ag-${createHash('sha256').update(event.lastUserInput).digest('hex').slice(0, 12)}`;
    }
    return 'ag-turn-0';
  }
  const tp = event.transcript_path;
  if (tp && existsSync(tp)) {
    const lines = readTailLines(tp, 256 * 1024);
    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        const entry = JSON.parse(lines[i]);
        if (entry.type === 'user' && !entry.isSidechain && !entry.isMeta && (!entry.origin || entry.origin.kind === 'human')) {
          const c = entry.message?.content;
          const real =
            typeof c === 'string' ||
            (Array.isArray(c) && c.some((x) => x.type === 'text') && !c.some((x) => x.type === 'tool_result'));
          if (real) return String(entry.uuid || entry.timestamp || `line-${i}`);
        }
      } catch {
        /* continue */
      }
    }
  }
  return 'turn-default';
}

export function parseApplyPatch(text) {
  if (typeof text !== 'string' || !text.trim() || text.includes('\0')) return null;
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const ops = [];
  let current = null;
  let hunk = null;

  const flushHunk = () => {
    if (current && hunk && (hunk.oldLines.length || hunk.newLines.length)) {
      current.hunks.push(hunk);
    }
    hunk = null;
  };
  const flushOp = () => {
    flushHunk();
    if (current) ops.push(current);
    current = null;
  };

  for (const line of lines) {
    if (/^\s*\*\*\*\s+Begin Patch\s*$/.test(line)) continue;
    if (/^\s*\*\*\*\s+End Patch\s*$/.test(line)) {
      flushOp();
      break;
    }
    if (/^\s*\*\*\*\s+End of File\s*$/.test(line)) continue;
    const isContextInsideUpdate = current && current.kind === 'update' && hunk && line.startsWith(' ');
    if (!isContextInsideUpdate) {
      const addMatch = /^\s*\*\*\*\s+Add File:\s*(.+?)\s*$/.exec(line);
      if (addMatch) {
        flushOp();
        current = { kind: 'add', path: addMatch[1], to: addMatch[1], added: [], hunks: [] };
        continue;
      }
      const updateMatch = /^\s*\*\*\*\s+Update File:\s*(.+?)\s*$/.exec(line);
      if (updateMatch) {
        flushOp();
        current = { kind: 'update', path: updateMatch[1], to: updateMatch[1], added: [], hunks: [] };
        continue;
      }
      const moveMatch = /^\s*\*\*\*\s+Move to:\s*(.+?)\s*$/.exec(line);
      if (moveMatch && current && current.kind === 'update') {
        current.to = moveMatch[1];
        continue;
      }
      const delMatch = /^\s*\*\*\*\s+Delete File:\s*(.+?)\s*$/.exec(line);
      if (delMatch) {
        flushOp();
        current = { kind: 'delete', path: delMatch[1], to: delMatch[1], added: [], hunks: [] };
        continue;
      }
    }
    if (!current) continue;
    if (current.kind === 'add') {
      if (line.startsWith('+')) current.added.push(line.slice(1));
      continue;
    }
    if (current.kind === 'update') {
      if (line.startsWith('@@')) {
        flushHunk();
        hunk = { anchor: line.length > 3 ? line.slice(3) : null, oldLines: [], newLines: [] };
        continue;
      }
      if (!hunk && (line.startsWith(' ') || line.startsWith('-') || line.startsWith('+'))) {
        hunk = { anchor: null, oldLines: [], newLines: [] };
      }
      if (!hunk) continue;
      if (line.startsWith(' ')) {
        const body = line.slice(1);
        hunk.oldLines.push(body);
        hunk.newLines.push(body);
      } else if (line.startsWith('-')) {
        hunk.oldLines.push(line.slice(1));
      } else if (line.startsWith('+')) {
        hunk.newLines.push(line.slice(1));
      }
    }
  }
  flushOp();
  return ops.length ? ops : null;
}

export function applyHunksToSource(existing, hunks) {
  if (typeof existing !== 'string') return null;
  const normalized = existing.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  let cursor = 0;
  for (const hunk of hunks) {
    if (!hunk.oldLines.length) {
      lines.push(...hunk.newLines);
      cursor = lines.length;
      continue;
    }
    let found = -1;
    for (let i = cursor; i <= lines.length - hunk.oldLines.length; i++) {
      let ok = true;
      for (let j = 0; j < hunk.oldLines.length; j++) {
        if (lines[i + j] !== hunk.oldLines[j]) {
          ok = false;
          break;
        }
      }
      if (ok) {
        found = i;
        break;
      }
    }
    if (found === -1) return null;
    lines.splice(found, hunk.oldLines.length, ...hunk.newLines);
    cursor = found + hunk.newLines.length;
  }
  return lines.join('\n');
}

export function simulateSingleEdit(existing, oldStr, newStr, replaceAll = false) {
  if (typeof existing !== 'string' || typeof oldStr !== 'string' || !oldStr || typeof newStr !== 'string') {
    return null;
  }
  let parts = existing.split(oldStr);
  if (parts.length === 1) parts = existing.replace(/\r\n/g, '\n').split(oldStr);
  if (parts.length === 1 || (parts.length > 2 && !replaceAll)) return null;
  return parts.join(newStr);
}

export function simulateEdits(existing, edits) {
  let current = existing;
  for (const edit of edits) {
    const next = simulateSingleEdit(current, edit?.old_string ?? '', edit?.new_string ?? '', edit?.replace_all === true);
    if (next === null) return null;
    current = next;
  }
  return current;
}

const agFilePath = (args) =>
  [args.AbsolutePath, args.TargetFile, args.Path].find((v) => typeof v === 'string' && v.length > 0) ?? null;

export function normalizeCall(host, event = {}, projectDir = process.cwd()) {
  if (host === 'antigravity') {
    const tc = event.toolCall && typeof event.toolCall === 'object' ? event.toolCall : {};
    const name = String(tc.name || '');
    const args = tc.args && typeof tc.args === 'object' ? tc.args : {};
    if (name === 'run_command') {
      const cmdCwd = typeof args.Cwd === 'string' && isAbsolute(args.Cwd) ? args.Cwd : projectDir;
      return {
        host,
        tool: 'Bash',
        rawTool: name,
        input: { command: String(args.CommandLine ?? '') },
        cwd: cmdCwd,
        shell: process.platform === 'win32' ? 'powershell' : 'posix',
      };
    }
    if (name === 'write_file') {
      return {
        host,
        tool: 'Write',
        rawTool: name,
        input: {
          file_path: agFilePath(args),
          content: typeof args.Content === 'string' ? args.Content : '',
          append: args.Append === true,
        },
        cwd: projectDir,
      };
    }
    if (name === 'write_to_file') {
      return {
        host,
        tool: 'Write',
        rawTool: name,
        input: {
          file_path: agFilePath(args),
          content: typeof args.CodeContent === 'string' ? args.CodeContent : '',
          append: false,
        },
        cwd: projectDir,
      };
    }
    if (name === 'edit_file') {
      if (Array.isArray(args.Edits) && args.Edits.length > 0) {
        return {
          host,
          tool: 'MultiEdit',
          rawTool: name,
          input: {
            file_path: agFilePath(args),
            edits: args.Edits.map((e) => ({
              old_string: String(e?.Target ?? ''),
              new_string: String(e?.Replacement ?? ''),
              replace_all: true,
            })),
          },
          cwd: projectDir,
        };
      }
      return {
        host,
        tool: 'Edit',
        rawTool: name,
        input: {
          file_path: agFilePath(args),
          old_string: String(args.Target ?? ''),
          new_string: String(args.Replacement ?? ''),
          replace_all: true,
        },
        cwd: projectDir,
      };
    }
    if (name === 'replace_file_content') {
      if (Array.isArray(args.ReplacementChunks) && args.ReplacementChunks.length > 0) {
        return {
          host,
          tool: 'MultiEdit',
          rawTool: name,
          input: {
            file_path: agFilePath(args),
            edits: args.ReplacementChunks.map((c) => ({
              old_string: String(c?.TargetContent ?? ''),
              new_string: String(c?.ReplacementContent ?? ''),
              replace_all: c?.AllowMultiple === true,
            })),
          },
          cwd: projectDir,
        };
      }
      return {
        host,
        tool: 'Edit',
        rawTool: name,
        input: {
          file_path: agFilePath(args),
          old_string: String(args.TargetContent ?? ''),
          new_string: String(args.ReplacementContent ?? ''),
          replace_all: args.AllowMultiple === true,
        },
        cwd: projectDir,
      };
    }
    if (name === 'multi_replace_file_content') {
      const chunks = Array.isArray(args.ReplacementChunks) ? args.ReplacementChunks : [];
      return {
        host,
        tool: 'MultiEdit',
        rawTool: name,
        input: {
          file_path: agFilePath(args),
          edits: chunks.map((c) => ({
            old_string: String(c?.TargetContent ?? ''),
            new_string: String(c?.ReplacementContent ?? ''),
            replace_all: c?.AllowMultiple === true,
          })),
        },
        cwd: projectDir,
      };
    }
    return { host, tool: name, rawTool: name, input: args, cwd: projectDir };
  }

  const tool = String(event.tool_name || '');
  const ti = event.tool_input && typeof event.tool_input === 'object' ? event.tool_input : {};
  const cwd = typeof event.cwd === 'string' && event.cwd ? event.cwd : projectDir;
  const shell = tool === 'PowerShell' ? 'powershell' : tool === 'Bash' && process.platform !== 'win32' ? 'posix' : undefined;
  if (tool === 'apply_patch') {
    const patchText = [ti.patch, ti.input, ti.command, ti.content].find((v) => typeof v === 'string') ?? '';
    return {
      host,
      tool: 'apply_patch',
      rawTool: 'apply_patch',
      input: { ...ti, patch: patchText, command: patchText },
      cwd,
    };
  }
  return { host, tool, rawTool: tool, input: ti, cwd, shell };
}

// A Python notebook's code cells before and after a NotebookEdit, joined as one source. A notebook
// that does not parse gives the new cell alone; one in another language gives no code.
function notebookCode(text, input, newSource) {
  let nb = null;
  try {
    nb = JSON.parse(text);
  } catch {
    /* checked as the new cell alone */
  }
  const language = String(nb?.metadata?.kernelspec?.language ?? nb?.metadata?.language_info?.name ?? 'python');
  if (!/^python/i.test(language)) return { before: '', after: '' };
  const cells = Array.isArray(nb?.cells) ? nb.cells : [];
  const source = (c) => (Array.isArray(c?.source) ? c.source.join('') : String(c?.source ?? ''));
  const code = (list) => list.filter((c) => c?.cell_type === 'code').map(source).join('\n');
  const byIndex = /^cell-(\d+)$/.exec(String(input.cell_id ?? ''));
  let at = cells.findIndex((c) => c?.id !== undefined && c.id === input.cell_id);
  if (at < 0 && byIndex && Number(byIndex[1]) < cells.length) at = Number(byIndex[1]);
  const next = [...cells];
  if (input.edit_mode === 'insert') next.splice(at + 1, 0, { cell_type: input.cell_type ?? 'code', source: newSource });
  else if (input.edit_mode === 'delete') {
    if (at >= 0) next.splice(at, 1);
  } else if (at >= 0) next[at] = { ...cells[at], cell_type: input.cell_type ?? cells[at].cell_type, source: newSource };
  else next.push({ cell_type: input.cell_type ?? 'code', source: newSource });
  return { before: code(cells), after: code(next) };
}

const MUTATION_CACHE = new WeakMap();

function diskStamp(abs) {
  try {
    const st = lstatSync(abs);
    return st.isFile() ? `${st.mtimeMs}:${st.size}` : 'non-file';
  } catch {
    return 'missing';
  }
}

/**
 * Extract file mutations from any normalized call into uniform objects:
 * `{ kind: 'write'|'edit'|'delete', filePath, sourcePath, addedText, existingText, resultingText, isNewFile, append }`
 */
export function extractFileMutations(call) {
  if (call && typeof call === 'object') {
    const hit = MUTATION_CACHE.get(call);
    if (hit && hit.cwd === (call.cwd || process.cwd()) && hit.stamps.every(([abs, stamp]) => diskStamp(abs) === stamp)) {
      return hit.result;
    }
  }
  const stamps = [];
  const cwd = call?.cwd || process.cwd();
  const readDisk = (abs) => {
    stamps.push([abs, diskStamp(abs)]);
    try {
      if (existsSync(abs) && lstatSync(abs).isFile()) {
        return { exists: true, text: readFileSync(abs, 'utf8') };
      }
    } catch {
      /* treat unreadable as unknown */
    }
    return { exists: false, text: '' };
  };
  const memo = (result) => {
    if (call && typeof call === 'object') {
      MUTATION_CACHE.set(call, { cwd, stamps, result });
    }
    return result;
  };

  if (call?.tool === 'Write') {
    const raw = call.input?.file_path;
    if (typeof raw !== 'string' || !raw) return [];
    const abs = resolve(cwd, raw);
    const disk = readDisk(abs);
    const content = String(call.input?.content ?? '');
    const append = call.input?.append === true;
    const resultingText = append && disk.exists ? disk.text + content : content;
    return memo([
      {
        kind: disk.exists && append ? 'edit' : 'write',
        filePath: abs,
        sourcePath: abs,
        addedText: content,
        existingText: disk.exists ? disk.text : '',
        resultingText,
        isNewFile: !disk.exists,
        append,
        canLand: true,
      },
    ]);
  }

  if (call?.tool === 'Edit') {
    const raw = call.input?.file_path;
    if (typeof raw !== 'string' || !raw) return [];
    const abs = resolve(cwd, raw);
    const disk = readDisk(abs);
    const oldStr = String(call.input?.old_string ?? '');
    const newStr = String(call.input?.new_string ?? '');
    const simulated = disk.exists && oldStr ? simulateSingleEdit(disk.text, oldStr, newStr, call.input?.replace_all === true) : null;
    return memo([
      {
        kind: 'edit',
        filePath: abs,
        sourcePath: abs,
        addedText: newStr,
        existingText: disk.exists ? disk.text : oldStr,
        resultingText: simulated,
        isNewFile: false,
        append: false,
        canLand: !oldStr || simulated !== null,
      },
    ]);
  }

  if (call?.tool === 'MultiEdit') {
    const raw = call.input?.file_path;
    if (typeof raw !== 'string' || !raw) return [];
    const abs = resolve(cwd, raw);
    const disk = readDisk(abs);
    const edits = Array.isArray(call.input?.edits) ? call.input.edits : [];
    const addedText = edits.map((e) => String(e?.new_string ?? '')).join('\n');
    const simulated = disk.exists && edits.length ? simulateEdits(disk.text, edits) : null;
    return memo([
      {
        kind: 'edit',
        filePath: abs,
        sourcePath: abs,
        addedText,
        existingText: disk.exists ? disk.text : edits.map((e) => String(e?.old_string ?? '')).join('\n'),
        resultingText: simulated,
        isNewFile: false,
        append: false,
        canLand: !edits.length || simulated !== null,
      },
    ]);
  }

  if (call?.tool === 'NotebookEdit') {
    const raw = call.input?.notebook_path;
    if (typeof raw !== 'string' || !raw) return [];
    const abs = resolve(cwd, raw);
    const disk = readDisk(abs);
    const newSource = String(call.input?.new_source ?? '');
    const { before, after } = notebookCode(disk.text, call.input ?? {}, newSource);
    return memo([
      {
        kind: 'edit',
        filePath: abs,
        sourcePath: abs,
        addedText: newSource,
        existingText: before,
        resultingText: after,
        isNewFile: !disk.exists,
        append: false,
        canLand: true,
      },
    ]);
  }

  if (call?.tool === 'apply_patch') {
    const ops = parseApplyPatch(call.input?.patch ?? call.input?.command ?? '');
    if (!ops) return [];
    const out = [];
    for (const op of ops) {
      if (!op.path || /^[a-z][a-z0-9+.-]*:/i.test(op.path) && !/^[a-z]:[\\/]/i.test(op.path)) continue;
      const srcAbs = resolve(cwd, op.path);
      const dstAbs = resolve(cwd, op.to || op.path);
      if (op.kind === 'delete') {
        const disk = readDisk(srcAbs);
        out.push({
          kind: 'delete',
          filePath: srcAbs,
          sourcePath: srcAbs,
          addedText: '',
          existingText: disk.text,
          resultingText: '',
          isNewFile: false,
          append: false,
          canLand: disk.exists,
        });
      } else if (op.kind === 'add') {
        const disk = readDisk(dstAbs);
        const body = op.added.length ? `${op.added.join('\n')}\n` : '';
        out.push({
          kind: 'write',
          filePath: dstAbs,
          sourcePath: dstAbs,
          addedText: body,
          existingText: disk.text,
          resultingText: body,
          isNewFile: !disk.exists,
          append: false,
          canLand: true,
        });
      } else if (op.kind === 'update') {
        const disk = readDisk(srcAbs);
        const reconstructed = disk.exists ? applyHunksToSource(disk.text, op.hunks) : null;
        const addedText = op.hunks.map((h) => h.newLines.join('\n')).join('\n');
        out.push({
          kind: 'edit',
          filePath: dstAbs,
          sourcePath: srcAbs,
          addedText,
          existingText: disk.exists ? disk.text : op.hunks.map((h) => h.oldLines.join('\n')).join('\n'),
          resultingText: reconstructed,
          isNewFile: false,
          append: false,
          canLand: reconstructed !== null,
        });
      }
    }
    return memo(out);
  }

  return [];
}

export function gitExec(args, cwd, timeoutMs = 3000) {
  if (!cwd) return null;
  const budget = Math.max(timeoutMs, Number.parseInt(process.env.FOUNDRY_GIT_TIMEOUT_MS || '0', 10) || 0);
  const fullArgs = Array.isArray(args) && args[0] !== '--no-replace-objects' ? ['--no-replace-objects', ...args] : args;
  try {
    return execFileSync('git', fullArgs, {
      cwd,
      encoding: 'utf8',
      timeout: budget,
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...process.env, GIT_NO_REPLACE_OBJECTS: '1' },
    });
  } catch {
    return null;
  }
}

export function compactReason(obj) {
  return JSON.stringify({ foundry: 'deny', ...obj });
}

export function writeSessionOutput(host, hookEvent, text) {
  if (host === 'antigravity') {
    const out = text ? { injectSteps: [{ systemMessage: { systemMessage: text } }] } : {};
    process.stdout.write(JSON.stringify(out));
    return;
  }
  if (!text) return;
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: hookEvent,
        additionalContext: text,
      },
    })
  );
}

export function writePreToolDecision(host, denialObjOrNull, notice = '', updatedInput = null) {
  if (denialObjOrNull) {
    const reason = typeof denialObjOrNull === 'string' ? denialObjOrNull : compactReason(denialObjOrNull);
    if (host === 'antigravity') {
      process.stdout.write(JSON.stringify({ decision: 'deny', reason }));
    } else {
      process.stdout.write(
        JSON.stringify({
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'deny',
            permissionDecisionReason: reason,
          },
        })
      );
    }
    return;
  }
  if (host === 'antigravity') {
    const commandLine = typeof updatedInput?.command === 'string' ? updatedInput.command : null;
    process.stdout.write(
      JSON.stringify(commandLine ? { decision: 'allow', overwrite: { CommandLine: commandLine } } : { decision: 'allow' })
    );
  } else if (host === 'claude' && updatedInput && typeof updatedInput === 'object') {
    process.stdout.write(
      JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'allow',
          updatedInput,
          ...(notice ? { additionalContext: notice } : {}),
        },
      })
    );
  } else if (notice) {
    process.stdout.write(
      JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          additionalContext: notice,
        },
      })
    );
  }
}

export function writeStopDecision(host, blockObjOrNull) {
  if (!blockObjOrNull) {
    if (host === 'antigravity') process.stdout.write('{}');
    return;
  }
  const reason = typeof blockObjOrNull === 'string' ? blockObjOrNull : JSON.stringify({ foundry: 'stop-gate', ...blockObjOrNull });
  if (host === 'antigravity') {
    process.stdout.write(JSON.stringify({ decision: 'continue', reason }));
  } else {
    process.stdout.write(JSON.stringify({ decision: 'block', reason }));
  }
}
