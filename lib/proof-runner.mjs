// Runs verification commands in several directories at once, for task close and verify --commit.
// Reads { jobs: [{ name, cwd, commands, timeoutMs }], limit } on stdin and prints { <name>: passed }:
// true when every command passed, false at the first failure, null at the first timeout. Spawns each
// shell command directly inside its own process group / Windows tree and kills it at the deadline.
// Loads only Node built-ins, so no process here pays for the ledger module graph.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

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

const killCommandTree = (child) => {
  if (!child?.pid) return;
  if (windows) {
    spawnSync('taskkill', ['/T', '/F', '/PID', String(child.pid)], { windowsHide: true, stdio: 'ignore', timeout: 5000 });
    return;
  }
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {
      /* already exited */
    }
  }
};

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(signal, () => {
    for (const child of activeChildren) killCommandTree(child);
    process.exit(1);
  });
}

// One command: 'pass', 'fail' or 'timeout'. A spawned command that fails to start or exits non-zero
// is a failure, never a pass; one that outlives its deadline has its tree killed as a timeout.
const runCommand = (command, cwd, timeoutMs) =>
  new Promise((done) => {
    let timedOut = false;
    let finished = false;
    let killFallback = null;
    const jobEnv = buildVerifyEnv(cwd);
    let child;
    try {
      child = spawn(command, {
        cwd,
        env: jobEnv,
        shell: true,
        windowsHide: true,
        detached: !windows,
        stdio: 'ignore',
      });
    } catch {
      return done('fail');
    }
    activeChildren.add(child);
    const settle = (outcome) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      clearTimeout(killFallback);
      activeChildren.delete(child);
      // On POSIX, reap any background grandchild still lingering in the detached process group.
      if (!windows && child?.pid) {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          /* process group already empty */
        }
      }
      done(outcome);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killCommandTree(child);
      // A lingering descendant holding handles must not stall the runner indefinitely.
      killFallback = setTimeout(() => settle('timeout'), 2000).unref();
    }, timeoutMs);
    child.on('error', () => settle('fail'));
    child.on('close', (code) => settle(timedOut ? 'timeout' : code === 0 ? 'pass' : 'fail'));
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
