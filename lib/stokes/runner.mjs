// `--no-warnings` Synchronous Child Runner for Stokes Physical Verification (`lib/stokes/runner.mjs`).
// Bridges synchronous Foundry CLI / proof / receipt engines to async Stokes verification,
// sensors, holonomy, and diff hunk ablation with zero Node experimental warnings on stdout/stderr,
// scrubbed HMAC env custody, and process-tree teardown on deadline.
// Roadmap-independent; zero external dependencies; zero dynamic import().
import { spawnSync } from 'node:child_process';
import { readFileSync, writeSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { registerSignalCleanup } from '../host-adapter.mjs';
import {
  DEFAULT_STOKES_TIMEOUT_MS,
  evaluateSensor,
  evaluateSensors,
  extractRepoConcolicProbes,
  runDiffHunkAblation,
  runHolonomySuite,
  stripStokesEnv,
  verifyStokesContract,
} from './index.mjs';
import { disposeActiveAblationPools, execInAblationSandbox } from './jacobian.mjs';
import { disposeActiveCowSandboxes } from './sandbox.mjs';

export const STOKES_RUNNER_PATH = fileURLToPath(import.meta.url);
const MAX_RUNNER_BUFFER = 16 * 1024 * 1024;

function buildCleanRunnerEnv(baseEnv = process.env) {
  const cleaned = stripStokesEnv(baseEnv);
  delete cleaned.NODE_TEST_CONTEXT;
  return cleaned;
}

/**
 * Synchronously executes a Stokes action in a `--no-warnings` child Node process.
 * Reads no interactive stdin; fails closed on malformed output, timeout, or non-zero exit.
 */
export function runStokesSync(request, { timeoutMs = DEFAULT_STOKES_TIMEOUT_MS, env = process.env } = {}) {
  const budget = Math.max(1_000, Math.trunc(Number(timeoutMs) || DEFAULT_STOKES_TIMEOUT_MS));
  const runnerBudget = Math.max(budget, Math.trunc(Number(request?.runnerTimeoutMs) || budget));
  const payload = request && typeof request === 'object' ? { ...request, timeoutMs: request.timeoutMs ?? budget } : request;

  const res = spawnSync(process.execPath, ['--no-warnings', STOKES_RUNNER_PATH], {
    env: buildCleanRunnerEnv(env),
    input: JSON.stringify(payload ?? {}),
    encoding: 'utf8',
    timeout: runnerBudget + 10_000,
    windowsHide: true,
    maxBuffer: MAX_RUNNER_BUFFER,
  });

  if (res.error?.code === 'ETIMEDOUT') {
    return {
      ok: false,
      code: 'STOKES_RUNNER_TIMEOUT',
      timed_out: true,
      error: `Stokes sync runner timed out after ${budget} ms`,
      stderr: String(res.stderr || '').slice(-2000),
    };
  }

  const rawOut = String(res.stdout || '').trim();
  if (!rawOut) {
    return {
      ok: false,
      code: 'STOKES_RUNNER_EMPTY_OUTPUT',
      exit_code: res.status ?? 1,
      error: res.error?.message || String(res.stderr || '').trim() || `Stokes sync runner exited with ${res.status}`,
      stderr: String(res.stderr || '').slice(-2000),
    };
  }

  try {
    const parsed = JSON.parse(rawOut);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {
        ok: false,
        code: 'STOKES_RUNNER_BAD_JSON',
        exit_code: res.status ?? 1,
        error: 'Stokes sync runner returned non-object JSON payload',
      };
    }
    if (res.status !== 0 && parsed.ok === true) {
      return {
        ok: false,
        code: 'STOKES_RUNNER_EXIT_MISMATCH',
        exit_code: res.status,
        error: `Stokes sync runner exited ${res.status} despite ok:true payload`,
      };
    }
    return parsed;
  } catch (err) {
    return {
      ok: false,
      code: 'STOKES_RUNNER_BAD_JSON',
      exit_code: res.status ?? 1,
      error: `Stokes sync runner produced invalid JSON: ${err.message}`,
      stdout: rawOut.slice(-1000),
      stderr: String(res.stderr || '').slice(-1000),
    };
  }
}

async function dispatchRunnerRequest(req) {
  if (!req || typeof req !== 'object' || Array.isArray(req)) {
    return { ok: false, code: 'INVALID_RUNNER_REQUEST', error: 'Runner stdin request must be a JSON object' };
  }
  const action = String(req.action || 'verify').toLowerCase();

  if (action === 'verify') {
    return verifyStokesContract(req.contract ?? req.manifest ?? req.sigma, {
      ...(req.options || {}),
      ...(req.repoRoot ? { repoRoot: req.repoRoot } : {}),
      ...(req.key !== undefined ? { key: req.key } : {}),
      ...(req.timeoutMs !== undefined && req.options?.timeoutMs === undefined ? { timeoutMs: req.timeoutMs } : {}),
    });
  }

  if (action === 'sensor') {
    return evaluateSensor(req.sensor, req.context || {});
  }

  if (action === 'sensors') {
    return evaluateSensors(req.sensors, req.context || {});
  }

  if (action === 'concolic') {
    return extractRepoConcolicProbes(req.repoRoot, req.sources || [], req.domain || {}, req.options || {});
  }

  if (action === 'holonomy') {
    return runHolonomySuite(req.specs || [], req.context || {});
  }

  if (action === 'ablate') {
    if (!req.repoRoot) {
      return { ok: false, code: 'REPO_ROOT_REQUIRED', error: 'ablate action requires repoRoot' };
    }
    if (req.contract || req.manifest || req.sigma) {
      return verifyStokesContract(req.contract ?? req.manifest ?? req.sigma, {
        ...(req.options || {}),
        repoRoot: req.repoRoot,
        ablate: true,
        ...(req.key !== undefined ? { key: req.key } : {}),
        ...(req.timeoutMs !== undefined && req.options?.timeoutMs === undefined ? { timeoutMs: req.timeoutMs } : {}),
      });
    }
    const ablateOpts = { ...(req.options || {}) };
    if (req.timeoutMs !== undefined && ablateOpts.timeoutMs === undefined) {
      ablateOpts.timeoutMs = req.timeoutMs;
    }
    const rawCmd = ablateOpts.cmd ?? req.cmd;
    if (typeof ablateOpts.evaluate !== 'function' && rawCmd) {
      ablateOpts.evaluate = async ({ wtDir, junctionRealpaths, timeoutMs: stepTimeout, exec }) => {
        const execOpts = {
          timeoutMs: stepTimeout,
          linkCaches: ablateOpts.linkCaches !== false,
          ...(ablateOpts.allowNet !== undefined ? { allowNet: Boolean(ablateOpts.allowNet) } : {}),
          ...(ablateOpts.allowLoopback !== undefined ? { allowLoopback: Boolean(ablateOpts.allowLoopback) } : {}),
        };
        const run = await (typeof exec === 'function'
          ? exec(rawCmd, execOpts)
          : execInAblationSandbox(wtDir, junctionRealpaths, rawCmd, execOpts));
        return {
          ok: Boolean(run.ok),
          timed_out: Boolean(run.timed_out),
          error: run.error || run.stderr || null,
        };
      };
    }
    return runDiffHunkAblation(req.repoRoot, ablateOpts);
  }

  return {
    ok: false,
    code: 'UNKNOWN_RUNNER_ACTION',
    error: `Unknown Stokes runner action "${action}"`,
    fix_hint: 'Use one of: verify, sensor, sensors, concolic, holonomy, ablate.',
  };
}

function isDirectMainEntry() {
  if (!process.argv[1]) return false;
  try {
    return resolve(process.argv[1]) === resolve(STOKES_RUNNER_PATH);
  } catch {
    return false;
  }
}

if (isDirectMainEntry()) {
  let rawInput = '';
  try {
    rawInput = readFileSync(0, 'utf8');
  } catch (err) {
    writeSync(1, JSON.stringify({ ok: false, code: 'STDIN_READ_ERROR', error: err?.message || String(err) }));
    process.exit(1);
  }

  if (!rawInput.trim()) {
    writeSync(1, JSON.stringify({ ok: false, code: 'EMPTY_RUNNER_INPUT', error: 'Stokes runner requires a JSON request on stdin' }));
    process.exit(1);
  }

  let parsedReq;
  try {
    parsedReq = JSON.parse(rawInput);
  } catch (err) {
    writeSync(1, JSON.stringify({ ok: false, code: 'INVALID_RUNNER_JSON', error: `Invalid stdin JSON: ${err.message}` }));
    process.exit(1);
  }

  const rawDeadline = parsedReq?.runnerTimeoutMs ?? parsedReq?.timeoutMs;
  const deadlineMs =
    Number.isFinite(Number(rawDeadline)) && Number(rawDeadline) >= 1_000
      ? Math.trunc(Number(rawDeadline))
      : DEFAULT_STOKES_TIMEOUT_MS;
  const disposeRunnerResources = () => {
    disposeActiveCowSandboxes();
    disposeActiveAblationPools();
  };
  const cleanupHandle = registerSignalCleanup(disposeRunnerResources);
  let responded = false;
  const respond = (payload, code) => {
    if (responded) return;
    responded = true;
    clearTimeout(deadlineTimer);
    cleanupHandle.unregister();
    disposeRunnerResources();
    writeSync(1, JSON.stringify(payload));
    process.exit(code);
  };
  const deadlineTimer = setTimeout(() => {
    respond(
      {
        ok: false,
        code: 'STOKES_RUNNER_TIMEOUT',
        timed_out: true,
        error: `Stokes runner exceeded deadline of ${deadlineMs} ms`,
      },
      124
    );
  }, deadlineMs + 2_000);
  deadlineTimer.unref();

  Promise.resolve()
    .then(() => dispatchRunnerRequest(parsedReq))
    .then(
      (result) => respond(result, result?.ok ? 0 : 1),
      (err) =>
        respond(
          {
            ok: false,
            code: err?.code || 'STOKES_RUNNER_ERROR',
            error: err?.message || String(err),
          },
          1
        )
    );
}
