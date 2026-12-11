#!/usr/bin/env node
import { SUBAGENT_BRIEF, sweepStaleSidecars } from '../lib/compressor.mjs';
import {
  detectHost,
  FOUNDRY_CLI,
  gcSessionStates,
  isFoundryDisabled,
  readStdinJson,
  resolveProjectRoot,
  RULESET,
  settingOff,
  SUBAGENT_RULESET,
  transcriptHasRuleset,
  writeSessionOutput,
} from '../lib/host-adapter.mjs';
import { openTask } from '../lib/roadmap-reader.mjs';
import { withoutHidden } from '../lib/unicode-guard.mjs';
import { isReadOnlySubagent } from './subagent-start.mjs';

async function formatActiveTaskBlock(task, root) {
  const clean = withoutHidden();
  const id = clean('id', String(task.id));
  const title = clean('title', String(task.title || ''));
  const touches = (task.planned_touches || []).map((p, idx) => clean(`planned_touches[${idx}]`, String(p)));
  const verify = (task.verify || []).map((v, idx) => clean(`verify[${idx}]`, String(v)));
  const lines = [
    `FOUNDRY TASK ACTIVE [${id}]: ${title}`,
    `Writable scope: ${touches.length ? touches.join(', ') : '(none — widen before editing)'}`,
    `Acceptance verify: ${verify.length ? verify.join(' && ') : '(none)'}`,
    `Commands: widen scope with \`${FOUNDRY_CLI} task widen --add <path> --why "<reason>"\`; close with \`${FOUNDRY_CLI} task close\` (it runs verify[] itself).`,
  ];
  if (!settingOff('SCOPE_OUTLINES') && root) {
    try {
      // impact.mjs pulls code-checks.mjs and doctor-refs.mjs: load it only for an open task.
      const { formatScopeOutlineBlock } = await import('../lib/impact.mjs');
      const outlineBlock = formatScopeOutlineBlock(root, task.planned_touches);
      if (outlineBlock) lines.push(outlineBlock);
    } catch {
      /* best-effort scope outline */
    }
  }
  const hiddenNote = clean.report();
  if (hiddenNote) lines.push(hiddenNote);
  return lines.join('\n');
}

async function main() {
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

    if (isAntigravitySubagent && isReadOnlySubagent(event)) {
      writeSessionOutput(host, 'SessionStart', '');
      return;
    }

    const skipRuleset =
      settingOff('RULESET') ||
      ((event.source === 'resume' || event.source === 'fork') && transcriptHasRuleset(event));

    const blocks = [];
    if (isAntigravitySubagent) {
      if (!skipRuleset) blocks.push(SUBAGENT_RULESET);
      blocks.push(SUBAGENT_BRIEF);
    } else if (!skipRuleset) {
      blocks.push(RULESET);
    }
    const task = openTask(root);
    if (task) blocks.push(await formatActiveTaskBlock(task, root));

    writeSessionOutput(host, 'SessionStart', blocks.join('\n\n'));
  } catch {
    writeSessionOutput(host, 'SessionStart', '');
  }
}

await main();
