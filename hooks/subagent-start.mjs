#!/usr/bin/env node
import { pathToFileURL } from 'node:url';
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
import { openTask } from '../lib/roadmap-reader.mjs';
import { withoutHidden } from '../lib/unicode-guard.mjs';

export const READ_ONLY_SUBAGENT_TYPES = new Set(['explore', 'plan', 'research']);

export function isReadOnlySubagent(event = {}) {
  const candidates = [event?.agent_type, event?.subagent_type, event?.agentType, event?.subagentType];
  const raw = candidates.find((v) => typeof v === 'string' && v.trim().length > 0) ?? '';
  return READ_ONLY_SUBAGENT_TYPES.has(raw.trim().toLowerCase());
}

export function buildSubagentStartText(host, event = {}, rootOverride = null) {
  const root = rootOverride || resolveProjectRoot(event, host);
  if (isFoundryDisabled(root) || isReadOnlySubagent(event)) {
    return '';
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
  return blocks.join('\n\n');
}

function main() {
  const event = readStdinJson();
  const host = detectHost(process.argv[2], event);
  try {
    writeSessionOutput(host, 'SubagentStart', buildSubagentStartText(host, event));
  } catch {
    writeSessionOutput(host, 'SubagentStart', '');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
