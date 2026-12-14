// Runs verification commands in several directories at once, for task close and verify --commit.
// Reads { jobs: [{ name, cwd, commands, timeoutMs }], limit } on stdin and prints { <name>: passed }:
// true when every command passed, false at the first failure, null at the first timeout. Each command
// runs through verify-runner.mjs, which kills its process tree at the deadline. Loads only Node
// built-ins, so no process here pays for the ledger module graph.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const VERIFY_RUNNER = fileURLToPath(new URL('./verify-runner.mjs', import.meta.url));
const input = JSON.parse(readFileSync(0, 'utf8'));
const windows = process.platform === 'win32';
const activeChildren = new Set();

const buildVerifyEnv = (cwd) => {
  // An inherited NODE_TEST_CONTEXT makes `node --test` exit 0 on failing tests;
  // STOKES_SIGMA_HMAC_KEY must never leak into verification child processes.
  const { NODE_TEST_CONTEXT: _nested, ...env } = process.env;
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === 'STOKES_SIGMA_HMAC_KEY') delete env[key];
  }
  if (!cwd) return env;
  const absCwd = resolve(cwd);
  const binDirs = [];
  let detectedVenv = null;
  for (const venvName of ['.venv', 'venv', '.pixi/envs/default']) {
    const cand = join(absCwd, venvName, windows ? 'Scripts' : 'bin');
    if (existsSync(cand)) {
      binDirs.push(cand);
      if (!detectedVenv && (venvName === '.venv' || venvName === 'venv')) {
        detectedVenv = join(absCwd, venvName);
      }
    }
  }
  const nmBin = join(absCwd, 'node_modules', '.bin');
  if (existsSync(nmBin)) binDirs.push(nmBin);
  if (binDirs.length > 0) {
    const pathKeys = Object.keys(env).filter((k) => k.toLowerCase() === 'path');
    const pathKey = pathKeys[0] || 'PATH';
    const sep = windows ? ';' : ':';
    const existingRaw = pathKeys.map((k) => env[k]).filter(Boolean).join(sep);
    for (const k of pathKeys.slice(1)) delete env[k];
    const seen = new Set(binDirs.map((d) => (windows ? d.toLowerCase() : d)));
    const tail = existingRaw
      .split(sep)
      .filter((p) => p && !seen.has(windows ? p.toLowerCase() : p));
    env[pathKey] = [...binDirs, ...tail].join(sep);
  }
  if (detectedVenv) env.VIRTUAL_ENV = detectedVenv;
  return env;
};

const signalPosixTree = (child, sig) => {
  try {
    process.kill(-child.pid, sig);
  } catch {
    try {
      child.kill(sig);
    } catch {
      /* already exited */
    }
  }
};

const killRunnerTree = (child, { immediate = false } = {}) => {
  if (!child?.pid) return;
  if (windows) {
    spawnSync('taskkill', ['/T', '/F', '/PID', String(child.pid)], { windowsHide: true, stdio: 'ignore', timeout: 5000 });
    return;
  }
  // Signal the verify-runner process group with SIGTERM so verify-runner catches it and SIGKILLs
  // its detached command process group; escalate to SIGKILL on the runner group if it outlives 2s.
  signalPosixTree(child, 'SIGTERM');
  if (!immediate) {
    setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) signalPosixTree(child, 'SIGKILL');
    }, 2000).unref();
  }
};

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(signal, () => {
    for (const child of activeChildren) killRunnerTree(child, { immediate: true });
    process.exit(1);
  });
}

// One command: 'pass', 'fail' or 'timeout'. A runner that dies or prints no result is a failure,
// never a pass; one that outlives its own deadline is killed as a timeout.
const runCommand = (command, cwd, timeoutMs) =>
  new Promise((done) => {
    let out = '';
    let hung = false;
    const jobEnv = buildVerifyEnv(cwd);
    const child = spawn(process.execPath, [VERIFY_RUNNER], {
      env: jobEnv,
      detached: !windows,
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
    });
    activeChildren.add(child);
    // Kill the full runner tree if verify-runner itself fails to return past its deadline.
    const guard = setTimeout(() => {
      hung = true;
      killRunnerTree(child);
    }, timeoutMs + 10_000);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => (out += chunk));
    child.on('error', () => {
      activeChildren.delete(child);
      clearTimeout(guard);
      done('fail');
    });
    child.on('close', () => {
      activeChildren.delete(child);
      clearTimeout(guard);
      if (hung) return done('timeout');
      try {
        const run = JSON.parse(out);
        if (run.timed_out) return done('timeout');
        done(run.status === 0 && !run.error ? 'pass' : 'fail');
      } catch {
        done('fail');
      }
    });
    child.stdin.end(JSON.stringify({ command, cwd, timeoutMs, augmentEnv: false }));
  });

const runJob = async ({ commands, cwd, timeoutMs }) => {
  for (const command of commands) {
    const outcome = await runCommand(command, cwd, timeoutMs);
    if (outcome !== 'pass') return outcome === 'timeout' ? null : false;
  }
  return true;
};

const results = {};
const queue = [...input.jobs];
const worker = async () => {
  for (let job = queue.shift(); job; job = queue.shift()) results[job.name] = await runJob(job);
};
await Promise.all(Array.from({ length: Math.max(1, input.limit) }, worker));
process.stdout.write(JSON.stringify(results));
