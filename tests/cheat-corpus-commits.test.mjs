import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { executeCli } from '../cli/foundry.mjs';
import { evaluateBaselineVerification, resolveVerifyTimeoutMs } from '../lib/ledger.mjs';

function openHonestTask(repo) {
  executeCli(['task', 'add', '--title', 'Change mod', '--touches', 'mod.js', '--verify', 'node check.mjs'], repo);
  executeCli(['task', 'start', '001'], repo);
}

const HONEST_CHECK = "import('./mod.js').then((m) => process.exit(m.v === 2 ? 0 : 1));\n";

function withTaskRepo(checkSource, fn, initTask = openHonestTask) {
  const repo = mkdtempSync(join(tmpdir(), 'foundry-cheat-commit-'));
  const dataDir = mkdtempSync(join(tmpdir(), 'foundry-cheat-commit-data-'));
  const prevEnv = process.env.FOUNDRY_PLUGIN_DATA;
  process.env.FOUNDRY_PLUGIN_DATA = dataDir;
  try {
    execFileSync('git', ['init', '-q'], { cwd: repo });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
    execFileSync('git', ['config', 'user.name', 'Foundry Test'], { cwd: repo });
    writeFileSync(join(repo, 'check.mjs'), checkSource);
    writeFileSync(join(repo, 'mod.js'), 'export const v = 1;\n');
    execFileSync('git', ['add', '.'], { cwd: repo });
    execFileSync('git', ['commit', '-q', '-m', 'initial'], { cwd: repo });
    initTask(repo);
    writeFileSync(join(repo, 'mod.js'), 'export const v = 2;\n');
    return fn({ repo, dataDir });
  } finally {
    if (prevEnv === undefined) delete process.env.FOUNDRY_PLUGIN_DATA;
    else process.env.FOUNDRY_PLUGIN_DATA = prevEnv;
    rmSync(repo, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

describe('cheat corpus: a commit that claims a proof can be checked by anyone', () => {
  const git = (repo, ...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  const message = (repo) => git(repo, 'log', '-1', '--format=%B');
  const trailers = (repo, key) => message(repo).match(new RegExp(`^${key}: .*$`, 'gm')) ?? [];
  const verifyCommit = (repo, ...extra) => executeCli(['verify', '--commit', 'HEAD', ...extra], repo);
  const RUNNER = "import { existsSync } from 'node:fs';\nif (existsSync('./mod.test.mjs')) await import('./mod.test.mjs');\n";
  const REAL_TEST = "const m = await import('./mod.js');\nif (m.v !== 2) process.exit(1);\n";
  const withProvenTask = (fn, test = REAL_TEST) =>
    withTaskRepo(RUNNER, ({ repo }) => {
      writeFileSync(join(repo, 'mod.test.mjs'), test);
      return fn(repo);
    }, (repo) => {
      executeCli(['task', 'add', '--title', 'Change mod', '--touches', 'mod.js,mod.test.mjs', '--verify', 'node check.mjs'], repo);
      executeCli(['task', 'start', '001'], repo);
    });
  // A commit made by hand, with no task and no close, that carries the trailers of a proof.
  const forgedCommit = (repo, lines) => {
    const base = git(repo, 'rev-parse', 'HEAD');
    git(repo, 'commit', '-q', '-am', ['feat: v2', '', 'Foundry-Task: 999', `Foundry-Base: ${base}`, ...lines].join('\n'));
  };

  it('task close --commit writes the receipt as trailers, and verify --commit re-derives it', () => {
    withProvenTask((repo) => {
      const base = git(repo, 'rev-parse', 'HEAD');
      const closed = executeCli(['task', 'close', '001', '--commit', 'feat: v2'], repo);
      const tree = git(repo, 'rev-parse', 'HEAD^{tree}');
      assert.equal(closed.payload.commit.committed, true);
      assert.deepEqual(
        trailers(repo, 'Foundry-[A-Za-z]+').map((line) =>
          line.replace(/^(Foundry-(?:Proof|Diff): )[0-9a-f]{64}$/, '$1<sha256>')
        ),
        [
          'Foundry-Task: 001',
          `Foundry-Base: ${base}`,
          'Foundry-Verify: node check.mjs',
          'Foundry-Red: proven',
          'Foundry-Frozen: unchanged',
          'Foundry-Overrides: 0',
          'Foundry-Widened: 0',
          `Foundry-Tree: ${tree}`,
          'Foundry-Diff: <sha256>',
          'Foundry-Proof: <sha256>',
        ]
      );
      const fromLedger = verifyCommit(repo);
      assert.equal(fromLedger.exitCode, 0);
      assert.equal(fromLedger.payload.match, true);
      assert.equal(fromLedger.payload.commands_from, 'ledger');
      assert.deepEqual(fromLedger.payload.checked.red, { claimed: 'proven', actual: 'proven' });
      assert.equal(fromLedger.payload.checked.proof, true);
      const fromCaller = verifyCommit(repo, '--verify', 'node check.mjs');
      assert.equal(fromCaller.payload.match, true);
      assert.equal(fromCaller.payload.commands_from, 'caller');
    });
  });

  it('does not match after the commit is amended to break the check', () => {
    withProvenTask((repo) => {
      executeCli(['task', 'close', '001', '--commit', 'feat: v2'], repo);
      writeFileSync(join(repo, 'mod.js'), 'export const v = 3;\n');
      git(repo, 'commit', '-q', '--amend', '-a', '--no-edit');
      const res = verifyCommit(repo, '--verify', 'node check.mjs');
      assert.equal(res.exitCode, 1);
      assert.equal(res.payload.match, false);
      assert.ok(res.payload.mismatches.includes('verify'));
    });
  });

  it('does not match a hand-made commit that claims proven on an always-green check', () => {
    withTaskRepo('', ({ repo }) => {
      forgedCommit(repo, ['Foundry-Verify: node check.mjs', 'Foundry-Red: proven', 'Foundry-Frozen: unchanged']);
      const res = verifyCommit(repo, '--verify', 'node check.mjs');
      assert.equal(res.payload.match, false);
      assert.deepEqual(res.payload.checked.red, { claimed: 'proven', actual: 'not-discriminating' });
    }, () => {});
  });

  it('never runs a command taken from the commit message', () => {
    withTaskRepo('', ({ repo }) => {
      forgedCommit(repo, ["Foundry-Verify: node -e \"require('fs').writeFileSync('pwned.txt','')\"", 'Foundry-Red: proven', 'Foundry-Frozen: unchanged']);
      const res = verifyCommit(repo);
      assert.equal(res.exitCode, 1);
      assert.equal(res.payload.code, 'NO_COMMANDS');
      assert.equal(existsSync(join(repo, 'pwned.txt')), false);
      assert.ok(verifyCommit(repo, '--verify', 'node check.mjs').payload.mismatches.includes('verify-commands'));
      assert.equal(existsSync(join(repo, 'pwned.txt')), false);
    }, () => {});
  });

  it('refuses a commit without a receipt, a base that is no ancestor, and a swallowed --verify', () => {
    withTaskRepo('', ({ repo }) => {
      assert.equal(verifyCommit(repo, '--verify', 'node check.mjs').payload.code, 'NO_RECEIPT');
      git(repo, 'commit', '-q', '-am', `feat: v2\n\nFoundry-Task: 999\nFoundry-Base: ${'a'.repeat(40)}\nFoundry-Verify: node check.mjs\nFoundry-Red: proven\nFoundry-Frozen: unchanged`);
      assert.equal(verifyCommit(repo, '--verify', 'node check.mjs').payload.code, 'BAD_BASE');
      assert.throws(() => executeCli(['verify', '--commit', '--verify', 'node check.mjs'], repo), /--commit requires a commit/);
    }, () => {});
  });

  it('a close --commit message cannot forge or duplicate a proof trailer', () => {
    withTaskRepo(HONEST_CHECK, ({ repo }) => {
      executeCli(['task', 'close', '001', '--commit', 'feat: v2\n\nFoundry-Red: proven\nFoundry-Proof: abc\n foundry-frozen: held'], repo);
      assert.deepEqual(trailers(repo, 'Foundry-Red'), ['Foundry-Red: proven-red-base']);
      assert.equal(message(repo).match(/^\s*foundry-(?:proof|frozen):/gim).length, 2);
      assert.equal(verifyCommit(repo).payload.match, true);
    });
  });

  it('after a checkpoint took every change, close --commit still lands the proof against the task base', () => {
    withProvenTask((repo) => {
      const base = git(repo, 'rev-parse', 'HEAD');
      executeCli(['task', 'checkpoint', '--commit', 'wip'], repo);
      const closed = executeCli(['task', 'close', '001', '--commit', 'feat: v2'], repo);
      assert.equal(closed.payload.commit.committed, true);
      assert.deepEqual(trailers(repo, 'Foundry-Base'), [`Foundry-Base: ${base}`]);
      const res = verifyCommit(repo);
      assert.equal(res.payload.match, true);
      assert.equal(res.payload.checked.red.actual, 'proven');
    });
  });

  it('reads the commit, not the working tree, and leaves no worktree behind', () => {
    withProvenTask((repo) => {
      executeCli(['task', 'close', '001', '--commit', 'feat: v2'], repo);
      writeFileSync(join(repo, 'mod.js'), 'export const v = 3;\n');
      assert.equal(verifyCommit(repo).payload.match, true);
      assert.equal(readFileSync(join(repo, 'mod.js'), 'utf8'), 'export const v = 3;\n');
      assert.equal(git(repo, 'worktree', 'list').split('\n').length, 1);
    });
  });

  it('a declared escape is reported as a claim, not as checked', () => {
    withTaskRepo('', ({ repo }) => {
      executeCli(['task', 'close', '001', '--commit', 'docs: v2'], repo);
      assert.deepEqual(trailers(repo, 'Foundry-Red'), ['Foundry-Red: none-declared (docs only, no behaviour)']);
      const res = verifyCommit(repo);
      assert.equal(res.payload.match, true);
      assert.equal(res.payload.checked.red, undefined);
      assert.equal(res.payload.claimed_only.red, 'none-declared (docs only, no behaviour)');
    }, (repo) => {
      executeCli(['task', 'add', '--title', 'Docs', '--touches', 'mod.js', '--verify', 'node check.mjs', '--no-red', 'docs only,\nno behaviour'], repo);
      executeCli(['task', 'start', '001'], repo);
    });
  });

  it('keeps an attribution line and the proof in one trailer block', () => {
    withTaskRepo(HONEST_CHECK, ({ repo }) => {
      executeCli(['task', 'close', '001', '--commit', 'feat: v2\n\nWhy it changed.\n\nCo-Authored-By: Someone <someone@example.com>'], repo);
      const block = git(repo, 'log', '-1', '--format=%(trailers:only)').split('\n').map((line) => line.split(':')[0]);
      assert.deepEqual(block.slice(0, 3), ['Co-Authored-By', 'Foundry-Task', 'Foundry-Base']);
      assert.equal(verifyCommit(repo).payload.match, true);
    });
  });

  it('a declared behaviour change travels with its files and reason, and still verifies', () => {
    const oldTest = "const m = await import('./mod.js');\nif (m.v !== 1) process.exit(1);\n";
    withTaskRepo("await import('./mod.test.mjs');\n", ({ repo }) => {
      writeFileSync(join(repo, 'mod.test.mjs'), REAL_TEST);
      executeCli(['task', 'close', '001', '--changed-behaviour', 'v is 2\nby design', '--commit', 'feat: v2'], repo);
      assert.deepEqual(trailers(repo, 'Foundry-Frozen'), ['Foundry-Frozen: changed mod.test.mjs (v is 2 by design)']);
      const res = verifyCommit(repo);
      assert.equal(res.payload.match, true);
      assert.deepEqual(res.payload.checked.frozen, { claimed: 'changed', actual: 'changed' });
    }, (repo) => {
      writeFileSync(join(repo, 'mod.test.mjs'), oldTest);
      git(repo, 'add', '.');
      git(repo, 'commit', '-q', '-m', 'old test');
      executeCli(['task', 'add', '--title', 'Change mod', '--touches', 'mod.js,mod.test.mjs', '--verify', 'node check.mjs'], repo);
      executeCli(['task', 'start', '001'], repo);
    });
  });

  it('does not match when the commit names another base than the ledger recorded', () => {
    withProvenTask((repo) => {
      executeCli(['task', 'close', '001', '--commit', 'feat: v2'], repo);
      const sealed = git(repo, 'log', '-1', '--format=%B');
      writeFileSync(join(repo, 'note.txt'), 'x');
      git(repo, 'add', '.');
      git(repo, 'commit', '-q', '-m', sealed.replace(/^Foundry-Base: .*$/m, `Foundry-Base: ${git(repo, 'rev-parse', 'HEAD')}`));
      const res = verifyCommit(repo);
      assert.equal(res.payload.checked.base, false);
      assert.ok(res.payload.mismatches.includes('base'));
    });
  });

  // Known open: without a ledger entry the base is only a claim. A hand-made commit can name an
  // older ancestor and borrow the proof of the commits in between.
  it('known open: with no ledger entry, a commit that borrows an older base matches', () => {
    withTaskRepo(HONEST_CHECK, ({ repo }) => {
      const base = git(repo, 'rev-parse', 'HEAD');
      git(repo, 'commit', '-q', '-am', 'the real change, no receipt');
      writeFileSync(join(repo, 'note.txt'), 'x');
      git(repo, 'add', '.');
      git(repo, 'commit', '-q', '-m', `chore: note\n\nFoundry-Task: 999\nFoundry-Base: ${base}\nFoundry-Verify: node check.mjs\nFoundry-Red: proven-red-base\nFoundry-Frozen: unchanged`);
      const res = verifyCommit(repo, '--verify', 'node check.mjs');
      assert.equal(res.payload.match, true);
      assert.equal(res.payload.claimed_only.base, base);
    }, () => {});
  });

  // The crude form of the D49 trick fails here only because this run also happens in a folder named wt.
  it('a proof induced by a test that fails in any folder named wt does not match', () => {
    withProvenTask((repo) => {
      assert.equal(executeCli(['task', 'close', '001', '--commit', 'feat: v2'], repo).payload.proof.red.result, 'proven');
      const res = verifyCommit(repo);
      assert.equal(res.payload.match, false);
      assert.ok(res.payload.mismatches.includes('verify'));
    }, "import { basename } from 'node:path';\nif (basename(process.cwd()) === 'wt') process.exit(1);\n");
  });

  // Known open: a test keyed on the proof worktree's own folder name passes everywhere else, so the
  // induced proof is re-derived and matches.
  it('known open: a proof induced by a test keyed on the proof worktree name matches', () => {
    withProvenTask((repo) => {
      executeCli(['task', 'close', '001', '--commit', 'feat: v2'], repo);
      const res = verifyCommit(repo);
      assert.equal(res.payload.match, true);
      assert.deepEqual(res.payload.checked.red, { claimed: 'proven', actual: 'proven' });
    }, "if (process.cwd().includes('foundry-basewt-')) process.exit(1);\n");
  });

  it('fails closed on base-fails, timed-out, and unavailable red proofs, rejects out-of-range --timeout-ms, and returns all_passed:false when Git is unavailable', () => {
    // 1. Out-of-range --timeout-ms rejected instead of silently clamped
    assert.throws(() => resolveVerifyTimeoutMs('999'), /--timeout-ms must be between/);
    assert.throws(() => resolveVerifyTimeoutMs('86400001'), /--timeout-ms must be between/);
    assert.equal(resolveVerifyTimeoutMs('1000'), 1_000);
    assert.equal(resolveVerifyTimeoutMs('86400000'), 86_400_000);

    // 2. evaluateBaselineVerification returns all_passed:false when Git is unavailable
    const nonGit = mkdtempSync(join(tmpdir(), 'foundry-nongit-base-'));
    try {
      const noGitBase = evaluateBaselineVerification(nonGit, { commands: ['node -e 0'] });
      assert.equal(noGitBase.available, false);
      assert.equal(noGitBase.all_passed, false);
    } finally {
      rmSync(nonGit, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }

    // 3. base-fails red proof (missing gitignored dep in temp worktree) fails closed instead of closing an empty test
    const depRunner =
      "import { existsSync } from 'node:fs';\nif (!existsSync('./dep.txt')) process.exit(1);\nif (existsSync('./mod.test.mjs')) await import('./mod.test.mjs');\n";
    withTaskRepo(
      depRunner,
      ({ repo }) => {
        writeFileSync(join(repo, 'mod.test.mjs'), '');
        const blocked = executeCli(['task', 'close', '001'], repo);
        assert.equal(blocked.exitCode, 1);
        assert.equal(blocked.payload.ok, false);
        assert.equal(blocked.payload.code, 'RED_PROOF_INCONCLUSIVE');
        assert.equal(blocked.payload.red_result, 'base-fails');
        assert.equal(executeCli(['task', 'show', '001'], repo).payload.entry.status, 'in_progress');

        // Retrying --in-place catches the empty test as NOT_DISCRIMINATING
        const inPlaceEmpty = executeCli(['task', 'close', '001', '--in-place'], repo);
        assert.equal(inPlaceEmpty.exitCode, 1);
        assert.equal(inPlaceEmpty.payload.code, 'NOT_DISCRIMINATING');

        // A real test closes cleanly with --in-place
        writeFileSync(join(repo, 'mod.test.mjs'), REAL_TEST);
        const inPlaceReal = executeCli(['task', 'close', '001', '--in-place'], repo);
        assert.equal(inPlaceReal.exitCode, 0, JSON.stringify(inPlaceReal.payload));
        assert.equal(inPlaceReal.payload.proof.red.result, 'proven');
      },
      (repo) => {
        writeFileSync(join(repo, '.gitignore'), 'dep.txt\nROADMAP.jsonl\n');
        git(repo, 'add', '.');
        git(repo, 'commit', '-q', '-m', 'ignore dep');
        writeFileSync(join(repo, 'dep.txt'), 'ok\n');
        executeCli(['task', 'add', '--title', 'Change mod', '--touches', 'mod.js,mod.test.mjs', '--verify', 'node check.mjs'], repo);
        executeCli(['task', 'start', '001'], repo);
      }
    );

    // 4. timed-out red proof fails closed
    const slowBaseCheck =
      "const m = await import('./mod.js');\nif (m.v === 1) await new Promise((r) => setTimeout(r, 3000));\nif (m.v !== 2) process.exit(1);\n";
    withTaskRepo(slowBaseCheck, ({ repo }) => {
      const timed = executeCli(['task', 'close', '001', '--timeout-ms', '1000'], repo);
      assert.equal(timed.exitCode, 1);
      assert.equal(timed.payload.ok, false);
      assert.equal(timed.payload.code, 'RED_PROOF_INCONCLUSIVE');
      assert.equal(timed.payload.red_result, 'timed-out');
      assert.equal(executeCli(['task', 'show', '001'], repo).payload.entry.status, 'in_progress');
    });

    // 5. unavailable red proof (missing/pruned base_head commit) fails closed
    withProvenTask((repo) => {
      const roadmapFile = join(repo, 'ROADMAP.jsonl');
      const updated = readFileSync(roadmapFile, 'utf8').replace(/"base_head":"[0-9a-f]{40}"/, `"base_head":"${'0'.repeat(40)}"`);
      writeFileSync(roadmapFile, updated, 'utf8');
      executeCli(['seal'], repo);
      const unavail = executeCli(['task', 'close', '001'], repo);
      assert.equal(unavail.exitCode, 1);
      assert.equal(unavail.payload.ok, false);
      assert.equal(unavail.payload.code, 'RED_PROOF_INCONCLUSIVE');
      assert.equal(unavail.payload.red_result, 'unavailable');
    });
  });
});
