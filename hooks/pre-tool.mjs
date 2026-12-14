#!/usr/bin/env node
import { homedir } from 'node:os';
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
const INSTRUCTION_EXT_RE = /\.(?:md|mdc)$/i;
const INSTALL_CMD_HINT_RE = /\b(?:npm|pnpm|yarn|bun|pip3?|pipenv|poetry|uv|cargo|go|composer|gem|dotnet)\b/i;
const HOME_PREFIX_RE =
  /^(?:~|\$HOME|\$\{HOME\}|\$USERPROFILE|\$\{USERPROFILE\}|%USERPROFILE%|\$env:USERPROFILE|\$env:HOME)(?=[/\\]|$)/i;
const PLUGIN_DATA_PREFIX_RE =
  /^(?:\$FOUNDRY_PLUGIN_DATA|\$\{FOUNDRY_PLUGIN_DATA\}|%FOUNDRY_PLUGIN_DATA%|\$env:FOUNDRY_PLUGIN_DATA|\$CLAUDE_PLUGIN_DATA|\$\{CLAUDE_PLUGIN_DATA\}|%CLAUDE_PLUGIN_DATA%|\$env:CLAUDE_PLUGIN_DATA|\$PLUGIN_DATA|\$\{PLUGIN_DATA\}|%PLUGIN_DATA%|\$env:PLUGIN_DATA)(?=[/\\]|$)/i;
const READ_PATH_FIELDS = [
  'file_path',
  'path',
  'notebook_path',
  'Path',
  'AbsolutePath',
  'TargetFile',
  'SearchPath',
  'DirectoryPath',
  'FilePath',
  'cwd',
  'Cwd',
  'paths',
  'Paths',
];
const RAW_FLAG_GAP =
  '(?:--?[^\\s=;|&"\'`()\\\\]+(?:=(?:"(?:[^"\\r\\n\\\\]|\\\\.){0,80}"|\'(?:[^\'\\r\\n\\\\]|\\\\.){0,80}\'|\\\\"(?:[^"\\r\\n\\\\]|\\\\.){0,80}\\\\"|[^\\s;|&"\'`()\\\\]+)|\\s+(?:"(?:[^"\\r\\n\\\\]|\\\\.){0,80}"|\'(?:[^\'\\r\\n\\\\]|\\\\.){0,80}\'|\\\\"(?:[^"\\r\\n\\\\]|\\\\.){0,80}\\\\"|[^\\s;|&"\'`()\\\\-]+))?\\s+){0,12}';
const HARNESS_RAW_FALLBACK_RE = new RegExp(
  `\\b(?:foundry(?:\\.mjs|\\.cmd)?(?:\\\\?["'])?\\s+${RAW_FLAG_GAP}(?:allow|require-receipt|seal|task\\s+${RAW_FLAG_GAP}(?:correct|update-status))|overrides\\.jsonl|stokes-keys|STOKES_SIGMA_HMAC_KEY|CLAUDE_PLUGIN_DATA|FOUNDRY_PLUGIN_DATA|PLUGIN_DATA|CLAUDE_PLUGIN_ROOT|FOUNDRY_PLUGIN_ROOT|PLUGIN_ROOT|CLAUDECODE|ANTIGRAVITY_AGENT|ANTIGRAVITY_CONVERSATION_ID|CODEX_THREAD_ID|CODEX_SANDBOX|ROADMAP\\.jsonl|git\\s+${RAW_FLAG_GAP}(?:replace|update-index|config|commit\\b[^\\r\\n;|&]{0,160}?--no-verify))\\b|(?:^|[/\\\\'"\`\\s,(])(?:\\.foundry(?=$|[/\\\\'"\`\\s,)])|\\.foundry\\.json(?=$|['"\`\\s,)])|\\.git[/\\\\](?:hooks|config|info[/\\\\]exclude|refs[/\\\\]replace)(?=$|[/\\\\'"\`\\s,)])|[^\\s'"\`]+\\.seal\\.json(?=$|['"\`\\s,)]))`,
  'i'
);

function normCmpPath(p) {
  const s = canonicalPath(p).replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? s.toLowerCase() : s;
}

function expandReadPath(val, dataDir) {
  let out = String(val).trim();
  if (!out) return '';
  out = out.replace(PLUGIN_DATA_PREFIX_RE, () => dataDir).replace(HOME_PREFIX_RE, () => homedir());
  if (process.platform === 'win32') {
    out = out.replace(/^\/(?:cygdrive\/)?([a-z])(?=\/|$)/i, '$1:');
  }
  return out;
}

function readToolTargetsStokesKeys(event) {
  const inputs = [];
  if (event?.tool_input && typeof event.tool_input === 'object') inputs.push(event.tool_input);
  if (event?.toolCall?.args && typeof event.toolCall.args === 'object') inputs.push(event.toolCall.args);

  const candidates = [];
  for (const bag of inputs) {
    for (const field of READ_PATH_FIELDS) {
      const val = bag[field];
      if (typeof val === 'string' && val.trim()) {
        candidates.push(val);
      } else if (Array.isArray(val)) {
        for (const item of val) {
          if (typeof item === 'string' && item.trim()) candidates.push(item);
        }
      }
    }
  }
  if (!candidates.length) return false;

  const baseCwd =
    (typeof event?.cwd === 'string' && event.cwd.trim() ? event.cwd : null) ||
    (Array.isArray(event?.workspacePaths) && typeof event.workspacePaths[0] === 'string' ? event.workspacePaths[0] : null) ||
    process.cwd();
  const dataDir = pluginDataDir();
  const dataCmp = normCmpPath(dataDir);
  const keysCmp = normCmpPath(join(dataDir, 'stokes-keys'));
  const defaultDataDir = join(homedir(), '.foundry');
  const defaultDataCmp = normCmpPath(defaultDataDir);
  const defaultKeysCmp = normCmpPath(join(defaultDataDir, 'stokes-keys'));

  for (const val of candidates) {
    if (/(?:^|[/\\])\.foundry[/\\]stokes-keys(?:$|[/\\])/i.test(val)) return true;
    const expanded = expandReadPath(val, dataDir);
    if (!expanded) continue;
    const cmp = normCmpPath(resolve(baseCwd, expanded));
    if (
      cmp === keysCmp ||
      cmp.startsWith(`${keysCmp}/`) ||
      cmp === defaultKeysCmp ||
      cmp.startsWith(`${defaultKeysCmp}/`) ||
      cmp === dataCmp ||
      cmp === defaultDataCmp
    ) {
      return true;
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
  // enforce canonical key custody immediately before loading gate modules, settings, overrides,
  // ROADMAP.jsonl, or session state.
  let isCodeTool = false;
  let isShellTool = false;
  let root = null;
  let call = null;
  try {
    const quickCall = normalizeCall(host, event, '.');
    isCodeTool = CODE_CHECK_TOOLS.has(quickCall.tool);
    isShellTool = SHELL_TOOLS.has(quickCall.tool);
    if (!isCodeTool && !isShellTool) {
      if (readToolTargetsStokesKeys(event)) {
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
    root = resolveProjectRoot(event, host);
    identityRoot = root;
    if (isFoundryDisabled(root)) {
      decide(host, null);
      return;
    }
    call = normalizeCall(host, event, root);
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

  const command = typeof call.input?.command === 'string' ? call.input.command : '';
  const mutations = extractFileMutations(call);
  const needsUnicodeGuard = mutations.some(
    (m) => m.kind !== 'delete' && typeof m.filePath === 'string' && INSTRUCTION_EXT_RE.test(m.filePath)
  );
  const needsDepGates = isCodeTool || mutations.length > 0 || (isShellTool && INSTALL_CMD_HINT_RE.test(command));

  // Load only the gate modules needed for this call outside try/catch so broken hook dependencies
  // surface visibly instead of failing open.
  const [codeChecks, roadmapReader, depGates, unicodeGuard] = await Promise.all([
    import('../lib/code-checks.mjs'),
    import('../lib/roadmap-reader.mjs'),
    needsDepGates ? import('../lib/dep-gates.mjs') : Promise.resolve(null),
    needsUnicodeGuard ? import('../lib/unicode-guard.mjs') : Promise.resolve(null),
  ]);

  const {
    activeSpecsForRepo,
    checkDeletedTests,
    checkHarnessGuard,
    checkPreCommitGate,
    checkScope,
    checkSource,
    commandHasGitCommit,
    hasShellWriteTargets,
    isCheckAllowed,
    readOverrides,
    readProjectCheckSettings,
    relativeFile,
  } = codeChecks;
  const { checkRoadmapGuard, openTask } = roadmapReader;

  try {
    chained = command
      ? command.replace(/'[^']*'|"[^"]*"/g, '').split(/&&|\|\||;|\n/).filter((part) => part.trim()).length > 1
      : false;

    const harnessDeny = checkHarnessGuard(call, root);
    if (harnessDeny) {
      decide(host, harnessDeny);
      return;
    }

    let cachedSettings;
    let cachedOverrides;
    let cachedTask;
    const getSettings = () => (cachedSettings ??= readProjectCheckSettings(root));
    const getOverrides = () => (cachedOverrides ??= readOverrides(root));
    const getTask = () => (cachedTask !== undefined ? cachedTask : (cachedTask = openTask(root)));
    const getTaskId = () => getTask()?.id ?? null;

    // 1. Invisible-Unicode instruction-file guard
    if (needsUnicodeGuard && unicodeGuard) {
      const settings = getSettings();
      const overrides = getOverrides();
      const taskId = getTaskId();
      if (!isCheckAllowed('unicode-guard', { root, settings, overrides, taskId, ignoreOnce: true })) {
        const uniDeny = unicodeGuard.checkUnicodeGuard(call, root, (rel, opts) =>
          isCheckAllowed('unicode-guard', { root, relFile: rel, settings, overrides, taskId, consume: opts?.consume ?? true })
        );
        if (uniDeny) {
          decide(host, uniDeny);
          return;
        }
      }
    }

    // 2. Direct ROADMAP.jsonl / archive mutation guard
    if (mutations.length > 0) {
      const roadmapDeny = checkRoadmapGuard(call, root);
      if (roadmapDeny) {
        decide(host, roadmapDeny);
        return;
      }
    }

    // 3. Active ROADMAP.jsonl task scope enforcement (skip ledger/override reads on read-only shell calls)
    const mayWriteScope =
      isCodeTool || mutations.length > 0 || (isShellTool && hasShellWriteTargets(command, root, call.cwd || root));
    if (mayWriteScope) {
      const task = getTask();
      if (task) {
        const scopeRes = checkScope({ root, task, call, overrides: getOverrides(), consume: true });
        if (scopeRes.fires) {
          const { fires: _f, harness: _h, ...payload } = scopeRes;
          decide(host, payload);
          return;
        }
      }
    }

    // 4. Dependency, manifest, import, and new-file-budget checkpoints
    if (depGates) {
      const needsSessionState =
        isCodeTool || mutations.length > 0 || (isShellTool && depGates.parseInstallCommands(command).length > 0);
      if (needsSessionState) {
        const stateId = gateStateId(event);
        const state = readSessionState(stateId);
        const beforeState = JSON.stringify(state);
        const task = getTask();
        const gateCtx = {
          overrides: getOverrides(),
          taskId: task?.id ?? null,
          task,
          settings: getSettings(),
          optInOnly: true,
          consume: true,
        };

        const gateDeny =
          depGates.checkDepGuard(call, state, root, gateCtx) ||
          depGates.checkManifestGuard(call, state, root, gateCtx) ||
          depGates.checkImportGuard(call, state, root, gateCtx) ||
          depGates.checkFileMeter(call, state, event, host, root, gateCtx);

        if (JSON.stringify(state) !== beforeState) {
          writeSessionState(stateId, state);
        }
        if (gateDeny) {
          decide(host, gateDeny);
          return;
        }
      }
    }

    // 4b. Pre-commit laundering gate (catches shell-written shortcuts, hidden index flags, and replace refs before HEAD advances)
    if (
      isShellTool &&
      commandHasGitCommit(command, call.cwd || root, {
        isPowerShell: call?.shell === 'powershell' || call?.tool === 'PowerShell',
      })
    ) {
      const preCommitDeny = checkPreCommitGate({ call, root, task: getTask() });
      if (preCommitDeny) {
        decide(host, preCommitDeny);
        return;
      }
    }

    // 5. 6-language anti-shortcut checks & test-deletion guard against HEAD
    if (isCodeTool) {
      const settings = getSettings();
      const overrides = getOverrides();
      const taskId = getTaskId();
      const touched = mutations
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
      !/foundry(?:\.mjs)?\s+run\b/i.test(command) &&
      (process.env.FOUNDRY_WRAP_RUNNERS === '1' || getSettings().wrap_test_runners === true)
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
  } catch (err) {
    if (err?.code === 'ERR_MODULE_NOT_FOUND' || err instanceof SyntaxError) throw err;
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
