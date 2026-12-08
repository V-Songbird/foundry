#!/usr/bin/env node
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
import { checkDepGuard, checkFileMeter, checkImportGuard, checkManifestGuard } from '../lib/dep-gates.mjs';
import {
  detectHost,
  extractFileMutations,
  gateStateId,
  isFoundryDisabled,
  normalizeCall,
  readSessionState,
  readStdinJson,
  resolveProjectRoot,
  writePreToolDecision,
  writeSessionState,
} from '../lib/host-adapter.mjs';
import { checkRoadmapGuard, openTask } from '../lib/roadmap-reader.mjs';
import { checkUnicodeGuard } from '../lib/unicode-guard.mjs';

const CODE_CHECK_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'apply_patch']);

function main() {
  const event = readStdinJson();
  const host = detectHost(process.argv[2], event);
  try {
    const root = resolveProjectRoot(event, host);
    if (isFoundryDisabled(root)) {
      writePreToolDecision(host, null);
      return;
    }

    const call = normalizeCall(host, event, root);
    const harnessDeny = checkHarnessGuard(call, root);
    if (harnessDeny) {
      writePreToolDecision(host, harnessDeny);
      return;
    }

    const settings = readProjectCheckSettings(root);
    const overrides = readOverrides(root);
    const task = openTask(root);
    const taskId = task?.id ?? null;

    // 1. Invisible-Unicode instruction-file guard (Fix #11)
    if (!isCheckAllowed('unicode-guard', { root, settings, overrides, taskId, ignoreOnce: true })) {
      const uniDeny = checkUnicodeGuard(call, root, (rel, opts) =>
        isCheckAllowed('unicode-guard', { root, relFile: rel, settings, overrides, taskId, consume: opts?.consume ?? true })
      );
      if (uniDeny) {
        writePreToolDecision(host, uniDeny);
        return;
      }
    }

    // 2. Direct ROADMAP.jsonl / archive mutation guard
    const roadmapDeny = checkRoadmapGuard(call, root);
    if (roadmapDeny) {
      writePreToolDecision(host, roadmapDeny);
      return;
    }

    // 3. Active ROADMAP.jsonl task scope enforcement (Fix #2 & #5)
    if (task) {
      const scopeRes = checkScope({ root, task, call, overrides, consume: true });
      if (scopeRes.fires) {
        const { fires: _f, harness: _h, ...payload } = scopeRes;
        writePreToolDecision(host, payload);
        return;
      }
    }

    // 4. Dependency, manifest, import, and new-file-budget checkpoints (Fix #7, #8, #9, #10)
    const stateId = gateStateId(event);
    const state = readSessionState(stateId);
    const beforeState = JSON.stringify(state);
    const gateCtx = { overrides, taskId, consume: true };

    const gateDeny =
      checkDepGuard(call, state, root, gateCtx) ||
      checkManifestGuard(call, state, root, gateCtx) ||
      checkImportGuard(call, state, root, gateCtx) ||
      checkFileMeter(call, state, event, host, root, gateCtx);

    if (JSON.stringify(state) !== beforeState) {
      writeSessionState(stateId, state);
    }
    if (gateDeny) {
      writePreToolDecision(host, gateDeny);
      return;
    }

    // 4b. Pre-commit laundering gate (catches shell-written shortcuts, hidden index flags, and replace refs before HEAD advances)
    const preCommitDeny = checkPreCommitGate({ call, root, task });
    if (preCommitDeny) {
      writePreToolDecision(host, preCommitDeny);
      return;
    }

    // 5. 6-language anti-shortcut checks & test-deletion guard against HEAD (Fix #1, #3, #4, #5)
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
          writePreToolDecision(host, {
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
        writePreToolDecision(host, {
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

    writePreToolDecision(host, null);
  } catch {
    writePreToolDecision(host, null);
  }
}

main();
