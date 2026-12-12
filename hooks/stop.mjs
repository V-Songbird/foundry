#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import {
  detectHost,
  foundryIdentity,
  isFoundryDisabled,
  readStdinJson,
  readTailLines,
  resolveProjectRoot,
  runnableFix,
  writeStopDecision,
} from '../lib/host-adapter.mjs';
import { openTask } from '../lib/roadmap-reader.mjs';
import { withoutHidden } from '../lib/unicode-guard.mjs';

const QUESTION_TOOL_NAMES = new Set([
  'ask_question',
  'AskUserQuestion',
  'request_user_input',
  'ask_user',
]);

function stripCodeFences(text) {
  return String(text ?? '')
    .replace(/```[\s\S]*?```/g, '')
    .replace(/~~~[\s\S]*?~~~/g, '');
}

export function textAsksUserQuestion(text) {
  const cleaned = stripCodeFences(text).trim();
  if (!cleaned) return false;
  const lines = cleaned
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (!lines.length) return false;
  const tailWindow = lines.slice(-3);
  return tailWindow.some((line) => /\?\s*["')\]*_`]*\s*$/.test(line));
}

// One read per Stop event: the question filter and the background check share it, keyed on the event itself.
const inspected = new WeakMap();
function inspectTranscriptForEvent(host, event, transcriptPath) {
  if (!inspected.has(event)) inspected.set(event, inspectTranscript(host, transcriptPath));
  return inspected.get(event);
}

function inspectTranscript(host, transcriptPath) {
  if (!transcriptPath || !existsSync(transcriptPath)) return { askedTool: false, lastText: '', background: false };
  const lines = readTailLines(transcriptPath, 256 * 1024);

  if (host === 'antigravity') {
    let lastText = '';
    for (let i = lines.length - 1; i >= 0; i--) {
      let row;
      try {
        row = JSON.parse(lines[i]);
      } catch {
        continue;
      }
      if (row.type === 'USER_INPUT') break;
      if (row.type === 'PLANNER_RESPONSE') {
        if (Array.isArray(row.tool_calls)) {
          if (row.tool_calls.some((tc) => QUESTION_TOOL_NAMES.has(String(tc?.name || '')))) {
            return { askedTool: true, lastText, background: false };
          }
        }
        if (!lastText && typeof row.response === 'string' && row.response.trim()) {
          lastText = row.response;
        }
      }
    }
    return { askedTool: false, lastText, background: false };
  }

  let lastText = '';
  let background = false;
  for (let i = lines.length - 1; i >= 0; i--) {
    let row;
    try {
      row = JSON.parse(lines[i]);
    } catch {
      continue;
    }
    if (row.type === 'user' && !row.isMeta) {
      const content = row.message?.content;
      const isHuman =
        typeof content === 'string' ||
        (Array.isArray(content) && content.some((b) => b?.type === 'text') && !content.some((b) => b?.type === 'tool_result'));
      if (isHuman) break;
    }
    if (row.type === 'assistant' || row.role === 'assistant') {
      const content = row.message?.content ?? row.content;
      if (typeof content === 'string' && !lastText && content.trim()) {
        lastText = content;
      } else if (Array.isArray(content)) {
        for (const block of content) {
          if (block?.type === 'tool_use' && block.input?.run_in_background === true) background = true;
          if (
            (block?.type === 'tool_use' || block?.type === 'function_call') &&
            QUESTION_TOOL_NAMES.has(String(block?.name || ''))
          ) {
            return { askedTool: true, lastText, background };
          }
        }
        if (!lastText) {
          const texts = content
            .filter((b) => b?.type === 'text' && typeof b.text === 'string')
            .map((b) => b.text)
            .join('\n')
            .trim();
          if (texts) lastText = texts;
        }
      }
    }
  }
  return { askedTool: false, lastText, background };
}

/**
 * Detect whether the assistant is stopping to ask the user a question
 * (either via structured question tool or trailing direct question in prose).
 */
export function isAskingUserQuestion(host, event = {}) {
  const directCandidates = [
    event.last_assistant_message,
    event.lastAssistantMessage,
    event.assistantMessage,
    event.response,
    typeof event.message === 'string' ? event.message : null,
  ].filter((v) => typeof v === 'string' && v.trim());

  if (directCandidates.some((msg) => textAsksUserQuestion(msg))) {
    return true;
  }

  const tp = host === 'antigravity' ? (event.transcriptPath || event.transcript_path) : (event.transcript_path || event.transcriptPath);
  const { askedTool, lastText } = inspectTranscriptForEvent(host, event, tp);
  if (askedTool) return true;
  if (lastText && textAsksUserQuestion(lastText)) return true;
  return false;
}

const STOP_LIST_LIMIT = 20;

// ledger.mjs and code-checks.mjs are the heavy modules: a Stop with no open task, or one that ends on a question, never parses them.
export async function evaluateStopGate(host, event = {}, rootOverride = null) {
  const root = rootOverride || resolveProjectRoot(event, host);
  if (isFoundryDisabled(root)) return null;

  const hookEvent = event.hook_event_name ?? event.hookEventName ?? 'Stop';
  const isTaskCompleted = hookEvent === 'TaskCompleted';

  if (host === 'antigravity') {
    if (event.continuationActive === true) return null;
    if (event.terminationReason && event.terminationReason !== 'NO_TOOL_CALL') return null;
  } else if (!isTaskCompleted && event.stop_hook_active === true) {
    return null;
  }

  const task = openTask(root);
  if (!task) return null;

  // Never block turns where the assistant pauses to ask the user a question.
  if (!isTaskCompleted && isAskingUserQuestion(host, event)) {
    return null;
  }

  // Work this turn started in the background (often task close itself) reports back later: wait for it.
  if (!isTaskCompleted && host !== 'antigravity') {
    const tp = event.transcript_path || event.transcriptPath;
    if (inspectTranscriptForEvent(host, event, tp).background) return null;
  }

  const { closeInFlight, evaluateTaskVerification, writeTaskProof } = await import('../lib/ledger.mjs');
  if (!isTaskCompleted && closeInFlight(root)) return null;
  const { checkLiveScope, collectOverridesForAudit } = await import('../lib/code-checks.mjs');
  const evaluated = evaluateTaskVerification(root, task);
  const liveScope = checkLiveScope({ root, task, state: evaluated.state });
  const hasChanges = evaluated.state.available ? evaluated.state.changedFiles.length > 0 : false;
  const closeFailures = evaluated.close_failures.length;

  if (!hasChanges && closeFailures === 0 && !liveScope.fires) {
    return null;
  }

  const stamp = `${evaluated.state.digest ?? 'no-git'}:${closeFailures}:${liveScope.fires ? 1 : 0}`;
  if (!isTaskCompleted && evaluated.proof?.last_stop_stamp === stamp) {
    return null;
  }

  if (!isTaskCompleted) {
    writeTaskProof(root, task.id, { last_stop_stamp: stamp });
  }

  const clean = withoutHidden();
  const id = clean('id', String(task.id));
  const title = clean('title', String(task.title || ''));
  const steps = evaluated.steps.map((s, idx) => ({
    command: clean(`verify[${idx}]`, s.command),
    status: s.status,
  }));

  const overridesUsed = collectOverridesForAudit(root, {
    taskId: task.id,
    since: task.started_at ?? null,
    includeConsumed: true,
  });

  // A nudge, not the record: task close and foundry verify list everything, the receipt keeps the reasons.
  const first = (list) => (list ?? []).slice(0, STOP_LIST_LIMIT);
  const changed = evaluated.state.changedFiles;
  return {
    code: 'OPEN_TASK_UNCLOSED',
    task_id: id,
    title,
    changed_files: first(changed),
    changed_count: changed.length,
    ...(liveScope.fires ? { out_of_scope: first(liveScope.outside), out_of_scope_count: liveScope.outside.length } : {}),
    overrides_used: first(overridesUsed).map(({ why: _why, ...rest }) => rest),
    overrides_count: overridesUsed.length,
    steps,
    msg: `Task ${id} ("${title}") is still in_progress with unclosed changes.`,
    fix: 'Run `foundry task close` before finishing (it runs verify[] itself; do not run them first), or ask the user directly if blocked.',
  };
}

async function main() {
  const event = readStdinJson();
  const host = detectHost(process.argv[2], event);
  try {
    const decision = await evaluateStopGate(host, event);
    writeStopDecision(
      host,
      decision && { ...decision, fix: runnableFix(decision.fix), identity: foundryIdentity(resolveProjectRoot(event, host)) }
    );
  } catch {
    writeStopDecision(host, null);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
