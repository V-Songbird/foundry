import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { executeCli } from '../cli/foundry.mjs';
import { collectFileMutants, parseUnifiedChangedLines, sampleMutantsDeterministically } from '../lib/mutator.mjs';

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
});
