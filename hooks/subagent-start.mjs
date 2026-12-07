#!/usr/bin/env node
import { SUBAGENT_BRIEF } from '../lib/compressor.mjs';
import {
  detectHost,
  isFoundryDisabled,
  readStdinJson,
  resolveProjectRoot,
  settingOff,
  SUBAGENT_RULESET,
  writeSessionOutput,
} from '../lib/host-adapter.mjs';
import { openTask } from '../lib/ledger.mjs';
import { withoutHidden } from '../lib/unicode-guard.mjs';

function main() {
  const event = readStdinJson();
  const host = detectHost(process.argv[2], event);
  try {
    const root = resolveProjectRoot(event, host);
    if (isFoundryDisabled(root)) {
      writeSessionOutput(host, 'SubagentStart', '');
      return;
    }

    const blocks = settingOff('RULESET') ? [SUBAGENT_BRIEF] : [SUBAGENT_RULESET, SUBAGENT_BRIEF];
    const task = openTask(root);
    if (task) {
      const clean = withoutHidden();
      const id = clean('id', String(task.id));
      const title = clean('title', String(task.title || ''));
      const touches = (task.planned_touches || []).map((p, i) => clean(`planned_touches[${i}]`, String(p)));
      const line = `ACTIVE TASK [${id}]: ${title} | writable: ${touches.join(', ') || '(none)'}`;
      const report = clean.report();
      blocks.push(report ? `${line}\n${report}` : line);
    }

    writeSessionOutput(host, 'SubagentStart', blocks.join('\n\n'));
  } catch {
    writeSessionOutput(host, 'SubagentStart', '');
  }
}

main();
