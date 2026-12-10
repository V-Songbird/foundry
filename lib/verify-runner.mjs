// Runs one verify command for runBoundedVerifyCommand on Windows. At the deadline it kills the whole
// process tree while the shell is still alive for `taskkill /T` to walk; spawnSync's own timeout kills
// only the shell and leaves its children running. Reads { command, cwd, timeoutMs } on stdin and prints
// { status, timed_out, error, stdout, stderr }.
import { spawn, spawnSync } from 'node:child_process';
import { readFileSync, writeSync } from 'node:fs';

const OUTPUT_CAP = 1024 * 1024;
const { command, cwd, timeoutMs } = JSON.parse(readFileSync(0, 'utf8'));
const out = { stdout: '', stderr: '' };
let timedOut = false;

const finish = (status, error = null) => {
  writeSync(1, JSON.stringify({ status, timed_out: timedOut, error, ...out }));
  process.exit(0);
};

const child = spawn(command, { cwd, shell: true, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
for (const name of ['stdout', 'stderr']) {
  child[name].setEncoding('utf8');
  child[name].on('data', (chunk) => (out[name] = (out[name] + chunk).slice(-OUTPUT_CAP)));
}
const timer = setTimeout(() => {
  timedOut = true;
  spawnSync('taskkill', ['/T', '/F', '/PID', String(child.pid)], { windowsHide: true, stdio: 'ignore', timeout: 5000 });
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
