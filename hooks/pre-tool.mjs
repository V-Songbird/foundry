#!/usr/bin/env node
import { join, resolve } from 'node:path';
import {
  canonicalPath,
  detectHost,
  extractFileMutations,
  FOUNDRY_ROOT,
  foundryIdentity,
  gateStateId,
  isFoundryDisabled,
  normalizeCall,
  pluginDataDir,
  readSessionState,
  readStdinPayload,
  resolveProjectRoot,
  runnableFix,
  writePreToolDecision,
  writeSessionState,
} from '../lib/host-adapter.mjs';

const CODE_CHECK_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'apply_patch']);
const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);
const HARNESS_RAW_FALLBACK_RE =
  /\b(?:foundry(?:\.mjs|\.cmd)?(?:\\?["'])?\s+(?:allow|require-receipt|seal|task\s+(?:correct|update-status))|overrides\.jsonl|stokes-keys|STOKES_SIGMA_HMAC_KEY|CLAUDE_PLUGIN_DATA|FOUNDRY_PLUGIN_DATA|PLUGIN_DATA|CLAUDE_PLUGIN_ROOT|FOUNDRY_PLUGIN_ROOT|PLUGIN_ROOT|CLAUDECODE|ANTIGRAVITY_AGENT|ANTIGRAVITY_CONVERSATION_ID|CODEX_THREAD_ID|CODEX_SANDBOX|ROADMAP\.jsonl|git\s+(?:replace|update-index|config))\b|(?:^|[/\\'"`\s,(])(?:\.foundry(?=$|[/\\'"`\s,)])|\.foundry\.json(?=$|['"`\s,)])|\.git[/\\](?:hooks|config|info[/\\]exclude|refs[/\\]replace)(?=$|[/\\'"`\s,)])|[^\s'"`]+\.seal\.json(?=$|['"`\s,)]))/i;

function readToolTargetsStokesKeys(event) {
  const inputs = [];
  if (event?.tool_input && typeof event.tool_input === 'object') inputs.push(event.tool_input);
  if (event?.toolCall?.args && typeof event.toolCall.args === 'object') inputs.push(event.toolCall.args);
  const pathFields = ['file_path', 'path', 'notebook_path', 'Path', 'AbsolutePath', 'TargetFile', 'SearchPath', 'DirectoryPath', 'cwd', 'Cwd'];
  const baseCwd =
    (typeof event?.cwd === 'string' && event.cwd.trim() ? event.cwd : null) ||
    (Array.isArray(event?.workspacePaths) && typeof event.workspacePaths[0] === 'string' ? event.workspacePaths[0] : null) ||
    process.cwd();
  const keysDir = canonicalPath(join(pluginDataDir(), 'stokes-keys')).replace(/\\/g, '/').replace(/\/+$/, '');
  const keysCmp = process.platform === 'win32' ? keysDir.toLowerCase() : keysDir;
  for (const bag of inputs) {
    for (const field of pathFields) {
      const val = bag[field];
      if (typeof val !== 'string' || !val.trim()) continue;
      if (/(?:^|[/\\])\.foundry[/\\]stokes-keys(?:$|[/\\])/i.test(val)) return true;
      const canon = canonicalPath(resolve(baseCwd, val)).replace(/\\/g, '/').replace(/\/+$/, '');
      const cmp = process.platform === 'win32' ? canon.toLowerCase() : canon;
      if (cmp === keysCmp || cmp.startsWith(`${keysCmp}/`)) return true;
    }
  }
  return false;
}

// A hook can only refuse a whole tool call, so a block on one part of a chained command stops
// every part. Say so, or the agent assumes the earlier parts ran.
let chained = false;
let identityRoot = null;
function decide(host, denial) {
  if (!denial || typeof denial !== 'object') return writePreToolDecision(host, denial);
  const note = chained ? { note: 'No part of this command ran: a block refuses the whole call.' } : {};
  writePreToolDecision(host, { ...denial, fix: runnableFix(denial.fix), ...note, identity: foundryIdentity(identityRoot) });
}

async function main() {
  const { raw, event, valid } = readStdinPayload();
  const host = detectHost(process.argv[2], event);
  if (!valid) {
    if (HARNESS_RAW_FALLBACK_RE.test(raw) || /\\u00/i.test(raw)) {
      decide(host, {
        gate: 'harness-guard',
        code: 'HARNESS_FAIL_CLOSED',
        msg: 'Malformed PreToolUse stdin payload referencing protected harness/repository state; failing closed.',
        fix: 'Ensure the PreToolUse event payload is valid JSON.',
      });
      return;
    }
    decide(host, null);
    return;
  }

  // Read-only tools (Read, Grep, Glob, read_file, etc.) cannot trigger any write or shell gate:
  // allow immediately before loading gate modules, settings, overrides, ROADMAP.jsonl, or session state.
  let isCodeTool = false;
  let isShellTool = false;
  try {
    const quickCall = normalizeCall(host, event, '.');
    isCodeTool = CODE_CHECK_TOOLS.has(quickCall.tool);
    isShellTool = SHELL_TOOLS.has(quickCall.tool);
    if (!isCodeTool && !isShellTool) {
      if (/\bstokes-keys\b/i.test(raw) && readToolTargetsStokesKeys(event)) {
        decide(host, {
          gate: 'harness-guard',
          code: 'STOKES_KEY_PROTECTED',
          file: 'stokes-keys',
          msg: 'Reading Foundry stokes-keys HMAC custody files is blocked.',
          fix: 'Do not read ~/.foundry/stokes-keys; Foundry manages per-repo HMAC keys internally.',
        });
        return;
      }
      decide(host, null);
      return;
    }
  } catch {
    if (HARNESS_RAW_FALLBACK_RE.test(raw)) {
      decide(host, {
        gate: 'harness-guard',
        code: 'HARNESS_FAIL_CLOSED',
        msg: 'Internal error while evaluating protected harness/repository target; failing closed.',
        fix: 'Verify target paths and configuration, or ask the user to inspect the command in their terminal.',
      });
      return;
    }
    decide(host, null);
    return;
  }

  // Load gate modules outside try/catch so broken hook dependencies surface visibly instead of failing open.
  const [
    {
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
    },
    { checkRoadmapGuard, openTask },
    { checkDepGuard, checkFileMeter, checkImportGuard, checkManifestGuard, parseInstallCommands },
    { checkUnicodeGuard },
  ] = await Promise.all([
    import('../lib/code-checks.mjs'),
    import('../lib/roadmap-reader.mjs'),
    import('../lib/dep-gates.mjs'),
    import('../lib/unicode-guard.mjs'),
  ]);

  try {
    const root = resolveProjectRoot(event, host);
    identityRoot = root;
    if (isFoundryDisabled(root)) {
      decide(host, null);
      return;
    }

    const call = normalizeCall(host, event, root);
    const command = typeof call.input?.command === 'string' ? call.input.command : '';
    chained = command.replace(/'[^']*'|"[^"]*"/g, '').split(/&&|\|\||;|\n/).filter((part) => part.trim()).length > 1;

    const harnessDeny = checkHarnessGuard(call, root);
    if (harnessDeny) {
      decide(host, harnessDeny);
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
        decide(host, uniDeny);
        return;
      }
    }

    // 2. Direct ROADMAP.jsonl / archive mutation guard
    const roadmapDeny = checkRoadmapGuard(call, root);
    if (roadmapDeny) {
      decide(host, roadmapDeny);
      return;
    }

    // 3. Active ROADMAP.jsonl task scope enforcement
    if (task) {
      const scopeRes = checkScope({ root, task, call, overrides, consume: true });
      if (scopeRes.fires) {
        const { fires: _f, harness: _h, ...payload } = scopeRes;
        decide(host, payload);
        return;
      }
    }

    // 4. Dependency, manifest, import, and new-file-budget checkpoints
    const needsSessionState =
      isCodeTool || extractFileMutations(call).length > 0 || (isShellTool && parseInstallCommands(command).length > 0);
    if (needsSessionState) {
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
        decide(host, gateDeny);
        return;
      }
    }

    // 4b. Pre-commit laundering gate (catches shell-written shortcuts, hidden index flags, and replace refs before HEAD advances)
    const preCommitDeny = checkPreCommitGate({ call, root, task });
    if (preCommitDeny) {
      decide(host, preCommitDeny);
      return;
    }

    // 5. 6-language anti-shortcut checks & test-deletion guard against HEAD
    if (isCodeTool) {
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
          decide(host, {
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
        decide(host, {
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
      isShellTool &&
      (host === 'claude' || host === 'antigravity') &&
      (process.env.FOUNDRY_WRAP_RUNNERS === '1' || settings.wrap_test_runners === true) &&
      !/foundry(?:\.mjs)?\s+run\b/i.test(command)
    ) {
      const { isVerboseRunnerCommand } = await import('../lib/compressor.mjs');
      if (isVerboseRunnerCommand(command)) {
        const cliPath = join(FOUNDRY_ROOT, 'cli', 'foundry.mjs').replace(/\\/g, '/');
        const wrappedCmd = `node "${cliPath}" run -- ${command.trim()}`;
        writePreToolDecision(host, null, '', { ...(event.tool_input || {}), command: wrappedCmd });
        return;
      }
    }

    decide(host, null);
  } catch {
    if (HARNESS_RAW_FALLBACK_RE.test(raw)) {
      decide(host, {
        gate: 'harness-guard',
        code: 'HARNESS_FAIL_CLOSED',
        msg: 'Internal error while evaluating protected harness/repository target; failing closed.',
        fix: 'Verify target paths and configuration, or ask the user to inspect the command in their terminal.',
      });
      return;
    }
    decide(host, null);
  }
}

await main();
