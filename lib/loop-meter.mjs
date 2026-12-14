/**
 * @LAYOUT_INDEX
 * - Proof store (`readTaskProof`, `writeTaskProof`, `clearTaskProof`) in `$FOUNDRY_PLUGIN_DATA/proofs`
 * - Verify-step matcher (`isTaskVerifyCommand`, `matchTaskVerifySteps`) via `unwrapCommand` + `splitVerifySteps`
 * - Signal & fingerprint classifier (`hasRealErrorSignal`, `isSilentProbeFailure`, `computeErrorFingerprint`)
 * - Fast tree digester (`readGitHeadDirect`, `fastLoopTreeDigest`) excluding shared ledger files
 * - Factual loop-meter (`evaluateLoopMeter`) emitting <40-token JSON on A->A / A->B->A / same_error
 * - Verify run recorder (`recordVerificationRun`) sealing step status against `treeState`
 */
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { unwrapCommand } from './compressor.mjs';
import { gitExec, pluginDataDir, repoHash, resolveLedgerRoot, safeWriteFileSync } from './host-adapter.mjs';
import { isSharedLedgerPath, normCmd, treeState, VERIFY_ANSI_RE } from './proof.mjs';
import { splitVerifySteps } from './roadmap-reader.mjs';

const LOOP_ERROR_SIGNAL_RE =
  /\b(?:ERR(?:OR)?|FAIL(?:URE|ED)?|CRITICAL|panic|fatal|Traceback|AssertionError|TypeError|ReferenceError|SyntaxError|RangeError|URIError|ENOENT|EACCES|ECONNREFUSED|ECONNRESET|ETIMEDOUT|segmentation fault|permission denied|cannot find|not found|no such file|timed out|syntax error|unexpected token)\b|(?:Error|Exception)\b/i;
const LOOP_ZERO_COUNT_RE =
  /\b(?:0|no)\s+(?:\w+\s+){0,2}?(?:fail\w*|error\w*)\b|\b(?:fail\w*|error\w*)\s*[:=]\s*0\b(?![ \t]*\w)|\b(?:fail\w*|error\w*)[ \t]+0[ \t]*(?=\r?\n|$)/gi;
const SILENT_PROBE_RE =
  /^(?:(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*(?:rg|ripgrep|grep|egrep|fgrep|diff|test|\[|\[\[|which|where(?:\.exe)?|command\s+-v|git\s+(?:check-ignore|grep|diff)))(?:\s|$)/i;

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

function matchTaskVerifySteps(task, rawCommand) {
  if (!task?.verify?.length) return null;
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
  return { cmd, matched, narrowed };
}

export function isTaskVerifyCommand(task, rawCommand) {
  const info = matchTaskVerifySteps(task, rawCommand);
  return Boolean(info && (info.matched.length || info.narrowed));
}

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

/**
 * Factual single-line (<40 token) loop-meter without prescriptive msg or git diff.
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
  const info = matchTaskVerifySteps(task, rawCommand);
  if (!info || (!info.matched.length && !info.narrowed)) return null;

  const { cmd, matched, narrowed } = info;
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
