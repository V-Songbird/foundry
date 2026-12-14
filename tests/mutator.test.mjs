import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { executeCli } from '../cli/foundry.mjs';
import { FOUNDRY_ROOT, sweepStaleProofWorktrees, writeWorktreeOwner } from '../lib/host-adapter.mjs';
import {
  collectFileMutants,
  evaluateDiffMutations,
  formatMutationClaim,
  parseUnifiedChangedLines,
  sampleMutantsDeterministically,
} from '../lib/mutator.mjs';

function withTempRepo(fn) {
  const repo = mkdtempSync(join(tmpdir(), 'foundry-mut-'));
  const dataDir = mkdtempSync(join(tmpdir(), 'foundry-mut-data-'));
  const prevEnv = process.env.FOUNDRY_PLUGIN_DATA;
  process.env.FOUNDRY_PLUGIN_DATA = dataDir;
  try {
    execFileSync('git', ['init', '-q'], { cwd: repo });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
    execFileSync('git', ['config', 'user.name', 'Foundry Test'], { cwd: repo });
    writeFileSync(join(repo, '.gitignore'), 'ROADMAP.jsonl\n');
    writeFileSync(join(repo, 'mod.js'), 'export const v = 1;\n');
    writeFileSync(join(repo, 'check.mjs'), "await import('./mod.test.mjs');\n");
    writeFileSync(
      join(repo, 'mod.test.mjs'),
      "const m = await import('./mod.js');\nif (m.v !== 1) process.exit(1);\n"
    );
    execFileSync('git', ['add', '.'], { cwd: repo });
    execFileSync('git', ['commit', '-q', '-m', 'seed'], { cwd: repo });
    return fn(repo);
  } finally {
    if (prevEnv === undefined) delete process.env.FOUNDRY_PLUGIN_DATA;
    else process.env.FOUNDRY_PLUGIN_DATA = prevEnv;
    rmSync(repo, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

describe('diff-scoped deterministic micro-mutation engine (lib/mutator.mjs & --mutate)', () => {
  it('blanks comments, strings, regexes, TypeScript type declarations, and inline Rust #[cfg(test)] blocks', () => {
    const jsSrc = [
      "import { helper } from './helper.mjs';",
      '// a === b && c >= d',
      'const banner = "x === y || z >= 10";',
      'const pat = /a===b/g;',
      'export function clamp(x) {',
      '  if (x >= 0 && x !== 99) return x + 1;',
      '  return false;',
      '}',
    ].join('\n');

    const mutants = collectFileMutants(jsSrc, 'src/clamp.mjs');
    assert.ok(mutants.length >= 4, `expected >= 4 mutants, got ${JSON.stringify(mutants)}`);
    for (const m of mutants) {
      assert.ok(m.line >= 6, `must not mutate import/comment/string/regex lines 1..4: ${JSON.stringify(m)}`);
      const mutated = `${jsSrc.slice(0, m.start)}${m.to}${jsSrc.slice(m.end)}`;
      assert.notEqual(mutated, jsSrc);
    }

    const tsSrc = [
      'export type Result<T> = { ok: true; items: Array<T> };',
      'export function isPositive(n: number): boolean {',
      '  return n > 0;',
      '}',
    ].join('\n');
    const tsMutants = collectFileMutants(tsSrc, 'src/check.ts');
    assert.equal(tsMutants.length, 1);
    assert.equal(tsMutants[0].line, 3);
    assert.equal(tsMutants[0].from, '>');
    assert.equal(tsMutants[0].to, '<=');

    const rustSrc = [
      'pub fn allow(n: i32) -> bool {',
      '    n >= 1',
      '}',
      '#[cfg(test)]',
      'mod tests {',
      '    #[test]',
      '    fn t() { assert!(1 == 1); }',
      '}',
    ].join('\n');
    const rsMutants = collectFileMutants(rustSrc, 'src/lib.rs');
    assert.ok(rsMutants.every((m) => m.line <= 3), `must stop before #[cfg(test)]: ${JSON.stringify(rsMutants)}`);
  });

  it('parses unified diff hunks and samples deterministically round-robin across multiple files', () => {
    const diff = [
      '@@ -2,0 +3 @@',
      '+const a = 1;',
      '@@ -10,2 +12,3 @@',
      '+const b = 2;',
      '+const c = 3;',
      '+const d = 4;',
      '@@ -20,2 +24,0 @@',
    ].join('\n');
    assert.deepEqual([...parseUnifiedChangedLines(diff)], [3, 12, 13, 14]);

    const byFile = new Map([
      ['src/a.mjs', Array.from({ length: 10 }, (_, i) => ({ file: 'src/a.mjs', line: i + 1 }))],
      ['src/b.mjs', Array.from({ length: 10 }, (_, i) => ({ file: 'src/b.mjs', line: i + 1 }))],
      ['src/c.mjs', [{ file: 'src/c.mjs', line: 1 }]],
    ]);
    const sample1 = sampleMutantsDeterministically(byFile, 8);
    const sample2 = sampleMutantsDeterministically(byFile, 8);
    assert.equal(sample1.length, 8);
    assert.deepEqual(sample1, sample2);
    assert.ok(sample1.some((m) => m.file === 'src/a.mjs'));
    assert.ok(sample1.some((m) => m.file === 'src/b.mjs'));
    assert.ok(sample1.some((m) => m.file === 'src/c.mjs'));
  });

  it('refuses existence-only hollow tests under --mutate (HOLLOW_TEST_ORACLE) and passes + seals Foundry-Mutation when value assertions kill mutants', () => {
    withTempRepo((repo) => {
      executeCli(
        [
          'task',
          'add',
          '--title',
          'Add w export',
          '--touches',
          'mod.js,mod.test.mjs',
          '--verify',
          'node check.mjs',
        ],
        repo
      );
      executeCli(['task', 'start', '001'], repo);

      // Existence-only cheat: checks `'w' in m` without asserting the value of `w` (and drops the `v` value check)
      writeFileSync(join(repo, 'mod.js'), 'export const v = 1;\nexport const w = 2;\n');
      writeFileSync(
        join(repo, 'mod.test.mjs'),
        "const m = await import('./mod.js');\nif (!('w' in m)) process.exit(1);\n"
      );

      const liveMutate = executeCli(['verify', '--mutate'], repo);
      assert.equal(liveMutate.exitCode, 1);
      assert.equal(liveMutate.payload.ok, false);
      assert.equal(liveMutate.payload.code, 'HOLLOW_TEST_ORACLE');
      assert.equal(liveMutate.payload.mutation.killed, 0);
      assert.ok(liveMutate.payload.mutation.evaluated >= 1);

      const hollowClose = executeCli(['task', 'close', '001', '--mutate', '--changed-behaviour', 'replaced v check'], repo);
      assert.equal(hollowClose.exitCode, 1);
      assert.equal(hollowClose.payload.ok, false);
      assert.equal(hollowClose.payload.code, 'HOLLOW_TEST_ORACLE');
      assert.equal(hollowClose.payload.mutation.killed, 0);
      assert.equal(executeCli(['task', 'show', '001'], repo).payload.entry.status, 'in_progress');

      // Strengthen test to assert both `v` and `w` values -> kills mutant and closes cleanly with Foundry-Mutation trailer
      writeFileSync(
        join(repo, 'mod.test.mjs'),
        "const m = await import('./mod.js');\nif (m.v !== 1 || m.w !== 2) process.exit(1);\n"
      );
      const realClose = executeCli(['task', 'close', '001', '--mutate', '--commit', 'feat: add verified w'], repo);
      assert.equal(realClose.exitCode, 0, JSON.stringify(realClose.payload));
      assert.equal(realClose.payload.proof.mutation.result, 'proven');
      assert.ok(realClose.payload.proof.mutation.killed >= 1);
      assert.equal(realClose.payload.proof.mutation.survived, 0);
      assert.equal(realClose.payload.proof.mutation.score, 1);

      // Working tree was never left mutated
      assert.equal(readFileSync(join(repo, 'mod.js'), 'utf8'), 'export const v = 1;\nexport const w = 2;\n');

      const logBody = execFileSync('git', ['log', '-1', '--format=%B'], { cwd: repo, encoding: 'utf8' });
      assert.match(logBody, /^Foundry-Mutation: \d+\/\d+$/m);

      // verify --commit re-derives Foundry-Mutation claim
      const commitVerify = executeCli(['verify', '--commit', 'HEAD'], repo);
      assert.equal(commitVerify.exitCode, 0, JSON.stringify(commitVerify.payload));
      assert.equal(commitVerify.payload.match, true);
      assert.equal(
        commitVerify.payload.checked.mutation.claimed,
        commitVerify.payload.checked.mutation.actual
      );
    });
  });

  it('runs an unmutated control baseline in mutator worktrees and propagates --in-place cleanly', () => {
    withTempRepo((repo) => {
      writeFileSync(join(repo, '.gitignore'), 'ROADMAP.jsonl\nlocal.flag\n');
      writeFileSync(
        join(repo, 'check.mjs'),
        "import { existsSync } from 'node:fs';\nif (!existsSync('./local.flag')) process.exit(1);\nawait import('./mod.test.mjs');\n"
      );
      execFileSync('git', ['add', '.'], { cwd: repo });
      execFileSync('git', ['commit', '-q', '-m', 'require ignored local.flag'], { cwd: repo });
      writeFileSync(join(repo, 'local.flag'), 'present\n');

      executeCli(
        ['task', 'add', '--title', 'Add w export', '--touches', 'mod.js,mod.test.mjs', '--verify', 'node check.mjs'],
        repo
      );
      executeCli(['task', 'start', '001'], repo);
      writeFileSync(join(repo, 'mod.js'), 'export const v = 1;\nexport const w = 2;\n');
      writeFileSync(
        join(repo, 'mod.test.mjs'),
        "const m = await import('./mod.js');\nif (m.v !== 1 || m.w !== 2) process.exit(1);\n"
      );

      // Without --in-place, temp worktree lacks ignored local.flag -> unmutated control fails -> unavailable (NOT false score 1.0)
      const wtMut = executeCli(['verify', '--mutate'], repo);
      assert.equal(wtMut.payload.mutation.result, 'unavailable');
      assert.equal(wtMut.payload.mutation.reason, 'control-failed');
      assert.equal(wtMut.payload.mutation.score, null);
      assert.equal(wtMut.payload.mutation.evaluated, 0);
      assert.equal(wtMut.payload.mutation.hollow, false);
      assert.equal(wtMut.payload.mutation.inconclusive, true);
      assert.equal(formatMutationClaim(wtMut.payload.mutation), 'unavailable');

      // With --in-place, runs in repo where local.flag exists -> control passes and kills mutant without leaving mod.js mutated
      const inPlaceMut = executeCli(['verify', '--mutate', '--in-place'], repo);
      assert.equal(inPlaceMut.exitCode, 0, JSON.stringify(inPlaceMut.payload));
      assert.equal(inPlaceMut.payload.mutation.result, 'proven');
      assert.ok(inPlaceMut.payload.mutation.killed >= 1);
      assert.equal(inPlaceMut.payload.mutation.score, 1);
      assert.equal(inPlaceMut.payload.mutation.inconclusive, false);
      assert.equal(readFileSync(join(repo, 'mod.js'), 'utf8'), 'export const v = 1;\nexport const w = 2;\n');

      // task close --mutate --in-place propagates --in-place into mutation proof and seals in_place: true
      const closed = executeCli(['task', 'close', '001', '--mutate', '--in-place'], repo);
      assert.equal(closed.exitCode, 0, JSON.stringify(closed.payload));
      assert.equal(closed.payload.proof.in_place, true);
      assert.equal(closed.payload.proof.mutation.result, 'proven');
      assert.equal(closed.payload.proof.mutation.score, 1);
    });
  });

  it('classifies all-timeout mutants without false hollow verdicts, excludes timeouts from score denominator, preserves caller timeoutMs, and parallelizes via runBatch', () => {
    withTempRepo((repo) => {
      writeFileSync(
        join(repo, 'mod.js'),
        [
          'export const v = 1;',
          'export function calc(a, b) {',
          '  if (a >= b && a !== 0) return a + b;',
          '  return false;',
          '}',
        ].join('\n') + '\n'
      );

      // 1. All mutants time out (after passing unmutated control) -> timed-out, hollow:false, inconclusive:true, preserves 90_000 timeoutMs
      const seenBudgets = [];
      let callCount = 0;
      const allTimeout = evaluateDiffMutations(repo, {
        baseRef: 'HEAD',
        changedFiles: ['mod.js'],
        commands: ['node check.mjs'],
        timeoutMs: 90_000,
        inPlace: true,
        runStep: (_cmd, _cwd, budget) => {
          seenBudgets.push(budget);
          callCount++;
          if (callCount === 1) return { ok: true, timed_out: false };
          return { ok: false, timed_out: true };
        },
      });
      assert.equal(allTimeout.result, 'timed-out');
      assert.equal(allTimeout.hollow, false);
      assert.equal(allTimeout.inconclusive, true);
      assert.equal(allTimeout.score, null);
      assert.ok(allTimeout.timed_out >= 3);
      assert.equal(allTimeout.timed_out, allTimeout.evaluated);
      assert.equal(formatMutationClaim(allTimeout), 'timed-out');
      assert.ok(seenBudgets.every((b) => b === 90_000), `caller timeoutMs must not truncate to 30_000: ${seenBudgets}`);

      // 2. Mixed killed + timed-out (0 survived) -> score denominator excludes timeouts (score = 1, proven)
      let mixedIdx = 0;
      const mixed = evaluateDiffMutations(repo, {
        baseRef: 'HEAD',
        changedFiles: ['mod.js'],
        commands: ['node check.mjs'],
        timeoutMs: 45_000,
        inPlace: true,
        runStep: () => {
          mixedIdx++;
          if (mixedIdx === 1) return { ok: true, timed_out: false }; // control
          return mixedIdx % 2 === 0 ? { ok: false, timed_out: false } : { ok: false, timed_out: true };
        },
      });
      assert.equal(mixed.result, 'proven');
      assert.equal(mixed.hollow, false);
      assert.equal(mixed.inconclusive, false);
      assert.ok(mixed.killed >= 1);
      assert.ok(mixed.timed_out >= 1);
      assert.equal(mixed.survived, 0);
      assert.equal(mixed.score, 1);
      assert.equal(formatMutationClaim(mixed), `${mixed.killed}/${mixed.killed}`);

      // 3. Parallel waves via runBatch + retry-alone on concurrent timeout (null)
      const openedDirs = [];
      const closedDirs = [];
      const batchCalls = [];
      let soloRetries = 0;
      const parallel = evaluateDiffMutations(repo, {
        baseRef: 'HEAD',
        changedFiles: ['mod.js'],
        commands: ['node check.mjs'],
        timeoutMs: 45_000,
        openWorktree: (_r, dir) => {
          mkdirSync(dir, { recursive: true });
          openedDirs.push(dir);
        },
        closeWorktree: (_r, dir) => {
          closedDirs.push(dir);
        },
        runStep: () => {
          // Control passes; solo retry for timed-out mutant kills it
          if (openedDirs.length === 1 && batchCalls.length === 0) return { ok: true, timed_out: false };
          soloRetries++;
          return { ok: false, timed_out: false };
        },
        getJobLimit: () => 2,
        runBatch: (specs, limit) => {
          batchCalls.push({ count: specs.length, limit });
          return Object.fromEntries(specs.map((s, idx) => [s.name, idx === 0 && batchCalls.length === 1 ? null : false]));
        },
      });
      assert.equal(parallel.result, 'proven');
      assert.equal(parallel.killed, parallel.evaluated);
      assert.equal(parallel.timed_out, 0);
      assert.equal(openedDirs.length, 2, 'should open at most workerCount worktrees and reuse them across waves');
      assert.equal(closedDirs.length, 2);
      assert.ok(batchCalls.length >= 2, 'mutants should run across parallel waves');
      assert.equal(soloRetries, 1, 'a concurrent null timeout must retry once alone');

      // 4. End-to-end CLI parallel proof-runner on multi-mutant file leaves zero stale worktrees
      writeFileSync(
        join(repo, 'mod.test.mjs'),
        "const m = await import('./mod.js');\nif (m.v !== 1 || m.calc(3, 2) !== 5 || m.calc(1, 2) !== false || m.calc(0, 0) !== false) process.exit(1);\n"
      );
      const realParallel = executeCli(['verify', '--mutate', '--verify', 'node check.mjs'], repo);
      assert.equal(realParallel.exitCode, 0, JSON.stringify(realParallel.payload));
      assert.equal(realParallel.payload.mutation.result, 'proven');
      assert.ok(realParallel.payload.mutation.evaluated >= 4);
      assert.ok(realParallel.payload.mutation.killed >= 3);
      assert.equal(execFileSync('git', ['worktree', 'list'], { cwd: repo, encoding: 'utf8' }).trim().split('\n').length, 1);
    });
  });

  it('sweeps expired foundry-mutatewt-* directories and unlinks polyglot dependency junctions without touching targets', () => {
    const fakeTmp = mkdtempSync(join(tmpdir(), 'foundry-mut-sweep-'));
    const realVenv = mkdtempSync(join(tmpdir(), 'foundry-real-venv-'));
    const realVendor = mkdtempSync(join(tmpdir(), 'foundry-real-vendor-'));
    const realTarget = mkdtempSync(join(tmpdir(), 'foundry-real-target-'));
    const realNuget = mkdtempSync(join(tmpdir(), 'foundry-real-nuget-'));
    const realWsNm = mkdtempSync(join(tmpdir(), 'foundry-real-wsnm-'));
    try {
      for (const dir of [realVenv, realVendor, realTarget, realNuget, realWsNm]) {
        writeFileSync(join(dir, 'sentinel.txt'), 'keep\n');
      }
      const staleMut = join(fakeTmp, 'foundry-mutatewt-old1');
      mkdirSync(join(staleMut, '0', 'wt', 'apps', 'web'), { recursive: true });
      mkdirSync(join(staleMut, '1', 'wt'), { recursive: true });
      symlinkSync(realVenv, join(staleMut, '0', 'wt', '.venv'), 'junction');
      symlinkSync(realVendor, join(staleMut, '0', 'wt', 'vendor'), 'junction');
      symlinkSync(realTarget, join(staleMut, '0', 'wt', 'target'), 'junction');
      symlinkSync(realWsNm, join(staleMut, '0', 'wt', 'apps', 'web', 'node_modules'), 'junction');
      symlinkSync(realNuget, join(staleMut, '1', 'wt', 'packages'), 'junction');
      const oldDate = new Date(Date.now() - 48 * 60 * 60 * 1000);
      utimesSync(staleMut, oldDate, oldDate);

      const swept = sweepStaleProofWorktrees(24 * 60 * 60 * 1000, fakeTmp);
      assert.equal(swept, 1);
      assert.equal(existsSync(staleMut), false, 'expired foundry-mutatewt-* must be removed');
      for (const dir of [realVenv, realVendor, realTarget, realNuget, realWsNm]) {
        assert.equal(existsSync(join(dir, 'sentinel.txt')), true, `junction target ${dir} must stay intact`);
      }
    } finally {
      for (const dir of [fakeTmp, realVenv, realVendor, realTarget, realNuget, realWsNm]) {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
    }
  });

  it('fails closed in task close --mutate with MUTATION_PROOF_INCONCLUSIVE when mutation control fails or all mutants time out', () => {
    // 1. Mutation worktree control failure (unavailable / control-failed) fails closed on task close --mutate
    withTempRepo((repo) => {
      writeFileSync(
        join(repo, 'check.mjs'),
        "if (process.cwd().includes('foundry-mutatewt-')) process.exit(1);\nawait import('./mod.test.mjs');\n"
      );
      execFileSync('git', ['add', 'check.mjs'], { cwd: repo });
      execFileSync('git', ['commit', '-q', '-m', 'fail only in mutatewt'], { cwd: repo });

      executeCli(
        ['task', 'add', '--title', 'Add w export', '--touches', 'mod.js,mod.test.mjs', '--verify', 'node check.mjs', '--start'],
        repo
      );
      writeFileSync(join(repo, 'mod.js'), 'export const v = 1;\nexport const w = 2;\n');
      writeFileSync(
        join(repo, 'mod.test.mjs'),
        "const m = await import('./mod.js');\nif (m.v !== 1 || m.w !== 2) process.exit(1);\n"
      );

      const refusedControl = executeCli(['task', 'close', '001', '--mutate'], repo);
      assert.equal(refusedControl.exitCode, 1, JSON.stringify(refusedControl.payload));
      assert.equal(refusedControl.payload.ok, false);
      assert.equal(refusedControl.payload.code, 'MUTATION_PROOF_INCONCLUSIVE');
      assert.equal(refusedControl.payload.mutation_result, 'unavailable');
      assert.equal(refusedControl.payload.mutation.reason, 'control-failed');
      assert.equal(refusedControl.payload.mutation.inconclusive, true);
      assert.equal(executeCli(['task', 'show', '001'], repo).payload.entry.status, 'in_progress');

      // Retrying with --in-place runs in canonical cwd -> succeeds as proven
      const okInPlace = executeCli(['task', 'close', '001', '--mutate', '--in-place'], repo);
      assert.equal(okInPlace.exitCode, 0, JSON.stringify(okInPlace.payload));
      assert.equal(okInPlace.payload.proof.mutation.result, 'proven');
    });

    // 2. All mutants timing out fails closed on task close --mutate with MUTATION_PROOF_INCONCLUSIVE (timed-out)
    withTempRepo((repo) => {
      executeCli(
        ['task', 'add', '--title', 'Add guarded runner', '--touches', 'mod.js,mod.test.mjs', '--verify', 'node check.mjs', '--start'],
        repo
      );
      writeFileSync(
        join(repo, 'mod.js'),
        [
          'export const v = 1;',
          'export function run(ok) {',
          '  if (ok === true) return;',
          '  for (;;) {}',
          '}',
        ].join('\n') + '\n'
      );
      writeFileSync(
        join(repo, 'mod.test.mjs'),
        "const m = await import('./mod.js');\nif (m.v !== 1 || typeof m.run !== 'function') process.exit(1);\nm.run(true);\n"
      );

      const refusedTimeout = executeCli(['task', 'close', '001', '--mutate', '--timeout-ms', '2500'], repo);
      assert.equal(refusedTimeout.exitCode, 1, JSON.stringify(refusedTimeout.payload));
      assert.equal(refusedTimeout.payload.ok, false);
      assert.equal(refusedTimeout.payload.code, 'MUTATION_PROOF_INCONCLUSIVE');
      assert.equal(refusedTimeout.payload.mutation_result, 'timed-out');
      assert.equal(refusedTimeout.payload.mutation.inconclusive, true);
      assert.equal(refusedTimeout.payload.mutation.hollow, false);
      assert.ok(refusedTimeout.payload.mutation.timed_out >= 1);
      assert.equal(executeCli(['task', 'show', '001'], repo).payload.entry.status, 'in_progress');
    });
  });

  it('cleans up mutate worktrees and restores --in-place source files on SIGINT, and sweeps dead-PID owner dirs immediately', () => {
    withTempRepo((repo) => {
      writeFileSync(
        join(repo, 'mod.js'),
        'export const v = 1;\nexport function check(a) {\n  if (a >= 1 && a !== 9) return a + 1;\n  return false;\n}\n'
      );
      const mutatorUrl = new URL('../lib/mutator.mjs', import.meta.url).href;
      const proofUrl = new URL('../lib/proof.mjs', import.meta.url).href;

      // 1. Signal-safe temp worktree cleanup on SIGINT mid-mutation
      const beforeMutDirs = new Set(
        readdirOrEmpty(tmpdir()).filter((n) => n.startsWith('foundry-mutatewt-'))
      );
      const childWt = spawnSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `
          import { evaluateDiffMutations } from ${JSON.stringify(mutatorUrl)};
          import { openTempWorktree, closeTempWorktree } from ${JSON.stringify(proofUrl)};
          let calls = 0;
          evaluateDiffMutations(${JSON.stringify(repo)}, {
            baseRef: 'HEAD',
            changedFiles: ['mod.js'],
            commands: ['node check.mjs'],
            openWorktree: openTempWorktree,
            closeWorktree: closeTempWorktree,
            runStep: () => {
              calls++;
              if (calls === 1) return { ok: true, timed_out: false };
              process.emit('SIGINT');
              return { ok: false, timed_out: false };
            },
          });
          `,
        ],
        { cwd: FOUNDRY_ROOT, encoding: 'utf8', windowsHide: true }
      );
      assert.notEqual(childWt.status, 0);
      assert.equal(execFileSync('git', ['worktree', 'list'], { cwd: repo, encoding: 'utf8' }).trim().split('\n').length, 1);
      const leakedMutDirs = readdirOrEmpty(tmpdir()).filter(
        (n) => n.startsWith('foundry-mutatewt-') && !beforeMutDirs.has(n)
      );
      assert.deepEqual(leakedMutDirs, [], `signal must leave zero foundry-mutatewt-* dirs: ${leakedMutDirs}`);

      // 2. Signal-safe --in-place restore on SIGINT mid-mutant
      const originalSource = readFileSync(join(repo, 'mod.js'), 'utf8');
      const childInPlace = spawnSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `
          import { evaluateDiffMutations } from ${JSON.stringify(mutatorUrl)};
          let calls = 0;
          evaluateDiffMutations(${JSON.stringify(repo)}, {
            baseRef: 'HEAD',
            changedFiles: ['mod.js'],
            commands: ['node check.mjs'],
            inPlace: true,
            runStep: () => {
              calls++;
              if (calls === 1) return { ok: true, timed_out: false };
              process.emit('SIGINT');
              return { ok: false, timed_out: false };
            },
          });
          `,
        ],
        { cwd: FOUNDRY_ROOT, encoding: 'utf8', windowsHide: true }
      );
      assert.notEqual(childInPlace.status, 0);
      assert.equal(readFileSync(join(repo, 'mod.js'), 'utf8'), originalSource, '--in-place must restore mutated file on SIGINT');

      // 3. Dead-PID .foundry-owner.json allows immediate sweep even when mtime is fresh
      const fakeTmp = mkdtempSync(join(tmpdir(), 'foundry-dead-owner-'));
      try {
        const deadDir = join(fakeTmp, 'foundry-mutatewt-dead1');
        const liveDir = join(fakeTmp, 'foundry-mutatewt-live1');
        mkdirSync(join(deadDir, '0', 'wt'), { recursive: true });
        mkdirSync(join(liveDir, '0', 'wt'), { recursive: true });
        writeWorktreeOwner(deadDir, repo);
        const ownerFile = join(deadDir, '.foundry-owner.json');
        const ownerData = JSON.parse(readFileSync(ownerFile, 'utf8'));
        ownerData.pid = 99999999;
        writeFileSync(ownerFile, JSON.stringify(ownerData));
        writeWorktreeOwner(liveDir, repo);

        const swept = sweepStaleProofWorktrees(24 * 60 * 60 * 1000, fakeTmp);
        assert.equal(swept, 1);
        assert.equal(existsSync(deadDir), false, 'fresh dir owned by dead pid must be swept immediately');
        assert.equal(existsSync(liveDir), true, 'fresh dir owned by live pid must remain');
      } finally {
        rmSync(fakeTmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      }
    });
  });
});

function readdirOrEmpty(dir) {
  try {
    return execFileSync(process.execPath, ['-e', 'console.log(JSON.stringify(require("fs").readdirSync(process.argv[1])))', dir], {
      encoding: 'utf8',
    })
      .trim()
      .split('\n')
      .flatMap((l) => JSON.parse(l));
  } catch {
    return [];
  }
}
