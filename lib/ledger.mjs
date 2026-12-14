// Unified Single-Ledger Task & DAG/Wave Roadmap Engine on ROADMAP.jsonl.
//  - ROADMAP.jsonl is the sole ledger (in_progress -> planned_touches = scope, verify[] = acceptance, base_head sealed on open)
//  - `get` maps directly to `show`
//  - compact JSON responses
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import path, { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkGitIntegrity, checkLiveScope, collectOverridesForAudit, contentMark, isTestFile, liveCodeChecks, matchScope, OLDER_ARCHIVE_RE, untouchedPreexisting } from './code-checks.mjs';
import { isFailureDetailLine, isFailureHeaderLine, isKeepLine, unwrapCommand } from './compressor.mjs';
import {
  FOUNDRY_CLI,
  gitExec,
  isLinkedWorktreeCheckout,
  pluginDataDir,
  repoHash,
  resolveCheckoutRoot,
  resolveLedgerRoot,
  safeWriteFileSync,
} from './host-adapter.mjs';
import { buildPlannedTouchesMiniMap, buildScopeOutlines } from './impact.mjs';
import { collectDiffMutants, evaluateDiffMutations, formatMutationClaim } from './mutator.mjs';
import {
  captureTaskSeal,
  clearTaskSeal,
  configureRepoSeal,
  hasRepoSealFile,
  listRepoSeal,
  recordPostToolSealCheck,
  refreshLedgerSeal,
  verifyLedgerSeal,
  verifyRepoSeal,
} from './seal.mjs';
import {
  ARCHIVE_FILE,
  archivePath,
  checkRoadmapGuard,
  clearWorktreeBinding,
  CURRENT_ROADMAP_FORMAT,
  formatOpenTaskEntry,
  isFormatMeta,
  openTask,
  readEntries,
  readRoadmapFile,
  readWorktreeBinding,
  resolvedRepo,
  ROADMAP_FILE,
  ROADMAP_FORMAT_KEY,
  roadmapPath,
  scanRoadmapFileLenient,
  splitVerifySteps,
  worktreeBindingPluginPath,
  worktreeGitMetaDir,
} from './roadmap-reader.mjs';
import { hiddenIn, nameHidden } from './unicode-guard.mjs';

export {
  ARCHIVE_FILE,
  archivePath,
  checkRoadmapGuard,
  clearWorktreeBinding,
  collectDiffMutants,
  CURRENT_ROADMAP_FORMAT,
  formatMutationClaim,
  formatOpenTaskEntry,
  isFormatMeta,
  isLinkedWorktreeCheckout,
  openTask,
  readEntries,
  readRoadmapFile,
  readWorktreeBinding,
  resolveCheckoutRoot,
  resolveLedgerRoot,
  ROADMAP_FILE,
  ROADMAP_FORMAT_KEY,
  roadmapPath,
  splitVerifySteps,
  captureTaskSeal,
  clearTaskSeal,
  configureRepoSeal,
  hasRepoSealFile,
  listRepoSeal,
  recordPostToolSealCheck,
  verifyLedgerSeal,
  verifyRepoSeal,
};

export const VALID_STATUSES = new Set(['planned', 'in_progress', 'completed', 'done', 'deferred', 'blocked', 'cancelled']);
export const TERMINAL_STATUSES = new Set(['completed', 'done', 'cancelled']);
const SETTABLE_STATUSES = [...VALID_STATUSES].filter((s) => s !== 'completed').join('|');
export const PRIORITY_WEIGHT = { critical: 4, high: 3, medium: 2, low: 1 };

export const MIN_VERIFY_TIMEOUT_MS = 1_000;
export const MAX_VERIFY_TIMEOUT_MS = 86_400_000;
export const DEFAULT_VERIFY_TIMEOUT_MS = 300_000;
const VERIFY_OUTPUT_TAIL_CHARS = 2_000;
// eslint-disable-next-line no-control-regex -- strip ANSI CSI/OSC sequences from bounded verify output
const VERIFY_ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*(?:\x07|\x1b\\)/g;
const cancelLine = (id) => `${FOUNDRY_CLI} task update-status --id ${id} --status cancelled`;

// An Error the CLI prints as { ok: false, code, error, ...details }; USAGE_ERROR exits 2, the rest 1.
export function codedError(code, message, details = {}) {
  const err = new Error(message);
  err.code = code;
  if (Object.keys(details).length) err.details = details;
  return err;
}
const usageError = (message) => codedError('USAGE_ERROR', message);
const notFound = (id) => codedError('ENTRY_NOT_FOUND', `Entry ${id} not found in ROADMAP.jsonl`, { id: String(id) });

export function parsePositiveIntFlag(flagName, rawValue) {
  if (typeof rawValue === 'number' && Number.isSafeInteger(rawValue) && rawValue >= 1) return rawValue;
  if (typeof rawValue === 'string') {
    const trimmed = rawValue.trim();
    if (/^\d+$/.test(trimmed)) {
      const n = Number(trimmed);
      if (Number.isSafeInteger(n) && n >= 1) return n;
    }
  }
  throw usageError(`${flagName} needs a whole number of at least 1, got ${JSON.stringify(rawValue)}`);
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

// Same shape as spawnSync's result. A runner that dies or prints no result is a failure, never a pass.
function spawnVerifyOnWindows(command, cwd, timeoutMs, env) {
  const res = spawnSync(process.execPath, [VERIFY_RUNNER], {
    env,
    input: JSON.stringify({ command, cwd, timeoutMs }),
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
// On Windows the whole process tree is killed at the deadline.
export function spawnShellBounded(command, cwd, timeoutMs, env) {
  return process.platform === 'win32'
    ? spawnVerifyOnWindows(command, cwd, timeoutMs, env)
    : spawnSync(command, {
        cwd,
        env,
        shell: true,
        encoding: 'utf8',
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: 16 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
}

function buildVerifyEnv(cwd) {
  const { NODE_TEST_CONTEXT: _nested, ...env } = process.env;
  const binDirs = [];
  const win = process.platform === 'win32';
  for (const venvName of ['.venv', 'venv', '.pixi/envs/default']) {
    const cand = join(resolve(cwd), venvName, win ? 'Scripts' : 'bin');
    if (existsSync(cand)) binDirs.push(cand);
  }
  const nmBin = join(resolve(cwd), 'node_modules', '.bin');
  if (existsSync(nmBin)) binDirs.push(nmBin);
  if (binDirs.length > 0) {
    const pathKey = Object.keys(env).find((k) => k.toLowerCase() === 'path') || 'PATH';
    const sep = win ? ';' : ':';
    env[pathKey] = [...binDirs, env[pathKey] || ''].filter(Boolean).join(sep);
  }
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

// ---------------------------------------------------------------------------
// Per-Project Bakery Lock (Windows/POSIX safe, zero external deps)
// ---------------------------------------------------------------------------

export function bindWorktreeTask(wtRoot, { taskId, ledgerRoot, branch = null }) {
  const checkout = resolveCheckoutRoot(wtRoot);
  const record = {
    task_id: String(taskId),
    worktree: resolvedRepo(checkout),
    ledger_root: resolvedRepo(ledgerRoot || resolveLedgerRoot(checkout)),
    branch,
    bound_at: new Date().toISOString(),
  };
  const serialized = JSON.stringify(record);
  safeWriteFileSync(worktreeBindingPluginPath(checkout), serialized);
  const metaDir = worktreeGitMetaDir(checkout);
  if (metaDir) {
    try {
      safeWriteFileSync(join(metaDir, 'foundry-task.json'), serialized);
    } catch {
      /* optional gitdir copy */
    }
  }
  return record;
}

export function resolveTaskTargetRoot(ledgerRoot, entry, fallbackRoot = ledgerRoot) {
  const baseLedger = resolveLedgerRoot(ledgerRoot || process.cwd());
  if (entry && typeof entry.worktree === 'string' && entry.worktree.trim()) {
    const wtRoot = resolve(baseLedger, entry.worktree.trim());
    let existsDir = false;
    try {
      existsDir = existsSync(wtRoot) && statSync(wtRoot).isDirectory();
    } catch {
      existsDir = false;
    }
    if (!existsDir) {
      clearWorktreeBinding(wtRoot, entry.id ?? null);
      const err = new Error(`Worktree directory for task ${entry.id ?? 'unknown'} does not exist: ${wtRoot}`);
      err.code = 'WORKTREE_MISSING';
      err.task_id = entry.id != null ? String(entry.id) : null;
      err.worktree = wtRoot;
      throw err;
    }
    return wtRoot;
  }
  return resolve(fallbackRoot || baseLedger);
}

export function lockPathForRoot(root) {
  const digest = createHash('sha256').update(resolvedRepo(resolveLedgerRoot(root))).digest('hex').slice(0, 24);
  return join(tmpdir(), `foundry-roadmap-${digest}.lock`);
}

function sleepSync(ms) {
  if (ms <= 0) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function processAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export function withRoadmapLock(root, fn, { waitMs = 3000, retryMs = 25, staleMs = 30000 } = {}) {
  const lockDir = lockPathForRoot(root);
  const token = randomBytes(12).toString('hex');
  const claimDir = join(lockDir, `claim-${process.pid}-${token}`);
  const started = Date.now();

  mkdirSync(lockDir, { recursive: true });
  mkdirSync(claimDir, { recursive: true });
  writeFileSync(join(claimDir, 'owner.json'), JSON.stringify({ pid: process.pid, at: started, token }), 'utf8');

  try {
    while (true) {
      let contenders = [];
      try {
        contenders = readdirSync(lockDir, { withFileTypes: true })
          .filter((d) => d.isDirectory() && d.name.startsWith('claim-'))
          .map((d) => join(lockDir, d.name));
      } catch {
        contenders = [];
      }

      const active = [];
      for (const c of contenders) {
        if (c === claimDir) {
          active.push({ dir: c, at: started, token });
          continue;
        }
        try {
          const owner = JSON.parse(readFileSync(join(c, 'owner.json'), 'utf8'));
          if (!processAlive(owner.pid) || Date.now() - (owner.at || 0) > staleMs) {
            rmSync(c, { recursive: true, force: true });
            continue;
          }
          active.push({ dir: c, at: owner.at || 0, token: owner.token || '' });
        } catch {
          try {
            if (Date.now() - statSync(c).mtimeMs > staleMs) rmSync(c, { recursive: true, force: true });
          } catch {
            /* ignore */
          }
        }
      }

      active.sort((a, b) => a.at - b.at || a.token.localeCompare(b.token));
      if (!active.length || active[0].dir === claimDir) {
        return fn();
      }
      const elapsed = Date.now() - started;
      if (elapsed >= waitMs) {
        const err = new Error(`Timed out after ${waitMs}ms waiting for ROADMAP.jsonl lock`);
        err.code = 'FOUNDRY_ROADMAP_LOCK_TIMEOUT';
        throw err;
      }
      sleepSync(Math.min(retryMs, waitMs - elapsed));
    }
  } finally {
    rmSync(claimDir, { recursive: true, force: true });
    try {
      const rem = readdirSync(lockDir);
      if (!rem.length) rmSync(lockDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}

// ---------------------------------------------------------------------------
// ROADMAP.jsonl Writer (reader & direct-edit guard live in roadmap-reader.mjs)
// ---------------------------------------------------------------------------

export function writeEntries(root, entries, { keepMeta = true, beforeArchiveSha } = {}) {
  const file = roadmapPath(root);
  const sealCheck = verifyLedgerSeal(root, { beforeArchiveSha, latch: true });
  if (!sealCheck.ok) {
    throw codedError(sealCheck.code, sealCheck.error, {
      ...(sealCheck.corrupt ? { corrupt: true } : {}),
      tampered: sealCheck.tampered,
      control_tampered: sealCheck.control_tampered,
      fix: sealCheck.fix,
    });
  }
  const prev = existsSync(file) ? readRoadmapFile(file) : { hasMeta: keepMeta, format: CURRENT_ROADMAP_FORMAT };
  const outLines = [];
  if (prev.hasMeta || keepMeta) {
    // An existing header keeps its key: a Foundry that predates this one reads no other.
    outLines.push(JSON.stringify({ [prev.metaKey || ROADMAP_FORMAT_KEY]: prev.format || CURRENT_ROADMAP_FORMAT }));
  }
  for (const entry of entries) {
    if (!entry || typeof entry.id !== 'string' || !entry.id.trim()) {
      throw new Error('Refusing to write ROADMAP.jsonl entry without string id');
    }
    outLines.push(JSON.stringify(entry));
  }
  const serialized = `${outLines.join('\n')}\n`;
  // Parse-after-serialize sanity gate before touching disk
  for (const l of outLines) JSON.parse(l);
  safeWriteFileSync(file, serialized);
  refreshLedgerSeal(root, {
    beforeRoadmapSha: sealCheck.roadmapSha,
    beforeArchiveSha: beforeArchiveSha !== undefined ? beforeArchiveSha : sealCheck.archiveSha,
  });
}

// The entries of an archive an earlier layout left in another dot-folder beside the ledger. Read
// only while no archive exists yet, only when there is exactly one, and never moved or deleted.
function olderArchiveEntries(root) {
  try {
    const dir = resolveLedgerRoot(root);
    const found = readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && d.name.startsWith('.') && d.name !== '.git')
      .map((d) => join(dir, d.name, 'archive.jsonl'))
      .filter((file) => existsSync(file));
    if (found.length !== 1) return [];
    const older = readRoadmapFile(found[0]);
    return older.hasMeta ? older.entries : [];
  } catch {
    return [];
  }
}

function readArchivedEntries(root) {
  const arch = archivePath(root);
  if (existsSync(arch)) {
    try {
      return readRoadmapFile(arch).entries;
    } catch {
      return [];
    }
  }
  return olderArchiveEntries(root);
}

export function nextEntryId(entries, archived = []) {
  let max = 0;
  for (const e of [...entries, ...archived]) {
    const n = Number.parseInt(String(e.id || '').replace(/\D+/g, ''), 10);
    if (Number.isFinite(n) && n > max) max = n;
  }
  return String(max + 1).padStart(3, '0');
}

// ---------------------------------------------------------------------------
// treeState against base_head, and verify[] Step Sealing
// ---------------------------------------------------------------------------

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

/**
 * Working-tree + committed changes digest anchored at `baseHead` (sealed on task start).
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
    const stageRaw = gitExec(['ls-files', '-s', '-z', '--', ...changedFiles], root) ?? '';
    for (const rec of stageRaw.split('\0').filter(Boolean)) {
      const tab = rec.indexOf('\t');
      if (tab === -1) continue;
      const mode = rec.slice(0, tab).trim().split(/\s+/)[0];
      const rel = rec.slice(tab + 1);
      if (mode && rel) indexModes.set(rel, mode);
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

function proofFilePath(root, taskId) {
  const safeTask = String(taskId || 'none').replace(/[^a-zA-Z0-9_-]/g, '_');
  return join(pluginDataDir(), 'proofs', `${repoHash(resolveLedgerRoot(root))}-${safeTask}.json`);
}

export function readTaskProof(root, taskId) {
  const p = proofFilePath(root, taskId);
  if (!existsSync(p)) return null;
  try {
    const parsed = JSON.parse(readFileSync(p, 'utf8'));
    return parsed && parsed.task_id === String(taskId) ? parsed : null;
  } catch {
    return null;
  }
}

export function writeTaskProof(root, taskId, updater) {
  const id = String(taskId);
  const p = proofFilePath(root, id);
  const current = readTaskProof(root, id) ?? {
    task_id: id,
    steps: {},
    partial_runs: [],
    close_failures: [],
    last_stop_stamp: null,
    failure_window: [],
  };
  const next = typeof updater === 'function' ? updater(current) : { ...current, ...updater, task_id: id };
  safeWriteFileSync(p, JSON.stringify(next));
  return next;
}

export function clearTaskProof(root, taskId) {
  rmSync(proofFilePath(root, taskId), { force: true });
}

const normCmd = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();

export function isTaskVerifyCommand(task, rawCommand) {
  if (!task?.verify?.length) return false;
  const cmd = normCmd(unwrapCommand(rawCommand));
  if (!cmd || /\bfoundry(?:\.mjs)?\s+task\s+(?:close|finish)\b/.test(cmd)) return false;
  const steps = task.verify;
  if (cmd === normCmd(steps.join(' && '))) return true;
  const cmdParts = splitVerifySteps(cmd).map(normCmd);
  return steps.some((step) => {
    const ns = normCmd(step);
    return cmd === ns || cmdParts.includes(ns) || cmd.startsWith(`${ns} `) || cmd.startsWith(`${ns}\t`);
  });
}

const LOOP_ERROR_SIGNAL_RE =
  /\b(?:ERR(?:OR)?|FAIL(?:URE|ED)?|CRITICAL|panic|fatal|Traceback|AssertionError|TypeError|ReferenceError|SyntaxError|RangeError|URIError|ENOENT|EACCES|ECONNREFUSED|ECONNRESET|ETIMEDOUT|segmentation fault|permission denied|cannot find|not found|no such file|timed out|syntax error|unexpected token)\b|(?:Error|Exception)\b/i;
const LOOP_ZERO_COUNT_RE =
  /\b(?:0|no)\s+(?:\w+\s+){0,2}?(?:fail\w*|error\w*)\b|\b(?:fail\w*|error\w*)\s*[:=]\s*0\b(?![ \t]*\w)|\b(?:fail\w*|error\w*)[ \t]+0[ \t]*(?=\r?\n|$)/gi;
const SILENT_PROBE_RE =
  /^(?:(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*(?:rg|ripgrep|grep|egrep|fgrep|diff|test|\[|\[\[|which|where(?:\.exe)?|command\s+-v|git\s+(?:check-ignore|grep|diff)))(?:\s|$)/i;

function stripExecutionEnvelope(rawText) {
  return String(rawText ?? '')
    .replace(VERIFY_ANSI_RE, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/(?:\n|^)\[\[foundry:exit=[^\]]*\]\][ \t]*$/g, '')
    .replace(/^\s*(?:Chunk ID|Wall time|Original token count|Total output lines):.*$/gim, '')
    .replace(/^\s*(?:Process|Command) exited with code -?\d+\.?\s*$/gim, '')
    .replace(/^\s*(?:Command failed with )?exit code:?\s*-?\d+:?[ \t]*/gim, '')
    .replace(/^\s*Output:\s*$/gim, '')
    .trim();
}

export function hasRealErrorSignal(cleanOutput) {
  const text = String(cleanOutput ?? '').trim();
  if (!text) return false;
  const scrubbed = text.replace(LOOP_ZERO_COUNT_RE, '');
  return LOOP_ERROR_SIGNAL_RE.test(scrubbed);
}

export function isSilentProbeFailure(rawCommand, exitCode, cleanOutput) {
  if (exitCode !== 1) return false;
  const cmd = normCmd(unwrapCommand(rawCommand));
  if (!cmd) return false;
  const segments = cmd
    .split(/&&|\|\||;|\|/)
    .map((s) => s.trim())
    .filter(Boolean);
  const tail = segments.at(-1) || cmd;
  if (!SILENT_PROBE_RE.test(tail)) return false;
  if (/^(?:diff|git\s+diff)(?:\s|$)/i.test(tail)) return true;
  return !hasRealErrorSignal(cleanOutput);
}

export function computeErrorFingerprint(cleanOutput, command, exitCode) {
  const lines = String(cleanOutput ?? '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  const signalLines = lines.filter((l) => LOOP_ERROR_SIGNAL_RE.test(l.replace(LOOP_ZERO_COUNT_RE, '')));
  const chosen = (signalLines.length ? signalLines : lines).slice(0, 8);
  const normalized = chosen.length
    ? chosen
        .map((l) =>
          l
            .replace(/\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?\b/g, '#ts')
            .replace(/0x[0-9a-f]+/gi, '0x#')
            .replace(/:\d+(?::\d+)?\b/g, ':#')
            .replace(/\b\d+(?:\.\d+)?\s*(?:ms|s)\b/g, '#t')
        )
        .join('\n')
    : `cmd:${normCmd(command)}:exit:${exitCode ?? 1}`;
  return createHash('sha256').update(normalized, 'utf8').digest('hex').slice(0, 12);
}

/**
 * Factual single-line (<40 token) loop-meter without prescriptive msg or git diff.
 * Emits ONLY on A->A (same tree_digest repeat), A->B->A (tree oscillation), or >=3 distinct
 * tree_digests failing with the identical error_fingerprint.
 */
function readGitHeadDirect(root) {
  try {
    const dotGit = join(resolve(root), '.git');
    if (!existsSync(dotGit)) return null;
    let gitDir = dotGit;
    if (statSync(dotGit).isFile()) {
      const m = /^gitdir:\s*(.+)$/im.exec(readFileSync(dotGit, 'utf8'));
      if (m) gitDir = resolve(root, m[1].trim());
    }
    const headTxt = readFileSync(join(gitDir, 'HEAD'), 'utf8').trim();
    if (!headTxt.startsWith('ref:')) return /^[0-9a-f]{40}$/i.test(headTxt) ? headTxt : null;
    const refRel = headTxt.slice(4).trim();
    const loose = join(gitDir, refRel);
    if (existsSync(loose)) return readFileSync(loose, 'utf8').trim();
    const commondirFile = join(gitDir, 'commondir');
    const commonDir = existsSync(commondirFile) ? resolve(gitDir, readFileSync(commondirFile, 'utf8').trim()) : gitDir;
    const commonLoose = join(commonDir, refRel);
    if (existsSync(commonLoose)) return readFileSync(commonLoose, 'utf8').trim();
    const packed = join(commonDir, 'packed-refs');
    if (existsSync(packed)) {
      const suffix = ` ${refRel}`;
      const line = readFileSync(packed, 'utf8').split(/\r?\n/).find((l) => !l.startsWith('#') && l.endsWith(suffix));
      if (line) return line.split(' ')[0];
    }
  } catch {
    /* fall through to git rev-parse */
  }
  return gitExec(['rev-parse', 'HEAD'], root)?.trim() ?? null;
}

function fastLoopTreeDigest(root) {
  const head = readGitHeadDirect(root);
  const statusRaw = gitExec(['status', '--porcelain=v1', '-z', '--untracked-files=normal'], root);
  if (!head || statusRaw === null) return 'no-git';
  const recs = statusRaw.split('\0').filter(Boolean);
  const paths = [];
  for (let i = 0; i < recs.length; i++) {
    const rec = recs[i];
    const xy = rec.slice(0, 2);
    const rel = rec.slice(3);
    if (xy[0] === 'R' || xy[0] === 'C') i++;
    if (rel && !isSharedLedgerPath(rel)) paths.push(rel);
  }
  paths.sort();
  const hash = createHash('sha256');
  hash.update(`HEAD:${head}\n`);
  for (const rel of paths) {
    const full = resolve(root, rel);
    try {
      if (existsSync(full) && lstatSync(full).isFile()) {
        hash.update(`F:${rel}:${createHash('sha256').update(readFileSync(full)).digest('hex')}\n`);
      } else {
        hash.update(`D:${rel}\n`);
      }
    } catch {
      hash.update(`U:${rel}\n`);
    }
  }
  return hash.digest('hex').slice(0, 16);
}

export function evaluateLoopMeter(
  root,
  { task = null, command = '', ok = true, exitCode = 0, interrupted = false, outputText = '', sessionKey = 'default' } = {}
) {
  const cmdKey = normCmd(unwrapCommand(command));
  if (!cmdKey || interrupted) return null;

  const proofKey = task?.id ? String(task.id) : `adhoc-${String(sessionKey || 'default')}`;
  const isVerify = isTaskVerifyCommand(task, command);

  if (ok) {
    const existing = readTaskProof(root, proofKey);
    const prevWin = Array.isArray(existing?.failure_window) ? existing.failure_window : [];
    if (prevWin.length) {
      const matchedVerifySteps = task?.verify?.length
        ? (() => {
            const steps = task.verify.map(normCmd).filter(Boolean);
            const fullJoined = normCmd(steps.join(' && '));
            if (cmdKey === fullJoined) return steps;
            const cmdParts = splitVerifySteps(cmdKey).map(normCmd);
            return steps.filter((ns) => cmdKey === ns || cmdParts.includes(ns));
          })()
        : [];
      const shouldClear = (e) =>
        e.cmd === cmdKey || matchedVerifySteps.some((ns) => e.cmd === ns || e.cmd.startsWith(`${ns} `));
      if (prevWin.some(shouldClear)) {
        writeTaskProof(root, proofKey, (prev) => ({
          ...prev,
          failure_window: (prev.failure_window ?? []).filter((e) => !shouldClear(e)),
        }));
      }
    }
    return null;
  }

  const cleanBody = stripExecutionEnvelope(outputText);
  if (!isVerify) {
    if (isSilentProbeFailure(command, exitCode, cleanBody)) return null;
    if (!hasRealErrorSignal(cleanBody)) return null;
  }

  const digest = fastLoopTreeDigest(root);
  const errFp = computeErrorFingerprint(cleanBody, cmdKey, exitCode);
  const entry = {
    cmd: cmdKey,
    tree_digest: digest,
    error_fingerprint: errFp,
    exit_code: typeof exitCode === 'number' ? exitCode : 1,
  };

  const updated = writeTaskProof(root, proofKey, (prev) => ({
    ...prev,
    failure_window: [...(Array.isArray(prev.failure_window) ? prev.failure_window : []), entry].slice(-12),
  }));

  const win = updated.failure_window;
  const n = win.length;
  const cur = win[n - 1];

  const isOscillation =
    n >= 3 &&
    win[n - 3].tree_digest === cur.tree_digest &&
    win[n - 2].tree_digest !== cur.tree_digest &&
    (win[n - 3].cmd === cur.cmd || win[n - 3].error_fingerprint === cur.error_fingerprint);
  let sameTreeStreak = 1;
  let isSameTreeRepeat = false;
  for (let i = n - 2; i >= 0 && win[i].tree_digest === cur.tree_digest; i--) {
    sameTreeStreak++;
    if (win[i].cmd === cur.cmd || win[i].error_fingerprint === cur.error_fingerprint) {
      isSameTreeRepeat = true;
    }
  }
  const sameFpEntries = win.filter((e) => e.error_fingerprint === cur.error_fingerprint);
  const distinctTreesForFp = new Set(sameFpEntries.map((e) => e.tree_digest)).size;

  let pattern = null;
  let failures = 0;
  let trees = 1;

  if (isOscillation) {
    pattern = 'A->B->A';
    failures = 3;
    trees = 2;
  } else if (distinctTreesForFp >= 3) {
    pattern = 'same_error';
    failures = sameFpEntries.length;
    trees = distinctTreesForFp;
  } else if (isSameTreeRepeat) {
    pattern = 'A->A';
    failures = sameTreeStreak;
    trees = 1;
  }

  if (!pattern) return null;

  return JSON.stringify({
    foundry: 'loop-meter',
    pattern,
    failures,
    trees,
    tree_digest: digest,
    error_fingerprint: errFp,
    exit_code: cur.exit_code,
  });
}

export function recordVerificationRun(root, task, rawCommand, ok) {
  if (!task?.id || !task.verify?.length) return null;
  const cmd = normCmd(unwrapCommand(rawCommand));
  if (!cmd || /\bfoundry(?:\.mjs)?\s+task\s+(?:close|finish)\b/.test(cmd)) return null;

  const steps = task.verify;
  const fullJoined = normCmd(steps.join(' && '));
  const cmdParts = splitVerifySteps(cmd).map(normCmd);

  const matched =
    cmd === fullJoined
      ? steps
      : steps.filter((step) => {
          const ns = normCmd(step);
          return cmd === ns || cmdParts.includes(ns);
        });
  const narrowed = !matched.length
    ? steps.find((step) => {
        const ns = normCmd(step);
        return cmd.startsWith(`${ns} `) || cmd.startsWith(`${ns}\t`);
      })
    : null;
  if (!matched.length && !narrowed) return null;

  const state = treeState(root, task.base_head);
  const at = new Date().toISOString();
  return writeTaskProof(root, task.id, (prev) => {
    const nextSteps = { ...(prev.steps ?? {}) };
    for (const step of matched) {
      nextSteps[step] = {
        status: ok ? 'verified' : 'failed',
        tree_digest: state.digest,
        base_head: state.base_head,
        at,
      };
    }
    const partial = [...(prev.partial_runs ?? [])];
    if (narrowed) {
      partial.push({ command: cmd.slice(0, 200), step: narrowed, ok: Boolean(ok), at });
    }
    return {
      ...prev,
      steps: nextSteps,
      partial_runs: partial.slice(-10),
    };
  });
}

// A value-less CLI flag parses as `true`; only real text is stored.
const textOf = (...values) => values.find((v) => typeof v === 'string' && v.trim()) ?? '';

// A task with no acceptance command cannot be proven done, so it is never opened or closed.
function noAcceptance(entry) {
  if (splitVerifySteps(entry.verify ?? entry.accept ?? []).length) return null;
  return {
    ok: false,
    code: 'NO_ACCEPTANCE',
    id: String(entry.id),
    error: `Task ${entry.id} has no verify[] command, so nothing can prove it done. Add a task with --verify "<command>", or ask the user to run foundry task correct --id ${entry.id} --verify "<command>" in their terminal`,
  };
}

export function evaluateTaskVerification(root, task) {
  const full = treeState(root, task?.base_head);
  const left = untouchedPreexisting(root, task);
  const state = left.size ? { ...full, changedFiles: full.changedFiles.filter((rel) => !left.has(rel)) } : full;
  const proof = task?.id ? readTaskProof(root, task.id) : null;
  const recorded = proof?.steps ?? {};
  const steps = (task?.verify ?? []).map((cmd) => {
    const rec = recorded[cmd];
    if (!rec) return { command: cmd, status: 'pending', at: null };
    if (rec.status === 'failed') return { command: cmd, status: 'failed', at: rec.at ?? null };
    if (rec.status === 'verified') {
      const fresh =
        state.digest !== null &&
        rec.tree_digest === state.digest &&
        (!state.base_head || !rec.base_head || rec.base_head === state.base_head);
      return { command: cmd, status: fresh ? 'verified' : 'stale', at: rec.at ?? null };
    }
    return { command: cmd, status: 'pending', at: null };
  });
  return {
    state,
    proof,
    steps,
    allVerified: steps.length > 0 && steps.every((s) => s.status === 'verified'),
    close_failures: proof?.close_failures ?? [],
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
const POLYGLOT_TOP_CACHE_DIRS = ['node_modules', '.venv', 'venv', '.pixi', 'vendor'];
const WORKSPACE_CONTAINERS = ['packages', 'apps', 'libs', 'services'];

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

// A detached temporary worktree of `commit`, with 6-ecosystem dependency caches linked in when present.
function openTempWorktree(root, wtDir, commit) {
  if (gitExec(['worktree', 'add', '--detach', '--quiet', wtDir, commit], root, 30000) === null) {
    throw new Error(`Unable to create temporary detached worktree for ${commit}`);
  }
  const absWt = resolve(wtDir);
  const candidateRoots = [...new Set([resolve(root), resolveLedgerRoot(root)])];
  const created = [];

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
        for (const depDir of ['node_modules', '.venv', 'venv', 'vendor']) {
          tryLinkCacheDir(join(srcContainer, entry.name, depDir), join(wtContainer, entry.name, depDir), created);
        }
      }
    }
  }

  TEMP_WORKTREE_LINKS.set(absWt, created);
}

function closeTempWorktree(root, wtDir) {
  const absWt = resolve(wtDir);
  const recorded = TEMP_WORKTREE_LINKS.get(absWt) ?? [];
  TEMP_WORKTREE_LINKS.delete(absWt);
  const fallbacks = [...POLYGLOT_TOP_CACHE_DIRS, 'target', '.gradle', 'packages'].map((d) => join(absWt, d));
  for (const linkPath of [...recorded.slice().reverse(), ...fallbacks]) {
    unlinkJunctionSafe(linkPath);
  }
  gitExec(['worktree', 'remove', '--force', wtDir], root, 30000);
  if (existsSync(wtDir)) {
    try {
      rmSync(wtDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch {
      /* best-effort cleanup */
    }
  }
}

const PROOF_RUNNER = fileURLToPath(new URL('./proof-runner.mjs', import.meta.url));

// How many proof jobs run at once; 1 runs them one by one in this process. Under 4 cores it stays
// floor(cores / 4), so a small box is sequential; from 4 cores at least two run together, up to half
// the cores. A positive integer in FOUNDRY_PROOF_JOBS wins (1 forces sequential); the job count caps all.
export function proofJobLimit(jobCount, cores = availableParallelism(), override = process.env.FOUNDRY_PROOF_JOBS) {
  const forced = /^\d+$/.test(String(override ?? '').trim()) ? Number(String(override).trim()) : 0;
  const wanted = forced > 0 ? forced : cores >= 4 ? Math.max(2, Math.floor(cores / 2)) : Math.floor(cores / 4);
  return Math.max(1, Math.min(jobCount, wanted));
}

function captureInPlaceSnapshots(absRoot, baseCommit, extraPaths = []) {
  const diffHead = gitExec(['diff', '--no-ext-diff', '--name-only', '--no-renames', '--relative', '-z', baseCommit, 'HEAD', '--', '.'], absRoot) ?? '';
  const diffWork = gitExec(['diff', '--no-ext-diff', '--name-only', '--no-renames', '--relative', '-z', baseCommit, '--', '.'], absRoot) ?? '';
  const diffIdx = gitExec(['diff', '--no-ext-diff', '--cached', '--name-only', '--no-renames', '--relative', '-z', baseCommit, '--', '.'], absRoot) ?? '';
  const untrackedRaw = gitExec(['ls-files', '--others', '--exclude-standard', '-z', '--', '.'], absRoot) ?? '';
  const untrackedBefore = new Set(untrackedRaw.split('\0').filter(Boolean));
  const deltaFiles = [
    ...new Set([
      ...diffHead.split('\0'),
      ...diffWork.split('\0'),
      ...diffIdx.split('\0'),
      ...untrackedBefore,
      ...extraPaths,
    ].filter(Boolean)),
  ].filter((rel) => !isSharedLedgerPath(rel));

  const currentSnapshot = new Map();
  const baseSnapshot = new Map();
  for (const rel of deltaFiles) {
    const full = join(absRoot, rel);
    if (existsSync(full) && lstatSync(full).isFile()) {
      currentSnapshot.set(rel, { exists: true, bytes: readFileSync(full), mode: statSync(full).mode });
    } else {
      currentSnapshot.set(rel, { exists: false, bytes: null, mode: null });
    }
    if (gitExec(['cat-file', '-e', `${baseCommit}:./${rel}`], absRoot) !== null) {
      const blobRes = spawnSync('git', ['--no-replace-objects', 'cat-file', 'blob', `${baseCommit}:./${rel}`], {
        cwd: absRoot,
        encoding: 'buffer',
        windowsHide: true,
        maxBuffer: 64 * 1024 * 1024,
      });
      if (blobRes.status !== 0 || blobRes.error) {
        throw new Error(`Unable to read base blob ${baseCommit}:${rel} for --in-place proof`);
      }
      baseSnapshot.set(rel, { exists: true, bytes: blobRes.stdout, mode: null });
    } else {
      baseSnapshot.set(rel, { exists: false, bytes: null, mode: null });
    }
  }

  const applyOverlay = (overlay) => {
    const ovSet = overlay === null ? null : new Set(overlay);
    for (const rel of deltaFiles) {
      const snap = ovSet === null || ovSet.has(rel) ? currentSnapshot.get(rel) : baseSnapshot.get(rel);
      const full = join(absRoot, rel);
      if (!snap?.exists) {
        rmSync(full, { force: true });
      } else {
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
  const onSignal = () => {
    try {
      restore();
    } finally {
      process.exit(1);
    }
  };
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, onSignal);
  const results = {};
  try {
    for (const [name, overlay] of Object.entries(jobs)) {
      applyOverlay(overlay);
      results[name] = runVerifyJob(commands, absRoot, timeoutMs);
    }
    return results;
  } finally {
    for (const sig of ['SIGINT', 'SIGTERM']) process.off(sig, onSignal);
    restore();
  }
}

// Runs `commands` once per job and returns { <name>: true | false | null }, null when it timed out.
// A job is a list of files to copy from root over a temporary worktree of baseRef (a missing file is
// deleted there), or null to run in root itself. Never cached. Git work stays serial here; only the
// commands run at once, through one proof-runner.mjs process (see proofJobLimit). A job that timed
// out beside others runs once more alone, so contention is not taken for a hang.
function runProofJobs(root, { baseRef, commands, timeoutMs, inPlace = false }, jobs) {
  if (inPlace) return runProofJobsInPlace(root, { baseRef, commands, timeoutMs }, jobs);
  const baseCommit = (gitExec(['rev-parse', `${baseRef}^{commit}`], root) ?? '').trim();
  if (!baseCommit) throw new Error(`git baseline ${baseRef} unavailable`);
  const tmpParent = mkdtempSync(join(tmpdir(), 'foundry-basewt-'));
  const opened = [];
  const specs = [];
  try {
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
  } finally {
    for (const wtDir of opened) closeTempWorktree(root, wtDir);
    rmSync(tmpParent, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    gitExec(['worktree', 'prune'], root, 10000);
  }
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
  const stepsList = splitVerifySteps(commands);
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
        safeWriteFileSync(baselineCacheFilePath(root, baseTreeSha, item.key), JSON.stringify(entry));
        resolvedByCmd.set(item.key, { ...entry, command: item.raw, cached: false });
      }
    };

    if (isWorkingTreeCleanAtTree(root, baseTreeSha)) {
      runMissesIn(root, 'in_place');
    } else if (inPlace) {
      const absRoot = resolve(root);
      const { applyOverlay, restore } = captureInPlaceSnapshots(absRoot, baseCommit);
      try {
        applyOverlay([]);
        runMissesIn(absRoot, 'in_place');
      } finally {
        restore();
      }
    } else {
      const tmpParent = mkdtempSync(join(tmpdir(), 'foundry-basewt-'));
      const wtDir = join(tmpParent, 'wt');
      try {
        openTempWorktree(root, wtDir, baseCommit);
        runMissesIn(wtDir, 'detached_worktree');
      } finally {
        closeTempWorktree(root, wtDir);
        rmSync(tmpParent, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        gitExec(['worktree', 'prune'], root);
      }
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

const isTestPath = (root, rel) => isTestFile(root, rel) || /(?:^|\/)(?:tests?|__tests__|specs?)\//i.test(rel);

function runMutationBatch(specs, limit) {
  const res = spawnSync(process.execPath, [PROOF_RUNNER], {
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

function commandNamesFile(cmd, rel) {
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

// The two proofs of task close, run in one round of temporary worktrees of base_head.
//
// Red: verify[] on base_head plus the task's changed test files and any changed file verify[]
// names. Passing there means the contract does not depend on the change. A failure counts as
// proof only when the plain base passes in the same kind of worktree; otherwise the base may
// simply be unable to run there (missing dependencies), so it is recorded and never blocks.
//
// Frozen: verify[] on the task's code with the test files that existed at base_head put back as
// they were. A failure means the task moved what the tests expect. It is proof only when the
// task's whole tree passes in the same kind of worktree; otherwise the receipt says unavailable.
// Either way the edited tests need a declared reason to close.
function proveChange(root, task, { noRed = null, why = '', inPlace = false }, changedFiles, timeoutMs, extraJobs = {}) {
  const opts = { baseRef: task.base_head || 'HEAD', commands: task.verify, timeoutMs, inPlace };
  const overlaid = changedFiles.filter(
    (rel) =>
      existsSync(join(resolve(root), rel)) &&
      (isTestPath(root, rel) || opts.commands.some((cmd) => commandNamesFile(cmd, rel)))
  );
  const files = changedFiles.filter(
    (rel) => isTestPath(root, rel) && gitExec(['cat-file', '-e', `${opts.baseRef}:./${rel}`], root) !== null
  );
  const kept = changedFiles.filter((rel) => !files.includes(rel));
  const run = (jobs) => {
    try {
      return runProofJobs(root, opts, jobs);
    } catch {
      return null;
    }
  };
  const ran = run({
    ...extraJobs,
    ...(noRed ? {} : { red: overlaid, ...(overlaid.length ? { plain: [] } : { control: changedFiles }) }),
    ...(files.length ? { frozen: kept } : {}),
  });

  // A run cut off by the timeout (null) shows nothing about the old code.
  let red = { result: 'unavailable', overlaid };
  if (noRed) red = { result: 'none-declared', reason: String(noRed) };
  else if (ran?.red) red = { result: 'not-discriminating', overlaid };
  else if (ran && (ran.red === null || (overlaid.length ? ran.plain === null : ran.control === null))) {
    red = { result: 'timed-out', overlaid };
  } else if (ran) {
    red = {
      result: overlaid.length ? (ran.plain ? 'proven' : 'base-fails') : ran.control ? 'proven-red-base' : 'base-fails',
      overlaid,
    };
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

// Re-derives the proof a commit claims in its Foundry-* trailers, in a temporary worktree at
// that commit. The commands come from the caller or the local ledger; text from the commit
// message is compared, never run.
export function computeTreeDiffDigest(root, baseRef, treeSha) {
  const baseTree = (gitExec(['rev-parse', `${baseRef}^{tree}`], root) ?? '').trim();
  if (!baseTree || !treeSha) return null;
  const raw = gitExec(['diff-tree', '-r', '--no-renames', '-z', baseTree, treeSha], root) ?? '';
  const recs = raw.split('\0').filter(Boolean);
  const kept = [];
  for (let i = 0; i < recs.length; i += 2) {
    const meta = recs[i];
    const rel = recs[i + 1] ?? '';
    if (!rel || isSharedLedgerPath(rel)) continue;
    kept.push(`${meta}\t${rel}`);
  }
  kept.sort();
  return sha256Hex(kept.join('\n'));
}

export function computeSquashChainDigest({ tasks = '', base = '', verify = '', tree = '', diff = '' } = {}) {
  return sha256Hex(
    JSON.stringify({
      tasks: String(tasks || '').trim(),
      base: String(base || '').trim(),
      verify: String(verify || '').trim(),
      tree: String(tree || '').trim(),
      diff: String(diff || '').trim(),
    })
  );
}

export function verifyCommit(root, { commit, commands = [], timeoutMs = DEFAULT_VERIFY_TIMEOUT_MS } = {}) {
  const sha = (gitExec(['rev-parse', '--verify', '--quiet', `${commit}^{commit}`], root) ?? '').trim();
  if (!sha) throw new Error(`foundry verify --commit: ${commit} is not a commit in this repository`);
  const claims = new Map();
  const mismatches = [];
  for (const line of (gitExec(['show', '-s', '--format=%(trailers:only,unfold)', sha], root) ?? '').split('\n')) {
    const found = /^(foundry-[a-z-]+):\s*(.*)$/i.exec(line.trim());
    if (!found) continue;
    const key = found[1].toLowerCase();
    if (claims.has(key)) mismatches.push(`duplicate-${key}`);
    claims.set(key, found[2]);
  }

  const isSquash = !claims.has('foundry-base') && claims.has('foundry-squash-base');
  if (isSquash) {
    const squashBase = claims.get('foundry-squash-base') ?? '';
    const claimedChain = claims.get('foundry-squash-chain') ?? '';
    if (
      !squashBase ||
      !claims.has('foundry-squash-tree') ||
      !claims.has('foundry-squash-diff') ||
      !claims.has('foundry-squash-chain')
    ) {
      return { ok: false, code: 'NO_RECEIPT', commit: sha, error: 'Incomplete Foundry-Squash-* trailers on commit.' };
    }
    if (!/^[0-9a-f]{40}$/.test(squashBase) || gitExec(['merge-base', '--is-ancestor', squashBase, sha], root) === null) {
      return { ok: false, code: 'BAD_BASE', commit: sha, error: 'Foundry-Squash-Base is not an ancestor commit of this commit.' };
    }
    const givenSteps = splitVerifySteps(typeof commands === 'string' || Array.isArray(commands) ? commands : []);
    if (!givenSteps.length) {
      return {
        ok: false,
        code: 'NO_COMMANDS',
        commit: sha,
        error: 'Give the commands to run with --verify "<cmd>". Text in a commit message is never run.',
        claimed_verify: claims.get('foundry-squash-verify') ?? null,
      };
    }
    if (claims.has('foundry-squash-verify') && givenSteps.map(oneLine).join(' && ') !== claims.get('foundry-squash-verify')) {
      mismatches.push('verify-commands');
    }
    const actualTree = (gitExec(['rev-parse', `${sha}^{tree}`], root) ?? '').trim();
    const actualDiff = actualTree ? computeTreeDiffDigest(root, squashBase, actualTree) : null;
    const expectedChain =
      actualTree && actualDiff
        ? computeSquashChainDigest({
            tasks: claims.get('foundry-squash-tasks') ?? '',
            base: squashBase,
            verify: claims.get('foundry-squash-verify') ?? '',
            tree: actualTree,
            diff: actualDiff,
          })
        : null;
    const checked = {
      tree: Boolean(actualTree) && claims.get('foundry-squash-tree') === actualTree,
      diff: Boolean(actualDiff) && claims.get('foundry-squash-diff') === actualDiff,
      chain: Boolean(expectedChain) && /^[0-9a-f]{64}$/.test(claimedChain) && claimedChain === expectedChain,
    };
    if (!checked.tree) mismatches.push('tree');
    if (!checked.diff) mismatches.push('diff');
    if (!checked.chain) mismatches.push('chain');

    const tmpParent = mkdtempSync(join(tmpdir(), 'foundry-verifywt-'));
    const wt = join(tmpParent, 'wt');
    try {
      openTempWorktree(root, wt, sha);
      const verifyOk = runVerifyJob(givenSteps, wt, timeoutMs) === true;
      checked.verify = { ok: verifyOk };
      if (!verifyOk) mismatches.push('verify');
    } finally {
      closeTempWorktree(root, wt);
      rmSync(tmpParent, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      gitExec(['worktree', 'prune'], root, 10000);
    }

    return {
      ok: mismatches.length === 0,
      match: mismatches.length === 0,
      squash: true,
      commit: sha,
      base: squashBase,
      tasks: claims.get('foundry-squash-tasks') ?? '',
      commands_from: 'caller',
      checked,
      claimed_only: {},
      mismatches,
    };
  }

  const base = claims.get('foundry-base') ?? '';
  if (!base || !claims.has('foundry-red') || !claims.has('foundry-frozen')) {
    return { ok: false, code: 'NO_RECEIPT', commit: sha, error: 'This commit carries no Foundry receipt trailers; only task close --commit writes them.' };
  }
  if (!/^[0-9a-f]{40}$/.test(base) || gitExec(['merge-base', '--is-ancestor', base, sha], root) === null) {
    return { ok: false, code: 'BAD_BASE', commit: sha, error: 'Foundry-Base is not an ancestor commit of this commit.' };
  }
  const taskId = claims.get('foundry-task') ?? '';
  const ledgerRoot = resolveLedgerRoot(root);
  const entry = /^[\w.-]+$/.test(taskId)
    ? ((existsSync(roadmapPath(ledgerRoot)) ? readEntries(ledgerRoot).find((e) => String(e.id) === taskId) : null) ??
       readArchivedEntries(ledgerRoot).find((e) => String(e.id) === taskId) ??
       null)
    : null;
  const given = splitVerifySteps(typeof commands === 'string' || Array.isArray(commands) ? commands : []);
  const steps = given.length ? given : splitVerifySteps(entry?.verify ?? entry?.accept ?? []);
  if (!steps.length) {
    return {
      ok: false,
      code: 'NO_COMMANDS',
      commit: sha,
      error: 'Give the commands to run with --verify "<cmd>". Text in a commit message is never run.',
      claimed_verify: claims.get('foundry-verify') ?? null,
    };
  }
  if (steps.map(oneLine).join(' && ') !== claims.get('foundry-verify')) mismatches.push('verify-commands');

  const word = (key) => /^[\w-]*/.exec(claims.get(key) ?? '')[0];
  const checked = {};
  const claimedOnly = { overrides: claims.get('foundry-overrides') ?? null, widened: claims.get('foundry-widened') ?? null };
  const tmpParent = mkdtempSync(join(tmpdir(), 'foundry-verifywt-'));
  const wt = join(tmpParent, 'wt');
  let proofTreeMatches = null;
  try {
    openTempWorktree(root, wt, sha);
    const changed = (gitExec(['diff', '--no-ext-diff', '--name-only', '--no-renames', '-z', base, sha], root) ?? '').split('\0').filter(Boolean);
    if (entry?.proof) {
      const committedFiles = changed.filter((rel) => !isSharedLedgerPath(rel)).sort();
      const leftOut = new Set(Array.isArray(entry.proof.preexisting_left_out) ? entry.proof.preexisting_left_out : []);
      const expectedFiles = (Array.isArray(entry.proof.changed_files) ? entry.proof.changed_files : [])
        .filter((rel) => !isSharedLedgerPath(rel) && !leftOut.has(rel))
        .sort();
      const filesMatch = JSON.stringify(committedFiles) === JSON.stringify(expectedFiles);
      if (!filesMatch) {
        proofTreeMatches = false;
      } else if (leftOut.size === 0 && typeof entry.proof.tree_digest === 'string' && entry.proof.head) {
        const indexModes = new Map();
        if (committedFiles.length > 0) {
          const stageRaw = gitExec(['ls-files', '-s', '-z', '--', ...committedFiles], wt) ?? '';
          for (const rec of stageRaw.split('\0').filter(Boolean)) {
            const tab = rec.indexOf('\t');
            if (tab === -1) continue;
            const mode = rec.slice(0, tab).trim().split(/\s+/)[0];
            const rel = rec.slice(tab + 1);
            if (mode && rel) indexModes.set(rel, mode);
          }
        }
        const header = `BASE:${entry.proof.base_head}\nHEAD:${entry.proof.head}\n`;
        const hashWt = createHash('sha256').update(header);
        const hashLf = createHash('sha256').update(header);
        for (const rel of committedFiles) {
          const full = join(wt, rel);
          try {
            if (existsSync(full) && lstatSync(full).isFile()) {
              const buf = readFileSync(full);
              const modeSuffix = indexModes.get(rel) === '100755' ? ':100755' : '';
              const wtSha = createHash('sha256').update(buf).digest('hex');
              hashWt.update(`F:${rel}${modeSuffix}:${wtSha}\n`);
              const lfBuf =
                !buf.includes(0) && buf.includes(13)
                  ? Buffer.from(buf.toString('latin1').replace(/\r\n/g, '\n'), 'latin1')
                  : buf;
              const lfSha = createHash('sha256').update(lfBuf).digest('hex');
              hashLf.update(`F:${rel}${modeSuffix}:${lfSha}\n`);
            } else {
              hashWt.update(`D:${rel}\n`);
              hashLf.update(`D:${rel}\n`);
            }
          } catch {
            hashWt.update(`U:${rel}\n`);
            hashLf.update(`U:${rel}\n`);
          }
        }
        const wtDigest = hashWt.digest('hex').slice(0, 16);
        const lfDigest = hashLf.digest('hex').slice(0, 16);
        proofTreeMatches = wtDigest === entry.proof.tree_digest || lfDigest === entry.proof.tree_digest;
      } else {
        proofTreeMatches = true;
      }
    }
    const declared = word('foundry-red') === 'none-declared';
    const proof = proveChange(wt, { verify: steps, base_head: base }, { noRed: declared ? 'claimed' : null, why: 'claimed' }, changed, timeoutMs, { verify: null });
    checked.verify = { ok: Boolean(proof.ran.verify) };
    if (!checked.verify.ok) mismatches.push('verify');
    if (declared) {
      claimedOnly.red = claims.get('foundry-red');
    } else {
      checked.red = { claimed: word('foundry-red'), actual: proof.red.result };
      if (
        checked.red.claimed !== checked.red.actual ||
        proof.red.result === 'timed-out' ||
        proof.red.result === 'base-fails' ||
        proof.red.result === 'unavailable'
      ) {
        mismatches.push('red');
      }
    }
    checked.frozen = { claimed: word('foundry-frozen'), actual: proof.frozen.result };
    if (checked.frozen.claimed !== checked.frozen.actual) mismatches.push('frozen');
    if (claims.has('foundry-mutation')) {
      const mutProof = runDiffMutationProof(wt, {
        baseRef: base,
        changedFiles: changed,
        commands: steps,
        timeoutMs,
        noRed: declared ? 'claimed' : null,
      });
      checked.mutation = { claimed: claims.get('foundry-mutation'), actual: formatMutationClaim(mutProof) };
      if (checked.mutation.claimed !== checked.mutation.actual) mismatches.push('mutation');
    }
  } finally {
    closeTempWorktree(root, wt);
    rmSync(tmpParent, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    gitExec(['worktree', 'prune'], root, 10000);
  }
  const actualTree = (gitExec(['rev-parse', `${sha}^{tree}`], root) ?? '').trim();
  const actualDiff = actualTree ? computeTreeDiffDigest(root, base, actualTree) : null;
  const hasTreeClaim = claims.has('foundry-tree');
  const hasDiffClaim = claims.has('foundry-diff');
  const treeClaimOk = hasTreeClaim ? Boolean(actualTree) && claims.get('foundry-tree') === actualTree : null;
  const diffClaimOk = hasDiffClaim ? Boolean(actualDiff) && claims.get('foundry-diff') === actualDiff : null;

  // The base and the receipt hash can only be checked against a local ledger entry; Foundry-Tree and
  // Foundry-Diff verify commit-tree and diff integrity directly from Git even when ROADMAP.jsonl is absent.
  if (entry?.proof) {
    checked.proof = sha256Hex(JSON.stringify(entry.proof)) === claims.get('foundry-proof');
    checked.base = entry.proof.base_head === base;
    checked.tree = proofTreeMatches !== false && (treeClaimOk === null || treeClaimOk);
    if (!checked.proof) mismatches.push('proof');
    if (!checked.base) mismatches.push('base');
    if (!checked.tree) mismatches.push('tree');
  } else {
    claimedOnly.proof = claims.get('foundry-proof') ?? null;
    claimedOnly.base = base;
    if (treeClaimOk !== null) {
      checked.tree = treeClaimOk;
      if (!checked.tree) mismatches.push('tree');
    }
  }
  if (diffClaimOk !== null) {
    checked.diff = diffClaimOk;
    if (!checked.diff) mismatches.push('diff');
  }
  return {
    ok: mismatches.length === 0,
    match: mismatches.length === 0,
    commit: sha,
    base,
    task: taskId,
    commands_from: given.length ? 'caller' : 'ledger',
    checked,
    claimed_only: claimedOnly,
    mismatches,
  };
}

export function verifyCommitRange(
  root,
  { range, commands = [], timeoutMs = DEFAULT_VERIFY_TIMEOUT_MS, attestSquash = false } = {}
) {
  const rawRange = String(range || '').trim();
  const symIdx = rawRange.indexOf('...');
  const dotIdx = symIdx === -1 ? rawRange.indexOf('..') : -1;
  if (symIdx === -1 && dotIdx === -1) {
    throw usageError('foundry verify --range requires <base..head> or <base...head>');
  }
  const leftRef = (symIdx !== -1 ? rawRange.slice(0, symIdx) : rawRange.slice(0, dotIdx)).trim() || 'HEAD';
  const rightRef = (symIdx !== -1 ? rawRange.slice(symIdx + 3) : rawRange.slice(dotIdx + 2)).trim() || 'HEAD';
  const leftSha = (gitExec(['rev-parse', '--verify', '--quiet', `${leftRef}^{commit}`], root) ?? '').trim();
  const rightSha = (gitExec(['rev-parse', '--verify', '--quiet', `${rightRef}^{commit}`], root) ?? '').trim();
  if (!leftSha || !rightSha) {
    return { ok: false, code: 'INVALID_RANGE', range: rawRange, error: `Cannot resolve commit range '${rawRange}'.` };
  }
  const rangeBase = symIdx !== -1 ? (gitExec(['merge-base', leftSha, rightSha], root) ?? '').trim() : leftSha;
  const rangeHead = rightSha;
  if (!rangeBase || gitExec(['merge-base', '--is-ancestor', rangeBase, rangeHead], root) === null) {
    return { ok: false, code: 'INVALID_RANGE', range: rawRange, error: `${leftRef} is not an ancestor of ${rightRef}.` };
  }

  const shas = (gitExec(['rev-list', '--reverse', `${rangeBase}..${rangeHead}`], root) ?? '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (!shas.length) {
    return {
      ok: false,
      code: 'EMPTY_RANGE',
      range: rawRange,
      base: rangeBase,
      head: rangeHead,
      commits: [],
      error: 'Commit range contains no commits.',
    };
  }

  const shaSet = new Set(shas);
  const commitReports = [];
  const coveredShas = new Set();

  for (const sha of shas) {
    const claims = new Map();
    for (const line of (gitExec(['show', '-s', '--format=%(trailers:only,unfold)', sha], root) ?? '').split('\n')) {
      const found = /^(foundry-[a-z-]+):\s*(.*)$/i.exec(line.trim());
      if (found) claims.set(found[1].toLowerCase(), found[2]);
    }
    const hasCloseReceipt = claims.has('foundry-base') && claims.has('foundry-red') && claims.has('foundry-frozen');
    const hasSquashReceipt =
      claims.has('foundry-squash-base') ||
      claims.has('foundry-squash-tree') ||
      claims.has('foundry-squash-diff') ||
      claims.has('foundry-squash-chain');
    if (!hasCloseReceipt && !hasSquashReceipt) {
      commitReports.push({
        commit: sha,
        receipted: false,
        checkpoint: /\(unverified\)/i.test(claims.get('foundry-task') ?? ''),
        ok: null,
        match: null,
      });
      continue;
    }

    const res = verifyCommit(root, { commit: sha, commands, timeoutMs });
    const tree = (gitExec(['rev-parse', `${sha}^{tree}`], root) ?? '').trim();
    const recBase = res.base ?? claims.get('foundry-base') ?? claims.get('foundry-squash-base') ?? null;
    if (res.ok && recBase) {
      const spanShas = (gitExec(['rev-list', `${recBase}..${sha}`], root) ?? '')
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      for (const covered of spanShas) {
        if (shaSet.has(covered)) coveredShas.add(covered);
      }
    }
    commitReports.push({
      commit: sha,
      receipted: true,
      ok: Boolean(res.ok),
      match: Boolean(res.match),
      ...(res.code ? { code: res.code } : {}),
      task: res.task ?? claims.get('foundry-squash-tasks') ?? null,
      base: recBase,
      tree,
      claimed_verify: claims.get('foundry-verify') ?? claims.get('foundry-squash-verify') ?? null,
      proof: claims.get('foundry-proof') ?? claims.get('foundry-squash-chain') ?? null,
      mismatches: res.mismatches ?? [],
    });
  }

  const validByCommit = new Map(commitReports.filter((r) => r.receipted && r.ok && r.base).map((r) => [r.commit, r]));
  const chainReceipts = [];
  let chainReachedBase = false;
  let cursor = rangeHead;
  const visited = new Set();
  while (cursor && !visited.has(cursor)) {
    visited.add(cursor);
    const rec = validByCommit.get(cursor);
    if (!rec) break;
    chainReceipts.unshift(rec);
    if (rec.base === rangeBase || gitExec(['merge-base', '--is-ancestor', rec.base, rangeBase], root) !== null) {
      chainReachedBase = true;
      break;
    }
    if (!shaSet.has(rec.base)) break;
    cursor = rec.base;
  }

  const uncoveredCommits = shas.filter((s) => !coveredShas.has(s));
  const failedReceipts = commitReports.filter((r) => r.receipted && !r.ok).map((r) => r.commit);
  const chainContinuous = chainReachedBase && uncoveredCommits.length === 0 && failedReceipts.length === 0;
  const ok = chainContinuous;

  let squashTrailers = undefined;
  if (attestSquash && ok) {
    const headTree = (gitExec(['rev-parse', `${rangeHead}^{tree}`], root) ?? '').trim();
    const squashDiff = computeTreeDiffDigest(root, rangeBase, headTree);
    const tasks = [...new Set(chainReceipts.map((r) => r.task).filter(Boolean))];
    const tasksStr = tasks.join(', ') || 'none';
    const combinedVerify = [...new Set(chainReceipts.map((r) => r.claimed_verify).filter(Boolean))].join(' && ');
    const chainDigest = computeSquashChainDigest({
      tasks: tasksStr,
      base: rangeBase,
      verify: combinedVerify,
      tree: headTree,
      diff: squashDiff,
    });
    squashTrailers = [
      `Foundry-Squash-Tasks: ${tasksStr}`,
      `Foundry-Squash-Base: ${rangeBase}`,
      ...(combinedVerify ? [`Foundry-Squash-Verify: ${combinedVerify}`] : []),
      `Foundry-Squash-Tree: ${headTree}`,
      `Foundry-Squash-Diff: ${squashDiff}`,
      `Foundry-Squash-Chain: ${chainDigest}`,
    ];
  }

  return {
    ok,
    ...(ok ? {} : { code: failedReceipts.length ? 'RECEIPT_MISMATCH' : 'INCOMPLETE_PROOF_CHAIN' }),
    range: rawRange,
    base: rangeBase,
    head: rangeHead,
    total_commits: shas.length,
    receipted_commits: commitReports.filter((r) => r.receipted).length,
    chain_continuous: chainContinuous,
    uncovered_commits: uncoveredCommits,
    failed_receipts: failedReceipts,
    commits: commitReports,
    ...(squashTrailers ? { squash_trailers: squashTrailers } : {}),
  };
}

// ---------------------------------------------------------------------------
// DAG / Wave Scheduler & Safe-Commit
// ---------------------------------------------------------------------------

function cleanTouchList(list) {
  return (list || [])
    .map((p) => String(p || '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, ''))
    .filter(Boolean);
}

function touchesOverlap(aList, bList, shared = [], { strictEmpty = false } = {}) {
  const clean = (p) => String(p || '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  const isShared = (p) => shared.some((s) => matchScope(s, p) || matchScope(p, clean(s)));
  const aRaw = cleanTouchList(aList);
  const bRaw = cleanTouchList(bList);
  if (strictEmpty && (!aRaw.length || !bRaw.length)) return true;
  const aClean = aRaw.filter((p) => !isShared(p));
  const bClean = bRaw.filter((p) => !isShared(p));
  for (const a of aClean) {
    for (const b of bClean) {
      if (a === b || matchScope(a, b) || matchScope(b, a)) return true;
    }
  }
  return false;
}

export function validateDisjointTouches(tasks, existingActive = []) {
  const conflicts = [];
  for (const t of tasks) {
    const touches = cleanTouchList(t.planned_touches ?? t.scope ?? []);
    if (!touches.length) {
      conflicts.push({ id: String(t.id), conflicts_with: null, reason: 'empty_planned_touches' });
    }
  }
  for (let i = 0; i < tasks.length; i++) {
    const a = tasks[i];
    for (let j = i + 1; j < tasks.length; j++) {
      const b = tasks[j];
      if (touchesOverlap(a.planned_touches ?? a.scope, b.planned_touches ?? b.scope, [], { strictEmpty: true })) {
        conflicts.push({
          id: String(b.id),
          conflicts_with: String(a.id),
          reason: 'overlapping_planned_touches',
        });
      }
    }
    for (const act of existingActive) {
      if (String(act.id) === String(a.id)) continue;
      if (touchesOverlap(a.planned_touches ?? a.scope, act.planned_touches ?? act.scope, [], { strictEmpty: true })) {
        conflicts.push({
          id: String(a.id),
          conflicts_with: String(act.id),
          reason: 'conflicts_with_in_progress',
        });
      }
    }
  }
  return { ok: conflicts.length === 0, conflicts };
}

export function checkRoadmapHealth(root) {
  const file = roadmapPath(root);
  if (!existsSync(file)) return { ok: true, exists: false, entries: 0, findings: [] };
  const findings = [];
  let entries;
  try {
    ({ entries } = readRoadmapFile(file));
  } catch {
    const scanned = scanRoadmapFileLenient(file);
    entries = scanned.entries;
    for (const line of scanned.corruptLines) {
      findings.push({ code: 'CORRUPT_JSON_LINE', line, message: `Invalid JSON in ${basename(file)} line ${line}` });
    }
  }
  const archivedById = new Map(readArchivedEntries(root).map((e) => [String(e.id), e]));
  const byId = new Map();

  for (const e of entries) {
    if (!e.id || typeof e.id !== 'string') {
      findings.push({ code: 'MISSING_ID', message: 'Entry missing string id' });
      continue;
    }
    if (byId.has(e.id) || archivedById.has(String(e.id))) {
      findings.push({ code: 'DUPLICATE_ID', id: e.id, message: `Duplicate entry id ${e.id}` });
    }
    byId.set(e.id, e);
    if (!VALID_STATUSES.has(e.status)) {
      findings.push({ code: 'INVALID_STATUS', id: e.id, message: `Invalid status ${e.status}` });
    }
    if (!e.title || typeof e.title !== 'string') {
      findings.push({ code: 'MISSING_TITLE', id: e.id, message: `Entry ${e.id} missing title` });
    }
    const hid = hiddenIn(JSON.stringify(e));
    if (hid.length) {
      findings.push({ code: 'HIDDEN_UNICODE', id: e.id, message: `Entry ${e.id} contains ${nameHidden(hid)}` });
    }
  }

  for (const e of entries) {
    for (const dep of e.depends_on || []) {
      if (!byId.has(String(dep)) && !archivedById.has(String(dep))) {
        findings.push({ code: 'MISSING_DEPENDENCY', id: e.id, message: `Entry ${e.id} depends on missing ${dep}` });
      }
    }
  }

  const unboundActive = entries.filter((e) => e.status === 'in_progress' && !e.worktree).map((e) => String(e.id));
  if (unboundActive.length > 1) {
    findings.push({
      code: 'MULTIPLE_ACTIVE_TASKS',
      ids: unboundActive,
      message: `Entries ${unboundActive.join(', ')} are all in_progress in the primary checkout; the active task is ambiguous`,
    });
  }

  // Cycle check
  const state = new Map(); // 0=unvisited, 1=visiting, 2=done
  const dfs = (id, stack) => {
    state.set(id, 1);
    const node = byId.get(id);
    for (const dep of node?.depends_on || []) {
      const d = String(dep);
      if (!byId.has(d)) continue;
      const st = state.get(d) || 0;
      if (st === 1) {
        findings.push({ code: 'DEPENDENCY_CYCLE', id, message: `Cycle detected: ${[...stack, d].join(' -> ')}` });
      } else if (st === 0) {
        dfs(d, [...stack, d]);
      }
    }
    state.set(id, 2);
  };
  for (const id of byId.keys()) {
    if (!state.get(id)) dfs(id, [id]);
  }

  return { ok: findings.length === 0, exists: true, entries: entries.length, findings };
}

export function nextCandidates(root, { limit = 5, wave = null, skip = [] } = {}) {
  const entries = readEntries(root);
  const archivedById = new Map(readArchivedEntries(root).map((e) => [String(e.id), e]));
  const byId = new Map(entries.map((e) => [String(e.id), e]));
  const skipSet = new Set(skip.map(String));

  const dependentsCount = new Map();
  for (const e of entries) {
    if (TERMINAL_STATUSES.has(e.status)) continue;
    for (const dep of e.depends_on || []) {
      const k = String(dep);
      dependentsCount.set(k, (dependentsCount.get(k) || 0) + 1);
    }
  }

  const ready = entries.filter((e) => {
    if (e.status !== 'planned') return false;
    if (skipSet.has(String(e.id))) return false;
    if (wave !== null && Number(e.wave ?? 1) !== Number(wave)) return false;
    return (e.depends_on || []).every((dep) => {
      const target = byId.get(String(dep)) ?? archivedById.get(String(dep));
      return target && TERMINAL_STATUSES.has(target.status);
    });
  });

  ready.sort((a, b) => {
    const wa = Number(a.wave ?? 1);
    const wb = Number(b.wave ?? 1);
    if (wa !== wb) return wa - wb;
    const pa = PRIORITY_WEIGHT[a.priority] ?? 2;
    const pb = PRIORITY_WEIGHT[b.priority] ?? 2;
    if (pa !== pb) return pb - pa;
    const da = dependentsCount.get(String(a.id)) || 0;
    const db = dependentsCount.get(String(b.id)) || 0;
    if (da !== db) return db - da;
    return String(a.id).localeCompare(String(b.id), undefined, { numeric: true });
  });

  return ready.slice(0, Math.max(1, Number(limit) || 5));
}

export function pickBatch(root, { max = 4, wave = null, shared = [], skip = [], strictDisjoint = false } = {}) {
  const entries = readEntries(root);
  const inProgress = entries.filter((e) => e.status === 'in_progress');
  const candidates = nextCandidates(root, { limit: 100, wave, skip });
  if (!candidates.length) return { wave: wave ?? null, selected: [], skipped_conflicts: [] };
  const targetWave = wave !== null ? Number(wave) : Number(candidates[0].wave ?? 1);
  const pool = candidates.filter((c) => Number(c.wave ?? 1) === targetWave);
  const selected = [];
  const skippedConflicts = [];
  const effectiveShared = strictDisjoint ? [] : shared;

  for (const cand of pool) {
    if (selected.length >= max) break;
    if (noAcceptance(cand)) {
      skippedConflicts.push({ id: cand.id, conflicts_with: null, reason: 'no_acceptance' });
      continue;
    }
    const touches = cleanTouchList(cand.planned_touches ?? cand.scope ?? []);
    if (strictDisjoint && !touches.length) {
      skippedConflicts.push({ id: cand.id, conflicts_with: null, reason: 'empty_planned_touches' });
      continue;
    }
    const activeConflict = inProgress.find((act) =>
      touchesOverlap(act.planned_touches ?? act.scope ?? [], touches, effectiveShared, { strictEmpty: strictDisjoint })
    );
    if (activeConflict) {
      skippedConflicts.push({ id: cand.id, conflicts_with: activeConflict.id, reason: 'conflicts_with_in_progress' });
      continue;
    }
    const conflict = selected.find((s) =>
      touchesOverlap(s.planned_touches ?? s.scope ?? [], touches, effectiveShared, { strictEmpty: strictDisjoint })
    );
    if (conflict) {
      skippedConflicts.push({ id: cand.id, conflicts_with: conflict.id });
      continue;
    }
    selected.push(cand);
  }
  return { wave: targetWave, selected, skipped_conflicts: skippedConflicts };
}

// The planned, ready entries named in `ids` (comma-separated); throws on any other.
function entriesByIds(byId, ids) {
  return String(ids)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((id) => {
      const entry = byId.get(id);
      if (!entry) throw notFound(id);
      if (entry.status !== 'planned') {
        throw new Error(`Entry ${id} has status '${entry.status}' (expected 'planned' for pick-batch --worktree)`);
      }
      const unmet = (entry.depends_on || []).filter((dep) => {
        const d = byId.get(String(dep));
        return !d || !TERMINAL_STATUSES.has(d.status);
      });
      if (unmet.length) throw new Error(`Entry ${id} has unmet dependencies: ${unmet.join(', ')}`);
      return entry;
    });
}

// What pick-batch --worktree --ids would pick or refuse, with no worktree made and no ledger change.
function previewIdsBatch(root, ids) {
  const entries = readEntries(root);
  const selected = entriesByIds(new Map(entries.map((e) => [String(e.id), e])), ids);
  for (const cand of selected) {
    const refused = noAcceptance(cand);
    if (refused) return { ...refused, dry_run: true };
  }
  const validation = validateDisjointTouches(selected, entries.filter((e) => e.status === 'in_progress'));
  if (!validation.ok) {
    return {
      ok: false,
      code: 'OVERLAPPING_PLANNED_TOUCHES',
      dry_run: true,
      error: 'Cannot provision parallel worktrees for tasks with empty or overlapping planned_touches',
      conflicts: validation.conflicts,
    };
  }
  return { ok: true, dry_run: true, wave: selected.length ? Number(selected[0].wave ?? 1) : null, selected, skipped_conflicts: [] };
}

function provisionWorktreeBatch(root, flags = {}) {
  const parsedWave = flags.wave !== undefined ? parsePositiveIntFlag('--wave', flags.wave) : null;
  const parsedMax = flags.max !== undefined ? parsePositiveIntFlag('--max', flags.max) : 4;
  const ledgerRoot = resolveLedgerRoot(root);
  const headRaw = gitExec(['rev-parse', 'HEAD'], ledgerRoot);
  if (!headRaw) {
    throw new Error('git repository with valid HEAD commit is required for pick-batch --worktree');
  }
  const baseHead = headRaw.trim();
  const customDir =
    typeof flags['worktree-dir'] === 'string' && flags['worktree-dir'].trim()
      ? flags['worktree-dir'].trim()
      : typeof flags.worktree === 'string' && flags.worktree !== 'true' && flags.worktree.trim()
        ? flags.worktree.trim()
        : null;
  const worktreeBase = customDir ? resolve(ledgerRoot, customDir) : join(ledgerRoot, '.claude', 'worktrees');

  return withRoadmapLock(ledgerRoot, () => {
    const entries = readEntries(ledgerRoot);
    const byId = new Map(entries.map((e) => [String(e.id), e]));
    const inProgress = entries.filter((e) => e.status === 'in_progress');
    let targetWave = parsedWave;
    let selected = [];
    let skippedConflicts = [];

    if (typeof flags.ids === 'string' && flags.ids.trim()) {
      selected = entriesByIds(byId, flags.ids);
      if (targetWave === null && selected.length) targetWave = Number(selected[0].wave ?? 1);
    } else {
      const batch = pickBatch(ledgerRoot, {
        max: parsedMax,
        wave: targetWave,
        shared: [],
        skip: flags.skip
          ? String(flags.skip)
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean)
          : [],
        strictDisjoint: true,
      });
      targetWave = batch.wave;
      selected = batch.selected;
      skippedConflicts = batch.skipped_conflicts;
    }

    for (const cand of selected) {
      const refused = noAcceptance(cand);
      if (refused) return refused;
    }

    const validation = validateDisjointTouches(selected, inProgress);
    if (!validation.ok) {
      return {
        ok: false,
        code: 'OVERLAPPING_PLANNED_TOUCHES',
        error: 'Cannot provision parallel worktrees for tasks with empty or overlapping planned_touches',
        conflicts: validation.conflicts,
      };
    }

    if (!selected.length) {
      return { ok: true, wave: targetWave, base_head: baseHead, selected: [], skipped_conflicts: skippedConflicts, worktrees: [] };
    }

    mkdirSync(worktreeBase, { recursive: true });
    const createdWorktrees = [];
    const now = new Date().toISOString();

    try {
      for (const cand of selected) {
        const safeTaskId = String(cand.id).replace(/[^a-zA-Z0-9._-]/g, '_');
        const wtPath = join(worktreeBase, `task-${safeTaskId}`);
        const branchName = `foundry/task-${safeTaskId}`;

        if (existsSync(wtPath)) {
          const dirty = gitExec(['status', '--porcelain'], wtPath);
          if (dirty && dirty.trim()) {
            throw new Error(`Worktree path already exists with uncommitted changes: ${wtPath}`);
          }
          gitExec(['worktree', 'remove', '--force', wtPath], ledgerRoot);
          rmSync(wtPath, { recursive: true, force: true });
        }

        const added = gitExec(['worktree', 'add', '-B', branchName, wtPath, baseHead], ledgerRoot);
        if (added === null) {
          throw new Error(`git worktree add failed for task ${cand.id} at ${wtPath}`);
        }
        createdWorktrees.push({ task_id: String(cand.id), path: wtPath, branch: branchName });
      }
    } catch (err) {
      for (const wt of createdWorktrees) {
        gitExec(['worktree', 'remove', '--force', wt.path], ledgerRoot);
        gitExec(['branch', '-D', wt.branch], ledgerRoot);
        rmSync(wt.path, { recursive: true, force: true });
      }
      gitExec(['worktree', 'prune'], ledgerRoot);
      throw err;
    }

    const provisioned = [];
    const updatedSelected = [];
    for (const wt of createdWorktrees) {
      const idx = entries.findIndex((e) => String(e.id) === wt.task_id);
      const updated = {
        ...entries[idx],
        status: 'in_progress',
        base_head: baseHead,
        started_at: now,
        worktree: wt.path,
        branch: wt.branch,
      };
      entries[idx] = updated;
      clearTaskProof(ledgerRoot, wt.task_id);
      bindWorktreeTask(wt.path, { taskId: wt.task_id, ledgerRoot, branch: wt.branch });
      updatedSelected.push(updated);
      provisioned.push({
        task_id: wt.task_id,
        path: wt.path,
        branch: wt.branch,
        base_head: baseHead,
        planned_touches: updated.planned_touches ?? [],
        verify: splitVerifySteps(updated.verify ?? updated.accept ?? []),
      });
    }

    writeEntries(ledgerRoot, entries);
    captureTaskSeal(ledgerRoot, provisioned[0]?.task_id ?? null);
    return {
      ok: true,
      wave: targetWave,
      base_head: baseHead,
      selected: updatedSelected,
      skipped_conflicts: skippedConflicts,
      worktrees: provisioned,
    };
  });
}

const oneLine = (text) => String(text).replace(/\s+/g, ' ').trim();
const sha256Hex = (text) => createHash('sha256').update(text).digest('hex');
const stripFoundryLines = (text) =>
  String(text)
    .split(/\r\n|\r|\n/)
    .filter((line) => !/^\s*foundry-[\w-]+\s*:/i.test(line))
    .join('\n')
    .trim();

// The close receipt as commit trailers: claims a reader sees in git log, and that
// `foundry verify --commit` re-derives. Free text is flattened so it cannot start a trailer.
function receiptTrailers(task, receipt) {
  const claim = (r) =>
    oneLine(
      `${r.result}${r.reason && r.files?.length ? ` ${r.files.join(', ')}` : ''}${r.reason ? ` (${r.reason})` : ''}${r.unverified ? ` [not run by verify[]: ${r.unverified.join(', ')}]` : ''}`
    );
  return [
    `Foundry-Task: ${task.id}`,
    `Foundry-Base: ${receipt.base_head}`,
    `Foundry-Verify: ${task.verify.map(oneLine).join(' && ')}`,
    `Foundry-Red: ${claim(receipt.red)}`,
    `Foundry-Frozen: ${claim(receipt.frozen)}`,
    `Foundry-Overrides: ${receipt.overrides_used.length}`,
    `Foundry-Widened: ${receipt.widenings}`,
    ...(receipt.mutation ? [`Foundry-Mutation: ${formatMutationClaim(receipt.mutation)}`] : []),
    `Foundry-Proof: ${sha256Hex(JSON.stringify(receipt))}`,
  ];
}

// With trailers (a verified close) the commit is made even when nothing is left to stage, so the
// proof lands after checkpoints took every change.
export function safeCommitTask(root, task, message, { trailers = null } = {}) {
  const state = treeState(root, task.base_head);
  if (!state.available) throw new Error('git repository unavailable for safe-commit');
  const scope = task.planned_touches ?? [];
  const recorded = untouchedPreexisting(root, task);
  const owned = state.changedFiles.filter((rel) => !recorded.has(rel));
  const outOfScope = owned.filter((rel) => !scope.some((pat) => matchScope(pat, rel)));
  if (outOfScope.length) {
    throw new Error(`Refusing commit: out-of-scope files changed: ${outOfScope.join(', ')}`);
  }
  const toStage = [...owned];
  const roadmapTracked =
    existsSync(join(resolve(root), ROADMAP_FILE)) &&
    gitExec(['ls-files', '--error-unmatch', '--', ROADMAP_FILE], root) !== null;
  if (roadmapTracked) toStage.push(ROADMAP_FILE);
  if (!toStage.length && !trailers) return { committed: false, reason: 'nothing-to-commit' };

  const preStageRaw = toStage.length ? (gitExec(['ls-files', '-s', '-z', '--', ...toStage], root) ?? '') : '';
  const execBitFiles = [];
  const indexed = new Set();
  for (const rec of preStageRaw.split('\0').filter(Boolean)) {
    const tab = rec.indexOf('\t');
    if (tab === -1) continue;
    const mode = rec.slice(0, tab).trim().split(/\s+/)[0];
    const rel = rec.slice(tab + 1);
    indexed.add(rel);
    if (mode === '100755' && rel) execBitFiles.push(rel);
  }

  // A path gone from both the worktree and the index (git mv, git rm) is already staged; naming it makes git add refuse every path.
  const addable = toStage.filter((rel) => indexed.has(rel) || existsSync(join(resolve(root), rel)));
  if (addable.length && gitExec(['add', '-A', '--', ...addable], root) === null) {
    throw new Error(`git add failed for: ${addable.join(', ')}`);
  }
  if (execBitFiles.length > 0) {
    for (const rel of execBitFiles) {
      try {
        chmodSync(join(resolve(root), rel), 0o755);
      } catch {
        /* ignore filesystems without POSIX mode bits */
      }
    }
    gitExec(['update-index', '--chmod=+x', '--', ...execBitFiles], root);
  }

  const stagedRaw = gitExec(['diff', '--no-ext-diff', '--cached', '--name-only', '--no-renames', '--relative', '-z'], root) ?? '';
  const stagedAll = stagedRaw.split('\0').filter(Boolean);
  if (!stagedAll.length && !trailers) return { committed: false, reason: 'nothing-to-commit' };

  const toStageSet = new Set(toStage);
  const extraStaged = stagedAll.filter((rel) => !toStageSet.has(rel));
  if (extraStaged.length > 0) {
    gitExec(['reset', '-q', 'HEAD', '--', ...extraStaged], root);
  }

  let finalTrailers = trailers;
  if (Array.isArray(trailers)) {
    const committedTree = (gitExec(['write-tree'], root) ?? '').trim();
    const diffBase = task.base_head || 'HEAD';
    const diffDigest = committedTree ? computeTreeDiffDigest(root, diffBase, committedTree) : null;
    const treeTrailers = [
      ...(committedTree ? [`Foundry-Tree: ${committedTree}`] : []),
      ...(diffDigest ? [`Foundry-Diff: ${diffDigest}`] : []),
    ];
    if (treeTrailers.length) {
      const proofIdx = trailers.findIndex((line) => /^Foundry-Proof:/i.test(line));
      finalTrailers =
        proofIdx === -1
          ? [...trailers, ...treeTrailers]
          : [...trailers.slice(0, proofIdx), ...treeTrailers, ...trailers.slice(proofIdx)];
    }
  }

  const trailer = `Foundry-Task: ${task.id}`;
  // A message that already ends in trailers (Co-Authored-By) keeps one block, so git parses all of them.
  const paragraphs = message.trim().split(/\n\s*\n/);
  const endsInTrailers = paragraphs.length > 1 && paragraphs.at(-1).split('\n').every((line) => /^[\w-]+: \S/.test(line));
  const fullMsg = finalTrailers
    ? `${message.trim()}${endsInTrailers ? '\n' : '\n\n'}${finalTrailers.join('\n')}`
    : message.includes(trailer)
      ? message
      : `${message.trim()}\n\n${trailer}`;
  const res = gitExec(['commit', ...(trailers ? ['--allow-empty'] : []), '-m', fullMsg], root, 30000);
  if (res === null) throw new Error('git commit failed');
  const newHead = (gitExec(['rev-parse', 'HEAD'], root) || '').trim();
  const files = (gitExec(['show', '--name-only', '--no-renames', '--relative', '--format=', '-z', 'HEAD'], root) ?? '').split('\0').filter(Boolean);
  return { committed: true, head: newHead, files };
}

// ---------------------------------------------------------------------------
// High-Level Task Subcommand Dispatcher (`get` -> `show`)
// ---------------------------------------------------------------------------

function assertNoHidden(label, val) {
  const codes = hiddenIn(typeof val === 'string' ? val : JSON.stringify(val ?? ''));
  if (codes.length) {
    throw new Error(`${label} contains invisible Unicode characters (${nameHidden(codes)})`);
  }
}

// One row per task subcommand: what --help prints and which flags the CLI accepts.
const COMPACT_FIELDS = ['id', 'title', 'status', 'priority', 'wave', 'depends_on', 'planned_touches'];

// --limit slices and --compact projects; without either the payload is unchanged.
function shapeEntries(entries, flags) {
  const out = { ok: true, total: entries.length };
  if (flags.limit !== undefined) {
    const n = parsePositiveIntFlag('--limit', flags.limit);
    entries = entries.slice(0, n);
    out.returned = entries.length;
  }
  if (flags.compact) {
    entries = entries.map((e) => Object.fromEntries(COMPACT_FIELDS.filter((k) => e[k] !== undefined).map((k) => [k, e[k]])));
  }
  out.entries = entries;
  return out;
}

export const TASK_HELP = {
  add: {
    usage: 'task add --title "<t>" --touches <a,b> --verify "<cmd>"',
    about: 'Add a planned entry.',
    flags: {
      title: 'entry title (required)',
      touches: 'planned_touches, comma-separated',
      verify: 'acceptance command(s) close runs',
      wave: 'wave number (default 1)',
      depends: 'ids this entry waits on, comma-separated',
      priority: `${Object.keys(PRIORITY_WEIGHT).join('|')} (default medium)`,
      summary: 'what and why',
      notes: 'free notes',
      'no-red': '"<why>": the task changes no behaviour, so close skips the red proof',
      id: 'choose the id (default: next free)',
    },
  },
  show: { usage: 'task show <id>', about: 'Print one entry.', flags: { id: 'entry id (or positional)' } },
  list: {
    usage: 'task list [--status <s,s>] [--limit <n>] [--compact]',
    about: 'List entries.',
    flags: {
      status: 'statuses, comma-separated',
      wave: 'only this wave',
      ids: 'ids, comma-separated',
      summary: 'counts per status instead of entries',
      stats: 'same as --summary',
      limit: 'return at most n entries; total still counts every match',
      compact: `only ${COMPACT_FIELDS.join(', ')} per entry`,
    },
  },
  search: {
    usage: 'task search [<query>] [--status <s,s>] [--limit <n>] [--compact]',
    about: 'Find entries by text or planned file.',
    flags: {
      query: 'text in id, title, summary or notes',
      file: 'a path an entry plans to touch',
      status: 'statuses, comma-separated',
      limit: 'return at most n entries; total still counts every match',
      compact: `only ${COMPACT_FIELDS.join(', ')} per entry`,
    },
  },
  pick: { usage: 'task pick', about: 'Ready entries, best first, and the active task.', flags: { wave: 'only this wave', limit: 'how many (default 5)' } },
  'pick-batch': {
    usage: 'task pick-batch [--worktree [--worktree-dir <dir>]]',
    about: 'Ready entries that can run together without sharing files.',
    flags: {
      wave: 'only this wave',
      max: 'batch size (default 4)',
      shared: 'paths every entry may share, comma-separated',
      skip: 'ids to leave out, comma-separated',
      worktree: 'also create one git worktree per entry',
      'worktree-dir': 'folder for those worktrees',
      ids: 'these ids only; without --worktree, a preview that changes nothing',
    },
  },
  start: { usage: 'task start <id>', about: 'Set in_progress and seal base_head to HEAD; needs verify[].', flags: { id: 'entry id (or positional)' } },
  widen: {
    usage: 'task widen [<id>] --add <a,b | a b> --why "<reason>"',
    about: 'Add paths to planned_touches of the active task (or <id>, given before --add).',
    flags: { add: 'paths, comma- or space-separated, or --add repeated', why: 'reason (required)', id: 'entry id (default: active task)' },
  },
  checkpoint: {
    usage: 'task checkpoint --commit "<msg>" [<id>]',
    about: 'Unverified mid-task commit: scope and code checks only.',
    flags: { commit: 'commit message (required)', id: 'entry id (default: active task)' },
  },
  close: {
    usage: 'task close [<id>] [--timeout-ms <ms>] [--mutate] [--in-place] [--commit ["<msg>"]]',
    about: 'Check scope and code, run verify[] with red and frozen proofs, seal the proof.',
    flags: {
      id: 'entry id (default: active task)',
      'timeout-ms': 'timeout per verify command',
      mutate: 'also run diff micro-mutation proof (refuses 0% killed mutants as HOLLOW_TEST_ORACLE)',
      'in-place': 'run red and frozen proofs atomically at the canonical working directory',
      commit: 'commit the task files with receipt trailers (message optional)',
      notes: 'append to the entry notes',
      'changed-behaviour': '"<why>": tests from base_head may now fail on purpose',
      'no-red': 'refused here: --no-red is fixed at task add',
      'no-run': 'removed; ignored, close always runs verify[]',
    },
  },
  status: { usage: 'task status [<id>]', about: 'Active task (or <id>) and the state of its verify[].', flags: { id: 'entry id (or positional)' } },
  'update-status': {
    usage: 'task update-status <id> <status> | --id <id> --status <status>',
    about: 'Human-only. Set an entry status; completed only through close.',
    flags: { id: 'entry id (or positional)', status: SETTABLE_STATUSES },
  },
  correct: {
    usage: 'task correct --id <id> [--title|--touches|--verify|--wave|--priority|--summary|--depends <v>]',
    about: 'Human-only. Rewrite fields of an entry.',
    flags: {
      id: 'entry id (or positional)',
      title: 'new title',
      touches: 'new planned_touches',
      verify: 'new verify[]',
      wave: 'new wave',
      priority: 'new priority',
      summary: 'new summary',
      depends: 'new depends_on',
    },
  },
  annotate: { usage: 'task annotate --id <id> --notes "<n>"', about: 'Append a note to an entry.', flags: { id: 'entry id (or positional)', notes: 'the note', note: 'same as --notes' } },
  'update-deps': { usage: 'task update-deps --id <id> --depends <ids>', about: 'Replace depends_on.', flags: { id: 'entry id (or positional)', depends: 'ids, comma-separated' } },
  archive: { usage: 'task archive [--ids <ids>]', about: 'Move completed and cancelled entries to the archive file.', flags: { ids: 'only these ids, comma-separated' } },
  check: { usage: 'task check', about: 'Ledger health: format, ids and dependencies.', flags: {} },
};
export const TASK_ALIASES = { get: 'show', finish: 'close', 'next-candidates': 'pick', doctor: 'check' };
export const TASK_SUBCOMMANDS = [...Object.keys(TASK_HELP), ...Object.keys(TASK_ALIASES)].join('|');

function scopeAndCodeBlockers(scopeRes, codeRes) {
  const blockers = [];
  if (scopeRes.fires) blockers.push({ code: 'OUT_OF_SCOPE', msg: scopeRes.msg });
  if (!codeRes.ok) {
    const msg = codeRes.findings.map((f) => `${f.id} (${f.file}:${f.line})`).join('; ');
    blockers.push({ code: 'CODE_CHECKS_FAILED', msg: `Live code checks failed: ${msg}`, record: msg });
  }
  return blockers;
}

// The message keeps every blocker in prose; code, outside, findings, fix and also say the same for a program.
function blockedError(id, blockers, scopeRes, codeRes) {
  const outside = scopeRes.fires ? (scopeRes.outside ?? []) : [];
  const fix =
    blockers[0].code === 'OUT_OF_SCOPE'
      ? `Restore ${outside.join(', ')} to base_head, or widen the task: ${FOUNDRY_CLI} task widen --add ${outside.join(',')} --why "<reason>"`
      : 'Fix each finding at its file:line. To accept one on purpose, ask the owner to run foundry allow <check> --why "<reason>" in their own terminal.';
  return codedError(blockers[0].code, blockers.map((b) => b.msg).join('; also: '), {
    id: String(id),
    outside,
    findings: codeRes.ok ? [] : (codeRes.findings ?? []),
    fix,
    also: blockers.slice(1).map((b) => b.code),
  });
}

// One file per running `task close`, so the Stop hook can tell a close still in flight (often run
// in the background) from a task the agent forgot to close.
function closeMarkerDir(root) {
  return lockPathForRoot(root).replace(/\.lock$/, '.closing');
}

export function markCloseInFlight(root) {
  const dir = closeMarkerDir(root);
  const file = join(dir, `${process.pid}.json`);
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, JSON.stringify({ pid: process.pid, at: Date.now() }), 'utf8');
  } catch {
    return () => {};
  }
  return () => {
    try {
      rmSync(file, { force: true });
    } catch {
      /* a leftover marker is pruned once its pid is gone */
    }
  };
}

export function closeInFlight(root) {
  let names = [];
  try {
    names = readdirSync(closeMarkerDir(root));
  } catch {
    return false;
  }
  return names.some((name) => {
    if (processAlive(Number(name.replace(/\.json$/, '')))) return true;
    try {
      rmSync(join(closeMarkerDir(root), name), { force: true });
    } catch {
      /* ignore */
    }
    return false;
  });
}

export function runTaskCommand(sub, flags = {}, root = process.cwd()) {
  if (sub !== 'close' && sub !== 'finish') return runTaskCommandUnmarked(sub, flags, root);
  const release = markCloseInFlight(root);
  try {
    return runTaskCommandUnmarked(sub, flags, root);
  } finally {
    release();
  }
}

function runTaskCommandUnmarked(sub, flags, root) {
  // Map `get` directly to `show`
  const effectiveSub = sub === 'get' ? 'show' : sub === 'finish' ? 'close' : sub;

  if (effectiveSub === 'show') {
    const id = String(flags.id ?? flags._?.[0] ?? '').trim();
    if (!id) throw usageError('foundry task show requires <id> or --id <id>');
    const entry = readEntries(root).find((e) => String(e.id) === id);
    if (!entry) throw notFound(id);
    return { ok: true, entry };
  }

  if (effectiveSub === 'list') {
    let entries = readEntries(root);
    if (flags.status) {
      const wanted = new Set(String(flags.status).split(',').map((s) => s.trim()));
      entries = entries.filter((e) => wanted.has(e.status));
    }
    if (flags.wave !== undefined) {
      const targetWave = parsePositiveIntFlag('--wave', flags.wave);
      entries = entries.filter((e) => Number(e.wave ?? 1) === targetWave);
    }
    if (flags.ids) {
      const ids = new Set(String(flags.ids).split(',').map((s) => s.trim()));
      entries = entries.filter((e) => ids.has(String(e.id)));
    }
    if (flags.summary || flags.stats) {
      const counts = {};
      for (const e of entries) counts[e.status] = (counts[e.status] || 0) + 1;
      return { ok: true, total: entries.length, counts };
    }
    return shapeEntries(entries, flags);
  }

  if (effectiveSub === 'search') {
    const q = String(flags.query ?? flags._?.[0] ?? '').toLowerCase();
    const fileFilter = flags.file ? String(flags.file).replace(/\\/g, '/') : null;
    const wanted = flags.status ? new Set(String(flags.status).split(',').map((s) => s.trim())) : null;
    const entries = readEntries(root).filter((e) => {
      if (wanted && !wanted.has(e.status)) return false;
      const matchQ = !q || `${e.id} ${e.title} ${e.summary ?? ''} ${e.notes ?? ''}`.toLowerCase().includes(q);
      const matchF = !fileFilter || (e.planned_touches ?? []).some((p) => matchScope(p, fileFilter) || p.includes(fileFilter));
      return matchQ && matchF;
    });
    return shapeEntries(entries, flags);
  }

  if (effectiveSub === 'pick' || effectiveSub === 'next-candidates') {
    const candidates = nextCandidates(root, {
      limit: flags.limit !== undefined ? parsePositiveIntFlag('--limit', flags.limit) : 5,
      wave: flags.wave !== undefined ? parsePositiveIntFlag('--wave', flags.wave) : null,
    });
    return { ok: true, active: openTask(root), candidates };
  }

  if (effectiveSub === 'pick-batch') {
    if (flags.worktree) {
      return provisionWorktreeBatch(root, flags);
    }
    if (typeof flags.ids === 'string' && flags.ids.trim()) return previewIdsBatch(root, flags.ids);
    const batch = pickBatch(root, {
      max: flags.max !== undefined ? parsePositiveIntFlag('--max', flags.max) : 4,
      wave: flags.wave !== undefined ? parsePositiveIntFlag('--wave', flags.wave) : null,
      shared: flags.shared ? String(flags.shared).split(',').map((s) => s.trim()).filter(Boolean) : [],
      skip: flags.skip ? String(flags.skip).split(',').map((s) => s.trim()).filter(Boolean) : [],
    });
    return { ok: true, ...batch };
  }

  if (effectiveSub === 'check' || effectiveSub === 'doctor') {
    const health = checkRoadmapHealth(root);
    return { ...health };
  }

  if (effectiveSub === 'status') {
    const ledgerRoot = resolveLedgerRoot(root);
    const checkout = resolveCheckoutRoot(root);
    const entries = existsSync(roadmapPath(ledgerRoot)) ? readEntries(ledgerRoot) : [];
    const counts = {};
    for (const e of entries) {
      counts[e.status] = (counts[e.status] || 0) + 1;
    }

    const requestedId = String(flags.id ?? flags._?.[0] ?? '').trim();
    if (requestedId) {
      const rawEntry = entries.find((e) => String(e.id) === requestedId);
      if (!rawEntry) throw notFound(requestedId);
      let targetRoot;
      try {
        targetRoot = resolveTaskTargetRoot(ledgerRoot, rawEntry, root);
      } catch (err) {
        if (err?.code === 'WORKTREE_MISSING') {
          return { ok: false, code: 'WORKTREE_MISSING', id: requestedId, worktree: err.worktree, error: err.message };
        }
        throw err;
      }
      const targetTask = formatOpenTaskEntry(rawEntry);
      const evaluated = evaluateTaskVerification(targetRoot, targetTask);
      return {
        ok: true,
        counts,
        active_task: targetTask,
        verification: {
          tree_digest: evaluated.state.digest,
          base_head: evaluated.state.base_head,
          head: evaluated.state.head,
          changed_files: evaluated.state.changedFiles,
          steps: evaluated.steps,
          all_verified: evaluated.allVerified,
        },
      };
    }

    const active = openTask(root);
    let evaluated = null;
    if (active) {
      let targetRoot;
      try {
        targetRoot = resolveTaskTargetRoot(ledgerRoot, active, root);
      } catch (err) {
        if (err?.code === 'WORKTREE_MISSING') {
          return { ok: false, code: 'WORKTREE_MISSING', id: active.id, worktree: err.worktree, error: err.message };
        }
        throw err;
      }
      evaluated = evaluateTaskVerification(targetRoot, active);
    }

    const includeWorktreeTasks = !isLinkedWorktreeCheckout(checkout);
    const worktreeTasks = includeWorktreeTasks
      ? entries
          .filter((e) => e.status === 'in_progress' && typeof e.worktree === 'string' && e.worktree.trim())
          .map((e) => {
            const wtTask = formatOpenTaskEntry(e);
            try {
              const wtRoot = resolveTaskTargetRoot(ledgerRoot, e, ledgerRoot);
              const wtEval = evaluateTaskVerification(wtRoot, wtTask);
              return {
                id: wtTask.id,
                title: wtTask.title,
                status: wtTask.status,
                worktree: wtTask.worktree,
                branch: wtTask.branch,
                worktree_exists: true,
                planned_touches: wtTask.planned_touches,
                verify: wtTask.verify,
                base_head: wtEval.state.base_head,
                head: wtEval.state.head,
                tree_digest: wtEval.state.digest,
                changed_files: wtEval.state.changedFiles,
                steps: wtEval.steps,
                all_verified: wtEval.allVerified,
              };
            } catch (err) {
              if (err?.code === 'WORKTREE_MISSING') {
                return {
                  id: wtTask.id,
                  title: wtTask.title,
                  status: wtTask.status,
                  worktree: wtTask.worktree,
                  branch: wtTask.branch,
                  worktree_exists: false,
                  code: 'WORKTREE_MISSING',
                };
              }
              throw err;
            }
          })
      : undefined;

    return {
      ok: true,
      counts,
      active_task: active,
      ...(includeWorktreeTasks ? { worktree_tasks: worktreeTasks } : {}),
      verification: evaluated
        ? {
            tree_digest: evaluated.state.digest,
            base_head: evaluated.state.base_head,
            head: evaluated.state.head,
            changed_files: evaluated.state.changedFiles,
            steps: evaluated.steps,
            all_verified: evaluated.allVerified,
          }
        : null,
    };
  }

  if (effectiveSub === 'add') {
    return withRoadmapLock(root, () => {
      const entries = existsSync(roadmapPath(root)) ? readEntries(root) : [];
      const archived = readArchivedEntries(root);
      const payload = flags.payload || {};
      const title = String(flags.title ?? payload.title ?? '').trim();
      if (!title) throw usageError('foundry task add requires --title "<title>" (or JSON --input)');
      assertNoHidden('task add', { title, payload, flags });

      const id = String(flags.id ?? payload.id ?? nextEntryId(entries, archived));
      if (entries.some((e) => String(e.id) === id) || archived.some((e) => String(e.id) === id)) {
        throw codedError('DUPLICATE_ID', `Entry ${id} already exists`, { id });
      }
      const touches = flags.touches
        ? String(flags.touches).split(',').map((s) => s.trim()).filter(Boolean)
        : (payload.planned_touches ?? payload.scope ?? []);
      const verify = flags.verify
        ? splitVerifySteps(flags.verify)
        : splitVerifySteps(payload.verify ?? payload.accept ?? []);
      const deps = flags.depends
        ? String(flags.depends).split(',').map((s) => s.trim()).filter(Boolean)
        : (payload.depends_on ?? []);

      const rawWave = flags.wave ?? payload.wave;
      const entry = {
        id,
        title,
        status: payload.status && VALID_STATUSES.has(payload.status) ? payload.status : 'planned',
        priority: flags.priority ?? payload.priority ?? 'medium',
        wave: rawWave !== undefined ? parsePositiveIntFlag('--wave', rawWave) : 1,
        depends_on: deps,
        planned_touches: touches,
        verify,
        ...(textOf(flags.summary, payload.summary) ? { summary: textOf(flags.summary, payload.summary) } : {}),
        ...(textOf(flags.notes, payload.notes) ? { notes: textOf(flags.notes, payload.notes) } : {}),
        ...(textOf(flags['no-red'], payload.no_red) ? { no_red: textOf(flags['no-red'], payload.no_red).trim() } : {}),
        created_at: new Date().toISOString().slice(0, 10),
      };
      if (flags['no-red'] !== undefined && !entry.no_red) {
        throw usageError('foundry task add --no-red requires a reason: --no-red "<why this task changes no behaviour>"');
      }
      if (entry.status === 'in_progress') {
        const refused = noAcceptance(entry);
        if (refused) return refused;
        const head = gitExec(['rev-parse', 'HEAD'], root)?.trim() ?? null;
        if (head) entry.base_head = head;
        if (!entry.started_at) entry.started_at = new Date().toISOString();
      }
      entries.push(entry);
      writeEntries(root, entries);
      return { ok: true, entry };
    });
  }

  if (effectiveSub === 'start') {
    const id = String(flags.id ?? flags._?.[0] ?? '').trim();
    if (!id) throw usageError('foundry task start requires <id> or --id <id>');
    return withRoadmapLock(root, () => {
      const entries = readEntries(root);
      const idx = entries.findIndex((e) => String(e.id) === id);
      if (idx === -1) throw notFound(id);
      const entry = { ...entries[idx] };
      const refused = noAcceptance(entry);
      if (refused) return refused;
      // A linked worktree's binding names its task; the primary checkout has none, so a second unbound task would shadow the first.
      const other =
        !isLinkedWorktreeCheckout(resolveCheckoutRoot(root)) &&
        entries.find((e) => String(e.id) !== id && e.status === 'in_progress' && !e.worktree);
      if (other) {
        return {
          ok: false,
          code: 'TASK_ALREADY_ACTIVE',
          id,
          active: String(other.id),
          error: `Task ${other.id} is already in_progress in this checkout; one checkout runs one task.`,
          fix: `Close or block task ${other.id} first, or start ${id} in its own worktree (task pick-batch --worktree --ids ${id}).`,
        };
      }
      const head = gitExec(['rev-parse', 'HEAD'], root)?.trim() ?? null;
      const sealing = Boolean(head) && (entry.status !== 'in_progress' || !entry.base_head);
      if (sealing) entry.base_head = head;
      entry.status = 'in_progress';
      entry.started_at = new Date().toISOString();
      const checkout = resolveCheckoutRoot(root);
      // Files another session changed before this task: the first start that seals base_head records
      // them with their content, so close leaves them out while untouched. A later start records nothing.
      if (sealing && entry.preexisting === undefined) {
        const touches = entry.planned_touches ?? [];
        const hidden = new Set(checkGitIntegrity(checkout).hiddenFiles);
        const found = treeState(checkout, head).changedFiles.filter(
          (rel) => !hidden.has(rel) && !touches.some((pattern) => matchScope(pattern, rel))
        );
        entry.preexisting = Object.fromEntries(found.map((rel) => [rel, contentMark(checkout, rel)]));
      }
      if (isLinkedWorktreeCheckout(checkout)) {
        entry.worktree = checkout;
        bindWorktreeTask(checkout, { taskId: id, ledgerRoot: resolveLedgerRoot(checkout) });
      }
      entries[idx] = entry;
      writeEntries(root, entries);
      clearTaskProof(root, id);
      captureTaskSeal(checkout, id);
      let symbolMap = null;
      let scopeOutlines = [];
      try {
        symbolMap = buildPlannedTouchesMiniMap(checkout, entry.planned_touches ?? []);
      } catch {
        symbolMap = null;
      }
      try {
        scopeOutlines = buildScopeOutlines(checkout, entry.planned_touches ?? []);
      } catch {
        scopeOutlines = [];
      }
      return {
        ok: true,
        id: entry.id,
        status: entry.status,
        base_head: entry.base_head ?? null,
        planned_touches: entry.planned_touches ?? [],
        verify: entry.verify ?? [],
        ...(sealing && Object.keys(entry.preexisting ?? {}).length
          ? {
              preexisting: Object.keys(entry.preexisting).slice(0, 20),
              preexisting_count: Object.keys(entry.preexisting).length,
              preexisting_note: 'Already changed outside planned_touches before this task: close and --commit leave them out while unchanged; an edit makes one the task\'s own.',
            }
          : {}),
        ...(symbolMap ? { symbol_map: symbolMap } : {}),
        ...(scopeOutlines.length ? { scope_outlines: scopeOutlines } : {}),
      };
    });
  }

  if (effectiveSub === 'widen') {
    const active = openTask(root);
    const id = String(flags.id ?? flags._?.[0] ?? active?.id ?? '').trim();
    const addPaths = String(typeof flags.add === 'string' ? flags.add : '')
      .split(',')
      .map((p) => p.trim().replace(/\\/g, '/').replace(/^\.\//, ''))
      .filter(Boolean);
    const why = String(flags.why ?? '').trim();
    if (!id) throw usageError('foundry task widen requires an active task or --id <id>');
    if (!addPaths.length) throw usageError('foundry task widen requires --add <path>[,<path>]');
    if (why.length < 3) throw usageError('foundry task widen requires --why "<reason>"');
    assertNoHidden('widen', { addPaths, why });
    for (const addPath of addPaths) {
      if (/^\.foundry(?:\/|$)/i.test(addPath)) {
        throw new Error(`Cannot widen task into protected harness path ${addPath}`);
      }
    }
    return withRoadmapLock(root, () => {
      const entries = readEntries(root);
      const idx = entries.findIndex((e) => String(e.id) === id);
      if (idx === -1) throw notFound(id);
      const entry = { ...entries[idx] };
      const touches = Array.isArray(entry.planned_touches) ? [...entry.planned_touches] : [];
      const widenings = Array.isArray(entry.widenings) ? [...entry.widenings] : [];
      for (const addPath of addPaths) {
        if (!touches.includes(addPath)) touches.push(addPath);
        widenings.push({ path: addPath, why, at: new Date().toISOString() });
      }
      entry.planned_touches = touches;
      entry.widenings = widenings;
      entries[idx] = entry;
      writeEntries(root, entries);
      let scopeOutlines = [];
      try {
        const checkout = resolveTaskTargetRoot(root, entry, root);
        scopeOutlines = buildScopeOutlines(checkout, addPaths);
      } catch {
        scopeOutlines = [];
      }
      return {
        ok: true,
        id,
        planned_touches: touches,
        widenings,
        ...(scopeOutlines.length ? { scope_outlines: scopeOutlines } : {}),
      };
    });
  }

  if (effectiveSub === 'update-status' || effectiveSub === 'correct' || effectiveSub === 'annotate' || effectiveSub === 'update-deps') {
    const payload = flags.payload || {};
    const id = String(flags.id ?? payload.id ?? flags._?.[0] ?? '').trim();
    if (!id) throw usageError(`foundry task ${effectiveSub} requires --id <id>`);
    assertNoHidden(effectiveSub, { flags, payload });
    return withRoadmapLock(root, () => {
      const entries = readEntries(root);
      const idx = entries.findIndex((e) => String(e.id) === id);
      if (idx === -1) throw notFound(id);
      const entry = { ...entries[idx] };
      if (effectiveSub === 'update-status') {
        const positional = flags._?.[flags.id ?? payload.id ? 0 : 1];
        const nextStatus = String([flags.status, payload.status, positional].find((s) => typeof s === 'string') ?? '').trim();
        if (!nextStatus) throw usageError(`foundry task update-status requires a status: ${SETTABLE_STATUSES}`);
        if (!VALID_STATUSES.has(nextStatus)) throw usageError(`Invalid status: ${nextStatus}. Valid: ${SETTABLE_STATUSES}`);
        if (nextStatus === 'completed') {
          throw usageError(
            'foundry task update-status cannot mark a task completed; run foundry task close <id> so scope, code checks, and verify[] are enforced'
          );
        }
        if (nextStatus === 'in_progress') {
          if (!entry.base_head) {
            const head = gitExec(['rev-parse', 'HEAD'], root)?.trim() ?? null;
            if (head) entry.base_head = head;
          }
          if (!entry.started_at) entry.started_at = new Date().toISOString();
        }
        entry.status = nextStatus;
      } else if (effectiveSub === 'annotate') {
        const note = textOf(flags.notes, flags.note, payload.notes, payload.note).trim();
        if (!note) throw usageError('foundry task annotate requires --notes "<text>"');
        entry.notes = entry.notes ? `${entry.notes}\n${note}` : note;
      } else if (effectiveSub === 'update-deps') {
        entry.depends_on =
          typeof flags.depends === 'string'
            ? flags.depends.split(',').map((s) => s.trim()).filter(Boolean)
            : (Array.isArray(payload.depends_on) ? payload.depends_on : (entry.depends_on ?? []));
      } else if (effectiveSub === 'correct') {
        const mutatesTouches = typeof flags.touches === 'string' || Array.isArray(payload.planned_touches);
        const mutatesVerify = typeof flags.verify === 'string' || payload.verify !== undefined;
        if (entry.status === 'completed' && (mutatesTouches || mutatesVerify)) {
          throw new Error('Cannot modify planned_touches or verify[] of a completed task');
        }
        if (typeof flags.title === 'string' || typeof payload.title === 'string') {
          const nextTitle = String(typeof flags.title === 'string' ? flags.title : payload.title).trim();
          if (nextTitle) entry.title = nextTitle;
        }
        if (typeof flags.touches === 'string' || Array.isArray(payload.planned_touches)) {
          entry.planned_touches =
            typeof flags.touches === 'string'
              ? flags.touches.split(',').map((s) => s.trim()).filter(Boolean)
              : payload.planned_touches;
        }
        if (typeof flags.verify === 'string' || payload.verify !== undefined) {
          entry.verify = splitVerifySteps(typeof flags.verify === 'string' ? flags.verify : payload.verify);
        }
        if (flags.wave !== undefined || payload.wave !== undefined) {
          entry.wave = parsePositiveIntFlag('--wave', flags.wave !== undefined ? flags.wave : payload.wave);
        }
        if (typeof flags.priority === 'string' || typeof payload.priority === 'string') {
          entry.priority = String(typeof flags.priority === 'string' ? flags.priority : payload.priority);
        }
        if (textOf(flags.summary, payload.summary)) entry.summary = textOf(flags.summary, payload.summary);
        if (typeof flags.depends === 'string' || Array.isArray(payload.depends_on)) {
          entry.depends_on =
            typeof flags.depends === 'string'
              ? flags.depends
                  .split(',')
                  .map((s) => s.trim())
                  .filter(Boolean)
              : payload.depends_on;
        }
      }
      entries[idx] = entry;
      writeEntries(root, entries);
      if (effectiveSub === 'update-status' && entry.status !== 'in_progress') {
        const wtTarget =
          typeof entry.worktree === 'string' && entry.worktree.trim()
            ? resolve(resolveLedgerRoot(root), entry.worktree.trim())
            : null;
        clearWorktreeBinding(wtTarget, id);
      }
      return { ok: true, entry };
    });
  }

  if (effectiveSub === 'close') {
    const ledgerRoot = resolveLedgerRoot(root);
    const active = openTask(root);
    const id = String(flags.id ?? flags._?.[0] ?? active?.id ?? '').trim();
    if (!id) throw usageError('foundry task close requires an active in_progress task or --id <id>');
    if (flags['no-red'] !== undefined) {
      throw usageError(
        `foundry task close does not take --no-red: --no-red is fixed at task add. Add or change a test that fails without your change; if this task changes no behaviour, it needs a new entry: ${FOUNDRY_CLI} task add --no-red "<why>", and the owner cancels this one: ${cancelLine(id)}`
      );
    }
    const changedWhy = textOf(flags['changed-behaviour']).trim();
    if (flags['changed-behaviour'] !== undefined && (!changedWhy || changedWhy === id)) {
      throw usageError('foundry task close --changed-behaviour requires a reason: --changed-behaviour "<why the old tests no longer apply>"');
    }
    const entries = readEntries(ledgerRoot);
    const rawEntry = entries.find((e) => String(e.id) === id);
    if (!rawEntry) throw notFound(id);
    let targetRoot;
    try {
      targetRoot = resolveTaskTargetRoot(ledgerRoot, rawEntry, root);
    } catch (err) {
      if (err?.code === 'WORKTREE_MISSING') {
        return { ok: false, code: 'WORKTREE_MISSING', id, worktree: err.worktree, error: err.message };
      }
      throw err;
    }
    const task = {
      id: String(rawEntry.id),
      title: rawEntry.title ?? '',
      planned_touches: rawEntry.planned_touches ?? [],
      scope: rawEntry.planned_touches ?? [],
      verify: splitVerifySteps(rawEntry.verify ?? rawEntry.accept ?? []),
      base_head: rawEntry.base_head ?? null,
      worktree: rawEntry.worktree ?? null,
      branch: rawEntry.branch ?? null,
      widenings: rawEntry.widenings ?? [],
      preexisting: rawEntry.preexisting ?? null,
    };

    const refused = noAcceptance(task);
    if (refused) return refused;

    // 0. Cryptographic control-plane & golden-fixture seal check (fail fast before running verify[] or hooks).
    const preSeal = verifyRepoSeal(targetRoot, { taskId: task.id, consumeOverrides: false });
    if (!preSeal.ok) {
      const at = new Date().toISOString();
      writeTaskProof(ledgerRoot, id, (prev) => ({
        ...prev,
        close_failures: [...(prev.close_failures ?? []), { code: preSeal.code, msg: preSeal.error, at }].slice(-10),
      }));
      return { ...preSeal, id };
    }

    // 1. Live scope check against base_head, and 2. live source anti-shortcut + deleted-test check
    //    against base_head / HEAD. Both run before either refuses, so one close names every finding.
    const scopeRes = checkLiveScope({ root: targetRoot, task });
    const codeRes = liveCodeChecks({ root: targetRoot, baseRef: task.base_head || 'HEAD', taskId: task.id });
    const blockers = scopeAndCodeBlockers(scopeRes, codeRes);
    if (blockers.length) {
      const at = new Date().toISOString();
      writeTaskProof(ledgerRoot, id, (prev) => ({
        ...prev,
        close_failures: [...(prev.close_failures ?? []), ...blockers.map((b) => ({ code: b.code, msg: b.record ?? b.msg, at }))].slice(-10),
      }));
      throw blockedError(id, blockers, scopeRes, codeRes);
    }

    // 3. Execute every verify[] step here, every time: a recorded run (the agent's own, via
    //    PostToolUse) is advisory and never satisfies close.
    const timeoutMs = resolveVerifyTimeoutMs(flags['timeout-ms']);
    let verifyDurationMs = 0;
    let evaluated = evaluateTaskVerification(targetRoot, task);
    if (evaluated.steps.length) {
      for (const step of evaluated.steps) {
        const run = runBoundedVerifyCommand(step.command, targetRoot, timeoutMs);
        verifyDurationMs += run.duration_ms ?? 0;
        if (run.ok) {
          recordVerificationRun(targetRoot, task, step.command, true);
          continue;
        }
        recordVerificationRun(targetRoot, task, step.command, false);
        const baseTree = baselineTreeSha(targetRoot, task.base_head || 'HEAD');
        const cachedBaseline = baseTree ? readBaselineCache(ledgerRoot, baseTree, step.command) : null;
        const failureRecord = {
          code: 'VERIFY_FAILED',
          msg: step.command,
          exit_code: run.exit_code,
          timed_out: run.timed_out,
          stdout: run.stdout,
          stderr: run.stderr,
          at: new Date().toISOString(),
        };
        writeTaskProof(ledgerRoot, id, (prev) => ({
          ...prev,
          close_failures: [...(prev.close_failures ?? []), failureRecord].slice(-10),
        }));
        return {
          ok: false,
          code: 'VERIFY_FAILED',
          id,
          error: `Verification command failed: ${step.command}`,
          command: step.command,
          exit_code: run.exit_code,
          timed_out: run.timed_out,
          timeout_ms: timeoutMs,
          stdout: run.stdout,
          stderr: run.stderr,
          ...(cachedBaseline
            ? {
                baseline: {
                  cached: true,
                  base_head_tree_sha: baseTree,
                  ok: cachedBaseline.ok,
                  exit_code: cachedBaseline.exit_code,
                  pre_existing_failure: !cachedBaseline.ok,
                },
              }
            : {}),
        };
      }
      evaluated = evaluateTaskVerification(targetRoot, task);
    }

    // 4. Red proof: the same verify[] must not also pass on the code the task started from.
    // 5. Frozen tests: the tests that existed at base_head must still pass on the task's code.
    //    One run computes both, so a refusal names both.
    const inPlace = Boolean(flags['in-place']);
    const { red, frozen } = proveChange(targetRoot, task, { noRed: rawEntry.no_red, why: changedWhy, inPlace }, evaluated.state.changedFiles, timeoutMs);
    const proofBlockers = [];
    if (red.result === 'not-discriminating') {
      proofBlockers.push({
        code: 'NOT_DISCRIMINATING',
        error: `verify[] also passes on base_head ${String(task.base_head).slice(0, 12)}, so it cannot tell this task's change from no change`,
        overlaid: red.overlaid,
        fix: `Add or change a test in planned_touches that fails without your change. If this task changes no behaviour, it needs a new entry created with foundry task add --no-red "<why>"; this one stays in_progress until the owner cancels it: ${cancelLine(id)}`,
      });
    } else if (red.result === 'timed-out' || red.result === 'base-fails' || red.result === 'unavailable') {
      const detail =
        red.result === 'timed-out'
          ? `red proof timed out after ${timeoutMs} ms against base_head ${String(task.base_head).slice(0, 12)}`
          : red.result === 'base-fails'
            ? `base_head ${String(task.base_head).slice(0, 12)} also failed verify[] in the proof worktree, so the red proof is inconclusive`
            : `red proof could not run against base_head ${String(task.base_head).slice(0, 12)}`;
      proofBlockers.push({
        code: 'RED_PROOF_INCONCLUSIVE',
        red_result: red.result,
        error: detail,
        overlaid: red.overlaid,
        fix:
          red.result === 'timed-out'
            ? 'Increase --timeout-ms (or optimize verify[]) so base_head finishes within the deadline, then retry task close.'
            : 'Retry with foundry task close --in-place if ignored local dependencies are missing from temporary worktrees, or fix the broken baseline before closing.',
      });
    }
    if (frozen.result === 'behaviour-changed') {
      proofBlockers.push({
        code: 'BEHAVIOUR_CHANGED',
        error: frozen.timed_out
          ? `this task edited tests that existed at base_head ${String(task.base_head).slice(0, 12)}, and verify[] timed out after ${timeoutMs} ms checking them on this task's code, even alone: ${frozen.files.join(', ')}`
          : frozen.unchecked
            ? `this task edited tests that existed at base_head ${String(task.base_head).slice(0, 12)}, and verify[] cannot run in a temporary worktree to check them: ${frozen.files.join(', ')}`
            : `the tests as they were at base_head ${String(task.base_head).slice(0, 12)} fail on this task's code: ${frozen.files.join(', ')}`,
        files: frozen.files,
        fix: 'Restore the expectations you edited in those files, or fix the code so they hold. If the task is meant to change that behaviour, close with --changed-behaviour "<why>"; the receipt will list the files.',
      });
    }
    if (proofBlockers.length) {
      const at = new Date().toISOString();
      writeTaskProof(ledgerRoot, id, (prev) => ({
        ...prev,
        close_failures: [...(prev.close_failures ?? []), ...proofBlockers.map((b) => ({ code: b.code, msg: b.error, at }))].slice(-10),
      }));
      const [first, ...also] = proofBlockers;
      return { ok: false, ...first, id, ...(also.length ? { also } : {}) };
    }

    let mutation = null;
    if (flags.mutate) {
      mutation = runDiffMutationProof(targetRoot, {
        baseRef: task.base_head || 'HEAD',
        changedFiles: evaluated.state.changedFiles,
        commands: task.verify,
        timeoutMs,
        baselineDurationMs: verifyDurationMs,
        noRed: rawEntry.no_red ?? null,
        inPlace,
      });
      if (mutation.hollow && !rawEntry.no_red) {
        const at = new Date().toISOString();
        writeTaskProof(ledgerRoot, id, (prev) => ({
          ...prev,
          close_failures: [...(prev.close_failures ?? []), { code: 'HOLLOW_TEST_ORACLE', msg: mutation.error, at }].slice(-10),
        }));
        return {
          ok: false,
          code: 'HOLLOW_TEST_ORACLE',
          id,
          error: mutation.error,
          mutation,
          fix: 'Strengthen tests in planned_touches to assert concrete return values, state transitions, or branch outcomes rather than symbol existence alone.',
        };
      }
    }

    // Consume any `--once` fixture seal override only now that every check and proof succeeded.
    const finalSeal = verifyRepoSeal(targetRoot, { taskId: task.id, consumeOverrides: true });
    if (!finalSeal.ok) return { ...finalSeal, id };

    const overridesUsed = collectOverridesForAudit(targetRoot, {
      taskId: task.id,
      since: rawEntry.started_at ?? null,
      includeConsumed: true,
    });
    const receipt = {
      verified_at: new Date().toISOString(),
      base_head: evaluated.state.base_head,
      head: evaluated.state.head,
      tree_digest: evaluated.state.digest,
      changed_files: evaluated.state.changedFiles,
      ...(() => {
        const left = [...untouchedPreexisting(targetRoot, task)].sort();
        return left.length ? { preexisting_left_out: left } : {};
      })(),
      widenings: task.widenings.length,
      overrides_used: overridesUsed,
      steps: task.verify.map((cmd) => ({ command: cmd, status: 'verified' })),
      red,
      frozen,
      ...(inPlace ? { in_place: true } : {}),
      ...(mutation ? { mutation } : {}),
    };

    let before = null;
    const updated = withRoadmapLock(ledgerRoot, () => {
      const currentEntries = readEntries(ledgerRoot);
      const i = currentEntries.findIndex((e) => String(e.id) === id);
      if (i === -1) throw new Error(`Entry ${id} disappeared during close`);
      before = currentEntries[i];
      const closed = {
        ...currentEntries[i],
        status: 'completed',
        completed_at: receipt.verified_at.slice(0, 10),
        proof: receipt,
      };
      if (flags.notes) {
        closed.notes = closed.notes ? `${closed.notes}\n${flags.notes}` : String(flags.notes);
      }
      currentEntries[i] = closed;
      writeEntries(ledgerRoot, currentEntries);
      return closed;
    });

    let commitResult = null;
    if (flags.commit) {
      const msg = stripFoundryLines(textOf(flags.commit)) || task.title;
      try {
        commitResult = safeCommitTask(targetRoot, task, msg, { trailers: receiptTrailers(task, receipt) });
      } catch (err) {
        withRoadmapLock(ledgerRoot, () => {
          const currentEntries = readEntries(ledgerRoot);
          const i = currentEntries.findIndex((e) => String(e.id) === id);
          if (i !== -1) currentEntries[i] = before;
          writeEntries(ledgerRoot, currentEntries);
        });
        return {
          ok: false,
          code: 'COMMIT_FAILED',
          id,
          status: before.status,
          error: `verify[] passed but the commit failed, so the task stays ${before.status}: ${err.message}`,
          fix: 'Fix the cause (a leftover .git/index.lock, a failing commit hook), then run task close --commit again.',
        };
      }
    }
    clearTaskProof(ledgerRoot, id);
    clearTaskSeal(targetRoot);
    if (rawEntry.worktree || isLinkedWorktreeCheckout(targetRoot)) {
      clearWorktreeBinding(targetRoot, id);
    }
    return {
      ok: true,
      id,
      status: updated.status,
      proof: receipt,
      overrides_used: overridesUsed,
      ...(commitResult ? { commit: commitResult } : {}),
    };
  }

  // A mid-task commit: seal, scope, and code checks only, never verify[]; the trailer says so.
  if (effectiveSub === 'checkpoint') {
    const ledgerRoot = resolveLedgerRoot(root);
    const id = String(flags.id ?? flags._?.[0] ?? openTask(root)?.id ?? '').trim();
    const rawEntry = readEntries(ledgerRoot).find((e) => String(e.id) === id);
    if (rawEntry?.status !== 'in_progress') throw new Error('foundry task checkpoint requires an in_progress task');
    const message = stripFoundryLines(textOf(flags.commit));
    if (!message) throw usageError('foundry task checkpoint requires --commit "<message>"');
    const targetRoot = resolveTaskTargetRoot(ledgerRoot, rawEntry, root);
    const sealRes = verifyRepoSeal(targetRoot, { taskId: id, consumeOverrides: false });
    if (!sealRes.ok) return { ...sealRes, id };
    const task = { id, planned_touches: rawEntry.planned_touches ?? [], scope: rawEntry.planned_touches ?? [], base_head: rawEntry.base_head ?? null, preexisting: rawEntry.preexisting ?? null };
    const scopeRes = checkLiveScope({ root: targetRoot, task });
    if (scopeRes.fires) throw blockedError(id, scopeAndCodeBlockers(scopeRes, { ok: true }), scopeRes, { ok: true });
    const codeRes = liveCodeChecks({ root: targetRoot, baseRef: task.base_head || 'HEAD', taskId: id });
    if (!codeRes.ok) throw blockedError(id, scopeAndCodeBlockers(scopeRes, codeRes), scopeRes, codeRes);
    const commit = safeCommitTask(targetRoot, task, `${message}\n\nFoundry-Task: ${id} (unverified)`);
    return { ok: true, id, status: 'in_progress', verified: false, commit };
  }

  if (effectiveSub === 'archive') {
    return withRoadmapLock(root, () => {
      const entries = readEntries(root);
      const ids = flags.ids ? new Set(String(flags.ids).split(',').map((s) => s.trim())) : null;
      const keep = [];
      const moved = [];
      for (const e of entries) {
        if ((ids ? ids.has(String(e.id)) : TERMINAL_STATUSES.has(e.status)) && TERMINAL_STATUSES.has(e.status)) {
          moved.push(e);
        } else {
          keep.push(e);
        }
      }
      if (moved.length) {
        const sealCheck = verifyLedgerSeal(root, { latch: true });
        if (!sealCheck.ok) {
          throw codedError(sealCheck.code, sealCheck.error, {
            ...(sealCheck.corrupt ? { corrupt: true } : {}),
            tampered: sealCheck.tampered,
            control_tampered: sealCheck.control_tampered,
            fix: sealCheck.fix,
          });
        }
        const archFile = archivePath(root);
        const existingArch = existsSync(archFile) ? readRoadmapFile(archFile).entries : olderArchiveEntries(root);
        const lines = [
          JSON.stringify({ [ROADMAP_FORMAT_KEY]: CURRENT_ROADMAP_FORMAT }),
          ...[...existingArch, ...moved].map((e) => JSON.stringify(e)),
        ];
        safeWriteFileSync(archFile, `${lines.join('\n')}\n`);
        writeEntries(root, keep, { beforeArchiveSha: sealCheck.archiveSha });
      }
      return { ok: true, archived: moved.map((e) => e.id), remaining: keep.length };
    });
  }

  throw usageError(`Unknown task subcommand '${sub}'. Use ${TASK_SUBCOMMANDS}; task <subcommand> --help lists its flags.`);
}
