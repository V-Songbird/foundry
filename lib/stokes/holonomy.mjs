// Closed-Loop Holonomy Verification Engine for Stokes Differential Contracts.
// Verifies closed loops (A -> A^-1 == id), commuting diamonds (A -> B == B -> A),
// idempotence (f(f(s)) == f(s)), and conservation laws across isolated CoW sandboxes,
// with anti-vacuity intermediate-displacement checks and exact defect measurement.
// Roadmap-independent; zero external dependencies; zero dynamic import().
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { canonicalizeJson } from './sigma.mjs';

// ---------------------------------------------------------------------------
// Defect Measurement & Observable Extraction
// ---------------------------------------------------------------------------

export function extractObservable(state, selector) {
  if (!selector || selector === '$') return { found: true, value: state };
  const clean = String(selector).trim().replace(/^\$\.?/, '');
  if (!clean) return { found: true, value: state };
  const parts = clean.split('.');
  let cur = state;
  for (const part of parts) {
    if (cur === null || cur === undefined || typeof cur !== 'object') {
      return { found: false, value: undefined };
    }
    if (Array.isArray(cur) && /^\d+$/.test(part)) {
      const idx = Number(part);
      if (idx >= cur.length) return { found: false, value: undefined };
      cur = cur[idx];
    } else if (Object.hasOwn(cur, part)) {
      cur = cur[part];
    } else {
      return { found: false, value: undefined };
    }
  }
  return { found: true, value: cur };
}

export function measureStateDefect(expected, actual, { tolerance = 0, path = '$', maxDiffs = 32 } = {}) {
  const tol = Number(tolerance);
  if (!Number.isFinite(tol) || tol < 0) {
    return {
      ok: false,
      code: 'INVALID_TOLERANCE',
      defect: Infinity,
      non_finite: true,
      diffs: [{ path, reason: 'invalid_tolerance', expected: tol, actual: tol }],
    };
  }

  const diffs = [];
  let maxDefect = 0;
  let nonFinite = false;

  const pushDiff = (entry) => {
    if (diffs.length < maxDiffs) diffs.push(entry);
  };

  const walk = (exp, act, curPath) => {
    if (typeof exp === 'number' || typeof act === 'number') {
      if (typeof exp !== 'number' || typeof act !== 'number') {
        maxDefect = Math.max(maxDefect, 1);
        pushDiff({ path: curPath, expected: exp, actual: act, delta: 1, reason: 'type_mismatch' });
        return;
      }
      if (!Number.isFinite(exp) || !Number.isFinite(act)) {
        nonFinite = true;
        maxDefect = Infinity;
        pushDiff({ path: curPath, expected: String(exp), actual: String(act), delta: null, reason: 'non_finite' });
        return;
      }
      const delta = Math.abs(exp - act);
      if (delta > maxDefect) maxDefect = delta;
      if (delta > tol) {
        pushDiff({ path: curPath, expected: exp, actual: act, delta, reason: 'numeric_defect' });
      }
      return;
    }

    if (Buffer.isBuffer(exp) || Buffer.isBuffer(act)) {
      if (!Buffer.isBuffer(exp) || !Buffer.isBuffer(act) || !exp.equals(act)) {
        maxDefect = Math.max(maxDefect, 1);
        pushDiff({
          path: curPath,
          expected: Buffer.isBuffer(exp) ? `Buffer(${exp.length})` : exp,
          actual: Buffer.isBuffer(act) ? `Buffer(${act.length})` : act,
          delta: 1,
          reason: 'buffer_mismatch',
        });
      }
      return;
    }

    if (exp === null || act === null || typeof exp !== 'object' || typeof act !== 'object') {
      if (!Object.is(exp, act)) {
        maxDefect = Math.max(maxDefect, 1);
        pushDiff({ path: curPath, expected: exp, actual: act, delta: 1, reason: 'value_mismatch' });
      }
      return;
    }

    if (Array.isArray(exp) !== Array.isArray(act)) {
      maxDefect = Math.max(maxDefect, 1);
      pushDiff({ path: curPath, expected: Array.isArray(exp) ? 'array' : 'object', actual: Array.isArray(act) ? 'array' : 'object', delta: 1, reason: 'type_mismatch' });
      return;
    }

    if (Array.isArray(exp)) {
      const maxLen = Math.max(exp.length, act.length);
      if (exp.length !== act.length) {
        maxDefect = Math.max(maxDefect, Math.abs(exp.length - act.length));
        pushDiff({ path: `${curPath}.length`, expected: exp.length, actual: act.length, delta: Math.abs(exp.length - act.length), reason: 'length_mismatch' });
      }
      for (let i = 0; i < Math.min(exp.length, act.length); i++) {
        walk(exp[i], act[i], `${curPath}[${i}]`);
      }
      if (maxLen > Math.min(exp.length, act.length) && diffs.length < maxDiffs) {
        // Length difference already recorded above.
      }
      return;
    }

    const keys = [...new Set([...Object.keys(exp), ...Object.keys(act)])].sort();
    for (const k of keys) {
      const hasE = Object.hasOwn(exp, k);
      const hasA = Object.hasOwn(act, k);
      if (!hasE || !hasA) {
        maxDefect = Math.max(maxDefect, 1);
        pushDiff({
          path: `${curPath}.${k}`,
          expected: hasE ? exp[k] : '<absent>',
          actual: hasA ? act[k] : '<absent>',
          delta: 1,
          reason: hasE ? 'missing_key' : 'extra_key',
        });
        continue;
      }
      walk(exp[k], act[k], `${curPath}.${k}`);
    }
  };

  walk(expected, actual, path);
  const ok = !nonFinite && diffs.length === 0;
  return {
    ok,
    ...(nonFinite ? { code: 'NON_FINITE_OBSERVABLE' } : {}),
    defect: nonFinite ? null : maxDefect,
    non_finite: nonFinite,
    diffs,
  };
}

// ---------------------------------------------------------------------------
// Default Step Execution & Sandbox State Observation
// ---------------------------------------------------------------------------

async function defaultExecuteStep(step, sbx, stepMap = null) {
  let resolved = step;
  if (typeof step === 'string' && stepMap && Object.hasOwn(stepMap, step)) {
    resolved = stepMap[step];
  }
  if (typeof resolved === 'function') {
    const res = await resolved(sbx);
    if (res && typeof res === 'object' && 'ok' in res) return res;
    return { ok: true, exit_code: 0, stdout: res === undefined ? '' : String(res), stderr: '' };
  }
  if (!sbx || typeof sbx.exec !== 'function') {
    const err = new Error(`Holonomy step "${String(step)}" requires a sandbox or custom executeStep`);
    err.code = 'MISSING_SANDBOX';
    throw err;
  }
  if (typeof resolved === 'string' || Array.isArray(resolved)) {
    return sbx.exec(resolved);
  }
  if (resolved && typeof resolved === 'object' && resolved.cmd) {
    const run = await sbx.exec(resolved.cmd, {
      cwd: resolved.cwd,
      env: resolved.env,
      input: resolved.input,
      timeoutMs: resolved.timeoutMs ?? resolved.timeout_ms,
      allowNet: resolved.allowNet,
      deterministicSeed: resolved.deterministicSeed,
      fixedTimeMs: resolved.fixedTimeMs,
    });
    if (typeof resolved.expect_exit === 'number') {
      run.ok = !run.timed_out && !run.error && run.exit_code === resolved.expect_exit;
    }
    return run;
  }
  const err = new Error(`Unsupported holonomy step specification: ${JSON.stringify(step)}`);
  err.code = 'INVALID_HOLONOMY_STEP';
  throw err;
}

async function defaultObserve(sbx, spec, lastRun = null) {
  if (spec?.observe_cmd && sbx) {
    const obsRun = await sbx.exec(spec.observe_cmd, {
      cwd: spec.observe_cwd,
      timeoutMs: spec.observe_timeout_ms,
    });
    if (!obsRun.ok) {
      const err = new Error(`Holonomy observe_cmd failed (exit ${obsRun.exit_code}): ${obsRun.stderr || obsRun.stdout}`);
      err.code = 'OBSERVE_FAILED';
      throw err;
    }
    const trimmed = obsRun.stdout.trim();
    if (spec.observe_json !== false) {
      try {
        return JSON.parse(trimmed);
      } catch {
        return trimmed;
      }
    }
    return trimmed;
  }
  if (spec?.observe_file && sbx) {
    const target = join(sbx.workDir, spec.observe_file);
    if (!existsSync(target)) return null;
    const text = readFileSync(target, 'utf8').replace(/\r\n/g, '\n');
    if (spec.observe_json || spec.observe_file.endsWith('.json')) {
      return JSON.parse(text);
    }
    return text;
  }
  if (sbx && typeof sbx.diffWorkspace === 'function') {
    const ws = sbx.diffWorkspace();
    const seed = typeof sbx.diffSeed === 'function' ? sbx.diffSeed() : null;
    return {
      workspace_digest: ws.current_digest,
      ...(seed ? { seed_digest: seed.current_digest } : {}),
    };
  }
  return lastRun ? { stdout: lastRun.stdout, exit_code: lastRun.exit_code } : null;
}

function captureFsSnapshot(sbx) {
  if (!sbx || typeof sbx.diffWorkspace !== 'function') return null;
  const ws = sbx.diffWorkspace();
  const seed = typeof sbx.diffSeed === 'function' ? sbx.diffSeed() : null;
  return {
    workspace_digest: ws.current_digest,
    workspace_diff: { added: ws.added, modified: ws.modified, deleted: ws.deleted },
    ...(seed ? { seed_digest: seed.current_digest, seed_diff: { added: seed.added, modified: seed.modified, deleted: seed.deleted } } : {}),
  };
}

// ---------------------------------------------------------------------------
// Single Holonomy Verification
// ---------------------------------------------------------------------------

export async function verifyHolonomyLoop(
  spec,
  { sandbox = null, createSandbox = null, executeStep = null, observe = null, stepMap = null } = {}
) {
  const started = Date.now();
  if (!spec || typeof spec !== 'object') {
    return { ok: false, code: 'INVALID_HOLONOMY', error: 'Holonomy spec must be an object', duration_ms: 0 };
  }
  const id = String(spec.id || 'unnamed-holonomy');
  const kind = String(spec.kind || 'loop').toLowerCase();
  const tolerance = spec.tolerance === undefined ? 0 : Number(spec.tolerance);
  if (!Number.isFinite(tolerance) || tolerance < 0) {
    return { ok: false, id, kind, code: 'INVALID_TOLERANCE', error: `Invalid tolerance: ${spec.tolerance}`, duration_ms: Date.now() - started };
  }

  const checkFs = Boolean(spec.check_fs);
  const runStep = executeStep || ((st, sbx) => defaultExecuteStep(st, sbx, stepMap));
  const readObs = observe || ((sbx, lastRun) => defaultObserve(sbx, spec, lastRun));

  const acquireSandbox = async () => {
    if (typeof createSandbox === 'function') return { sbx: await createSandbox(), owned: true };
    if (sandbox && typeof sandbox.fork === 'function') return { sbx: sandbox.fork(), owned: true };
    return { sbx: sandbox, owned: false };
  };

  const releaseSandbox = (handle) => {
    if (handle?.owned && handle.sbx && typeof handle.sbx.dispose === 'function') {
      handle.sbx.dispose();
    }
  };

  const executeSequence = async (steps, sbx, { observeEach = false } = {}) => {
    const trace = [];
    let lastRun = null;
    for (let i = 0; i < steps.length; i++) {
      const step = steps[i];
      const label = typeof step === 'string' ? step : step?.name || step?.id || `step-${i + 1}`;
      const res = await runStep(step, sbx, i);
      lastRun = res;
      const stepOk = Boolean(res?.ok);
      const entry = {
        index: i,
        step: label,
        ok: stepOk,
        exit_code: res?.exit_code ?? (stepOk ? 0 : 1),
        timed_out: Boolean(res?.timed_out),
      };
      if (!stepOk) {
        entry.error = res?.error || res?.stderr || `Step "${label}" failed with exit ${entry.exit_code}`;
        trace.push(entry);
        return { ok: false, failed_step: entry, trace, lastRun };
      }
      if (observeEach) {
        entry.observation = await readObs(sbx, res);
        if (checkFs) entry.fs = captureFsSnapshot(sbx);
      }
      trace.push(entry);
    }
    return { ok: true, trace, lastRun };
  };

  // --- 1. Closed Loop: step_1 -> ... -> step_k == id ---
  if (kind === 'loop') {
    const steps = Array.isArray(spec.steps) ? spec.steps : [];
    if (steps.length < 2) {
      return { ok: false, id, kind, code: 'VACUOUS_HOLONOMY', error: 'Closed loop requires at least 2 steps', duration_ms: Date.now() - started };
    }
    const handle = await acquireSandbox();
    try {
      const s0 = await readObs(handle.sbx, null);
      const fs0 = checkFs ? captureFsSnapshot(handle.sbx) : null;
      const requireDisplacement = spec.require_intermediate_delta !== false;

      const seq = await executeSequence(steps, handle.sbx, { observeEach: true });
      if (!seq.ok) {
        return {
          ok: false,
          id,
          kind,
          code: seq.failed_step.timed_out ? 'STEP_TIMEOUT' : 'STEP_FAILED',
          error: seq.failed_step.error,
          steps: seq.trace.map(({ observation: _o, fs: _f, ...rest }) => rest),
          duration_ms: Date.now() - started,
        };
      }

      // Check intermediate displacement (anti-vacuity: loop must actually move before returning to S0)
      let intermediateDisplaced = false;
      for (let i = 0; i < seq.trace.length - 1; i++) {
        const midObs = seq.trace[i].observation;
        const midCmp = measureStateDefect(s0, midObs, { tolerance });
        if (!midCmp.ok) {
          intermediateDisplaced = true;
          break;
        }
        if (checkFs && fs0 && seq.trace[i].fs) {
          if (
            seq.trace[i].fs.workspace_digest !== fs0.workspace_digest ||
            seq.trace[i].fs.seed_digest !== fs0.seed_digest
          ) {
            intermediateDisplaced = true;
            break;
          }
        }
      }

      const sFinal = seq.trace[seq.trace.length - 1].observation;
      const fsFinal = checkFs ? seq.trace[seq.trace.length - 1].fs : null;
      const closure = measureStateDefect(s0, sFinal, { tolerance });

      const fsDiffs = [];
      if (checkFs && fs0 && fsFinal) {
        if (fs0.workspace_digest !== fsFinal.workspace_digest) {
          fsDiffs.push({
            path: '$.fs.workspace_digest',
            expected: fs0.workspace_digest,
            actual: fsFinal.workspace_digest,
            workspace_diff: fsFinal.workspace_diff,
            reason: 'fs_holonomy_leak',
          });
        }
        if (fs0.seed_digest !== fsFinal.seed_digest) {
          fsDiffs.push({
            path: '$.fs.seed_digest',
            expected: fs0.seed_digest,
            actual: fsFinal.seed_digest,
            seed_diff: fsFinal.seed_diff,
            reason: 'seed_holonomy_leak',
          });
        }
      }

      const allDiffs = [...closure.diffs, ...fsDiffs];
      let code = null;
      let error = null;
      let ok = closure.ok && fsDiffs.length === 0;

      if (!ok) {
        code = closure.non_finite ? 'NON_FINITE_OBSERVABLE' : 'HOLONOMY_DEFECT';
        error = closure.non_finite
          ? `Loop "${id}" produced a non-finite observable`
          : `Loop "${id}" failed to close (defect=${closure.defect}, diffs=${allDiffs.length})`;
      } else if (requireDisplacement && !intermediateDisplaced) {
        ok = false;
        code = 'VACUOUS_NOOP_LOOP';
        error = `Loop "${id}" never displaced state at any intermediate step (vacuous no-op)`;
      }

      return {
        ok,
        ...(code ? { code } : {}),
        ...(error ? { error } : {}),
        id,
        kind,
        defect: fsDiffs.length > 0 && (closure.defect === 0 || closure.defect === null) ? 1 : closure.defect,
        tolerance,
        intermediate_displaced: intermediateDisplaced,
        diffs: allDiffs,
        steps: seq.trace.map(({ observation: _o, fs: _f, ...rest }) => rest),
        duration_ms: Date.now() - started,
      };
    } catch (err) {
      return { ok: false, id, kind, code: err.code || 'HOLONOMY_ERROR', error: err.message, duration_ms: Date.now() - started };
    } finally {
      releaseSandbox(handle);
    }
  }

  // --- 2. Commuting Diamond: pathA == pathB from identical S0 ---
  if (kind === 'diamond') {
    const pathA = Array.isArray(spec.pathA) ? spec.pathA : [];
    const pathB = Array.isArray(spec.pathB) ? spec.pathB : [];
    if (!pathA.length || !pathB.length) {
      return { ok: false, id, kind, code: 'VACUOUS_HOLONOMY', error: 'Diamond requires non-empty pathA and pathB', duration_ms: Date.now() - started };
    }
    const handleA = await acquireSandbox();
    const handleB = await acquireSandbox();
    try {
      const s0A = await readObs(handleA.sbx, null);
      const seqA = await executeSequence(pathA, handleA.sbx, { observeEach: false });
      if (!seqA.ok) {
        return {
          ok: false,
          id,
          kind,
          code: seqA.failed_step.timed_out ? 'STEP_TIMEOUT' : 'STEP_FAILED',
          error: `pathA failed: ${seqA.failed_step.error}`,
          pathA_steps: seqA.trace,
          duration_ms: Date.now() - started,
        };
      }
      const obsA = await readObs(handleA.sbx, seqA.lastRun);
      const fsA = checkFs ? captureFsSnapshot(handleA.sbx) : null;

      const seqB = await executeSequence(pathB, handleB.sbx, { observeEach: false });
      if (!seqB.ok) {
        return {
          ok: false,
          id,
          kind,
          code: seqB.failed_step.timed_out ? 'STEP_TIMEOUT' : 'STEP_FAILED',
          error: `pathB failed: ${seqB.failed_step.error}`,
          pathA_steps: seqA.trace,
          pathB_steps: seqB.trace,
          duration_ms: Date.now() - started,
        };
      }
      const obsB = await readObs(handleB.sbx, seqB.lastRun);
      const fsB = checkFs ? captureFsSnapshot(handleB.sbx) : null;

      const cmp = measureStateDefect(obsA, obsB, { tolerance });
      const fsDiffs = [];
      if (checkFs && fsA && fsB) {
        if (fsA.workspace_digest !== fsB.workspace_digest) {
          fsDiffs.push({
            path: '$.fs.workspace_digest',
            expected: fsA.workspace_digest,
            actual: fsB.workspace_digest,
            reason: 'diamond_fs_divergence',
          });
        }
        if (fsA.seed_digest !== fsB.seed_digest) {
          fsDiffs.push({
            path: '$.fs.seed_digest',
            expected: fsA.seed_digest,
            actual: fsB.seed_digest,
            reason: 'diamond_seed_divergence',
          });
        }
      }

      const requireDisplacement = spec.require_intermediate_delta !== false;
      const displacedFromS0 = !measureStateDefect(s0A, obsA, { tolerance }).ok || !measureStateDefect(s0A, obsB, { tolerance }).ok;
      const allDiffs = [...cmp.diffs, ...fsDiffs];
      let ok = cmp.ok && fsDiffs.length === 0;
      let code = null;
      let error = null;

      if (!ok) {
        code = cmp.non_finite ? 'NON_FINITE_OBSERVABLE' : 'HOLONOMY_PATH_DIVERGENCE';
        error = cmp.non_finite
          ? `Diamond "${id}" produced a non-finite observable`
          : `Diamond "${id}" paths diverged (defect=${cmp.defect}, diffs=${allDiffs.length})`;
      } else if (requireDisplacement && !displacedFromS0) {
        ok = false;
        code = 'VACUOUS_NOOP_DIAMOND';
        error = `Diamond "${id}" neither path displaced state from initial S0`;
      }

      return {
        ok,
        ...(code ? { code } : {}),
        ...(error ? { error } : {}),
        id,
        kind,
        defect: fsDiffs.length > 0 && (cmp.defect === 0 || cmp.defect === null) ? 1 : cmp.defect,
        tolerance,
        displaced: displacedFromS0,
        diffs: allDiffs,
        pathA_steps: seqA.trace,
        pathB_steps: seqB.trace,
        duration_ms: Date.now() - started,
      };
    } catch (err) {
      return { ok: false, id, kind, code: err.code || 'HOLONOMY_ERROR', error: err.message, duration_ms: Date.now() - started };
    } finally {
      releaseSandbox(handleA);
      releaseSandbox(handleB);
    }
  }

  // --- 3. Idempotence: f(f(S0)) == f(S0) ---
  if (kind === 'idempotent') {
    const steps = Array.isArray(spec.steps) ? spec.steps : [];
    if (!steps.length) {
      return { ok: false, id, kind, code: 'VACUOUS_HOLONOMY', error: 'Idempotence check requires at least 1 step', duration_ms: Date.now() - started };
    }
    const handle = await acquireSandbox();
    try {
      const seq1 = await executeSequence(steps, handle.sbx, { observeEach: false });
      if (!seq1.ok) {
        return {
          ok: false,
          id,
          kind,
          code: seq1.failed_step.timed_out ? 'STEP_TIMEOUT' : 'STEP_FAILED',
          error: `First pass failed: ${seq1.failed_step.error}`,
          steps: seq1.trace,
          duration_ms: Date.now() - started,
        };
      }
      const obs1 = await readObs(handle.sbx, seq1.lastRun);
      const fs1 = checkFs ? captureFsSnapshot(handle.sbx) : null;

      const seq2 = await executeSequence(steps, handle.sbx, { observeEach: false });
      if (!seq2.ok) {
        return {
          ok: false,
          id,
          kind,
          code: seq2.failed_step.timed_out ? 'STEP_TIMEOUT' : 'STEP_FAILED',
          error: `Second pass failed: ${seq2.failed_step.error}`,
          steps: [...seq1.trace, ...seq2.trace],
          duration_ms: Date.now() - started,
        };
      }
      const obs2 = await readObs(handle.sbx, seq2.lastRun);
      const fs2 = checkFs ? captureFsSnapshot(handle.sbx) : null;

      const cmp = measureStateDefect(obs1, obs2, { tolerance });
      const fsDiffs = [];
      if (checkFs && fs1 && fs2 && fs1.workspace_digest !== fs2.workspace_digest) {
        fsDiffs.push({
          path: '$.fs.workspace_digest',
          expected: fs1.workspace_digest,
          actual: fs2.workspace_digest,
          reason: 'idempotence_fs_drift',
        });
      }

      const allDiffs = [...cmp.diffs, ...fsDiffs];
      const ok = cmp.ok && fsDiffs.length === 0;
      return {
        ok,
        ...(!ok
          ? {
              code: cmp.non_finite ? 'NON_FINITE_OBSERVABLE' : 'HOLONOMY_NOT_IDEMPOTENT',
              error: `Idempotence "${id}" drifted on second application (defect=${cmp.defect}, diffs=${allDiffs.length})`,
            }
          : {}),
        id,
        kind,
        defect: fsDiffs.length > 0 && (cmp.defect === 0 || cmp.defect === null) ? 1 : cmp.defect,
        tolerance,
        diffs: allDiffs,
        steps: [...seq1.trace, ...seq2.trace],
        duration_ms: Date.now() - started,
      };
    } catch (err) {
      return { ok: false, id, kind, code: err.code || 'HOLONOMY_ERROR', error: err.message, duration_ms: Date.now() - started };
    } finally {
      releaseSandbox(handle);
    }
  }

  // --- 4. Conservation across transitions ---
  if (kind === 'conserve') {
    const steps = Array.isArray(spec.steps) ? spec.steps : [];
    const selector = spec.observable;
    if (!selector || !steps.length) {
      return { ok: false, id, kind, code: 'VACUOUS_HOLONOMY', error: 'Conservation check requires observable and >= 1 step', duration_ms: Date.now() - started };
    }
    const handle = await acquireSandbox();
    try {
      const s0 = await readObs(handle.sbx, null);
      const q0 = extractObservable(s0, selector);
      if (!q0.found) {
        return { ok: false, id, kind, code: 'OBSERVABLE_MISSING', error: `Conserved observable "${selector}" missing at baseline`, duration_ms: Date.now() - started };
      }
      if (typeof q0.value === 'number' && !Number.isFinite(q0.value)) {
        return { ok: false, id, kind, code: 'NON_FINITE_OBSERVABLE', error: `Conserved observable "${selector}" is non-finite at baseline`, duration_ms: Date.now() - started };
      }

      const seq = await executeSequence(steps, handle.sbx, { observeEach: true });
      if (!seq.ok) {
        return {
          ok: false,
          id,
          kind,
          code: seq.failed_step.timed_out ? 'STEP_TIMEOUT' : 'STEP_FAILED',
          error: seq.failed_step.error,
          steps: seq.trace.map(({ observation: _o, fs: _f, ...rest }) => rest),
          duration_ms: Date.now() - started,
        };
      }

      let worstDefect = 0;
      const violations = [];
      let stateTransitioned = false;

      for (const entry of seq.trace) {
        if (!measureStateDefect(s0, entry.observation, { tolerance }).ok) {
          stateTransitioned = true;
        }
        const qi = extractObservable(entry.observation, selector);
        if (!qi.found) {
          violations.push({ step: entry.step, index: entry.index, reason: 'observable_missing' });
          worstDefect = Math.max(worstDefect, 1);
          continue;
        }
        const cmp = measureStateDefect(q0.value, qi.value, { tolerance, path: `$.${selector}` });
        if (cmp.non_finite) {
          violations.push({ step: entry.step, index: entry.index, reason: 'non_finite', diffs: cmp.diffs });
          worstDefect = null;
        } else {
          if (worstDefect !== null && cmp.defect > worstDefect) worstDefect = cmp.defect;
          if (!cmp.ok) {
            violations.push({ step: entry.step, index: entry.index, defect: cmp.defect, diffs: cmp.diffs });
          }
        }
      }

      const requireTransition = Boolean(spec.require_state_transition);
      let ok = violations.length === 0;
      let code = null;
      let error = null;
      if (!ok) {
        code = worstDefect === null ? 'NON_FINITE_OBSERVABLE' : 'HOLONOMY_CONSERVATION_VIOLATION';
        error = `Conservation of "${selector}" violated in "${id}" at ${violations.length} step(s)`;
      } else if (requireTransition && !stateTransitioned) {
        ok = false;
        code = 'VACUOUS_NOOP_CONSERVATION';
        error = `Conservation "${id}" had no state transition across any step`;
      }

      return {
        ok,
        ...(code ? { code } : {}),
        ...(error ? { error } : {}),
        id,
        kind,
        observable: selector,
        defect: worstDefect,
        tolerance,
        state_transitioned: stateTransitioned,
        violations,
        steps: seq.trace.map(({ observation: _o, fs: _f, ...rest }) => rest),
        duration_ms: Date.now() - started,
      };
    } catch (err) {
      return { ok: false, id, kind, code: err.code || 'HOLONOMY_ERROR', error: err.message, duration_ms: Date.now() - started };
    } finally {
      releaseSandbox(handle);
    }
  }

  return { ok: false, id, kind, code: 'INVALID_HOLONOMY_KIND', error: `Unknown holonomy kind "${kind}"`, duration_ms: Date.now() - started };
}

// ---------------------------------------------------------------------------
// Holonomy Suite Orchestrator
// ---------------------------------------------------------------------------

export async function runHolonomySuite(specs, context = {}) {
  const started = Date.now();
  const list = Array.isArray(specs) ? specs : [];
  if (!list.length) {
    return {
      ok: false,
      code: 'VACUOUS_HOLONOMY_SUITE',
      error: 'Holonomy suite requires at least one loop/diamond/idempotent/conserve specification',
      loops_checked: 0,
      passed: 0,
      failed: 0,
      holonomy_digest: null,
      results: [],
      meter: { elapsed_ms: Date.now() - started, loops: 0, steps_executed: 0 },
    };
  }

  const results = [];
  let stepsExecuted = 0;
  for (const spec of list) {
    const res = await verifyHolonomyLoop(spec, context);
    results.push(res);
    stepsExecuted +=
      (Array.isArray(res.steps) ? res.steps.length : 0) +
      (Array.isArray(res.pathA_steps) ? res.pathA_steps.length : 0) +
      (Array.isArray(res.pathB_steps) ? res.pathB_steps.length : 0);
  }

  const passed = results.filter((r) => r.ok).length;
  const failed = results.length - passed;
  const canonicalSummary = results.map((r) => ({
    id: r.id,
    kind: r.kind,
    ok: r.ok,
    code: r.code ?? null,
    defect: r.defect ?? null,
    tolerance: r.tolerance ?? 0,
  }));
  const holonomyDigest = createHash('sha256').update(canonicalizeJson(canonicalSummary), 'utf8').digest('hex');

  return {
    ok: failed === 0,
    ...(failed > 0 ? { code: results.find((r) => !r.ok)?.code || 'HOLONOMY_FAILED' } : {}),
    loops_checked: results.length,
    passed,
    failed,
    holonomy_digest: holonomyDigest,
    results,
    meter: {
      elapsed_ms: Date.now() - started,
      loops: results.length,
      steps_executed: stepsExecuted,
    },
  };
}
