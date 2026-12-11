#!/usr/bin/env node
import { extractExecutionOutcome, runPostToolCompression } from '../lib/compressor.mjs';
import { detectHost, isFoundryDisabled, readStdinJson, resolveProjectRoot, sessionIdOf } from '../lib/host-adapter.mjs';
import { openTask } from '../lib/roadmap-reader.mjs';

async function main() {
  const event = readStdinJson();
  const host = detectHost(process.argv[2], event);
  try {
    const root = resolveProjectRoot(event, host);
    if (isFoundryDisabled(root)) {
      if (host === 'antigravity') process.stdout.write('{}');
      return;
    }

    const hookEventName =
      event.hook_event_name === 'PostToolUseFailure' || event.hookEventName === 'PostToolUseFailure'
        ? 'PostToolUseFailure'
        : 'PostToolUse';

    const outcome = extractExecutionOutcome(host, event);
    let loopMeter = '';

    if (outcome.isShell && outcome.command) {
      const task = openTask(root);
      const records = Boolean(task) && outcome.ok !== null;
      // ledger.mjs pulls code-checks.mjs and impact.mjs: load it only when this run needs it.
      const { evaluateLoopMeter, recordVerificationRun } =
        records || host !== 'antigravity' ? await import('../lib/ledger.mjs') : {};
      if (records) {
        recordVerificationRun(root, task, outcome.command, outcome.ok);
      }
      if (host !== 'antigravity') {
        loopMeter =
          evaluateLoopMeter(root, {
            task,
            command: outcome.command,
            ok: outcome.ok,
            exitCode: outcome.exitCode,
            interrupted: outcome.interrupted,
            outputText: outcome.outputText,
            sessionKey: sessionIdOf(event),
          }) || '';
      }
    }

    if (host === 'antigravity') {
      process.stdout.write('{}');
      return;
    }

    if (host === 'claude') {
      const comp = hookEventName === 'PostToolUse' ? runPostToolCompression(host, event) : null;
      if (comp && loopMeter) {
        const existingCtx = comp.hookSpecificOutput?.additionalContext;
        comp.hookSpecificOutput = {
          ...comp.hookSpecificOutput,
          hookEventName,
          additionalContext: existingCtx ? `${existingCtx}\n${loopMeter}` : loopMeter,
        };
        process.stdout.write(JSON.stringify(comp));
        return;
      }
      if (comp) {
        process.stdout.write(JSON.stringify(comp));
        return;
      }
    }

    if (loopMeter) {
      process.stdout.write(
        JSON.stringify({
          hookSpecificOutput: {
            hookEventName,
            additionalContext: loopMeter,
          },
        })
      );
    }
  } catch {
    if (host === 'antigravity') process.stdout.write('{}');
  }
}

await main();
