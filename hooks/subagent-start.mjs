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
import { formatActiveTaskContext, openTask } from '../lib/roadmap-reader.mjs';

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
  if (task) blocks.push(formatActiveTaskContext(task, { variant: 'subagent' }));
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
