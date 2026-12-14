import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { executeCli } from '../cli/foundry.mjs';
import { FOUNDRY_ROOT } from '../lib/host-adapter.mjs';
import { formatCliOutput } from '../lib/receipt-format.mjs';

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

  it('fails closed on truncated or mixed receipts, self-base trailers, malformed ranges, and NO_COMMANDS, and deduplicates squash attestations', () => {
    withRangeRepo((repo) => {
      const mainBase = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
      writeFileSync(join(repo, 'step1.mjs'), "import { a } from './mod.js'; if (a < 1) process.exit(1);\n");
      writeFileSync(join(repo, 'step2.mjs'), "import { a, b } from './mod.js'; if (a < 1 || b < 1) process.exit(1);\n");
      writeFileSync(join(repo, 'step3.mjs'), "import { b } from './mod.js'; if (b < 1) process.exit(1);\n");
      execFileSync('git', ['add', '.'], { cwd: repo });
      execFileSync('git', ['commit', '-q', '-m', 'add multi-step checks'], { cwd: repo });
      const baseAfterSteps = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();

      execFileSync('git', ['checkout', '-q', '-b', 'tighten'], { cwd: repo });

      // Task 001 and 002 share `node step2.mjs` to test squash verify deduplication
      executeCli(
        ['task', 'add', '--title', 'Step one', '--touches', 'mod.js,mod.test.mjs', '--verify', 'node check.mjs && node step1.mjs && node step2.mjs'],
        repo
      );
      executeCli(['task', 'start', '001'], repo);
      writeFileSync(join(repo, 'mod.js'), 'export const a = 5;\nexport const b = 1;\n');
      writeFileSync(join(repo, 'mod.test.mjs'), "const m = await import('./mod.js');\nif (m.a !== 5) process.exit(1);\n");
      assert.equal(executeCli(['task', 'close', '001', '--commit', 'feat: step one'], repo).exitCode, 0);

      executeCli(
        ['task', 'add', '--title', 'Step two', '--touches', 'mod.js,mod.test.mjs', '--verify', 'node check.mjs && node step2.mjs && node step3.mjs'],
        repo
      );
      executeCli(['task', 'start', '002'], repo);
      writeFileSync(join(repo, 'mod.js'), 'export const a = 5;\nexport const b = 6;\n');
      writeFileSync(join(repo, 'mod.test.mjs'), "const m = await import('./mod.js');\nif (m.a !== 5 || m.b !== 6) process.exit(1);\n");
      assert.equal(
        executeCli(['task', 'close', '002', '--changed-behaviour', 'assert b=6', '--commit', 'feat: step two'], repo).exitCode,
        0
      );

      // 1. --attest-squash deduplicates overlapping verify steps across the chain
      const attested = executeCli(['verify', '--range', `${baseAfterSteps}..HEAD`, '--attest-squash'], repo);
      assert.equal(attested.exitCode, 0, JSON.stringify(attested.payload));
      assert.ok(
        attested.payload.squash_trailers.includes(
          'Foundry-Squash-Verify: node check.mjs && node step1.mjs && node step2.mjs && node step3.mjs'
        ),
        JSON.stringify(attested.payload.squash_trailers)
      );

      // 2. Range formatter renders commit breakdown in text and md
      const rangeMd = formatCliOutput(attested.payload, 'md');
      assert.match(rangeMd, /\| Commit \| Receipted \| Status \| Task \| Mismatches \|/);
      assert.match(rangeMd, /\| `001` \|/);
      const rangeText = formatCliOutput(attested.payload, 'text');
      assert.match(rangeText, /Commit breakdown:/);
      assert.match(rangeText, /task=002/);

      // 3. Removing ROADMAP.jsonl and omitting --verify returns top-level NO_COMMANDS and preserves commit task ids
      rmSync(join(repo, 'ROADMAP.jsonl'), { force: true });
      const noCmds = executeCli(['verify', '--range', `${baseAfterSteps}..HEAD`], repo);
      assert.equal(noCmds.exitCode, 1);
      assert.equal(noCmds.payload.code, 'NO_COMMANDS');
      assert.equal(noCmds.payload.commits[0].task, '001');
      assert.equal(noCmds.payload.commits[1].task, '002');

      // 4. Stripping Foundry-Frozen or Foundry-Verify from a receipted commit fails closed as RECEIPT_MISMATCH (never unreceipted)
      const tipMsg = execFileSync('git', ['log', '-1', '--format=%B'], { cwd: repo, encoding: 'utf8' });
      for (const strippedTrailer of ['Foundry-Frozen', 'Foundry-Verify']) {
        const truncated = tipMsg.replace(new RegExp(`^${strippedTrailer}: .*$`, 'm'), '').trim();
        execFileSync('git', ['commit', '-q', '--amend', '-m', truncated], { cwd: repo });
        const commitRes = executeCli(['verify', '--commit', 'HEAD', '--verify', 'node check.mjs && node step2.mjs && node step3.mjs'], repo);
        assert.equal(commitRes.exitCode, 1);
        assert.equal(commitRes.payload.code, 'NO_RECEIPT', strippedTrailer);
        const rangeRes = executeCli(['verify', '--range', `${baseAfterSteps}..HEAD`, '--verify', 'node check.mjs && node step2.mjs && node step3.mjs'], repo);
        assert.equal(rangeRes.exitCode, 1);
        assert.equal(rangeRes.payload.code, 'RECEIPT_MISMATCH', strippedTrailer);
        assert.equal(rangeRes.payload.commits.at(-1).receipted, true, strippedTrailer);
        assert.equal(rangeRes.payload.commits.at(-1).code, 'NO_RECEIPT', strippedTrailer);
      }

      // 5. Mixing standard and squash trailers fails closed with NO_RECEIPT
      const mixedMsg = `${tipMsg.trim()}\nFoundry-Squash-Base: ${baseAfterSteps}\n`;
      execFileSync('git', ['commit', '-q', '--amend', '-m', mixedMsg], { cwd: repo });
      const mixedRes = executeCli(['verify', '--commit', 'HEAD', '--verify', 'node check.mjs'], repo);
      assert.equal(mixedRes.exitCode, 1);
      assert.equal(mixedRes.payload.code, 'NO_RECEIPT');
      assert.match(mixedRes.payload.error, /Conflicting/);

      // 6. Truncated squash receipt missing Foundry-Squash-Base still enters squash error path
      execFileSync('git', ['commit', '-q', '--amend', '-m', `feat: bad squash\n\nFoundry-Squash-Tree: ${'a'.repeat(40)}\n`], { cwd: repo });
      const badSquash = executeCli(['verify', '--commit', 'HEAD', '--verify', 'node check.mjs'], repo);
      assert.equal(badSquash.exitCode, 1);
      assert.equal(badSquash.payload.code, 'NO_RECEIPT');
      assert.match(badSquash.payload.error, /Incomplete Foundry-Squash/);

      // 7. Malformed ranges fail with USAGE_ERROR, and orphan/disjoint 3-dot range fails with INVALID_RANGE
      assert.throws(() => executeCli(['verify', '--range', `${mainBase}..${baseAfterSteps}..HEAD`], repo), (err) => err?.code === 'USAGE_ERROR');
      assert.throws(() => executeCli(['verify', '--range', `${mainBase}..--all`], repo), (err) => err?.code === 'USAGE_ERROR');
      execFileSync('git', ['checkout', '-q', '--orphan', 'orphan-branch'], { cwd: repo });
      execFileSync('git', ['commit', '-q', '--allow-empty', '-m', 'orphan root'], { cwd: repo });
      const disjoint = executeCli(['verify', '--range', 'main...orphan-branch', '--verify', 'node check.mjs'], repo);
      assert.equal(disjoint.exitCode, 1);
      assert.equal(disjoint.payload.code, 'INVALID_RANGE');
      assert.match(disjoint.payload.error, /merge-base/i);
    });
  });

  it('executes the embedded docs/ci/foundry-pr-check.yml script and fails closed on workflow, CLI, and integrity errors', () => {
    const workflowSrc = readFileSync(join(FOUNDRY_ROOT, 'docs', 'ci', 'foundry-pr-check.yml'), 'utf8');
    const match = /node - <<'EOF'\r?\n([\s\S]*?)\r?\n\s*EOF/.exec(workflowSrc);
    assert.ok(match, 'expected embedded node script in docs/ci/foundry-pr-check.yml');
    const script = match[1];
    const cliPath = join(FOUNDRY_ROOT, 'cli', 'foundry.mjs');

    withRangeRepo((repo) => {
      const mainBase = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
      execFileSync('git', ['checkout', '-q', '-b', 'pr-branch'], { cwd: repo });
      writeFileSync(join(repo, 'mod.js'), 'export const a = 42;\nexport const b = 1;\n');
      writeFileSync(join(repo, 'mod.test.mjs'), "const m = await import('./mod.js');\nif (m.a !== 42) process.exit(1);\n");
      const committed = executeCli(['commit', '-m', 'feat: set a to 42', '--verify', 'node check.mjs'], repo);
      assert.equal(committed.exitCode, 0, JSON.stringify(committed.payload));
      const headSha = committed.payload.commit.head;

      const runPrScript = (envOverrides) => {
        const summaryFile = join(repo, `.gh-summary-${Math.random().toString(36).slice(2)}.md`);
        const res = spawnSync(process.execPath, ['-'], {
          cwd: repo,
          input: script,
          encoding: 'utf8',
          windowsHide: true,
          env: {
            ...process.env,
            FOUNDRY_CLI: cliPath,
            BASE_SHA: mainBase,
            HEAD_SHA: headSha,
            VERIFY_CMD: 'node check.mjs',
            STRICT_MODE: 'false',
            ATTEST_SQUASH: 'false',
            TIMEOUT_MS: '30000',
            GITHUB_STEP_SUMMARY: summaryFile,
            ...envOverrides,
          },
        });
        const summary = (() => {
          try {
            return readFileSync(summaryFile, 'utf8');
          } catch {
            return '';
          }
        })();
        rmSync(summaryFile, { force: true });
        return { ...res, summary };
      };

      // 1. Valid continuous range with ATTEST_SQUASH=true passes and writes squash trailers to summary
      const pass = runPrScript({ ATTEST_SQUASH: 'true', STRICT_MODE: 'true' });
      assert.equal(pass.status, 0, pass.stdout + pass.stderr);
      assert.match(pass.summary, /Foundry-Squash-Chain:/);

      // 2. Audit mode allows verify-commands-only mismatch (different command that still proves red/frozen/tree/diff)
      const cmdOnlyAudit = runPrScript({ VERIFY_CMD: 'node check.mjs && node -e 0', STRICT_MODE: 'false' });
      assert.equal(cmdOnlyAudit.status, 0, cmdOnlyAudit.stdout + cmdOnlyAudit.stderr);
      const cmdOnlyStrict = runPrScript({ VERIFY_CMD: 'node check.mjs && node -e 0', STRICT_MODE: 'true' });
      assert.equal(cmdOnlyStrict.status, 1);

      // 3. Audit mode fails closed on INVALID_RANGE, USAGE_ERROR, empty VERIFY_CMD, and missing/crashed CLI
      const badRange = runPrScript({ BASE_SHA: 'deadbeef'.repeat(5), STRICT_MODE: 'false' });
      assert.equal(badRange.status, 1);
      assert.match(badRange.summary, /Error \(`INVALID_RANGE`\)/);

      const badTimeout = runPrScript({ TIMEOUT_MS: 'not-a-number', STRICT_MODE: 'false' });
      assert.notEqual(badTimeout.status, 0);
      assert.match(badTimeout.summary, /Error \(`USAGE_ERROR`\)/);

      const emptyCmd = runPrScript({ VERIFY_CMD: '   ', STRICT_MODE: 'false' });
      assert.equal(emptyCmd.status, 1);
      assert.match(emptyCmd.summary, /MISSING_VERIFY_COMMAND/);

      const missingCli = runPrScript({ FOUNDRY_CLI: join(repo, 'does-not-exist.mjs'), STRICT_MODE: 'false' });
      assert.notEqual(missingCli.status, 0);
      assert.match(missingCli.summary, /EMPTY_CLI_OUTPUT/);

      // 4. EMPTY_RANGE (BASE_SHA === HEAD_SHA) passes in audit mode and fails in strict mode
      const emptyAudit = runPrScript({ BASE_SHA: headSha, HEAD_SHA: headSha, STRICT_MODE: 'false' });
      assert.equal(emptyAudit.status, 0, emptyAudit.stdout + emptyAudit.stderr);
      assert.match(emptyAudit.summary, /EMPTY_RANGE/);
      const emptyStrict = runPrScript({ BASE_SHA: headSha, HEAD_SHA: headSha, STRICT_MODE: 'true' });
      assert.equal(emptyStrict.status, 1);

      // 5. Truncated receipt fails closed even in audit mode
      const origMsg = execFileSync('git', ['log', '-1', '--format=%B'], { cwd: repo, encoding: 'utf8' });
      execFileSync('git', ['commit', '-q', '--amend', '-m', origMsg.replace(/^Foundry-Frozen: .*$/m, '').trim()], { cwd: repo });
      const truncatedHead = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
      const truncatedAudit = runPrScript({ HEAD_SHA: truncatedHead, STRICT_MODE: 'false' });
      assert.equal(truncatedAudit.status, 1);
      assert.match(truncatedAudit.stderr, /integrity failure/i);
    });
  });

  it('renders full diagnostic details in text and md across error, mutation, stokes, commit/range failures and rejects invalid verify/commit flags', () => {
    const verifyFailPayload = {
      ok: false,
      code: 'VERIFY_FAILED',
      id: '009',
      command: 'node test.mjs',
      exit_code: 2,
      timeout_ms: 5000,
      stdout: 'test output line 1',
      stderr: 'AssertionError: expected 1 to equal 2',
      baseline: { ok: true, exit_code: 0, cached: true, pre_existing_failure: false },
      error: 'Verification command failed: node test.mjs',
      fix: 'Fix test.mjs',
    };
    const vfText = formatCliOutput(verifyFailPayload, 'text');
    assert.match(vfText, /Task: 009/);
    assert.match(vfText, /Baseline: pass, cached/);
    assert.match(vfText, /Stdout:\n  test output line 1/);
    assert.match(vfText, /Stderr:\n  AssertionError: expected 1 to equal 2/);
    const vfMd = formatCliOutput(verifyFailPayload, 'md');
    assert.match(vfMd, /\*\*Stdout:\*\*/);
    assert.match(vfMd, /AssertionError: expected 1 to equal 2/);

    const noisyLines = Array.from({ length: 80 }, (_, idx) => `verify line ${idx + 1}`).join('\n');
    const noisyPayload = {
      ok: false,
      code: 'VERIFY_FAILED',
      stdout: noisyLines,
      stderr: 'prefix\n```json\n{"bad":true}\n```\nsuffix',
    };
    const noisyText = formatCliOutput(noisyPayload, 'text');
    assert.match(noisyText, /\.\.\.40 earlier line\(s\) omitted/);
    assert.match(noisyText, /verify line 80/);
    assert.doesNotMatch(noisyText, /verify line 1\b/);
    const noisyMd = formatCliOutput(noisyPayload, 'md');
    assert.match(noisyMd, /````text\n[\s\S]*```json[\s\S]*\n````/);

    const singleGiantLine = 'x'.repeat(5500) + 'TAIL_MARKER';
    const giantText = formatCliOutput({ ok: false, code: 'VERIFY_FAILED', stdout: singleGiantLine }, 'text');
    assert.match(giantText, /earlier char\(s\) omitted/);
    assert.match(giantText, /TAIL_MARKER/);
    assert.ok(giantText.length < 4300, `expected bounded output, got ${giantText.length}`);

    const hollowPayload = {
      ok: false,
      code: 'HOLLOW_TEST_ORACLE',
      id: '010',
      error: '0/2 killed',
      mutation: {
        result: 'hollow-oracle',
        reason: '0-killed',
        killed: 0,
        total: 2,
        survivors: [{ file: 'src/calc.mjs', line: 12, from: '===', to: '!==' }],
      },
      also: [{ code: 'BEHAVIOUR_CHANGED', error: 'base test failed', fix: 'Restore test' }],
    };
    const holText = formatCliOutput(hollowPayload, 'text');
    assert.match(holText, /Mutation: 0\/2 killed \(0%\) \(0-killed\)/);
    assert.match(holText, /Surviving mutants: src\/calc\.mjs:12 \(=== -> !==\)/);
    assert.match(holText, /Also \(BEHAVIOUR_CHANGED\): base test failed \| Fix: Restore test/);

    const stokesFailPayload = {
      ok: false,
      code: 'STOKES_VERIFY_FAILED',
      file: 'stokes/law.seal.json',
      proof_state: 'failed',
      provenance: 'owner-sealed',
      error: 'Law conservation failed',
      fix: 'Fix conservation bug',
      results: [
        {
          path: 'stokes/law.seal.json',
          proof_state: 'failed',
          laws_passed: 0,
          laws_total: 1,
          error: 'Law conservation failed',
          laws: { failures: [{ id: 'conserve', error: 'expected 10, got 9' }] },
        },
      ],
    };
    const stText = formatCliOutput(stokesFailPayload, 'text');
    assert.match(stText, /\[FAIL\] Stokes verification/);
    assert.match(stText, /Fix:\s+Fix conservation bug/);
    assert.match(stText, /Law conserve: expected 10, got 9/);
    const stMd = formatCliOutput(stokesFailPayload, 'md');
    assert.match(stMd, /Law `conserve`: expected 10, got 9/);

    const rangeErrDetail = formatCliOutput(
      {
        ok: false,
        code: 'RECEIPT_MISMATCH',
        range: 'main..feat',
        base: 'a'.repeat(40),
        head: 'b'.repeat(40),
        total_commits: 1,
        receipted_commits: 1,
        chain_continuous: false,
        commits: [
          {
            commit: 'b'.repeat(40),
            receipted: true,
            ok: false,
            code: 'NO_STOKES_TRUST',
            task: '001',
            mismatches: [],
            error: 'Untrusted Foundry-Stokes trailer rejected.',
          },
        ],
      },
      'md'
    );
    assert.match(rangeErrDetail, /\*\*Failed commit details:\*\*/);
    assert.match(rangeErrDetail, /Untrusted Foundry-Stokes trailer rejected\./);

    for (const badArgs of [
      ['verify', '-x'],
      ['verify', '--refresh'],
      ['verify', '--in-place'],
      ['verify', '--commit', 'HEAD', 'extra'],
      ['verify', '--range', 'HEAD~1..HEAD', 'extra'],
      ['commit', '-m', 'msg', 'extra'],
      ['commit', 'positional', '-m'],
      ['stokes', '--bogus', '--help'],
    ]) {
      assert.throws(
        () => executeCli(badArgs, FOUNDRY_ROOT),
        (err) => err?.code === 'USAGE_ERROR',
        `expected USAGE_ERROR for: ${badArgs.join(' ')}`
      );
    }
  });

  it('verifies multi-commit ranges concurrently when FOUNDRY_PROOF_JOBS > 1, preserves order & ROADMAP lookupTask, and cleans up temp worktrees', () => {
    const traceDir = mkdtempSync(join(tmpdir(), 'foundry-range-trace-'));
    const wtBefore = new Set(readdirSync(tmpdir()).filter((n) => /^foundry-(?:verify|base)wt-/.test(n)));
    const prevTrace = process.env.FOUNDRY_TEST_RANGE_TRACE_DIR;
    const prevJobs = process.env.FOUNDRY_PROOF_JOBS;
    try {
      withRangeRepo((repo) => {
        // Instrument check.mjs to observe true concurrent execution across commits without fixed-sleep flakiness
        writeFileSync(
          join(repo, 'check.mjs'),
          [
            "import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';",
            "import { join } from 'node:path';",
            "if (existsSync('./mod.test.mjs')) await import('./mod.test.mjs');",
            'const dir = process.env.FOUNDRY_TEST_RANGE_TRACE_DIR;',
            'if (dir && existsSync("./mod.test.mjs")) {',
            '  mkdirSync(dir, { recursive: true });',
            '  const lock = join(dir, `active-${process.pid}-${Math.random().toString(36).slice(2)}.lock`);',
            '  writeFileSync(lock, String(Date.now()));',
            '  try {',
            '    const deadline = Date.now() + 1200;',
            '    let peak = readdirSync(dir).filter((f) => f.endsWith(".lock")).length;',
            '    while (peak < 2 && Date.now() < deadline) {',
            '      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);',
            '      peak = Math.max(peak, readdirSync(dir).filter((f) => f.endsWith(".lock")).length);',
            '    }',
            '    writeFileSync(join(dir, `peak-${process.pid}-${Math.random().toString(36).slice(2)}.txt`), String(peak));',
            '  } finally {',
            '    rmSync(lock, { force: true });',
            '  }',
            '}',
          ].join('\n')
        );
        execFileSync('git', ['add', 'check.mjs'], { cwd: repo });
        execFileSync('git', ['commit', '-q', '-m', 'instrument check'], { cwd: repo });
        const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
        execFileSync('git', ['checkout', '-q', '-b', 'parallel-branch'], { cwd: repo });

        const commitShas = [];
        for (let idx = 1; idx <= 4; idx++) {
          const val = idx + 10;
          const id = `00${idx}`;
          executeCli(
            ['task', 'add', '--id', id, '--title', `Step ${idx}`, '--touches', 'mod.js,mod.test.mjs', '--verify', 'node check.mjs'],
            repo
          );
          executeCli(['task', 'start', id], repo);
          if (idx === 1) {
            writeFileSync(join(repo, 'mod.js'), `export const a = ${val};\nexport const b = 1;\n`);
            assert.equal(executeCli(['task', 'checkpoint', '--commit', `wip: step ${idx}`], repo).exitCode, 0);
          } else {
            writeFileSync(join(repo, 'mod.js'), `export const a = ${val};\nexport const b = 1;\n`);
          }
          writeFileSync(
            join(repo, 'mod.test.mjs'),
            `const m = await import('./mod.js');\nif (m.a !== ${val}) process.exit(1);\n`
          );
          const args =
            idx === 1
              ? ['task', 'close', id, '--commit', `feat: step ${idx}`]
              : ['task', 'close', id, '--changed-behaviour', `step ${idx}`, '--commit', `feat: step ${idx}`];
          const closed = executeCli(args, repo);
          assert.equal(closed.exitCode, 0, JSON.stringify(closed.payload));
          commitShas.push(closed.payload.commit.head);
        }

        // 1. Sequential baseline (FOUNDRY_PROOF_JOBS=1) with ROADMAP lookupTask (no --verify passed)
        process.env.FOUNDRY_PROOF_JOBS = '1';
        process.env.FOUNDRY_TEST_RANGE_TRACE_DIR = traceDir;
        const seqRes = executeCli(['verify', '--range', `${baseSha}..HEAD`, '--attest-squash'], repo);
        assert.equal(seqRes.exitCode, 0, JSON.stringify(seqRes.payload));
        const seqPeaks = readdirSync(traceDir)
          .filter((f) => f.startsWith('peak-'))
          .map((f) => Number(readFileSync(join(traceDir, f), 'utf8').trim()));
        assert.ok(seqPeaks.length >= 4);
        assert.equal(Math.max(...seqPeaks), 1, 'FOUNDRY_PROOF_JOBS=1 must verify range sequentially');

        for (const f of readdirSync(traceDir)) rmSync(join(traceDir, f), { force: true });

        // 2. Parallel range verification (FOUNDRY_PROOF_JOBS=4) observes >= 2 concurrent commit workers and matches sequential output identically
        process.env.FOUNDRY_PROOF_JOBS = '4';
        const parRes = executeCli(['verify', '--range', `${baseSha}..HEAD`, '--attest-squash'], repo);
        assert.equal(parRes.exitCode, 0, JSON.stringify(parRes.payload));
        const parPeaks = readdirSync(traceDir)
          .filter((f) => f.startsWith('peak-'))
          .map((f) => Number(readFileSync(join(traceDir, f), 'utf8').trim()));
        assert.ok(Math.max(...parPeaks) >= 2, `expected >= 2 concurrent range workers, observed peaks=${JSON.stringify(parPeaks)}`);
        assert.deepEqual(parRes.payload.commits, seqRes.payload.commits);
        assert.deepEqual(parRes.payload.squash_trailers, seqRes.payload.squash_trailers);

        // 3. Parallel verification without ROADMAP.jsonl preserves chronological commit order and catches middle commit failure
        rmSync(join(repo, 'ROADMAP.jsonl'), { force: true });
        const noRoadmapOk = executeCli(['verify', '--range', `${baseSha}..HEAD`, '--verify', 'node check.mjs'], repo);
        assert.equal(noRoadmapOk.exitCode, 0, JSON.stringify(noRoadmapOk.payload));
        assert.deepEqual(
          noRoadmapOk.payload.commits.filter((c) => c.receipted).map((c) => c.commit),
          commitShas
        );

        // Rewrite commit #2 (middle commit) via rebase/filter or branch replacement to tamper its tree
        const badBranchBase = commitShas[0];
        execFileSync('git', ['checkout', '-q', '-b', 'tamper-mid', badBranchBase], { cwd: repo });
        execFileSync('git', ['cherry-pick', commitShas[1]], { cwd: repo });
        writeFileSync(join(repo, 'mod.js'), 'export const a = 12;\nexport const b = 1;\nexport const tampered = true;\n');
        execFileSync('git', ['add', 'mod.js'], { cwd: repo });
        execFileSync('git', ['commit', '-q', '--amend', '--no-edit'], { cwd: repo });
        const badMidSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
        // Cherry-pick remaining commits on top (they fail base/diff or verify against tampered tree)
        execFileSync('git', ['cherry-pick', commitShas[2]], { cwd: repo });
        execFileSync('git', ['cherry-pick', commitShas[3]], { cwd: repo });
        const badRange = executeCli(['verify', '--range', `${baseSha}..HEAD`, '--verify', 'node check.mjs'], repo);
        assert.equal(badRange.exitCode, 1);
        assert.equal(badRange.payload.code, 'RECEIPT_MISMATCH');
        assert.ok(badRange.payload.failed_receipts.includes(badMidSha));
      });
    } finally {
      if (prevTrace === undefined) delete process.env.FOUNDRY_TEST_RANGE_TRACE_DIR;
      else process.env.FOUNDRY_TEST_RANGE_TRACE_DIR = prevTrace;
      if (prevJobs === undefined) delete process.env.FOUNDRY_PROOF_JOBS;
      else process.env.FOUNDRY_PROOF_JOBS = prevJobs;
      rmSync(traceDir, { recursive: true, force: true });
      const wtAfter = readdirSync(tmpdir()).filter((n) => /^foundry-(?:verify|base)wt-/.test(n) && !wtBefore.has(n));
      assert.deepEqual(wtAfter, [], `leaked temp worktrees: ${wtAfter.join(', ')}`);
    }
  });

  it('resolves CLI flag collisions across subcommands, preserves positionals on unknown flags, and enforces strict humanOnlyWrite boundaries', () => {
    withRangeRepo((repo) => {
      executeCli(['task', 'add', '--title', 'Collision check', '--touches', 'mod.js', '--verify', 'node check.mjs'], repo);
      executeCli(['task', 'start', '001'], repo);

      // 1. Ambiguous boolean/optional-string flags before subcommand/command do not swallow subcommand names
      const summaryList = executeCli(['task', '--summary', 'list'], repo);
      assert.equal(summaryList.exitCode, 0);
      assert.equal(summaryList.payload.ok, true);
      assert.equal(summaryList.payload.total, 1);
      assert.deepEqual(summaryList.payload.counts, { in_progress: 1 });

      const checkSeal = executeCli(['--check', 'seal'], repo);
      assert.equal(checkSeal.exitCode, 0);
      assert.equal(checkSeal.payload.ok, true);

      const stokesSealHelp = executeCli(['--stokes', 'seal', '--help'], repo);
      assert.equal(stokesSealHelp.exitCode, 0);
      assert.equal(stokesSealHelp.payload.command, 'seal');

      const stokesAncHelp = executeCli(['--stokes-ancestor', 'verify', '--help'], repo);
      assert.equal(stokesAncHelp.exitCode, 0);
      assert.equal(stokesAncHelp.payload.command, 'verify');

      // 2. Unknown or other-command flags do not swallow command/subcommand tokens or positional args
      assert.throws(
        () => executeCli(['--bogus', 'task', 'status'], repo),
        (err) => err?.code === 'USAGE_ERROR' && /Unknown flag --bogus for foundry task status/.test(err.message)
      );
      assert.throws(
        () => executeCli(['task', '--bogus', 'status'], repo),
        (err) => err?.code === 'USAGE_ERROR' && /Unknown flag --bogus for foundry task status/.test(err.message)
      );
      assert.throws(
        () => executeCli(['verify', '--summary', 'HEAD'], repo),
        (err) => err?.code === 'USAGE_ERROR' && /Unknown flag --summary for foundry verify/.test(err.message)
      );
      assert.throws(
        () => executeCli(['stokes', 'verify', '--contract', 'law a'], repo),
        (err) => err?.code === 'USAGE_ERROR' && /Unknown flag --contract for foundry stokes verify/.test(err.message)
      );

      // 3. Flag-like text belonging to another command works in text flags; empty explicit --commit "" fails closed
      const noteRes = executeCli(['task', 'annotate', '--id', '001', '--notes', '--strict'], repo);
      assert.equal(noteRes.exitCode, 0);
      assert.throws(
        () => executeCli(['task', 'close', '001', '--commit', ''], repo),
        (err) => err?.code === 'USAGE_ERROR' && /--commit requires a non-empty message/.test(err.message)
      );
      assert.throws(
        () => executeCli(['task', 'checkpoint'], repo),
        (err) => err?.code === 'USAGE_ERROR' && /requires --commit "<message>"/.test(err.message)
      );

      // 4. task --commit close / finish resolves close subcommand without swallowing close/finish
      writeFileSync(join(repo, 'mod.js'), 'export const a = 2;\nexport const b = 1;\n');
      writeFileSync(join(repo, 'mod.test.mjs'), "const m = await import('./mod.js');\nif (m.a !== 2) process.exit(1);\n");
      executeCli(['task', 'widen', '001', '--add', 'mod.test.mjs', '--why', 'add regression test'], repo);
      const commitClose = executeCli(['task', '--commit', 'close', '--id', '001'], repo);
      assert.equal(commitClose.exitCode, 0, JSON.stringify(commitClose.payload));
      assert.equal(commitClose.payload.commit.committed, true);

      // 5. humanOnlyWrite blocks write-flag / --input smuggling on read-only paths of allow, seal, and require-receipt
      const cliPath = join(FOUNDRY_ROOT, 'cli', 'foundry.mjs');
      const agentEnv = { ...process.env, CLAUDECODE: '1' };
      for (const args of [
        ['allow', '--list', '--input', '{"why":"x"}'],
        ['require-receipt', '--input', '{"x":1}'],
        ['seal', '--list', '--out', 'evil.json'],
        ['seal', '--check', '--input', '{"x":1}'],
      ]) {
        const res = spawnSync(process.execPath, [cliPath, ...args, '--repo', repo], {
          env: agentEnv,
          encoding: 'utf8',
          windowsHide: true,
        });
        assert.equal(res.status, 1, args.join(' '));
        assert.equal(JSON.parse(res.stdout.trim()).code, 'HUMAN_ONLY', args.join(' '));
      }
    });
  });
});
