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
  sweepStaleProofWorktrees,
  transcriptHasRuleset,
  writeSessionOutput,
} from '../lib/host-adapter.mjs';
import { formatActiveTaskContext, openTask } from '../lib/roadmap-reader.mjs';
import { isReadOnlySubagent } from './subagent-start.mjs';

async function formatActiveTaskBlock(task, root) {
  const extra = [];
  if (!settingOff('SCOPE_OUTLINES') && root) {
    try {
      // impact.mjs pulls code-checks.mjs and doctor-refs.mjs: load it only for an open task.
      const { formatScopeOutlineBlock } = await import('../lib/impact.mjs');
      extra.push(formatScopeOutlineBlock(root, task.planned_touches));
    } catch {
      /* best-effort scope outline */
    }
  }
  return formatActiveTaskContext(task, { variant: 'session', cli: FOUNDRY_CLI, extra });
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
      sweepStaleProofWorktrees();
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
