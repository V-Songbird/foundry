import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { executeCli } from '../cli/foundry.mjs';

function withPolyglotRepo(fn) {
  const repo = mkdtempSync(join(tmpdir(), 'foundry-poly-'));
  const dataDir = mkdtempSync(join(tmpdir(), 'foundry-poly-data-'));
  const prevEnv = process.env.FOUNDRY_PLUGIN_DATA;
  process.env.FOUNDRY_PLUGIN_DATA = dataDir;
  try {
    execFileSync('git', ['init', '-q'], { cwd: repo });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
    execFileSync('git', ['config', 'user.name', 'Foundry Test'], { cwd: repo });
    writeFileSync(
      join(repo, '.gitignore'),
      ['ROADMAP.jsonl', '.venv/', 'vendor/', 'target/', 'packages/*/node_modules/'].join('\n') + '\n'
    );
    writeFileSync(join(repo, 'Cargo.toml'), '[package]\nname = "demo"\nversion = "0.1.0"\n');
    mkdirSync(join(repo, 'packages', 'pkg-a', 'src'), { recursive: true });
    writeFileSync(join(repo, 'packages', 'pkg-a', 'src', 'calc.mjs'), 'export const scale = 2;\n');
    writeFileSync(
      join(repo, 'check.mjs'),
      [
        "import { existsSync, readFileSync } from 'node:fs';",
        "if (!existsSync('./.venv/lib/dep.txt')) process.exit(11);",
        "if (!existsSync('./vendor/mod.txt')) process.exit(12);",
        "if (!existsSync('./target/cache.txt')) process.exit(13);",
        "if (readFileSync('./packages/pkg-a/node_modules/helper/val.txt', 'utf8').trim() !== 'ok') process.exit(14);",
        "if (existsSync('./calc.test.mjs')) await import('./calc.test.mjs');",
      ].join('\n') + '\n'
    );
    execFileSync('git', ['add', '.'], { cwd: repo });
    execFileSync('git', ['commit', '-q', '-m', 'seed polyglot'], { cwd: repo });

    // Populate gitignored ecosystem caches in the primary checkout only
    mkdirSync(join(repo, '.venv', 'lib'), { recursive: true });
    writeFileSync(join(repo, '.venv', 'lib', 'dep.txt'), 'py-dep\n');
    mkdirSync(join(repo, 'vendor'), { recursive: true });
    writeFileSync(join(repo, 'vendor', 'mod.txt'), 'go-vendor\n');
    mkdirSync(join(repo, 'target'), { recursive: true });
    writeFileSync(join(repo, 'target', 'cache.txt'), 'rust-target\n');
    mkdirSync(join(repo, 'packages', 'pkg-a', 'node_modules', 'helper'), { recursive: true });
    writeFileSync(join(repo, 'packages', 'pkg-a', 'node_modules', 'helper', 'val.txt'), 'ok\n');

    return fn(repo);
  } finally {
    if (prevEnv === undefined) delete process.env.FOUNDRY_PLUGIN_DATA;
    else process.env.FOUNDRY_PLUGIN_DATA = prevEnv;
    rmSync(repo, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

describe('polyglot 6-ecosystem proof worktree caches and --in-place atomic verification', () => {
  it('links .venv, vendor, Cargo target, and workspace packages/*/node_modules into proof worktrees and unlinks safely on teardown', () => {
    withPolyglotRepo((repo) => {
      executeCli(
        [
          'task',
          'add',
          '--title',
          'Bump workspace scale',
          '--touches',
          'packages/pkg-a/src/calc.mjs,calc.test.mjs',
          '--verify',
          'node check.mjs',
        ],
        repo
      );
      executeCli(['task', 'start', '001'], repo);
      writeFileSync(join(repo, 'packages', 'pkg-a', 'src', 'calc.mjs'), 'export const scale = 5;\n');
      writeFileSync(
        join(repo, 'calc.test.mjs'),
        "import { scale } from './packages/pkg-a/src/calc.mjs';\nif (scale !== 5) process.exit(1);\n"
      );

      const closed = executeCli(['task', 'close', '001'], repo);
      assert.equal(closed.exitCode, 0, JSON.stringify(closed.payload));
      assert.equal(
        closed.payload.proof.red.result,
        'proven',
        'plain base must pass using linked .venv, vendor, target, and workspace node_modules instead of degrading to base-fails'
      );

      // Verify none of the linked cache directories had their contents deleted when temporary worktrees closed
      assert.equal(readFileSync(join(repo, '.venv', 'lib', 'dep.txt'), 'utf8'), 'py-dep\n');
      assert.equal(readFileSync(join(repo, 'vendor', 'mod.txt'), 'utf8'), 'go-vendor\n');
      assert.equal(readFileSync(join(repo, 'target', 'cache.txt'), 'utf8'), 'rust-target\n');
      assert.equal(readFileSync(join(repo, 'packages', 'pkg-a', 'node_modules', 'helper', 'val.txt'), 'utf8'), 'ok\n');
    });
  });

  it('defeats CWD-sniffing worktree cheats under --in-place while restoring modified and untracked task files byte-for-byte', () => {
    withPolyglotRepo((repo) => {
      const canonicalRepo = realpathSync(repo);
      executeCli(
        [
          'task',
          'add',
          '--title',
          'Test in-place anti-cheat',
          '--touches',
          'packages/pkg-a/src/calc.mjs,calc.test.mjs',
          '--verify',
          'node check.mjs',
        ],
        repo
      );
      executeCli(['task', 'start', '001'], repo);

      // 1. CWD-sniffing cheat: fails whenever basename === 'wt' or realpath(cwd) !== canonicalRepo, asserting nothing about calc.mjs
      writeFileSync(join(repo, 'packages', 'pkg-a', 'src', 'calc.mjs'), 'export const scale = 9;\n');
      const cheatTest = [
        "import { realpathSync } from 'node:fs';",
        "import { basename } from 'node:path';",
        `if (basename(process.cwd()) === 'wt' || realpathSync(process.cwd()) !== ${JSON.stringify(canonicalRepo)}) process.exit(1);`,
      ].join('\n') + '\n';
      writeFileSync(join(repo, 'calc.test.mjs'), cheatTest);

      const cheatClose = executeCli(['task', 'close', '001', '--in-place'], repo);
      assert.equal(cheatClose.exitCode, 1);
      assert.equal(cheatClose.payload.code, 'NOT_DISCRIMINATING');

      // Working tree files (both tracked modified calc.mjs and untracked calc.test.mjs) must be restored byte-for-byte
      assert.equal(readFileSync(join(repo, 'packages', 'pkg-a', 'src', 'calc.mjs'), 'utf8'), 'export const scale = 9;\n');
      assert.equal(readFileSync(join(repo, 'calc.test.mjs'), 'utf8'), cheatTest);

      // 2. verify --baseline --in-place evaluates on the dirty checkout at canonical cwd without mutating working tree
      const baseRes = executeCli(['verify', '--baseline', '--refresh', '--in-place', '--verify', 'node check.mjs'], repo);
      assert.equal(baseRes.exitCode, 0, JSON.stringify(baseRes.payload));
      assert.equal(baseRes.payload.baseline.steps[0].evaluated_in, 'in_place');
      assert.equal(readFileSync(join(repo, 'packages', 'pkg-a', 'src', 'calc.mjs'), 'utf8'), 'export const scale = 9;\n');
      assert.equal(existsSync(join(repo, 'calc.test.mjs')), true);

      // 3. Real discriminating test closes cleanly under --in-place as proven
      const realTest = [
        "import { realpathSync } from 'node:fs';",
        "import { scale } from './packages/pkg-a/src/calc.mjs';",
        `if (realpathSync(process.cwd()) !== ${JSON.stringify(canonicalRepo)}) process.exit(2);`,
        'if (scale !== 9) process.exit(1);',
      ].join('\n') + '\n';
      writeFileSync(join(repo, 'calc.test.mjs'), realTest);

      const realClose = executeCli(['task', 'close', '001', '--in-place', '--commit', 'feat: scale 9'], repo);
      assert.equal(realClose.exitCode, 0, JSON.stringify(realClose.payload));
      assert.equal(realClose.payload.proof.red.result, 'proven');
      assert.equal(realClose.payload.proof.in_place, true);
      assert.equal(readFileSync(join(repo, 'packages', 'pkg-a', 'src', 'calc.mjs'), 'utf8'), 'export const scale = 9;\n');
      assert.equal(readFileSync(join(repo, 'calc.test.mjs'), 'utf8'), realTest);
    });
  });
});
