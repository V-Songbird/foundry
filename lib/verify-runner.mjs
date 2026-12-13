// Runs one verify command: for runBoundedVerifyCommand on Windows, and for every proof job that
// proof-runner.mjs runs. At the deadline it kills the whole process tree: on Windows while the shell is
// still alive for `taskkill /T` to walk (spawnSync's own timeout kills only the shell and leaves its
// children running), elsewhere by killing the command's process group. Reads { command, cwd, timeoutMs }
// on stdin and prints { status, timed_out, error, stdout, stderr }. Loads only Node built-ins.
import { spawn, spawnSync } from 'node:child_process';
import { readFileSync, writeSync } from 'node:fs';

const OUTPUT_CAP = 1024 * 1024;
const { command, cwd, timeoutMs } = JSON.parse(readFileSync(0, 'utf8'));
const out = { stdout: '', stderr: '' };
const windows = process.platform === 'win32';
let timedOut = false;

const finish = (status, error = null) => {
  writeSync(1, JSON.stringify({ status, timed_out: timedOut, error, ...out }));
  process.exit(0);
};

// An inherited NODE_TEST_CONTEXT makes `node --test` exit 0 on failing tests.
const { NODE_TEST_CONTEXT: _nested, ...env } = process.env;
const child = spawn(command, { cwd, env, shell: true, windowsHide: true, detached: !windows, stdio: ['ignore', 'pipe', 'pipe'] });
for (const name of ['stdout', 'stderr']) {
  child[name].setEncoding('utf8');
  child[name].on('data', (chunk) => (out[name] = (out[name] + chunk).slice(-OUTPUT_CAP)));
}
const killGroup = () => {
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    child.kill('SIGKILL');
  }
};
// The command has its own process group, so a signal that ends this runner (Ctrl-C, a killed close)
// no longer reaches it: pass it on.
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(signal, () => {
    if (windows) {
      spawnSync('taskkill', ['/T', '/F', '/PID', String(child.pid)], { windowsHide: true, stdio: 'ignore', timeout: 5000 });
    } else {
      killGroup();
    }
    process.exit(1);
  });
}
const timer = setTimeout(() => {
  timedOut = true;
  if (windows) {
    spawnSync('taskkill', ['/T', '/F', '/PID', String(child.pid)], { windowsHide: true, stdio: 'ignore', timeout: 5000 });
  } else {
    killGroup();
  }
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
