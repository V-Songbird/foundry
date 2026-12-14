// Unified Single-Ledger Task & DAG/Wave Roadmap Engine on ROADMAP.jsonl.
//  - ROADMAP.jsonl is the sole ledger (in_progress -> planned_touches = scope, verify[] = acceptance, base_head sealed on open)
//  - `get` maps directly to `show`
//  - compact JSON responses
import { createHash, randomBytes } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { checkGitIntegrity, checkLiveScope, collectOverridesForAudit, contentMark, liveCodeChecks, matchScope, untouchedPreexisting } from './code-checks.mjs';
import { unwrapCommand } from './compressor.mjs';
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
import {
  baselineTreeSha,
  boundVerifyOutput,
  collectDiffMutants,
  DEFAULT_VERIFY_TIMEOUT_MS,
  evaluateBaselineVerification,
  formatMutationClaim,
  isSharedLedgerPath,
  MAX_VERIFY_TIMEOUT_MS,
  MIN_VERIFY_TIMEOUT_MS,
  normCmd,
  proofJobLimit,
  proveChange,
  readBaselineCache,
  resolveVerifyTimeoutMs,
  runBoundedVerifyCommand,
  runDiffMutationProof,
  runVerifyJob,
  spawnShellBounded,
  treeState,
  VERIFY_ANSI_RE,
} from './proof.mjs';
import {
  computeSquashChainDigest,
  computeTreeDiffDigest,
  normalizeStokesManifestList,
  receiptTrailers,
  runAdhocCommit,
  stageAndCommitFiles,
  stripFoundryLines,
  verifyCommit as verifyCommitCore,
  verifyCommitRange as verifyCommitRangeCore,
  verifyStokesManifests,
} from './receipt.mjs';
import {
  activeAcceptanceOracleFiles,
  activeStokesManifestFiles,
  captureTaskSeal,
  clearTaskSeal,
  configureAcceptanceSeal,
  configureRepoSeal,
  configureStokesSeal,
  hasRepoSealFile,
  listRepoSeal,
  recordPostToolSealCheck,
  refreshLedgerSeal,
  sealedAcceptanceOracles,
  sealedStokesManifests,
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
  activeAcceptanceOracleFiles,
  activeStokesManifestFiles,
  ARCHIVE_FILE,
  archivePath,
  baselineTreeSha,
  boundVerifyOutput,
  captureTaskSeal,
  checkRoadmapGuard,
  clearTaskSeal,
  clearWorktreeBinding,
  collectDiffMutants,
  computeSquashChainDigest,
  computeTreeDiffDigest,
  configureAcceptanceSeal,
  configureRepoSeal,
  configureStokesSeal,
  CURRENT_ROADMAP_FORMAT,
  DEFAULT_VERIFY_TIMEOUT_MS,
  evaluateBaselineVerification,
  formatMutationClaim,
  formatOpenTaskEntry,
  hasRepoSealFile,
  isFormatMeta,
  isLinkedWorktreeCheckout,
  isSharedLedgerPath,
  listRepoSeal,
  MAX_VERIFY_TIMEOUT_MS,
  MIN_VERIFY_TIMEOUT_MS,
  normalizeStokesManifestList,
  openTask,
  proofJobLimit,
  readBaselineCache,
  readEntries,
  readRoadmapFile,
  readWorktreeBinding,
  recordPostToolSealCheck,
  resolveCheckoutRoot,
  resolveLedgerRoot,
  resolveVerifyTimeoutMs,
  ROADMAP_FILE,
  ROADMAP_FORMAT_KEY,
  roadmapPath,
  runAdhocCommit,
  runBoundedVerifyCommand,
  runDiffMutationProof,
  runVerifyJob,
  sealedAcceptanceOracles,
  sealedStokesManifests,
  spawnShellBounded,
  splitVerifySteps,
  treeState,
  verifyLedgerSeal,
  verifyRepoSeal,
  verifyStokesManifests,
};

export const VALID_STATUSES = new Set(['planned', 'in_progress', 'completed', 'done', 'deferred', 'blocked', 'cancelled']);
export const TERMINAL_STATUSES = new Set(['completed', 'done', 'cancelled']);
export const SATISFIED_STATUSES = new Set(['completed', 'done']);
const SETTABLE_STATUSES = [...VALID_STATUSES].filter((s) => s !== 'completed').join('|');
export const PRIORITY_WEIGHT = { critical: 4, high: 3, medium: 2, low: 1 };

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
// Task Proof Store & Factual Loop-Meter
// ---------------------------------------------------------------------------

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

function lookupLedgerEntry(ledgerRoot, taskId) {
  if (!/^[\w.-]+$/.test(taskId)) return null;
  return (
    (existsSync(roadmapPath(ledgerRoot)) ? readEntries(ledgerRoot).find((e) => String(e.id) === taskId) : null) ??
    readArchivedEntries(ledgerRoot).find((e) => String(e.id) === taskId) ??
    null
  );
}

export function verifyCommit(root, opts = {}) {
  return verifyCommitCore(root, { lookupTask: lookupLedgerEntry, ...opts });
}

export function verifyCommitRange(root, opts = {}) {
  return verifyCommitRangeCore(root, { lookupTask: lookupLedgerEntry, ...opts });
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
      const d = String(dep);
      const target = byId.get(d) ?? archivedById.get(d);
      if (!target) {
        findings.push({ code: 'MISSING_DEPENDENCY', id: e.id, message: `Entry ${e.id} depends on missing ${dep}` });
      } else if (!TERMINAL_STATUSES.has(e.status) && target.status === 'cancelled') {
        findings.push({
          code: 'CANCELLED_DEPENDENCY',
          id: e.id,
          dependency: d,
          message: `Entry ${e.id} depends on cancelled entry ${dep}`,
        });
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
      return target && SATISFIED_STATUSES.has(target.status);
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
function entriesByIds(byId, ids, archivedById = new Map()) {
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
        const d = byId.get(String(dep)) ?? archivedById.get(String(dep));
        return !d || !SATISFIED_STATUSES.has(d.status);
      });
      if (unmet.length) throw new Error(`Entry ${id} has unmet dependencies: ${unmet.join(', ')}`);
      return entry;
    });
}

// What pick-batch --worktree --ids would pick or refuse, with no worktree made and no ledger change.
function previewIdsBatch(root, ids) {
  const entries = readEntries(root);
  const archivedById = new Map(readArchivedEntries(root).map((e) => [String(e.id), e]));
  const selected = entriesByIds(new Map(entries.map((e) => [String(e.id), e])), ids, archivedById);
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
      const archivedById = new Map(readArchivedEntries(ledgerRoot).map((e) => [String(e.id), e]));
      selected = entriesByIds(byId, flags.ids, archivedById);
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

    const preSeal = verifyRepoSeal(ledgerRoot, { taskId: null, consumeOverrides: false });
    if (!preSeal.ok) return { ...preSeal };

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

// With trailers (a verified close) the commit is made even when nothing is left to stage, so the
// proof lands after checkpoints took every change.
export function safeCommitTask(root, task, message, { trailers = null } = {}) {
  const state = treeState(root, task.base_head);
  if (!state.available) throw new Error('git repository unavailable for safe-commit');
  const scope = task.planned_touches ?? [];
  const recorded = untouchedPreexisting(root, task);
  const oracleSet = new Set(activeAcceptanceOracleFiles(root));
  const sealedStokes = sealedStokesManifests(root);
  const intactStokes = (rel) =>
    Object.hasOwn(sealedStokes, rel) && contentMark(root, rel) === sealedStokes[rel].file_sha256;
  const owned = state.changedFiles.filter((rel) => !recorded.has(rel));
  const outOfScope = owned.filter(
    (rel) => !oracleSet.has(rel) && !intactStokes(rel) && !scope.some((pat) => matchScope(pat, rel))
  );
  if (outOfScope.length) {
    throw new Error(`Refusing commit: out-of-scope files changed: ${outOfScope.join(', ')}`);
  }
  const toStage = [...owned];
  const roadmapTracked =
    existsSync(join(resolve(root), ROADMAP_FILE)) &&
    gitExec(['ls-files', '--error-unmatch', '--', ROADMAP_FILE], root) !== null;
  if (roadmapTracked) toStage.push(ROADMAP_FILE);
  return stageAndCommitFiles(root, {
    baseHead: task.base_head || 'HEAD',
    toStage,
    message,
    trailers,
    taskId: task.id,
    allowEmpty: Boolean(trailers),
  });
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
    usage: 'task add --title "<t>" --touches <a,b> --verify "<cmd>" [--stokes <m>] [--start]',
    about: 'Add a planned entry (or immediately start it with --start).',
    flags: {
      title: 'entry title (required)',
      touches: 'planned_touches, comma-separated',
      verify: 'acceptance command(s) close runs',
      stokes: 'sealed Stokes manifest path(s), comma-separated',
      wave: 'wave number (default 1)',
      depends: 'ids this entry waits on, comma-separated',
      priority: `${Object.keys(PRIORITY_WEIGHT).join('|')} (default medium)`,
      summary: 'what and why',
      notes: 'free notes',
      'no-red': '"<why>": the task changes no behaviour, so close skips the red proof',
      start: 'immediately start the task (seals base_head, preexisting, and task seal)',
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
    usage: 'task widen [<id>] --add <a,b | a b> [--stokes <m>] --why "<reason>"',
    about: 'Add paths to planned_touches (or attach sealed Stokes manifests) of the active task.',
    flags: {
      add: 'paths, comma- or space-separated, or --add repeated',
      stokes: 'sealed Stokes manifest path(s) to attach, comma-separated',
      why: 'reason (required)',
      id: 'entry id (default: active task)',
    },
  },
  checkpoint: {
    usage: 'task checkpoint --commit "<msg>" [<id>]',
    about: 'Unverified mid-task commit: scope and code checks only.',
    flags: { commit: 'commit message (required)', id: 'entry id (default: active task)' },
  },
  close: {
    usage: 'task close [<id>] [--timeout-ms <ms>] [--mutate] [--stokes <m>] [--in-place] [--commit ["<msg>"]]',
    about: 'Check scope and code, run verify[] with red, frozen, and Stokes proofs, seal the proof.',
    flags: {
      id: 'entry id (default: active task)',
      'timeout-ms': 'timeout per verify command',
      mutate: 'also run diff micro-mutation proof (fails closed on HOLLOW_TEST_ORACLE or MUTATION_PROOF_INCONCLUSIVE)',
      stokes: 'sealed Stokes manifest path(s) to verify, comma-separated',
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
    usage: 'task correct --id <id> [--title|--touches|--verify|--stokes|--wave|--priority|--summary|--depends|--no-red <v>]',
    about: 'Human-only. Rewrite fields of an entry.',
    flags: {
      id: 'entry id (or positional)',
      title: 'new title',
      touches: 'new planned_touches',
      verify: 'new verify[]',
      stokes: 'new sealed Stokes manifest path(s), comma-separated',
      wave: 'new wave',
      priority: 'new priority',
      summary: 'new summary',
      depends: 'new depends_on',
      'no-red': '"<why>": reclassify as changing no behaviour (stamped [reclassified]; refused on completed tasks)',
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

// Shared activation path for `task start`, `task add --start`, and `task add --input {status:'in_progress'}`.
// Must be called inside `withRoadmapLock`. Read-only symbol/outline scans run after the lock releases.
function activateTaskEntry(root, entries, idx, { checkout = resolveCheckoutRoot(root), isNew = false } = {}) {
  const entry = { ...entries[idx] };
  const id = String(entry.id);
  const refused = noAcceptance(entry);
  if (refused) return refused;

  // A linked worktree's binding names its task; the primary checkout has none, so a second unbound task would shadow the first.
  const other =
    !isLinkedWorktreeCheckout(checkout) &&
    entries.find((e, i) => i !== idx && String(e.id) !== id && e.status === 'in_progress' && !e.worktree);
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

  const preSeal = verifyRepoSeal(checkout, { taskId: id, consumeOverrides: false });
  if (!preSeal.ok) return { ...preSeal, id };

  const head = gitExec(['rev-parse', 'HEAD'], checkout)?.trim() ?? null;
  const sealing = Boolean(head) && (isNew || entry.status !== 'in_progress' || !entry.base_head);
  if (sealing) entry.base_head = head;
  entry.status = 'in_progress';
  entry.started_at = new Date().toISOString();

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
  return { ok: true, entry, sealing, checkout };
}

function collectStartOutlines(checkout, entry) {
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
  return { symbolMap, scopeOutlines };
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
    const checkout = resolveCheckoutRoot(root);
    const outcome = withRoadmapLock(root, () => {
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

      if (flags.stokes === true) {
        throw usageError('foundry task add --stokes requires manifest path(s): --stokes <path>[,<path>]');
      }
      const stokes = normalizeStokesManifestList(flags.stokes ?? payload.stokes ?? []);
      const rawWave = flags.wave ?? payload.wave;
      const requestedStatus = payload.status && VALID_STATUSES.has(payload.status) ? payload.status : 'planned';
      const wantsStart = Boolean(flags.start) || requestedStatus === 'in_progress';
      const entry = {
        id,
        title,
        status: wantsStart ? 'planned' : requestedStatus,
        priority: flags.priority ?? payload.priority ?? 'medium',
        wave: rawWave !== undefined ? parsePositiveIntFlag('--wave', rawWave) : 1,
        depends_on: deps,
        planned_touches: touches,
        verify,
        ...(stokes.length ? { stokes } : {}),
        ...(textOf(flags.summary, payload.summary) ? { summary: textOf(flags.summary, payload.summary) } : {}),
        ...(textOf(flags.notes, payload.notes) ? { notes: textOf(flags.notes, payload.notes) } : {}),
        ...(textOf(flags['no-red'], payload.no_red) ? { no_red: textOf(flags['no-red'], payload.no_red).trim() } : {}),
        created_at: new Date().toISOString().slice(0, 10),
      };
      if (flags['no-red'] !== undefined && !entry.no_red) {
        throw usageError('foundry task add --no-red requires a reason: --no-red "<why this task changes no behaviour>"');
      }
      entries.push(entry);
      if (wantsStart) {
        const activated = activateTaskEntry(root, entries, entries.length - 1, { checkout, isNew: true });
        if (!activated.ok) return { started: false, refusal: activated };
        return { started: true, activated };
      }
      writeEntries(root, entries);
      return { started: false, entry };
    });
    if (outcome.refusal) return outcome.refusal;
    if (!outcome.started) return { ok: true, entry: outcome.entry };
    const { entry, sealing } = outcome.activated;
    const { symbolMap, scopeOutlines } = collectStartOutlines(checkout, entry);
    return {
      ok: true,
      started: true,
      entry,
      base_head: entry.base_head ?? null,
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
  }

  if (effectiveSub === 'start') {
    const id = String(flags.id ?? flags._?.[0] ?? '').trim();
    if (!id) throw usageError('foundry task start requires <id> or --id <id>');
    const checkout = resolveCheckoutRoot(root);
    const activated = withRoadmapLock(root, () => {
      const entries = readEntries(root);
      const idx = entries.findIndex((e) => String(e.id) === id);
      if (idx === -1) throw notFound(id);
      return activateTaskEntry(root, entries, idx, { checkout });
    });
    if (!activated.ok) return activated;
    const { entry, sealing } = activated;
    // Read-only filesystem & AST scans run after releasing ROADMAP.jsonl lock.
    const { symbolMap, scopeOutlines } = collectStartOutlines(checkout, entry);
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
  }

  if (effectiveSub === 'widen') {
    const active = openTask(root);
    const id = String(flags.id ?? flags._?.[0] ?? active?.id ?? '').trim();
    if (flags.stokes === true) {
      throw usageError('foundry task widen --stokes requires manifest path(s): --stokes <path>[,<path>]');
    }
    const addPaths = String(typeof flags.add === 'string' ? flags.add : '')
      .split(',')
      .map((p) => p.trim().replace(/\\/g, '/').replace(/^\.\//, ''))
      .filter(Boolean);
    const addStokes = normalizeStokesManifestList(typeof flags.stokes === 'string' ? flags.stokes : []);
    const why = String(flags.why ?? '').trim();
    if (!id) throw usageError('foundry task widen requires an active task or --id <id>');
    if (!addPaths.length && !addStokes.length) {
      throw usageError('foundry task widen requires --add <path>[,<path>] or --stokes <manifest>[,<manifest>]');
    }
    if (why.length < 3) throw usageError('foundry task widen requires --why "<reason>"');
    assertNoHidden('widen', { addPaths, addStokes, why });
    const sealedOracles = Object.keys(sealedAcceptanceOracles(root));
    const sealedStokes = Object.keys(sealedStokesManifests(root));
    for (const addPath of addPaths) {
      if (/^\.foundry(?:\/|$)/i.test(addPath)) {
        throw new Error(`Cannot widen task into protected harness path ${addPath}`);
      }
      const matchedOracle = sealedOracles.find((oracleRel) => addPath === oracleRel || matchScope(addPath, oracleRel));
      if (matchedOracle) {
        throw codedError(
          'ACCEPTANCE_ORACLE_PROTECTED',
          `Cannot widen task into owner-sealed acceptance oracle ${matchedOracle} (via ${addPath})`,
          { file: matchedOracle }
        );
      }
      const matchedStokes = sealedStokes.find((stokesRel) => addPath === stokesRel || matchScope(addPath, stokesRel));
      if (matchedStokes) {
        throw codedError(
          'STOKES_MANIFEST_PROTECTED',
          `Cannot widen task into sealed Stokes verification manifest ${matchedStokes} (via ${addPath})`,
          { file: matchedStokes }
        );
      }
    }
    const widened = withRoadmapLock(root, () => {
      const entries = readEntries(root);
      const idx = entries.findIndex((e) => String(e.id) === id);
      if (idx === -1) throw notFound(id);
      const entry = { ...entries[idx] };
      const touches = Array.isArray(entry.planned_touches) ? [...entry.planned_touches] : [];
      const stokesList = normalizeStokesManifestList(entry.stokes ?? []);
      const widenings = Array.isArray(entry.widenings) ? [...entry.widenings] : [];
      for (const addPath of addPaths) {
        if (!touches.includes(addPath)) touches.push(addPath);
        widenings.push({ path: addPath, why, at: new Date().toISOString() });
      }
      for (const stokesPath of addStokes) {
        if (!stokesList.includes(stokesPath)) stokesList.push(stokesPath);
        widenings.push({ stokes: stokesPath, why, at: new Date().toISOString() });
      }
      stokesList.sort();
      entry.planned_touches = touches;
      if (stokesList.length) entry.stokes = stokesList;
      entry.widenings = widenings;
      entries[idx] = entry;
      writeEntries(root, entries);
      return { entry, touches, stokes: stokesList, widenings };
    });
    let scopeOutlines = [];
    if (addPaths.length) {
      try {
        const checkout = resolveTaskTargetRoot(root, widened.entry, root);
        scopeOutlines = buildScopeOutlines(checkout, addPaths);
      } catch {
        scopeOutlines = [];
      }
    }
    return {
      ok: true,
      id,
      planned_touches: widened.touches,
      ...(widened.stokes.length ? { stokes: widened.stokes } : {}),
      widenings: widened.widenings,
      ...(scopeOutlines.length ? { scope_outlines: scopeOutlines } : {}),
    };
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
        if (flags.stokes === true) {
          throw usageError('foundry task correct --stokes requires manifest path(s): --stokes <path>[,<path>]');
        }
        const mutatesTouches = typeof flags.touches === 'string' || Array.isArray(payload.planned_touches);
        const mutatesVerify = typeof flags.verify === 'string' || payload.verify !== undefined;
        const mutatesNoRed = flags['no-red'] !== undefined || payload.no_red !== undefined;
        const mutatesStokes = typeof flags.stokes === 'string' || payload.stokes !== undefined;
        if (entry.status === 'completed' && (mutatesTouches || mutatesVerify || mutatesNoRed || mutatesStokes)) {
          throw new Error('Cannot modify planned_touches, verify[], stokes[], or no_red of a completed task');
        }
        if (mutatesNoRed) {
          const rawNoRed = flags['no-red'] !== undefined ? flags['no-red'] : payload.no_red;
          const cleanNoRed = typeof rawNoRed === 'string' ? rawNoRed.trim() : '';
          if (!cleanNoRed) {
            throw usageError('foundry task correct --no-red requires a reason: --no-red "<why this task changes no behaviour>"');
          }
          entry.no_red = /\[reclassified\]\s*$/i.test(cleanNoRed) ? cleanNoRed : `${cleanNoRed} [reclassified]`;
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
        if (mutatesStokes) {
          const nextStokes = normalizeStokesManifestList(typeof flags.stokes === 'string' ? flags.stokes : payload.stokes);
          if (nextStokes.length) entry.stokes = nextStokes;
          else delete entry.stokes;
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
        `foundry task close does not take --no-red: --no-red is fixed at task add. Add or change a test that fails without your change; if this task changes no behaviour, ask the owner to reclassify it in their terminal: ${FOUNDRY_CLI} task correct --id ${id} --no-red "<why>" (or create a new entry: ${FOUNDRY_CLI} task add --no-red "<why>", and cancel this one: ${cancelLine(id)})`
      );
    }
    const changedWhy = textOf(flags['changed-behaviour']).trim();
    if (flags['changed-behaviour'] !== undefined && (!changedWhy || changedWhy === id)) {
      throw usageError('foundry task close --changed-behaviour requires a reason: --changed-behaviour "<why the old tests no longer apply>"');
    }
    if (flags.stokes === true) {
      throw usageError('foundry task close --stokes requires manifest path(s): --stokes <path>[,<path>]');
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
    const oracleFiles = activeAcceptanceOracleFiles(targetRoot);
    const { red, frozen } = proveChange(
      targetRoot,
      task,
      { noRed: rawEntry.no_red, why: changedWhy, inPlace, oracleFiles },
      evaluated.state.changedFiles,
      timeoutMs
    );
    const proofBlockers = [];
    if (red.result === 'not-discriminating') {
      proofBlockers.push({
        code: 'NOT_DISCRIMINATING',
        error: `verify[] also passes on base_head ${String(task.base_head).slice(0, 12)}, so it cannot tell this task's change from no change`,
        overlaid: red.overlaid,
        fix: `Add or change a test in planned_touches that fails without your change. If this task changes no behaviour, ask the owner to run ${FOUNDRY_CLI} task correct --id ${id} --no-red "<why>" in their terminal (or create a new entry with foundry task add --no-red "<why>" and cancel this one: ${cancelLine(id)})`,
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
      if (mutation.inconclusive && !rawEntry.no_red) {
        const at = new Date().toISOString();
        const detail =
          mutation.result === 'timed-out'
            ? `diff micro-mutation proof timed out on all ${mutation.evaluated} mutants against verify[], so the mutation proof is inconclusive`
            : `diff micro-mutation proof was unavailable (${mutation.reason || mutation.result}), so the mutation proof is inconclusive`;
        writeTaskProof(ledgerRoot, id, (prev) => ({
          ...prev,
          close_failures: [...(prev.close_failures ?? []), { code: 'MUTATION_PROOF_INCONCLUSIVE', msg: detail, at }].slice(-10),
        }));
        return {
          ok: false,
          code: 'MUTATION_PROOF_INCONCLUSIVE',
          id,
          mutation_result: mutation.result,
          error: detail,
          mutation,
          fix:
            mutation.result === 'timed-out' || mutation.reason === 'control-timed-out'
              ? 'Increase --timeout-ms (or optimize verify[]) so the mutation control and mutants finish within the deadline, then retry task close --mutate.'
              : 'Retry with foundry task close --mutate --in-place if ignored local dependencies are missing from temporary worktrees, or fix the broken verification environment before closing.',
        };
      }
    }

    // 6. Physical verification against task.stokes, --stokes, and all active sealed Stokes manifests (Guard 3).
    const stokesManifests = normalizeStokesManifestList([
      ...(Array.isArray(rawEntry.stokes) ? rawEntry.stokes : []),
      ...(typeof flags.stokes === 'string' ? normalizeStokesManifestList(flags.stokes) : []),
      ...activeStokesManifestFiles(targetRoot),
    ]);
    let stokesProof = null;
    if (stokesManifests.length > 0) {
      const stokesRes = verifyStokesManifests(targetRoot, {
        manifests: stokesManifests,
        timeoutMs,
        env: flags._env ?? process.env,
        allowRepoKey: true,
        requireSeal: true,
      });
      if (!stokesRes.ok) {
        const at = new Date().toISOString();
        writeTaskProof(ledgerRoot, id, (prev) => ({
          ...prev,
          close_failures: [...(prev.close_failures ?? []), { code: stokesRes.code || 'STOKES_VERIFY_FAILED', msg: stokesRes.error, at }].slice(-10),
        }));
        return { ...stokesRes, id };
      }
      stokesProof = stokesRes.stokes;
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
      ...(oracleFiles.length ? { oracle: { mode: 'owner-sealed', files: oracleFiles } } : {}),
      ...(stokesProof ? { stokes: stokesProof } : {}),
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
    clearTaskSeal(targetRoot, id);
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
