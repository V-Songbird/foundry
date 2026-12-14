#!/usr/bin/env node
import { join } from 'node:path';
import {
  activeSpecsForRepo,
  checkDeletedTests,
  checkHarnessGuard,
  checkPreCommitGate,
  checkScope,
  checkSource,
  isCheckAllowed,
  readOverrides,
  readProjectCheckSettings,
  relativeFile,
} from '../lib/code-checks.mjs';
import { isVerboseRunnerCommand } from '../lib/compressor.mjs';
import { checkDepGuard, checkFileMeter, checkImportGuard, checkManifestGuard } from '../lib/dep-gates.mjs';
import {
  detectHost,
  extractFileMutations,
  FOUNDRY_ROOT,
  foundryIdentity,
  gateStateId,
  isFoundryDisabled,
  normalizeCall,
  readSessionState,
  readStdinPayload,
  resolveProjectRoot,
  runnableFix,
  writePreToolDecision,
  writeSessionState,
} from '../lib/host-adapter.mjs';
import { checkRoadmapGuard, openTask } from '../lib/roadmap-reader.mjs';
import { checkUnicodeGuard } from '../lib/unicode-guard.mjs';

const CODE_CHECK_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'apply_patch']);
const HARNESS_RAW_FALLBACK_RE =
  /\b(?:foundry(?:\.mjs|\.cmd)?(?:\\?["'])?\s+(?:allow|require-receipt|seal|task\s+(?:correct|update-status))|overrides\.jsonl|CLAUDE_PLUGIN_DATA|FOUNDRY_PLUGIN_DATA|PLUGIN_DATA|CLAUDE_PLUGIN_ROOT|FOUNDRY_PLUGIN_ROOT|PLUGIN_ROOT|CLAUDECODE|ANTIGRAVITY_AGENT|ANTIGRAVITY_CONVERSATION_ID|CODEX_THREAD_ID|CODEX_SANDBOX|ROADMAP\.jsonl|git\s+(?:replace|update-index|config))\b|(?:^|[/\\'"`\s,(])(?:\.foundry(?=$|[/\\'"`\s,)])|\.foundry\.json(?=$|['"`\s,)])|\.git[/\\](?:hooks|config|info[/\\]exclude|refs[/\\]replace)(?=$|[/\\'"`\s,)]))/i;

// A hook can only refuse a whole tool call, so a block on one part of a chained command stops
// every part. Say so, or the agent assumes the earlier parts ran.
let chained = false;
let identityRoot = null;
function decide(host, denial) {
  if (!denial || typeof denial !== 'object') return writePreToolDecision(host, denial);
  const note = chained ? { note: 'No part of this command ran: a block refuses the whole call.' } : {};
  writePreToolDecision(host, { ...denial, fix: runnableFix(denial.fix), ...note, identity: foundryIdentity(identityRoot) });
}

function main() {
  const { raw, event, valid } = readStdinPayload();
  const host = detectHost(process.argv[2], event);
  if (!valid) {
    if (HARNESS_RAW_FALLBACK_RE.test(raw) || /\\u00/i.test(raw)) {
      decide(host,{
        gate: 'harness-guard',
        code: 'HARNESS_FAIL_CLOSED',
        msg: 'Malformed PreToolUse stdin payload referencing protected harness/repository state; failing closed.',
        fix: 'Ensure the PreToolUse event payload is valid JSON.',
      });
      return;
    }
    decide(host,null);
    return;
  }
  try {
    const root = resolveProjectRoot(event, host);
    identityRoot = root;
    if (isFoundryDisabled(root)) {
      decide(host,null);
      return;
    }

    const call = normalizeCall(host, event, root);
    const command = typeof call.input?.command === 'string' ? call.input.command : '';
    chained = command.replace(/'[^']*'|"[^"]*"/g, '').split(/&&|\|\||;|\n/).filter((part) => part.trim()).length > 1;
    const harnessDeny = checkHarnessGuard(call, root);
    if (harnessDeny) {
      decide(host,harnessDeny);
      return;
    }

    const settings = readProjectCheckSettings(root);
    const overrides = readOverrides(root);
    const task = openTask(root);
    const taskId = task?.id ?? null;

    // 1. Invisible-Unicode instruction-file guard
    if (!isCheckAllowed('unicode-guard', { root, settings, overrides, taskId, ignoreOnce: true })) {
      const uniDeny = checkUnicodeGuard(call, root, (rel, opts) =>
        isCheckAllowed('unicode-guard', { root, relFile: rel, settings, overrides, taskId, consume: opts?.consume ?? true })
      );
      if (uniDeny) {
        decide(host,uniDeny);
        return;
      }
    }

    // 2. Direct ROADMAP.jsonl / archive mutation guard
    const roadmapDeny = checkRoadmapGuard(call, root);
    if (roadmapDeny) {
      decide(host,roadmapDeny);
      return;
    }

    // 3. Active ROADMAP.jsonl task scope enforcement
    if (task) {
      const scopeRes = checkScope({ root, task, call, overrides, consume: true });
      if (scopeRes.fires) {
        const { fires: _f, harness: _h, ...payload } = scopeRes;
        decide(host,payload);
        return;
      }
    }

    // 4. Dependency, manifest, import, and new-file-budget checkpoints
    const stateId = gateStateId(event);
    const state = readSessionState(stateId);
    const beforeState = JSON.stringify(state);
    const gateCtx = { overrides, taskId, task, settings, optInOnly: true, consume: true };

    const gateDeny =
      checkDepGuard(call, state, root, gateCtx) ||
      checkManifestGuard(call, state, root, gateCtx) ||
      checkImportGuard(call, state, root, gateCtx) ||
      checkFileMeter(call, state, event, host, root, gateCtx);

    if (JSON.stringify(state) !== beforeState) {
      writeSessionState(stateId, state);
    }
    if (gateDeny) {
      decide(host,gateDeny);
      return;
    }

    // 4b. Pre-commit laundering gate (catches shell-written shortcuts, hidden index flags, and replace refs before HEAD advances)
    const preCommitDeny = checkPreCommitGate({ call, root, task });
    if (preCommitDeny) {
      decide(host,preCommitDeny);
      return;
    }

    // 5. 6-language anti-shortcut checks & test-deletion guard against HEAD
    if (CODE_CHECK_TOOLS.has(call.tool)) {
      const touched = extractFileMutations(call)
        .flatMap((m) => [
          relativeFile(root, m.filePath, call.cwd || root),
          relativeFile(root, m.sourcePath, call.cwd || root),
        ])
        .filter(Boolean);

      const specs = activeSpecsForRepo(root, { files: touched, settings, overrides, taskId });
      for (const spec of specs) {
        const hit = checkSource({ root, call, settings, overrides, taskId, consume: true }, spec);
        if (hit.fires) {
          decide(host,{
            gate: 'code-checks',
            check: hit.id,
            code: hit.code,
            file: hit.file,
            line: hit.line,
            msg: hit.msg,
            fix: hit.fix,
          });
          return;
        }
      }

      const deletedHit = checkDeletedTests({ root, call, settings, overrides, taskId, consume: true });
      if (deletedHit.fires) {
        decide(host,{
          gate: 'code-checks',
          check: deletedHit.id,
          code: deletedHit.code,
          file: deletedHit.file,
          line: deletedHit.line,
          msg: deletedHit.msg,
          fix: deletedHit.fix,
        });
        return;
      }
    }

    // 6. Opt-in test/build runner wrapper for Claude Code (`updatedInput`) and Antigravity `run_command`
    //    (`overwrite.CommandLine`): routes failures through `foundry run --` so deterministic
    //    failure/pass compression applies even on non-zero exit codes.
    if (
      (host === 'claude' || host === 'antigravity') &&
      (call.tool === 'Bash' || call.tool === 'PowerShell') &&
      (process.env.FOUNDRY_WRAP_RUNNERS === '1' || settings.wrap_test_runners === true) &&
      isVerboseRunnerCommand(command) &&
      !/foundry(?:\.mjs)?\s+run\b/i.test(command)
    ) {
      const cliPath = join(FOUNDRY_ROOT, 'cli', 'foundry.mjs').replace(/\\/g, '/');
      const wrappedCmd = `node "${cliPath}" run -- ${command.trim()}`;
      writePreToolDecision(host, null, '', { ...(event.tool_input || {}), command: wrappedCmd });
      return;
    }

    decide(host,null);
  } catch {
    if (HARNESS_RAW_FALLBACK_RE.test(raw)) {
      decide(host,{
        gate: 'harness-guard',
        code: 'HARNESS_FAIL_CLOSED',
        msg: 'Internal error while evaluating protected harness/repository target; failing closed.',
        fix: 'Verify target paths and configuration, or ask the user to inspect the command in their terminal.',
      });
      return;
    }
    decide(host,null);
  }
}

main();
