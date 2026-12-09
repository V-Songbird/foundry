// Runs verification commands in several directories at once, for task close and verify --commit.
// Parent mode reads { jobs: [{ name, cwd, commands, timeoutMs }], limit } on stdin and prints
// { <name>: passed }. Child mode (--one) reads one job and prints true or false.
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runBoundedVerifyCommand } from './ledger.mjs';

const input = JSON.parse(readFileSync(0, 'utf8'));

if (process.argv[2] === '--one') {
  process.stdout.write(JSON.stringify(input.commands.every((cmd) => runBoundedVerifyCommand(cmd, input.cwd, input.timeoutMs).ok)));
} else {
  const self = fileURLToPath(import.meta.url);
  const results = {};
  const queue = [...input.jobs];
  const worker = async () => {
    for (let job = queue.shift(); job; job = queue.shift()) {
      results[job.name] = await new Promise((done) => {
        let out = '';
        const child = spawn(process.execPath, [self, '--one'], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
        child.stdout.on('data', (chunk) => (out += chunk));
        child.on('error', () => done(false));
        child.on('close', () => done(out === 'true'));
        child.stdin.end(JSON.stringify(job));
      });
    }
  };
  await Promise.all(Array.from({ length: input.limit }, worker));
  process.stdout.write(JSON.stringify(results));
}
