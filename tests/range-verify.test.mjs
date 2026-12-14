import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { executeCli } from '../cli/foundry.mjs';

function withRangeRepo(fn) {
  const repo = mkdtempSync(join(tmpdir(), 'foundry-range-'));
  const dataDir = mkdtempSync(join(tmpdir(), 'foundry-range-data-'));
  const prevEnv = process.env.FOUNDRY_PLUGIN_DATA;
  process.env.FOUNDRY_PLUGIN_DATA = dataDir;
  try {
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
    execFileSync('git', ['config', 'user.name', 'Foundry Test'], { cwd: repo });
    writeFileSync(join(repo, '.gitignore'), 'ROADMAP.jsonl\n.foundry/\n');
    writeFileSync(join(repo, 'mod.js'), 'export const a = 1;\nexport const b = 1;\n');
    writeFileSync(
      join(repo, 'check.mjs'),
      "import { existsSync } from 'node:fs';\nif (existsSync('./mod.test.mjs')) await import('./mod.test.mjs');\n"
    );
    execFileSync('git', ['add', '.'], { cwd: repo });
    execFileSync('git', ['commit', '-q', '-m', 'seed main'], { cwd: repo });
    return fn(repo);
  } finally {
    if (prevEnv === undefined) delete process.env.FOUNDRY_PLUGIN_DATA;
    else process.env.FOUNDRY_PLUGIN_DATA = prevEnv;
    for (const dir of [repo, dataDir]) {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 200 });
      } catch {
        /* best-effort temp cleanup on Windows */
      }
    }
  }
}

describe('tree-bound commit receipts (Foundry-Tree / Foundry-Diff) and squash-surviving verify --range', () => {
  it('catches post-close git commit --amend tampering WITHOUT ROADMAP.jsonl via Foundry-Tree and Foundry-Diff', () => {
    withRangeRepo((repo) => {
      executeCli(
        ['task', 'add', '--title', 'Bump a', '--touches', 'mod.js,mod.test.mjs', '--verify', 'node check.mjs'],
        repo
      );
      executeCli(['task', 'start', '001'], repo);
      writeFileSync(join(repo, 'mod.js'), 'export const a = 2;\nexport const b = 1;\n');
      writeFileSync(
        join(repo, 'mod.test.mjs'),
        "const m = await import('./mod.js');\nif (m.a !== 2) process.exit(1);\n"
      );
      const closed = executeCli(['task', 'close', '001', '--commit', 'feat: bump a'], repo);
      assert.equal(closed.exitCode, 0, JSON.stringify(closed.payload));

      // Remove local ROADMAP.jsonl completely (simulating CI or fresh clone)
      rmSync(join(repo, 'ROADMAP.jsonl'), { force: true });

      const cleanVerify = executeCli(['verify', '--commit', 'HEAD', '--verify', 'node check.mjs'], repo);
      assert.equal(cleanVerify.exitCode, 0, JSON.stringify(cleanVerify.payload));
      assert.equal(cleanVerify.payload.match, true);
      assert.equal(cleanVerify.payload.checked.tree, true);
      assert.equal(cleanVerify.payload.checked.diff, true);

      // Amend commit with extra code that still passes verify[] -> caught without ROADMAP.jsonl!
      writeFileSync(join(repo, 'mod.js'), 'export const a = 2;\nexport const b = 1;\nexport const backdoor = true;\n');
      execFileSync('git', ['add', 'mod.js'], { cwd: repo });
      execFileSync('git', ['commit', '-q', '--amend', '--no-edit'], { cwd: repo });

      const amendedVerify = executeCli(['verify', '--commit', 'HEAD', '--verify', 'node check.mjs'], repo);
      assert.equal(amendedVerify.exitCode, 1);
      assert.equal(amendedVerify.payload.match, false);
      assert.equal(amendedVerify.payload.checked.tree, false);
      assert.equal(amendedVerify.payload.checked.diff, false);
      assert.ok(amendedVerify.payload.mismatches.includes('tree'));
      assert.ok(amendedVerify.payload.mismatches.includes('diff'));
    });
  });

  it('verifies continuous multi-task branch ranges (including covered checkpoints), flags unreceipted gaps, and verifies squash-merged commits', () => {
    withRangeRepo((repo) => {
      const mainBase = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
      execFileSync('git', ['checkout', '-q', '-b', 'feature'], { cwd: repo });

      // Task 001 with an intermediate checkpoint commit + verified close commit
      executeCli(
        ['task', 'add', '--title', 'Task one', '--touches', 'mod.js,mod.test.mjs', '--verify', 'node check.mjs'],
        repo
      );
      executeCli(['task', 'start', '001'], repo);
      writeFileSync(join(repo, 'mod.js'), 'export const a = 10;\nexport const b = 1;\n');
      assert.equal(executeCli(['task', 'checkpoint', '--commit', 'wip: update a'], repo).exitCode, 0);
      writeFileSync(
        join(repo, 'mod.test.mjs'),
        "const m = await import('./mod.js');\nif (m.a !== 10) process.exit(1);\n"
      );
      assert.equal(executeCli(['task', 'close', '001', '--commit', 'feat: task one'], repo).exitCode, 0);

      // Task 002 chained directly on top of Task 001
      executeCli(
        ['task', 'add', '--title', 'Task two', '--touches', 'mod.js,mod.test.mjs', '--verify', 'node check.mjs'],
        repo
      );
      executeCli(['task', 'start', '002'], repo);
      writeFileSync(join(repo, 'mod.js'), 'export const a = 10;\nexport const b = 20;\n');
      writeFileSync(
        join(repo, 'mod.test.mjs'),
        "const m = await import('./mod.js');\nif (m.a !== 10 || m.b !== 20) process.exit(1);\n"
      );
      assert.equal(
        executeCli(['task', 'close', '002', '--changed-behaviour', 'added b assertion', '--commit', 'feat: task two'], repo).exitCode,
        0
      );

      // 1. Continuous 3-commit branch range passes and emits squash-surviving trailers
      const rangeOk = executeCli(['verify', '--range', 'main..feature', '--attest-squash'], repo);
      assert.equal(rangeOk.exitCode, 0, JSON.stringify(rangeOk.payload));
      assert.equal(rangeOk.payload.ok, true);
      assert.equal(rangeOk.payload.total_commits, 3);
      assert.equal(rangeOk.payload.receipted_commits, 2);
      assert.equal(rangeOk.payload.chain_continuous, true);
      assert.deepEqual(rangeOk.payload.uncovered_commits, []);
      assert.ok(Array.isArray(rangeOk.payload.squash_trailers));
      assert.ok(rangeOk.payload.squash_trailers.some((t) => t === 'Foundry-Squash-Tasks: 001, 002'));

      // 2. Slipping an unreceipted commit onto the tip breaks chain continuity
      writeFileSync(join(repo, 'extra.txt'), 'unverified\n');
      execFileSync('git', ['add', 'extra.txt'], { cwd: repo });
      execFileSync('git', ['commit', '-q', '-m', 'chore: unreceipted'], { cwd: repo });
      const rogueSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();

      const rangeGap = executeCli(['verify', '--range', 'main..feature'], repo);
      assert.equal(rangeGap.exitCode, 1);
      assert.equal(rangeGap.payload.ok, false);
      assert.equal(rangeGap.payload.code, 'INCOMPLETE_PROOF_CHAIN');
      assert.equal(rangeGap.payload.chain_continuous, false);
      assert.deepEqual(rangeGap.payload.uncovered_commits, [rogueSha]);

      // Drop the unreceipted tip commit and squash-merge feature onto main with the attested trailers
      execFileSync('git', ['reset', '-q', '--hard', 'HEAD~1'], { cwd: repo });
      execFileSync('git', ['checkout', '-q', 'main'], { cwd: repo });
      execFileSync('git', ['merge', '-q', '--squash', 'feature'], { cwd: repo });
      const squashMsg = `feat: merge feature (#1)\n\n${rangeOk.payload.squash_trailers.join('\n')}`;
      execFileSync('git', ['commit', '-q', '-m', squashMsg], { cwd: repo });
      execFileSync('git', ['branch', '-D', 'feature'], { cwd: repo });
      rmSync(join(repo, 'ROADMAP.jsonl'), { force: true });

      // 3. Squash commit on main verifies standalone without feature branch or ROADMAP.jsonl
      const squashVerify = executeCli(['verify', '--commit', 'HEAD', '--verify', 'node check.mjs'], repo);
      assert.equal(squashVerify.exitCode, 0, JSON.stringify(squashVerify.payload));
      assert.equal(squashVerify.payload.ok, true);
      assert.equal(squashVerify.payload.squash, true);
      assert.equal(squashVerify.payload.base, mainBase);
      assert.equal(squashVerify.payload.tasks, '001, 002');
      assert.equal(squashVerify.payload.checked.tree, true);
      assert.equal(squashVerify.payload.checked.diff, true);
      assert.equal(squashVerify.payload.checked.chain, true);
      assert.equal(squashVerify.payload.checked.verify.ok, true);

      // 3b. verify --range across mainBase..HEAD also verifies the squash commit and its Foundry-Squash-Chain
      const squashRangeOk = executeCli(['verify', '--range', `${mainBase}..HEAD`, '--verify', 'node check.mjs'], repo);
      assert.equal(squashRangeOk.exitCode, 0, JSON.stringify(squashRangeOk.payload));
      assert.equal(squashRangeOk.payload.ok, true);

      // 3c. Tampering Foundry-Squash-Chain fails both verify --commit and verify --range
      const badChainMsg = squashMsg.replace(
        /(Foundry-Squash-Chain: )([0-9a-f]{64})/,
        (_, p, h) => `${p}${h[0] === 'a' ? 'b' : 'a'}${h.slice(1)}`
      );
      execFileSync('git', ['commit', '-q', '--amend', '-m', badChainMsg], { cwd: repo });
      const badChainCommit = executeCli(['verify', '--commit', 'HEAD', '--verify', 'node check.mjs'], repo);
      assert.equal(badChainCommit.exitCode, 1);
      assert.equal(badChainCommit.payload.checked.chain, false);
      assert.ok(badChainCommit.payload.mismatches.includes('chain'));
      const badChainRange = executeCli(['verify', '--range', `${mainBase}..HEAD`, '--verify', 'node check.mjs'], repo);
      assert.equal(badChainRange.exitCode, 1);
      assert.equal(badChainRange.payload.code, 'RECEIPT_MISMATCH');

      // 3d. Tampering Foundry-Squash-Tasks invalidates Foundry-Squash-Chain even when tree/diff are unchanged
      const badTasksMsg = squashMsg.replace('Foundry-Squash-Tasks: 001, 002', 'Foundry-Squash-Tasks: 001, 002, 999');
      execFileSync('git', ['commit', '-q', '--amend', '-m', badTasksMsg], { cwd: repo });
      const badTasksCommit = executeCli(['verify', '--commit', 'HEAD', '--verify', 'node check.mjs'], repo);
      assert.equal(badTasksCommit.exitCode, 1);
      assert.equal(badTasksCommit.payload.checked.tree, true);
      assert.equal(badTasksCommit.payload.checked.diff, true);
      assert.equal(badTasksCommit.payload.checked.chain, false);
      assert.ok(badTasksCommit.payload.mismatches.includes('chain'));

      // 3e. Omitting Foundry-Squash-Chain fails both verify --commit (NO_RECEIPT) and verify --range (RECEIPT_MISMATCH)
      const noChainMsg = squashMsg.replace(/^Foundry-Squash-Chain: .*$/m, '').trim();
      execFileSync('git', ['commit', '-q', '--amend', '-m', noChainMsg], { cwd: repo });
      const noChainCommit = executeCli(['verify', '--commit', 'HEAD', '--verify', 'node check.mjs'], repo);
      assert.equal(noChainCommit.exitCode, 1);
      assert.equal(noChainCommit.payload.code, 'NO_RECEIPT');
      const noChainRange = executeCli(['verify', '--range', `${mainBase}..HEAD`, '--verify', 'node check.mjs'], repo);
      assert.equal(noChainRange.exitCode, 1);
      assert.equal(noChainRange.payload.code, 'RECEIPT_MISMATCH');

      // Restore valid squash message before testing tree/diff tampering
      execFileSync('git', ['commit', '-q', '--amend', '-m', squashMsg], { cwd: repo });

      // 4. Amending the squash commit afterward fails checked.tree, checked.diff, and checked.chain
      writeFileSync(join(repo, 'mod.js'), 'export const a = 10;\nexport const b = 20;\nexport const edited = 1;\n');
      execFileSync('git', ['add', 'mod.js'], { cwd: repo });
      execFileSync('git', ['commit', '-q', '--amend', '--no-edit'], { cwd: repo });
      const tamperedSquash = executeCli(['verify', '--commit', 'HEAD', '--verify', 'node check.mjs'], repo);
      assert.equal(tamperedSquash.exitCode, 1);
      assert.equal(tamperedSquash.payload.checked.tree, false);
      assert.equal(tamperedSquash.payload.checked.diff, false);
      assert.equal(tamperedSquash.payload.checked.chain, false);
    });
  });
});
