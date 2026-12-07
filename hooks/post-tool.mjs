#!/usr/bin/env node
import { extractExecutionOutcome, runPostToolCompression } from '../lib/compressor.mjs';
import { detectHost, isFoundryDisabled, readStdinJson, resolveProjectRoot } from '../lib/host-adapter.mjs';
import { openTask, recordVerificationRun, treeState, writeTaskProof } from '../lib/ledger.mjs';

function main() {
  const event = readStdinJson();
  const host = detectHost(process.argv[2], event);
  try {
    const root = resolveProjectRoot(event, host);
    if (isFoundryDisabled(root)) {
      if (host === 'antigravity') process.stdout.write('{}');
      return;
    }

    const outcome = extractExecutionOutcome(host, event);
    let loopHint = '';

    if (outcome.isShell && outcome.command) {
      const task = openTask(root);
      if (task) {
        recordVerificationRun(root, task, outcome.command, outcome.ok);
        const state = treeState(root, task.base_head);
        const proof = writeTaskProof(root, task.id, (prev) => {
          if (outcome.ok) {
            return { ...prev, last_failure: null };
          }
          const prevFail = prev.last_failure;
          const same =
            prevFail &&
            prevFail.command === outcome.command &&
            prevFail.tree_digest === state.digest;
          const count = same ? (prevFail.count || 1) + 1 : 1;
          return {
            ...prev,
            last_failure: {
              command: outcome.command,
              tree_digest: state.digest,
              count,
              exit_code: outcome.exitCode,
            },
          };
        });
        if (!outcome.ok && (proof.last_failure?.count ?? 0) >= 2) {
          loopHint = JSON.stringify({
            foundry: 'loop-hint',
            task_id: task.id,
            command: outcome.command,
            consecutive_failures: proof.last_failure.count,
            msg: 'Command failed repeatedly on identical tree_digest; inspect root cause before rerunning.',
          });
        }
      }
    }

    if (host === 'antigravity') {
      process.stdout.write('{}');
      return;
    }

    if (host === 'claude') {
      const comp = runPostToolCompression(host, event);
      if (comp && loopHint) {
        const existingCtx = comp.hookSpecificOutput?.additionalContext;
        comp.hookSpecificOutput = {
          hookEventName: 'PostToolUse',
          additionalContext: existingCtx ? `${existingCtx}\n${loopHint}` : loopHint,
        };
        process.stdout.write(JSON.stringify(comp));
        return;
      }
      if (comp) {
        process.stdout.write(JSON.stringify(comp));
        return;
      }
    }

    if (loopHint) {
      process.stdout.write(
        JSON.stringify({
          hookSpecificOutput: {
            hookEventName: 'PostToolUse',
            additionalContext: loopHint,
          },
        })
      );
    }
  } catch {
    if (host === 'antigravity') process.stdout.write('{}');
  }
}

main();
