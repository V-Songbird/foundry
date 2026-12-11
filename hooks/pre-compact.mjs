#!/usr/bin/env node
import { buildPrecompactSummary } from '../lib/compressor.mjs';
import {
  detectHost,
  isFoundryDisabled,
  readStdinJson,
  resolveProjectRoot,
  sessionIdOf,
  settingOff,
} from '../lib/host-adapter.mjs';
import { formatScopeOutlineBlock } from '../lib/impact.mjs';
import { evaluateTaskVerification, openTask } from '../lib/ledger.mjs';
import { formatActiveTaskContext } from '../lib/roadmap-reader.mjs';

function main() {
  const event = readStdinJson();
  const host = detectHost(process.argv[2], event);
  try {
    const root = resolveProjectRoot(event, host);
    if (isFoundryDisabled(root)) {
      if (host === 'antigravity') process.stdout.write('{}');
      return;
    }

    let activeTaskSummary = '';
    const task = openTask(root);
    if (task) {
      const evaluated = evaluateTaskVerification(root, task);
      const extra = [];
      if (!settingOff('SCOPE_OUTLINES')) {
        try {
          extra.push(formatScopeOutlineBlock(root, task.planned_touches));
        } catch {
          /* best-effort scope outline */
        }
      }
      activeTaskSummary = formatActiveTaskContext(task, {
        variant: 'compact',
        steps: evaluated.steps,
        state: { base_head: evaluated.state.base_head || 'HEAD', digest: evaluated.state.digest },
        extra,
      });
    }

    const summary = buildPrecompactSummary(sessionIdOf(event), activeTaskSummary);
    if (host === 'codex') {
      process.stdout.write(JSON.stringify({ systemMessage: summary }));
    } else if (host === 'antigravity') {
      process.stdout.write(JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage: summary } }] }));
    } else {
      process.stdout.write(summary);
    }
  } catch {
    if (host === 'antigravity') process.stdout.write('{}');
  }
}

main();
