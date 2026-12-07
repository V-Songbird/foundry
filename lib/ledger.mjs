// Unified Single-Ledger Task & DAG/Wave Roadmap Engine on ROADMAP.jsonl (foreman + collet).
// Fixes included:
//  - Fix #2: ROADMAP.jsonl is the sole ledger (in_progress -> planned_touches = scope, verify[] = acceptance, base_head sealed on open)
//  - Fix #14: `get` maps directly to `show`
//  - Fix #16: compact JSON responses
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path, { basename, dirname, join, resolve } from 'node:path';
import { checkLiveScope, liveCodeChecks, matchScope } from './code-checks.mjs';
import { unwrapCommand } from './compressor.mjs';
import {
  canonicalPath,
  extractFileMutations,
  gitExec,
  isLinkedWorktreeCheckout,
  pluginDataDir,
  repoHash,
  resolveCheckoutRoot,
  resolveLedgerRoot,
  safeWriteFileSync,
} from './host-adapter.mjs';
import { hiddenIn, nameHidden } from './unicode-guard.mjs';

export { isLinkedWorktreeCheckout, resolveCheckoutRoot, resolveLedgerRoot };

export const ROADMAP_FILE = 'ROADMAP.jsonl';
export const ARCHIVE_FILE = '.foreman/archive.jsonl';
export const ROADMAP_FORMAT_KEY = '_foreman_format';
export const CURRENT_ROADMAP_FORMAT = 2;

export const VALID_STATUSES = new Set(['planned', 'in_progress', 'completed', 'done', 'deferred', 'blocked', 'cancelled']);
export const TERMINAL_STATUSES = new Set(['completed', 'done', 'cancelled']);
export const PRIORITY_WEIGHT = { critical: 4, high: 3, medium: 2, low: 1 };

export const MIN_VERIFY_TIMEOUT_MS = 1_000;
export const MAX_VERIFY_TIMEOUT_MS = 86_400_000;
export const DEFAULT_VERIFY_TIMEOUT_MS = 300_000;
const VERIFY_OUTPUT_TAIL_CHARS = 2_000;
// eslint-disable-next-line no-control-regex -- strip ANSI CSI/OSC sequences from bounded verify output
const VERIFY_ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*(?:\x07|\x1b\\)/g;

export function resolveVerifyTimeoutMs(flagVal, envVal = process.env.FOUNDRY_VERIFY_TIMEOUT_MS) {
  if (flagVal !== undefined) {
    if (flagVal === true || String(flagVal).trim() === '') {
      const err = new Error('--timeout-ms requires a numeric duration in milliseconds (1000..86400000)');
      err.code = 'USAGE_ERROR';
      throw err;
    }
    const parsed = Number(flagVal);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      const err = new Error('--timeout-ms must be a positive number in milliseconds (1000..86400000)');
      err.code = 'USAGE_ERROR';
      throw err;
    }
    return Math.min(MAX_VERIFY_TIMEOUT_MS, Math.max(MIN_VERIFY_TIMEOUT_MS, Math.trunc(parsed)));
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
  const tail = cleaned.slice(sliceStart);
  return `...[truncated ${sliceStart} chars]\n${tail}`;
}

export function runBoundedVerifyCommand(command, cwd, timeoutMs = DEFAULT_VERIFY_TIMEOUT_MS) {
  const res = spawnSync(command, {
    cwd,
    shell: true,
    encoding: 'utf8',
    timeout: timeoutMs,
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const timedOut = res.error?.code === 'ETIMEDOUT';
  if (timedOut && process.platform === 'win32' && Number.isInteger(res.pid) && res.pid > 0) {
    spawnSync('taskkill', ['/T', '/F', '/PID', String(res.pid)], {
      windowsHide: true,
      stdio: 'ignore',
      timeout: 3000,
    });
    spawnSync(
      'pwsh',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `Get-CimInstance Win32_Process -Filter "ParentProcessId = ${res.pid}" | ForEach-Object { taskkill /T /F /PID $_.ProcessId 2>$null }`,
      ],
      { windowsHide: true, stdio: 'ignore', timeout: 5000 }
    );
  }
  const exitCode = typeof res.status === 'number' ? res.status : timedOut ? 124 : 1;
  const ok = !res.error && res.status === 0;
  const errFallback = !res.stderr && res.error && !timedOut ? res.error.message : '';
  return {
    ok,
    exit_code: exitCode,
    timed_out: timedOut,
    timeout_ms: timeoutMs,
    stdout: boundVerifyOutput(res.stdout),
    stderr: boundVerifyOutput(res.stderr || errFallback),
  };
}

// ---------------------------------------------------------------------------
// Per-Project Bakery Lock (Windows/POSIX safe, zero external deps)
// ---------------------------------------------------------------------------

function resolvedRepo(root) {
  const r = canonicalPath(root || process.cwd());
  return process.platform === 'win32' ? r.toLowerCase() : r;
}

function worktreeGitMetaDir(checkoutRoot) {
  const dotGit = join(resolve(checkoutRoot), '.git');
  try {
    if (existsSync(dotGit) && lstatSync(dotGit).isFile()) {
      const text = readFileSync(dotGit, 'utf8');
      const m = /^gitdir:\s*(.+)$/im.exec(text);
      if (m) {
        const gd = resolve(checkoutRoot, m[1].trim());
        if (existsSync(gd)) return gd;
      }
    }
  } catch {
    /* ignore */
  }
  return null;
}

function worktreeBindingPluginPath(checkoutRoot) {
  return join(pluginDataDir(), 'worktrees', `${repoHash(checkoutRoot)}.json`);
}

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

function removeBindingIfMatches(filePath, { taskId = null, requireTaskMatch = false, normTarget = null } = {}) {
  if (!existsSync(filePath)) return;
  if (!requireTaskMatch && normTarget === null) {
    rmSync(filePath, { force: true });
    return;
  }
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    const taskMatches =
      taskId !== null && taskId !== undefined && parsed?.task_id !== undefined && String(parsed.task_id) === String(taskId);
    const wtMatches = normTarget !== null && parsed?.worktree === normTarget;
    if (requireTaskMatch) {
      if (!parsed?.task_id || taskMatches) rmSync(filePath, { force: true });
    } else if (wtMatches || taskMatches) {
      rmSync(filePath, { force: true });
    }
  } catch {
    if (normTarget === null) rmSync(filePath, { force: true });
  }
}

export function clearWorktreeBinding(wtRoot, taskId = null) {
  const hasTaskId = taskId !== null && taskId !== undefined;
  if (wtRoot) {
    const rawTarget = resolve(wtRoot);
    const dirExists = existsSync(rawTarget);
    const effectiveTarget = dirExists ? resolveCheckoutRoot(rawTarget) : rawTarget;
    const requireTaskMatch = dirExists && hasTaskId;
    removeBindingIfMatches(worktreeBindingPluginPath(effectiveTarget), { taskId, requireTaskMatch });
    if (effectiveTarget !== rawTarget) {
      removeBindingIfMatches(worktreeBindingPluginPath(rawTarget), { taskId, requireTaskMatch });
    }
    const metaDir = dirExists ? worktreeGitMetaDir(effectiveTarget) : null;
    if (metaDir) {
      removeBindingIfMatches(join(metaDir, 'foundry-task.json'), { taskId, requireTaskMatch });
    }
    const normTarget = resolvedRepo(effectiveTarget);
    const wtDir = join(pluginDataDir(), 'worktrees');
    if (existsSync(wtDir)) {
      try {
        for (const name of readdirSync(wtDir)) {
          if (!name.endsWith('.json')) continue;
          const full = join(wtDir, name);
          try {
            const parsed = JSON.parse(readFileSync(full, 'utf8'));
            const taskMatches = hasTaskId && String(parsed?.task_id) === String(taskId);
            const wtMatches = parsed?.worktree === normTarget;
            if (taskMatches || (!requireTaskMatch && wtMatches)) {
              rmSync(full, { force: true });
            }
          } catch {
            /* ignore corrupt binding */
          }
        }
      } catch {
        /* ignore */
      }
    }
    return;
  }
  if (hasTaskId) {
    const wtDir = join(pluginDataDir(), 'worktrees');
    if (existsSync(wtDir)) {
      try {
        for (const name of readdirSync(wtDir)) {
          if (!name.endsWith('.json')) continue;
          const full = join(wtDir, name);
          try {
            const parsed = JSON.parse(readFileSync(full, 'utf8'));
            if (String(parsed?.task_id) === String(taskId)) rmSync(full, { force: true });
          } catch {
            /* ignore */
          }
        }
      } catch {
        /* ignore */
      }
    }
  }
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

export function readWorktreeBinding(root) {
  const checkout = resolveCheckoutRoot(root);
  const normCheckout = resolvedRepo(checkout);
  const candidates = [worktreeBindingPluginPath(checkout)];
  const metaDir = worktreeGitMetaDir(checkout);
  if (metaDir) candidates.push(join(metaDir, 'foundry-task.json'));

  for (const file of candidates) {
    if (!existsSync(file)) continue;
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'));
      if (parsed?.task_id && (!parsed.worktree || parsed.worktree === normCheckout)) {
        return parsed;
      }
    } catch {
      /* ignore corrupt binding */
    }
  }
  return null;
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
// ROADMAP.jsonl Reader / Writer + Direct-Edit Guard
// ---------------------------------------------------------------------------

export function roadmapPath(root) {
  return join(resolveLedgerRoot(root), ROADMAP_FILE);
}

export function archivePath(root) {
  return join(resolveLedgerRoot(root), ARCHIVE_FILE);
}

export function isFormatMeta(obj) {
  return Boolean(
    obj &&
      typeof obj === 'object' &&
      (Number.isInteger(obj[ROADMAP_FORMAT_KEY]) || Number.isInteger(obj.foreman_roadmap_format))
  );
}

export function readRoadmapFile(filePath) {
  if (!existsSync(filePath)) return { format: CURRENT_ROADMAP_FORMAT, hasMeta: false, entries: [] };
  const raw = readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  let format = CURRENT_ROADMAP_FORMAT;
  let hasMeta = false;
  const entries = [];
  for (let i = 0; i < lines.length; i++) {
    let parsed;
    try {
      parsed = JSON.parse(lines[i]);
    } catch (err) {
      throw new Error(`Invalid JSON in ${basename(filePath)} line ${i + 1}: ${err.message}`);
    }
    if (i === 0 && isFormatMeta(parsed)) {
      format = Number.isInteger(parsed[ROADMAP_FORMAT_KEY]) ? parsed[ROADMAP_FORMAT_KEY] : parsed.foreman_roadmap_format;
      hasMeta = true;
      continue;
    }
    entries.push(parsed);
  }
  return { format, hasMeta, entries };
}

export function readEntries(root) {
  return readRoadmapFile(roadmapPath(root)).entries;
}

export function writeEntries(root, entries, { keepMeta = true } = {}) {
  const file = roadmapPath(root);
  const prev = existsSync(file) ? readRoadmapFile(file) : { hasMeta: keepMeta, format: CURRENT_ROADMAP_FORMAT };
  const outLines = [];
  if (prev.hasMeta || keepMeta) {
    outLines.push(JSON.stringify({ [ROADMAP_FORMAT_KEY]: prev.format || CURRENT_ROADMAP_FORMAT }));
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
}

export function nextEntryId(entries) {
  let max = 0;
  for (const e of entries) {
    const n = Number.parseInt(String(e.id || '').replace(/\D+/g, ''), 10);
    if (Number.isFinite(n) && n > max) max = n;
  }
  return String(max + 1).padStart(3, '0');
}

export function checkRoadmapGuard(call, root = process.cwd()) {
  if (!existsSync(roadmapPath(root)) && !existsSync(archivePath(root))) return null;
  const ledgerRoot = resolveLedgerRoot(root);
  for (const mut of extractFileMutations(call)) {
    for (const targetPath of [mut.filePath, mut.sourcePath]) {
      if (!targetPath) continue;
      const base = basename(targetPath).toLowerCase();
      const absFile = resolve(targetPath);
      const relRoot = path.relative(resolve(root), absFile).replace(/\\/g, '/').toLowerCase();
      const relLedger = path.relative(resolve(ledgerRoot), absFile).replace(/\\/g, '/').toLowerCase();
      if (base === 'roadmap.jsonl' || relRoot === '.foreman/archive.jsonl' || relLedger === '.foreman/archive.jsonl') {
        return {
          gate: 'roadmap-guard',
          code: 'DIRECT_ROADMAP_EDIT_BLOCKED',
          file: base === 'roadmap.jsonl' ? 'ROADMAP.jsonl' : '.foreman/archive.jsonl',
          msg: `Direct ${call.rawTool || call.tool} of ${basename(targetPath)} is blocked to preserve ledger invariants.`,
          fix: 'Use foundry task <add|show|get|list|pick|pick-batch|start|widen|close|update-status|correct|archive>.',
        };
      }
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Active Task, treeState against base_head, and verify[] Step Sealing (Fix #2)
// ---------------------------------------------------------------------------

export function splitVerifySteps(verifyOrAccept) {
  if (Array.isArray(verifyOrAccept)) {
    return verifyOrAccept.map((s) => String(s || '').trim()).filter(Boolean);
  }
  const raw = typeof verifyOrAccept === 'string' ? verifyOrAccept.trim() : '';
  if (!raw) return [];
  const steps = [];
  let start = 0;
  let quote = null;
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
    if (c === '&' && raw[i + 1] === '&') {
      const part = raw.slice(start, i).trim();
      if (part) steps.push(part);
      start = i + 2;
      i++;
    }
  }
  const tail = raw.slice(start).trim();
  if (tail) steps.push(tail);
  return steps;
}

export function formatOpenTaskEntry(active) {
  const touches = Array.isArray(active.planned_touches)
    ? active.planned_touches
    : Array.isArray(active.scope)
      ? active.scope
      : [];
  const verify = splitVerifySteps(active.verify ?? active.accept ?? []);
  return {
    id: String(active.id),
    title: String(active.title ?? ''),
    status: active.status,
    priority: active.priority ?? 'medium',
    wave: active.wave ?? 1,
    planned_touches: touches,
    scope: touches,
    verify,
    base_head: active.base_head ?? null,
    worktree: active.worktree ?? null,
    branch: active.branch ?? null,
    widenings: Array.isArray(active.widenings) ? active.widenings : [],
    notes: active.notes ?? '',
  };
}

export function openTask(root) {
  let entries;
  try {
    entries = readEntries(root);
  } catch {
    return null;
  }
  const checkout = resolveCheckoutRoot(root);
  const ledgerRoot = resolveLedgerRoot(checkout);
  const normCheckout = resolvedRepo(checkout);
  const binding = readWorktreeBinding(checkout);
  if (binding?.task_id) {
    const bound = entries.find((e) => String(e.id) === String(binding.task_id));
    const boundWtMatch =
      !bound?.worktree ||
      !String(bound.worktree).trim() ||
      resolvedRepo(resolve(ledgerRoot, String(bound.worktree).trim())) === normCheckout;
    if (!bound || bound.status !== 'in_progress' || !boundWtMatch) {
      clearWorktreeBinding(checkout, binding.task_id);
    } else {
      return formatOpenTaskEntry(bound);
    }
  }
  const byWorktreeMatches = entries.filter(
    (e) =>
      typeof e.worktree === 'string' &&
      e.worktree.trim() &&
      resolvedRepo(resolve(ledgerRoot, e.worktree.trim())) === normCheckout
  );
  if (byWorktreeMatches.length) {
    const activeWt = byWorktreeMatches.filter((e) => e.status === 'in_progress').at(-1);
    return activeWt ? formatOpenTaskEntry(activeWt) : null;
  }
  if (isLinkedWorktreeCheckout(checkout)) {
    // Unbound linked worktree must never silently inherit an unrelated worktree's .at(-1) task
    const unboundActive = entries.filter((e) => e.status === 'in_progress' && !e.worktree).at(-1);
    return unboundActive ? formatOpenTaskEntry(unboundActive) : null;
  }
  const active = entries.filter((e) => e.status === 'in_progress' && !e.worktree).at(-1);
  if (!active) return null;
  return formatOpenTaskEntry(active);
}

export function isSharedLedgerPath(relPath) {
  const norm = String(relPath || '').replace(/\\/g, '/');
  return (
    norm === 'ROADMAP.jsonl' ||
    norm === '.foreman' ||
    norm.startsWith('.foreman/') ||
    norm === '.collet' ||
    norm.startsWith('.collet/') ||
    norm === '.foundry' ||
    norm.startsWith('.foundry/') ||
    /^ROADMAP\.jsonl\.backup-/.test(norm) ||
    /^\.foreman\/archive\.jsonl\.backup-/.test(norm)
  );
}

/**
 * Fix #2: Working-tree + committed changes digest anchored at `baseHead` (sealed on task start).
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
  const changedRaw = gitExec(['diff', '--name-only', '--no-renames', '--relative', '-z', base, '--', '.'], root) ?? '';
  const cachedRaw = gitExec(['diff', '--cached', '--name-only', '--no-renames', '--relative', '-z', base, '--', '.'], root) ?? '';
  const freshRaw = gitExec(['ls-files', '--others', '--exclude-standard', '-z', '--', '.'], root) ?? '';

  const changedFiles = [
    ...new Set([...changedRaw.split('\0'), ...cachedRaw.split('\0'), ...freshRaw.split('\0')].filter(Boolean)),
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
    .replace(/(?:\n|^)\[\[(?:hush|foundry):exit=[^\]]*\]\][ \t]*$/g, '')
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
 * Task 102: Factual single-line (<40 token) loop-meter without prescriptive msg or git diff.
 * Emits ONLY on A->A (same tree_digest repeat), A->B->A (tree oscillation), or >=3 distinct
 * tree_digests failing with the identical error_fingerprint.
 */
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

  const state = treeState(root, task?.base_head ?? null);
  const digest = state.digest ?? 'no-git';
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

export function evaluateTaskVerification(root, task) {
  const state = treeState(root, task?.base_head);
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
    allVerified: steps.every((s) => s.status === 'verified'),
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

export function evaluateBaselineVerification(
  root,
  { baseRef = 'HEAD', commands = [], timeoutMs = DEFAULT_VERIFY_TIMEOUT_MS, refresh = false } = {}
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
      all_passed: true,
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
    } else {
      const tmpParent = mkdtempSync(join(tmpdir(), 'foundry-basewt-'));
      const wtDir = join(tmpParent, 'wt');
      let linkedNodeModules = false;
      try {
        const added = gitExec(['worktree', 'add', '--detach', '--quiet', wtDir, baseCommit], root);
        if (added === null) {
          throw new Error(`Unable to create temporary detached worktree for baseline ${baseRef}`);
        }
        const sourceNm = [join(resolve(root), 'node_modules'), join(resolveLedgerRoot(root), 'node_modules')].find((p) =>
          existsSync(p)
        );
        const wtNm = join(wtDir, 'node_modules');
        if (sourceNm && !existsSync(wtNm)) {
          try {
            symlinkSync(sourceNm, wtNm, 'junction');
            linkedNodeModules = true;
          } catch {
            /* optional junction */
          }
        }
        runMissesIn(wtDir, 'detached_worktree');
      } finally {
        if (linkedNodeModules) {
          try {
            unlinkSync(join(wtDir, 'node_modules'));
          } catch {
            /* ignore */
          }
        }
        gitExec(['worktree', 'remove', '--force', wtDir], root);
        rmSync(tmpParent, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        gitExec(['worktree', 'prune'], root);
      }
    }
  }

  const steps = stepsList.map((cmd) => {
    const rec = resolvedByCmd.get(normCmd(cmd));
    return {
      command: cmd,
      ok: Boolean(rec?.ok),
      exit_code: rec?.exit_code ?? 0,
      timed_out: Boolean(rec?.timed_out),
      cached: Boolean(rec?.cached),
      evaluated_in: rec?.evaluated_in ?? 'cache',
      stdout: rec?.stdout ?? '',
      stderr: rec?.stderr ?? '',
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
  const { entries } = readRoadmapFile(file);
  const findings = [];
  const byId = new Map();

  for (const e of entries) {
    if (!e.id || typeof e.id !== 'string') {
      findings.push({ code: 'MISSING_ID', message: 'Entry missing string id' });
      continue;
    }
    if (byId.has(e.id)) {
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
      if (!byId.has(String(dep))) {
        findings.push({ code: 'MISSING_DEPENDENCY', id: e.id, message: `Entry ${e.id} depends on missing ${dep}` });
      }
    }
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
      const target = byId.get(String(dep));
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
  const inProgress = strictDisjoint ? entries.filter((e) => e.status === 'in_progress') : [];
  const candidates = nextCandidates(root, { limit: 100, wave, skip });
  if (!candidates.length) return { wave: wave ?? null, selected: [], skipped_conflicts: [] };
  const targetWave = wave !== null ? Number(wave) : Number(candidates[0].wave ?? 1);
  const pool = candidates.filter((c) => Number(c.wave ?? 1) === targetWave);
  const selected = [];
  const skippedConflicts = [];
  const effectiveShared = strictDisjoint ? [] : shared;

  for (const cand of pool) {
    if (selected.length >= max) break;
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

function provisionWorktreeBatch(root, flags = {}) {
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
    let targetWave = flags.wave !== undefined ? Number(flags.wave) : null;
    let selected = [];
    let skippedConflicts = [];

    if (typeof flags.ids === 'string' && flags.ids.trim()) {
      const requestedIds = flags.ids
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      for (const id of requestedIds) {
        const entry = byId.get(id);
        if (!entry) throw new Error(`Entry ${id} not found in ROADMAP.jsonl`);
        if (entry.status !== 'planned') {
          throw new Error(`Entry ${id} has status '${entry.status}' (expected 'planned' for pick-batch --worktree)`);
        }
        const unmet = (entry.depends_on || []).filter((dep) => {
          const d = byId.get(String(dep));
          return !d || !TERMINAL_STATUSES.has(d.status);
        });
        if (unmet.length) {
          throw new Error(`Entry ${id} has unmet dependencies: ${unmet.join(', ')}`);
        }
        selected.push(entry);
      }
      if (targetWave === null && selected.length) targetWave = Number(selected[0].wave ?? 1);
    } else {
      const batch = pickBatch(ledgerRoot, {
        max: flags.max ? Number(flags.max) : 4,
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

export function safeCommitTask(root, task, message) {
  const state = treeState(root, task.base_head);
  if (!state.available) throw new Error('git repository unavailable for safe-commit');
  const scope = task.planned_touches ?? [];
  const outOfScope = state.changedFiles.filter((rel) => !scope.some((pat) => matchScope(pat, rel)));
  if (outOfScope.length) {
    throw new Error(`Refusing commit: out-of-scope files changed: ${outOfScope.join(', ')}`);
  }
  const toStage = [...state.changedFiles];
  const roadmapTracked =
    existsSync(join(resolve(root), ROADMAP_FILE)) &&
    gitExec(['ls-files', '--error-unmatch', '--', ROADMAP_FILE], root) !== null;
  if (roadmapTracked) toStage.push(ROADMAP_FILE);
  if (!toStage.length) return { committed: false, reason: 'nothing-to-commit' };

  const preStageRaw = gitExec(['ls-files', '-s', '-z', '--', ...toStage], root) ?? '';
  const execBitFiles = [];
  for (const rec of preStageRaw.split('\0').filter(Boolean)) {
    const tab = rec.indexOf('\t');
    if (tab === -1) continue;
    const mode = rec.slice(0, tab).trim().split(/\s+/)[0];
    const rel = rec.slice(tab + 1);
    if (mode === '100755' && rel) execBitFiles.push(rel);
  }

  gitExec(['add', '--', ...toStage], root);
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

  const stagedRaw = gitExec(['diff', '--cached', '--name-only', '--no-renames', '--relative', '-z'], root) ?? '';
  const stagedAll = stagedRaw.split('\0').filter(Boolean);
  if (!stagedAll.length) return { committed: false, reason: 'nothing-to-commit' };

  const toStageSet = new Set(toStage);
  const extraStaged = stagedAll.filter((rel) => !toStageSet.has(rel));
  if (extraStaged.length > 0) {
    gitExec(['reset', '-q', 'HEAD', '--', ...extraStaged], root);
  }

  const trailer = `Foundry-Task: ${task.id}`;
  const fullMsg = message.includes(trailer) ? message : `${message.trim()}\n\n${trailer}`;
  const res = gitExec(['commit', '-m', fullMsg], root);
  if (res === null) throw new Error('git commit failed');
  const newHead = (gitExec(['rev-parse', 'HEAD'], root) || '').trim();
  return { committed: true, head: newHead, files: toStage };
}

// ---------------------------------------------------------------------------
// High-Level Task Subcommand Dispatcher (Fix #14: `get` -> `show`)
// ---------------------------------------------------------------------------

function assertNoHidden(label, val) {
  const codes = hiddenIn(typeof val === 'string' ? val : JSON.stringify(val ?? ''));
  if (codes.length) {
    throw new Error(`${label} contains invisible Unicode characters (${nameHidden(codes)})`);
  }
}

export function runTaskCommand(sub, flags = {}, root = process.cwd()) {
  // Fix #14: map `get` directly to `show`
  const effectiveSub = sub === 'get' ? 'show' : sub === 'finish' ? 'close' : sub;

  if (effectiveSub === 'show') {
    const id = String(flags.id ?? flags._?.[0] ?? '').trim();
    if (!id) throw new Error('foundry task show requires <id> or --id <id>');
    const entry = readEntries(root).find((e) => String(e.id) === id);
    if (!entry) throw new Error(`Entry ${id} not found in ROADMAP.jsonl`);
    return { ok: true, entry };
  }

  if (effectiveSub === 'list') {
    let entries = readEntries(root);
    if (flags.status) {
      const wanted = new Set(String(flags.status).split(',').map((s) => s.trim()));
      entries = entries.filter((e) => wanted.has(e.status));
    }
    if (flags.wave) {
      entries = entries.filter((e) => Number(e.wave ?? 1) === Number(flags.wave));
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
    return { ok: true, total: entries.length, entries };
  }

  if (effectiveSub === 'search') {
    const q = String(flags.query ?? flags._?.[0] ?? '').toLowerCase();
    const fileFilter = flags.file ? String(flags.file).replace(/\\/g, '/') : null;
    const entries = readEntries(root).filter((e) => {
      const matchQ = !q || `${e.id} ${e.title} ${e.summary ?? ''} ${e.notes ?? ''}`.toLowerCase().includes(q);
      const matchF = !fileFilter || (e.planned_touches ?? []).some((p) => matchScope(p, fileFilter) || p.includes(fileFilter));
      return matchQ && matchF;
    });
    return { ok: true, total: entries.length, entries };
  }

  if (effectiveSub === 'pick' || effectiveSub === 'next-candidates') {
    const candidates = nextCandidates(root, {
      limit: flags.limit ? Number(flags.limit) : 5,
      wave: flags.wave !== undefined ? Number(flags.wave) : null,
    });
    return { ok: true, active: openTask(root), candidates };
  }

  if (effectiveSub === 'pick-batch') {
    if (flags.worktree) {
      return provisionWorktreeBatch(root, flags);
    }
    const batch = pickBatch(root, {
      max: flags.max ? Number(flags.max) : 4,
      wave: flags.wave !== undefined ? Number(flags.wave) : null,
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
      if (!rawEntry) throw new Error(`Entry ${requestedId} not found in ROADMAP.jsonl`);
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
      const payload = flags.payload || {};
      const title = String(flags.title ?? payload.title ?? '').trim();
      if (!title) throw new Error('foundry task add requires --title "<title>" (or JSON --input)');
      assertNoHidden('task add', { title, payload, flags });

      const id = String(flags.id ?? payload.id ?? nextEntryId(entries));
      if (entries.some((e) => String(e.id) === id)) throw new Error(`Entry ${id} already exists`);
      const touches = flags.touches
        ? String(flags.touches).split(',').map((s) => s.trim()).filter(Boolean)
        : (payload.planned_touches ?? payload.scope ?? []);
      const verify = flags.verify
        ? splitVerifySteps(flags.verify)
        : splitVerifySteps(payload.verify ?? payload.accept ?? []);
      const deps = flags.depends
        ? String(flags.depends).split(',').map((s) => s.trim()).filter(Boolean)
        : (payload.depends_on ?? []);

      const entry = {
        id,
        title,
        status: payload.status && VALID_STATUSES.has(payload.status) ? payload.status : 'planned',
        priority: flags.priority ?? payload.priority ?? 'medium',
        wave: Number(flags.wave ?? payload.wave ?? 1),
        depends_on: deps,
        planned_touches: touches,
        verify,
        ...(payload.summary || flags.summary ? { summary: String(flags.summary ?? payload.summary) } : {}),
        ...(payload.notes || flags.notes ? { notes: String(flags.notes ?? payload.notes) } : {}),
        created_at: new Date().toISOString().slice(0, 10),
      };
      if (entry.status === 'in_progress') {
        const head = gitExec(['rev-parse', 'HEAD'], root)?.trim() ?? null;
        if (head) entry.base_head = head;
      }
      entries.push(entry);
      writeEntries(root, entries);
      return { ok: true, entry };
    });
  }

  if (effectiveSub === 'start') {
    const id = String(flags.id ?? flags._?.[0] ?? '').trim();
    if (!id) throw new Error('foundry task start requires <id> or --id <id>');
    return withRoadmapLock(root, () => {
      const entries = readEntries(root);
      const idx = entries.findIndex((e) => String(e.id) === id);
      if (idx === -1) throw new Error(`Entry ${id} not found in ROADMAP.jsonl`);
      const entry = { ...entries[idx] };
      const head = gitExec(['rev-parse', 'HEAD'], root)?.trim() ?? null;
      if (entry.status !== 'in_progress' || !entry.base_head) {
        if (head) entry.base_head = head;
      }
      entry.status = 'in_progress';
      entry.started_at = new Date().toISOString();
      const checkout = resolveCheckoutRoot(root);
      if (isLinkedWorktreeCheckout(checkout)) {
        entry.worktree = checkout;
        bindWorktreeTask(checkout, { taskId: id, ledgerRoot: resolveLedgerRoot(checkout) });
      }
      entries[idx] = entry;
      writeEntries(root, entries);
      clearTaskProof(root, id);
      return {
        ok: true,
        id: entry.id,
        status: entry.status,
        base_head: entry.base_head ?? null,
        planned_touches: entry.planned_touches ?? [],
        verify: entry.verify ?? [],
      };
    });
  }

  if (effectiveSub === 'widen') {
    const active = openTask(root);
    const id = String(flags.id ?? flags._?.[0] ?? active?.id ?? '').trim();
    const addPath = String(flags.add ?? '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
    const why = String(flags.why ?? '').trim();
    if (!id) throw new Error('foundry task widen requires an active task or --id <id>');
    if (!addPath) throw new Error('foundry task widen requires --add <path>');
    if (why.length < 3) throw new Error('foundry task widen requires --why "<reason>"');
    assertNoHidden('widen', { addPath, why });
    if (/^\.(?:foundry|collet)(?:\/|$)/i.test(addPath)) {
      throw new Error(`Cannot widen task into protected harness path ${addPath}`);
    }
    return withRoadmapLock(root, () => {
      const entries = readEntries(root);
      const idx = entries.findIndex((e) => String(e.id) === id);
      if (idx === -1) throw new Error(`Entry ${id} not found in ROADMAP.jsonl`);
      const entry = { ...entries[idx] };
      const touches = Array.isArray(entry.planned_touches) ? [...entry.planned_touches] : [];
      if (!touches.includes(addPath)) touches.push(addPath);
      const widenings = Array.isArray(entry.widenings) ? [...entry.widenings] : [];
      widenings.push({ path: addPath, why, at: new Date().toISOString() });
      entry.planned_touches = touches;
      entry.widenings = widenings;
      entries[idx] = entry;
      writeEntries(root, entries);
      return { ok: true, id, planned_touches: touches, widenings };
    });
  }

  if (effectiveSub === 'update-status' || effectiveSub === 'correct' || effectiveSub === 'annotate' || effectiveSub === 'update-deps') {
    const payload = flags.payload || {};
    const id = String(flags.id ?? payload.id ?? flags._?.[0] ?? '').trim();
    if (!id) throw new Error(`foundry task ${effectiveSub} requires --id <id>`);
    assertNoHidden(effectiveSub, { flags, payload });
    return withRoadmapLock(root, () => {
      const entries = readEntries(root);
      const idx = entries.findIndex((e) => String(e.id) === id);
      if (idx === -1) throw new Error(`Entry ${id} not found in ROADMAP.jsonl`);
      const entry = { ...entries[idx] };
      if (effectiveSub === 'update-status') {
        const nextStatus = String(flags.status ?? payload.status ?? '').trim();
        if (!VALID_STATUSES.has(nextStatus)) throw new Error(`Invalid status: ${nextStatus}`);
        if (nextStatus === 'in_progress' && !entry.base_head) {
          const head = gitExec(['rev-parse', 'HEAD'], root)?.trim() ?? null;
          if (head) entry.base_head = head;
        }
        entry.status = nextStatus;
      } else if (effectiveSub === 'annotate') {
        const note = String(flags.notes ?? flags.note ?? payload.notes ?? payload.note ?? '').trim();
        entry.notes = entry.notes ? `${entry.notes}\n${note}` : note;
      } else if (effectiveSub === 'update-deps') {
        entry.depends_on =
          typeof flags.depends === 'string'
            ? flags.depends.split(',').map((s) => s.trim()).filter(Boolean)
            : (Array.isArray(payload.depends_on) ? payload.depends_on : (entry.depends_on ?? []));
      } else if (effectiveSub === 'correct') {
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
        if ((flags.wave !== undefined && flags.wave !== true) || payload.wave !== undefined) {
          entry.wave = Number(flags.wave !== undefined && flags.wave !== true ? flags.wave : payload.wave);
        }
        if (typeof flags.priority === 'string' || typeof payload.priority === 'string') {
          entry.priority = String(typeof flags.priority === 'string' ? flags.priority : payload.priority);
        }
        if (typeof payload.summary === 'string') entry.summary = payload.summary;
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
    if (!id) throw new Error('foundry task close requires an active in_progress task or --id <id>');
    const entries = readEntries(ledgerRoot);
    const rawEntry = entries.find((e) => String(e.id) === id);
    if (!rawEntry) throw new Error(`Entry ${id} not found in ROADMAP.jsonl`);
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
    };

    // 1. Live scope check against base_head
    const scopeRes = checkLiveScope({ root: targetRoot, task });
    if (scopeRes.fires) {
      writeTaskProof(ledgerRoot, id, (prev) => ({
        ...prev,
        close_failures: [...(prev.close_failures ?? []), { code: 'OUT_OF_SCOPE', msg: scopeRes.msg, at: new Date().toISOString() }].slice(-10),
      }));
      throw new Error(scopeRes.msg);
    }

    // 2. Live source anti-shortcut + deleted-test check against base_head / HEAD
    const codeRes = liveCodeChecks({ root: targetRoot, baseRef: task.base_head || 'HEAD' });
    if (!codeRes.ok) {
      const msg = codeRes.findings.map((f) => `${f.id} (${f.file}:${f.line})`).join('; ');
      writeTaskProof(ledgerRoot, id, (prev) => ({
        ...prev,
        close_failures: [...(prev.close_failures ?? []), { code: 'CODE_CHECKS_FAILED', msg, at: new Date().toISOString() }].slice(-10),
      }));
      throw new Error(`Live code checks failed: ${msg}`);
    }

    // 3. Execute unverified verify[] steps (unless already sealed on current tree_digest)
    const timeoutMs = resolveVerifyTimeoutMs(flags['timeout-ms']);
    let evaluated = evaluateTaskVerification(targetRoot, task);
    if (!evaluated.allVerified) {
      if (flags['no-run']) {
        const pending = evaluated.steps.filter((s) => s.status !== 'verified').map((s) => `${s.command} (${s.status})`);
        throw new Error(`Unverified verify[] steps: ${pending.join(', ')}`);
      }
      for (const step of evaluated.steps) {
        if (step.status === 'verified') continue;
        const run = runBoundedVerifyCommand(step.command, targetRoot, timeoutMs);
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

    const receipt = {
      verified_at: new Date().toISOString(),
      base_head: evaluated.state.base_head,
      head: evaluated.state.head,
      tree_digest: evaluated.state.digest,
      changed_files: evaluated.state.changedFiles,
      widenings: task.widenings.length,
      steps: task.verify.map((cmd) => ({ command: cmd, status: 'verified' })),
    };

    const updated = withRoadmapLock(ledgerRoot, () => {
      const currentEntries = readEntries(ledgerRoot);
      const i = currentEntries.findIndex((e) => String(e.id) === id);
      if (i === -1) throw new Error(`Entry ${id} disappeared during close`);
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
      const msg = typeof flags.commit === 'string' && flags.commit !== 'true' ? flags.commit : `${task.title}`;
      commitResult = safeCommitTask(targetRoot, task, msg);
    }
    clearTaskProof(ledgerRoot, id);
    if (rawEntry.worktree || isLinkedWorktreeCheckout(targetRoot)) {
      clearWorktreeBinding(targetRoot, id);
    }
    return { ok: true, id, status: updated.status, proof: receipt, ...(commitResult ? { commit: commitResult } : {}) };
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
        const archFile = archivePath(root);
        const existingArch = existsSync(archFile) ? readRoadmapFile(archFile).entries : [];
        const lines = [
          JSON.stringify({ [ROADMAP_FORMAT_KEY]: CURRENT_ROADMAP_FORMAT }),
          ...[...existingArch, ...moved].map((e) => JSON.stringify(e)),
        ];
        safeWriteFileSync(archFile, `${lines.join('\n')}\n`);
        writeEntries(root, keep);
      }
      return { ok: true, archived: moved.map((e) => e.id), remaining: keep.length };
    });
  }

  throw new Error(
    `Unknown task subcommand '${sub}'. Use add|show|get|list|search|pick|pick-batch|start|widen|close|status|update-status|correct|annotate|update-deps|archive|check.`
  );
}
