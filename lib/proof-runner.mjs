// Runs verification commands in several directories at once, for task close and verify --commit.
// Reads { jobs: [{ name, cwd, commands, timeoutMs }], limit } on stdin and prints { <name>: passed }:
// true when every command passed, false at the first failure, null at the first timeout. Each command
// runs through verify-runner.mjs, which kills its process tree at the deadline. Loads only Node
// built-ins, so no process here pays for the ledger module graph.
import { spawn, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const VERIFY_RUNNER = fileURLToPath(new URL('./verify-runner.mjs', import.meta.url));
const input = JSON.parse(readFileSync(0, 'utf8'));
// An inherited NODE_TEST_CONTEXT makes `node --test` exit 0 on failing tests.
const { NODE_TEST_CONTEXT: _nested, ...env } = process.env;
const windows = process.platform === 'win32';
const activeChildren = new Set();

const killRunnerTree = (child) => {
  if (!child?.pid) return;
  if (windows) {
    spawnSync('taskkill', ['/T', '/F', '/PID', String(child.pid)], { windowsHide: true, stdio: 'ignore', timeout: 5000 });
  } else {
    child.kill('SIGTERM');
    setTimeout(() => child.kill('SIGKILL'), 2000).unref();
  }
};

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(signal, () => {
    for (const child of activeChildren) killRunnerTree(child);
    process.exit(1);
  });
}

// One command: 'pass', 'fail' or 'timeout'. A runner that dies or prints no result is a failure,
// never a pass; one that outlives its own deadline is killed as a timeout.
const runCommand = (command, cwd, timeoutMs) =>
  new Promise((done) => {
    let out = '';
    let hung = false;
    const child = spawn(process.execPath, [VERIFY_RUNNER], { env, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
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
    child.stdin.end(JSON.stringify({ command, cwd, timeoutMs }));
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
