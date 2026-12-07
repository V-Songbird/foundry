#!/usr/bin/env node
import { SUBAGENT_BRIEF, sweepStaleSidecars } from '../lib/compressor.mjs';
import {
  detectHost,
  gcSessionStates,
  isFoundryDisabled,
  readStdinJson,
  resolveProjectRoot,
  RULESET,
  SUBAGENT_RULESET,
  writeSessionOutput,
} from '../lib/host-adapter.mjs';
import { openTask } from '../lib/ledger.mjs';
import { withoutHidden } from '../lib/unicode-guard.mjs';

function formatActiveTaskBlock(task) {
  const clean = withoutHidden();
  const id = clean('id', String(task.id));
  const title = clean('title', String(task.title || ''));
  const touches = (task.planned_touches || []).map((p, idx) => clean(`planned_touches[${idx}]`, String(p)));
  const verify = (task.verify || []).map((v, idx) => clean(`verify[${idx}]`, String(v)));
  const lines = [
    `FOUNDRY TASK ACTIVE [${id}]: ${title}`,
    `Writable scope: ${touches.length ? touches.join(', ') : '(none — widen before editing)'}`,
    `Acceptance verify: ${verify.length ? verify.join(' && ') : '(none)'}`,
    `Commands: widen scope with \`foundry task widen --add <path> --why "<reason>"\`; close after green verify with \`foundry task close\`.`,
  ];
  const hiddenNote = clean.report();
  if (hiddenNote) lines.push(hiddenNote);
  return lines.join('\n');
}

function main() {
  const event = readStdinJson();
  const host = detectHost(process.argv[2], event);
  try {
    const root = resolveProjectRoot(event, host);
    if (isFoundryDisabled(root)) {
      writeSessionOutput(host, 'SessionStart', '');
      return;
    }

    try {
      gcSessionStates();
      sweepStaleSidecars();
    } catch {
      /* best-effort maintenance */
    }

    const isAntigravitySubagent =
      host === 'antigravity' &&
      typeof event.conversationId === 'string' &&
      typeof event.rootConversationId === 'string' &&
      event.conversationId !== '' &&
      event.rootConversationId !== '' &&
      event.conversationId !== event.rootConversationId;

    const blocks = isAntigravitySubagent ? [SUBAGENT_RULESET, SUBAGENT_BRIEF] : [RULESET];
    const task = openTask(root);
    if (task) blocks.push(formatActiveTaskBlock(task));

    writeSessionOutput(host, 'SessionStart', blocks.join('\n\n'));
  } catch {
    writeSessionOutput(host, 'SessionStart', '');
  }
}

main();
