// Lightweight read-only ROADMAP.jsonl reader, worktree binding resolver, and direct-edit guard.
// Imported by hot-path hooks (pre-tool.mjs, session-start.mjs, subagent-start.mjs) to avoid loading
// the full lib/ledger.mjs engine on every tool call.
import { existsSync, lstatSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import path, { basename, join, resolve } from 'node:path';
import {
  canonicalPath,
  extractFileMutations,
  isLinkedWorktreeCheckout,
  pluginDataDir,
  repoHash,
  resolveCheckoutRoot,
  resolveLedgerRoot,
} from './host-adapter.mjs';
import { withoutHidden } from './unicode-guard.mjs';

export { isLinkedWorktreeCheckout, resolveCheckoutRoot, resolveLedgerRoot };

export const ROADMAP_FILE = 'ROADMAP.jsonl';
export const ARCHIVE_FILE = '.foundry/archive.jsonl';
export const ROADMAP_FORMAT_KEY = '_foundry_format';
export const CURRENT_ROADMAP_FORMAT = 2;

export function resolvedRepo(root) {
  const r = canonicalPath(root || process.cwd());
  return process.platform === 'win32' ? r.toLowerCase() : r;
}

export function worktreeGitMetaDir(checkoutRoot) {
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

export function worktreeBindingPluginPath(checkoutRoot) {
  return join(pluginDataDir(), 'worktrees', `${repoHash(checkoutRoot)}.json`);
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

export function roadmapPath(root) {
  return join(resolveLedgerRoot(root), ROADMAP_FILE);
}

export function archivePath(root) {
  return join(resolveLedgerRoot(root), ARCHIVE_FILE);
}

// The header is recognised by its shape (one `*_format` key holding an integer, so never an entry),
// which keeps a ledger written under an earlier key readable.
function formatMetaKey(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  const keys = Object.keys(obj);
  return keys.length === 1 && keys[0].endsWith('_format') && Number.isInteger(obj[keys[0]]) ? keys[0] : null;
}

export function isFormatMeta(obj) {
  return formatMetaKey(obj) !== null;
}

export function readRoadmapFile(filePath) {
  if (!existsSync(filePath)) return { format: CURRENT_ROADMAP_FORMAT, hasMeta: false, entries: [] };
  const raw = readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  let format = CURRENT_ROADMAP_FORMAT;
  let hasMeta = false;
  let metaKey = null;
  const entries = [];
  for (let i = 0; i < lines.length; i++) {
    let parsed;
    try {
      parsed = JSON.parse(lines[i]);
    } catch (err) {
      throw new Error(`Invalid JSON in ${basename(filePath)} line ${i + 1}: ${err.message}`);
    }
    if (i === 0 && isFormatMeta(parsed)) {
      metaKey = formatMetaKey(parsed);
      format = parsed[metaKey];
      hasMeta = true;
      continue;
    }
    entries.push(parsed);
  }
  return { format, hasMeta, metaKey, entries };
}

export function readEntries(root) {
  return readRoadmapFile(roadmapPath(root)).entries;
}

export function scanRoadmapFileLenient(filePath) {
  if (!existsSync(filePath)) return { entries: [], corruptLines: [] };
  let raw = '';
  try {
    raw = readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
  } catch {
    return { entries: [], corruptLines: [1] };
  }
  const lines = raw.split(/\r?\n/);
  const entries = [];
  const corruptLines = [];
  let sawFirstNonEmpty = false;
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    const isFirst = !sawFirstNonEmpty;
    sawFirstNonEmpty = true;
    try {
      const parsed = JSON.parse(trimmed);
      if (isFirst && isFormatMeta(parsed)) continue;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        entries.push(parsed);
      } else {
        corruptLines.push(i + 1);
      }
    } catch {
      corruptLines.push(i + 1);
    }
  }
  return { entries, corruptLines };
}

export function roadmapHasCorruptLines(root) {
  const file = roadmapPath(root);
  if (!existsSync(file)) return false;
  return scanRoadmapFileLenient(file).corruptLines.length > 0;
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
      if (base === 'roadmap.jsonl' || relRoot === ARCHIVE_FILE || relLedger === ARCHIVE_FILE) {
        return {
          gate: 'roadmap-guard',
          code: 'DIRECT_ROADMAP_EDIT_BLOCKED',
          file: base === 'roadmap.jsonl' ? 'ROADMAP.jsonl' : ARCHIVE_FILE,
          msg: `Direct ${call.rawTool || call.tool} of ${basename(targetPath)} is blocked to preserve ledger invariants.`,
          fix: 'Use foundry task <add|show|get|list|pick|pick-batch|start|widen|close|status|annotate|update-deps|check>.',
        };
      }
    }
  }
  return null;
}

const PURE_DIR_CHANGE_RE = /^(?:cd|pushd|Set-Location|sl)(?:\s+\/[dD])?\s+(?:(?![;&|\r\n]).)+$/i;

export function splitVerifySteps(verifyOrAccept) {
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
    ...(active.started_at ? { started_at: active.started_at } : {}),
    worktree: active.worktree ?? null,
    branch: active.branch ?? null,
    widenings: Array.isArray(active.widenings) ? active.widenings : [],
    ...(active.preexisting ? { preexisting: active.preexisting } : {}),
    ...(active.no_red ? { no_red: String(active.no_red) } : {}),
    notes: active.notes ?? '',
  };
}

// One active-task block for SessionStart ('session'), PreCompact ('compact') and SubagentStart
// ('subagent'). Every task-sourced field passes one withoutHidden() pass; its report ends the block.
// `steps` ([{command, status}]) and `state` ({base_head, digest}) feed 'compact'; `extra` lines
// (a scope outline) go before the report.
const CLOSE_RUNS_VERIFY = 'Do not pre-run the full verify[] before close; run a targeted test only to debug a failure.';

export function formatActiveTaskContext(task, { variant = 'session', cli = 'foundry', steps = null, state = null, extra = [] } = {}) {
  const clean = withoutHidden();
  const id = clean('id', String(task.id));
  const title = clean('title', String(task.title || ''));
  const touches = (task.planned_touches || []).map((p, i) => clean(`planned_touches[${i}]`, String(p)));
  const proof = task.no_red ? `no-red (${clean('no_red', String(task.no_red))})` : 'red+frozen';
  let lines;
  if (variant === 'subagent') {
    lines = [`ACTIVE TASK [${id}]: ${title} | writable: ${touches.join(', ') || '(none)'} | proof: ${proof}`];
  } else if (variant === 'compact') {
    const verify = (steps ?? (task.verify || []).map((command) => ({ command, status: 'pending' }))).map(
      (s, i) => `${clean(`verify[${i}]`, String(s.command))} (${s.status})`
    );
    lines = [
      `Active Foundry task [${id}]: ${title}`,
      `base_head: ${state?.base_head || task.base_head || 'HEAD'} | tree_digest: ${state?.digest || 'none'}`,
      `writable planned_touches: ${touches.join(', ') || '(none)'}`,
      `verify steps: ${verify.join('; ') || '(none)'}`,
      `Proof: ${proof} at close`,
      CLOSE_RUNS_VERIFY,
    ];
  } else {
    const verify = (task.verify || []).map((v, i) => clean(`verify[${i}]`, String(v)));
    lines = [
      `FOUNDRY TASK ACTIVE [${id}]: ${title}`,
      `Writable scope: ${touches.length ? touches.join(', ') : '(none — widen before editing)'}`,
      `Verify: ${verify.length ? verify.join(' && ') : '(none)'}`,
      `Proof: ${proof} at close; checkpoint commits stay unverified`,
      `Commands: widen \`${cli} task widen --add <path> --why "<reason>"\`; close \`${cli} task close\` (runs verify[] itself).`,
      CLOSE_RUNS_VERIFY,
    ];
  }
  lines.push(...extra.filter(Boolean));
  const report = clean.report();
  if (report) lines.push(report);
  return lines.join('\n');
}

export function openTask(root) {
  const checkout = resolveCheckoutRoot(root);
  const ledgerRoot = resolveLedgerRoot(checkout);
  const file = join(ledgerRoot, ROADMAP_FILE);
  if (!existsSync(file)) {
    const stale = readWorktreeBinding(checkout);
    if (stale?.task_id) clearWorktreeBinding(checkout, stale.task_id);
    return null;
  }
  const binding = readWorktreeBinding(checkout);
  let raw = '';
  try {
    raw = readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  } catch {
    return null;
  }
  const boundId = binding?.task_id ? String(binding.task_id) : null;
  if (!boundId && !raw.includes('in_progress')) return null;

  const entries = [];
  let sawFirst = false;
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const isFirst = !sawFirst;
    sawFirst = true;
    if (
      !isFirst &&
      !trimmed.includes('in_progress') &&
      !trimmed.includes('"worktree"') &&
      (!boundId || !trimmed.includes(boundId))
    ) {
      continue;
    }
    try {
      const parsed = JSON.parse(trimmed);
      if (isFirst && isFormatMeta(parsed)) continue;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) entries.push(parsed);
    } catch {
      /* corrupt unrelated lines are recovered past by openTask and flagged by roadmapHasCorruptLines / task check */
    }
  }
  const normCheckout = resolvedRepo(checkout);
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
