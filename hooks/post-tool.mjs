#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { extractExecutionOutcome, runPostToolCompression } from '../lib/compressor.mjs';
import {
  detectHost,
  isFoundryDisabled,
  pluginDataDir,
  readStdinJson,
  repoHash,
  resolveLedgerRoot,
  resolveProjectRoot,
  sessionIdOf,
} from '../lib/host-adapter.mjs';
import { openTask } from '../lib/roadmap-reader.mjs';

const FILE_EDIT_TOOLS = new Set([
  'Write',
  'Edit',
  'MultiEdit',
  'NotebookEdit',
  'apply_patch',
  'write_file',
  'edit_file',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
]);

async function main() {
  const event = readStdinJson();
  const host = detectHost(process.argv[2], event);
  try {
    const root = resolveProjectRoot(event, host);
    const ledgerRoot = resolveLedgerRoot(root);
    const repoKey = repoHash(ledgerRoot);
    const sealExists = existsSync(join(pluginDataDir(), 'seals', `${repoKey}.json`));
    const rawTool = host === 'antigravity' ? String(event.toolCall?.name ?? '') : String(event.tool_name ?? '');
    const isFileEdit = FILE_EDIT_TOOLS.has(rawTool);
    if (isFileEdit && !sealExists) {
      if (host === 'antigravity') process.stdout.write('{}');
      return;
    }
    const disabled = isFoundryDisabled(root);
    if (disabled && !sealExists) {
      if (host === 'antigravity') process.stdout.write('{}');
      return;
    }

    const hookEventName =
      event.hook_event_name === 'PostToolUseFailure' || event.hookEventName === 'PostToolUseFailure'
        ? 'PostToolUseFailure'
        : 'PostToolUse';

    const outcome = isFileEdit
      ? { isShell: false, command: '', exitCode: null, ok: true, interrupted: false, outputText: '' }
      : extractExecutionOutcome(host, event);
    let loopMeter = '';
    let sealAlert = '';

    if (outcome.isShell && outcome.command) {
      const task = openTask(root);
      const records = !disabled && Boolean(task) && outcome.ok !== null;
      const sessionKey = sessionIdOf(event);
      const safeAdhoc = `adhoc-${String(sessionKey || 'default')}`.replace(/[^a-zA-Z0-9_-]/g, '_');
      const needsLoop =
        !disabled &&
        host !== 'antigravity' &&
        (outcome.ok !== true || Boolean(task) || existsSync(join(pluginDataDir(), 'proofs', `${repoKey}-${safeAdhoc}.json`)));
      if (sealExists) {
        const { recordPostToolSealCheck } = await import('../lib/seal.mjs');
        sealAlert = recordPostToolSealCheck(root, task, outcome.command) || '';
      }
      if (disabled && !sealAlert) {
        if (host === 'antigravity') process.stdout.write('{}');
        return;
      }
      if (records || needsLoop) {
        // loop-meter.mjs keeps hot post-tool runs off ledger.mjs, impact.mjs, receipt.mjs, and stokes/*.
        const { evaluateLoopMeter, recordVerificationRun } = await import('../lib/loop-meter.mjs');
        if (records) {
          recordVerificationRun(root, task, outcome.command, outcome.ok);
        }
        if (needsLoop) {
          loopMeter =
            evaluateLoopMeter(root, {
              task,
              command: outcome.command,
              ok: outcome.ok,
              exitCode: outcome.exitCode,
              interrupted: outcome.interrupted,
              outputText: outcome.outputText,
              sessionKey,
            }) || '';
        }
      }
    } else if (isFileEdit && sealExists) {
      const task = openTask(root);
      const agArgs = event.toolCall?.args && typeof event.toolCall.args === 'object' ? event.toolCall.args : {};
      const targetPath =
        host === 'antigravity'
          ? [agArgs.Path, agArgs.TargetFile, agArgs.AbsolutePath].find((v) => typeof v === 'string' && v.trim()) ?? ''
          : [event.tool_input?.file_path, event.tool_input?.notebook_path].find((v) => typeof v === 'string' && v.trim()) ?? '';
      const editLabel = targetPath ? `${rawTool} ${targetPath}` : rawTool;
      const { recordPostToolSealCheck } = await import('../lib/seal.mjs');
      sealAlert = recordPostToolSealCheck(root, task, editLabel, { tool: rawTool, onlyWhenFixtures: true }) || '';
      if (disabled && !sealAlert) {
        if (host === 'antigravity') process.stdout.write('{}');
        return;
      }
    } else if (disabled) {
      if (host === 'antigravity') process.stdout.write('{}');
      return;
    }

    if (sealAlert) {
      loopMeter = [sealAlert, loopMeter].filter(Boolean).join('\n');
    }

    if (host === 'antigravity') {
      process.stdout.write(sealAlert ? JSON.stringify({ overwriteResult: sealAlert }) : '{}');
      return;
    }

    if (host === 'claude') {
      const comp = !disabled && hookEventName === 'PostToolUse' ? runPostToolCompression(host, event) : null;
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
