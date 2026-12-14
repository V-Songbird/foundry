// Runs one verify command: for runBoundedVerifyCommand on all platforms, and for every proof job
// that proof-runner.mjs runs. At the deadline it kills the whole process tree: on Windows while the
// shell is still alive for `taskkill /T` to walk (spawnSync's own timeout kills only the shell and
// leaves its children running), elsewhere by killing the command's detached process group. Reads
// { command, cwd, timeoutMs, augmentEnv } on stdin and prints { status, timed_out, error, stdout,
// stderr }. Loads only Node built-ins.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeSync } from 'node:fs';
import { join, resolve } from 'node:path';

const OUTPUT_CAP = 1024 * 1024;
const { command, cwd, timeoutMs, augmentEnv = true } = JSON.parse(readFileSync(0, 'utf8'));
const out = { stdout: '', stderr: '' };
const windows = process.platform === 'win32';
let timedOut = false;
let finished = false;

const buildVerifyEnv = (targetCwd) => {
  // An inherited NODE_TEST_CONTEXT makes `node --test` exit 0 on failing tests;
  // STOKES_SIGMA_HMAC_KEY must never leak into verification child processes.
  const { NODE_TEST_CONTEXT: _nested, ...env } = process.env;
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === 'STOKES_SIGMA_HMAC_KEY') delete env[key];
  }
  if (!augmentEnv || !targetCwd) return env;
  const absCwd = resolve(targetCwd);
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

const env = buildVerifyEnv(cwd);
const child = spawn(command, { cwd, env, shell: true, windowsHide: true, detached: !windows, stdio: ['ignore', 'pipe', 'pipe'] });
for (const name of ['stdout', 'stderr']) {
  child[name].setEncoding('utf8');
  child[name].on('data', (chunk) => (out[name] = (out[name] + chunk).slice(-OUTPUT_CAP)));
}

const killTree = () => {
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

const finish = (status, error = null) => {
  if (finished) return;
  finished = true;
  // On POSIX, reap any background grandchild still lingering in the detached process group.
  if (!windows && child?.pid) {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      /* process group already empty */
    }
  }
  writeSync(1, JSON.stringify({ status, timed_out: timedOut, error, ...out }));
  process.exit(0);
};

// The command has its own process group, so a signal that ends this runner (Ctrl-C, a killed close)
// no longer reaches it: pass it on.
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(signal, () => {
    killTree();
    process.exit(1);
  });
}
const timer = setTimeout(() => {
  timedOut = true;
  killTree();
  // A process that left the tree may still hold the pipes: do not wait for it.
  setTimeout(() => finish(null), 2000).unref();
}, timeoutMs);
child.on('error', (err) => {
  clearTimeout(timer);
  finish(null, err.message);
});
child.on('close', (code) => {
  clearTimeout(timer);
  finish(timedOut ? null : code);
});
