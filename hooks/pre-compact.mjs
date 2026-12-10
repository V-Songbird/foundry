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
import { withoutHidden } from '../lib/unicode-guard.mjs';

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
      const clean = withoutHidden();
      const evaluated = evaluateTaskVerification(root, task);
      const id = clean('id', String(task.id));
      const title = clean('title', String(task.title || ''));
      const touches = (task.planned_touches || []).map((p, i) => clean(`planned_touches[${i}]`, String(p)));
      const steps = evaluated.steps.map((s, i) => `${clean(`verify[${i}]`, s.command)} (${s.status})`);
      const summaryLines = [
        `Active Foundry task [${id}]: ${title}`,
        `base_head: ${evaluated.state.base_head || 'HEAD'} | tree_digest: ${evaluated.state.digest || 'none'}`,
        `writable planned_touches: ${touches.join(', ') || '(none)'}`,
        `verify steps: ${steps.join('; ') || '(none)'}`,
      ];
      if (!settingOff('SCOPE_OUTLINES')) {
        try {
          const outlineBlock = formatScopeOutlineBlock(root, task.planned_touches);
          if (outlineBlock) summaryLines.push(outlineBlock);
        } catch {
          /* best-effort scope outline */
        }
      }
      activeTaskSummary = summaryLines.join('\n');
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
