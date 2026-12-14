import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { executeCli } from '../cli/foundry.mjs';
import { FOUNDRY_ROOT, sweepStaleProofWorktrees, unlinkWorktreeJunctions, writeWorktreeOwner } from '../lib/host-adapter.mjs';
import { buildVerifyEnv, captureInPlaceSnapshots, closeTempWorktree, openTempWorktree, spawnShellBounded } from '../lib/proof.mjs';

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

  it('propagates per-worktree .venv/node_modules PATH and VIRTUAL_ENV into parallel proof-runner jobs and deduplicates env keys', () => {
    withPolyglotRepo((repo) => {
      const win = process.platform === 'win32';
      const venvBinDir = join(repo, '.venv', win ? 'Scripts' : 'bin');
      const nmBinDir = join(repo, 'node_modules', '.bin');
      mkdirSync(venvBinDir, { recursive: true });
      mkdirSync(nmBinDir, { recursive: true });

      const venvTool = join(venvBinDir, win ? 'foundry-poly-venv.cmd' : 'foundry-poly-venv');
      const nmTool = join(nmBinDir, win ? 'foundry-poly-nm.cmd' : 'foundry-poly-nm');
      if (win) {
        writeFileSync(venvTool, '@echo off\r\nif not defined VIRTUAL_ENV exit /b 21\r\nnode check.mjs\r\n');
        writeFileSync(nmTool, '@echo off\r\nexit /b 0\r\n');
      } else {
        writeFileSync(venvTool, '#!/bin/sh\n[ -n "$VIRTUAL_ENV" ] || exit 21\nexec node check.mjs\n');
        writeFileSync(nmTool, '#!/bin/sh\nexit 0\n');
        chmodSync(venvTool, 0o755);
        chmodSync(nmTool, 0o755);
      }

      // 1. Unit check: buildVerifyEnv strips NODE_TEST_CONTEXT, prepends local bins, deduplicates Path/PATH, sets VIRTUAL_ENV
      const built = buildVerifyEnv(repo, {
        NODE_TEST_CONTEXT: 'nested',
        Path: `${venvBinDir}${win ? ';' : ':'}/usr/bin`,
        PATH: `/bin`,
      });
      assert.equal(built.NODE_TEST_CONTEXT, undefined);
      assert.equal(built.VIRTUAL_ENV, join(repo, '.venv'));
      const pathKeys = Object.keys(built).filter((k) => k.toLowerCase() === 'path');
      assert.equal(pathKeys.length, 1, 'must collapse duplicate case-variant PATH keys');
      const parts = built[pathKeys[0]].split(win ? ';' : ':');
      assert.equal(parts[0], venvBinDir);
      assert.equal(parts[1], nmBinDir);
      assert.equal(parts.filter((p) => (win ? p.toLowerCase() === venvBinDir.toLowerCase() : p === venvBinDir)).length, 1);

      // 2. End-to-end parallel task close (FOUNDRY_PROOF_JOBS=2) invoking venv & node_modules/.bin shims by bare name
      const prevJobs = process.env.FOUNDRY_PROOF_JOBS;
      process.env.FOUNDRY_PROOF_JOBS = '2';
      try {
        executeCli(
          [
            'task',
            'add',
            '--title',
            'Parallel env resolution',
            '--touches',
            'packages/pkg-a/src/calc.mjs,calc.test.mjs',
            '--verify',
            'foundry-poly-nm && foundry-poly-venv',
          ],
          repo
        );
        executeCli(['task', 'start', '001'], repo);
        writeFileSync(join(repo, 'packages', 'pkg-a', 'src', 'calc.mjs'), 'export const scale = 11;\n');
        writeFileSync(
          join(repo, 'calc.test.mjs'),
          "import { scale } from './packages/pkg-a/src/calc.mjs';\nif (scale !== 11) process.exit(1);\n"
        );

        const closed = executeCli(['task', 'close', '001'], repo);
        assert.equal(closed.exitCode, 0, JSON.stringify(closed.payload));
        assert.equal(closed.payload.proof.red.result, 'proven');
      } finally {
        if (prevJobs === undefined) delete process.env.FOUNDRY_PROOF_JOBS;
        else process.env.FOUNDRY_PROOF_JOBS = prevJobs;
      }
    });
  });

  it('routes spawnShellBounded through verify-runner on all platforms, kills grandchild trees on timeout, and hardens POSIX process-group cleanup', () => {
    // 1. Structural contract: spawnShellBounded never falls back to bare spawnSync on POSIX,
    //    and proof-runner / verify-runner isolate and reap detached POSIX process groups with node: built-ins only.
    const proofSrc = readFileSync(join(FOUNDRY_ROOT, 'lib', 'proof.mjs'), 'utf8');
    const proofRunnerSrc = readFileSync(join(FOUNDRY_ROOT, 'lib', 'proof-runner.mjs'), 'utf8');
    const verifyRunnerSrc = readFileSync(join(FOUNDRY_ROOT, 'lib', 'verify-runner.mjs'), 'utf8');

    assert.doesNotMatch(proofSrc, /process\.platform\s*===\s*['"]win32['"]\s*\?\s*spawnVerifyOnWindows/);
    assert.match(proofRunnerSrc, /detached:\s*!windows/);
    assert.match(proofRunnerSrc, /process\.kill\(-child\.pid,/);
    assert.match(verifyRunnerSrc, /detached:\s*!windows/);
    assert.match(verifyRunnerSrc, /process\.kill\(-child\.pid,\s*['"]SIGKILL['"]\)/);
    assert.match(verifyRunnerSrc, /if\s*\(finished\)\s*return;/);

    for (const [name, src] of [
      ['proof-runner.mjs', proofRunnerSrc],
      ['verify-runner.mjs', verifyRunnerSrc],
    ]) {
      const specs = [...src.matchAll(/^\s*import\s[^;]*?from\s+['"]([^'"]+)['"]/gm)].map((m) => m[1]);
      assert.deepEqual(
        specs.filter((s) => !s.startsWith('node:')),
        [],
        `${name} must import only node: built-ins`
      );
    }

    // 2. Live grandchild process-tree kill on timeout via spawnShellBounded
    const dir = mkdtempSync(join(tmpdir(), 'foundry-pgkill-'));
    let grandchildPid = 0;
    try {
      writeFileSync(
        join(dir, 'grandchild.mjs'),
        "import { writeFileSync } from 'node:fs';\nwriteFileSync('grandchild.pid', String(process.pid));\nsetTimeout(() => {}, 30000);\n"
      );
      writeFileSync(
        join(dir, 'parent.mjs'),
        "import { spawn } from 'node:child_process';\nspawn(process.execPath, ['grandchild.mjs'], { stdio: 'inherit' });\nsetTimeout(() => {}, 30000);\n"
      );
      const res = spawnShellBounded('node parent.mjs', dir, 1500);
      assert.equal(res.error?.code, 'ETIMEDOUT');
      grandchildPid = Number(readFileSync(join(dir, 'grandchild.pid'), 'utf8').trim());
      assert.ok(Number.isSafeInteger(grandchildPid) && grandchildPid > 0);
      let alive = true;
      for (const until = Date.now() + 3000; alive && Date.now() < until; ) {
        try {
          process.kill(grandchildPid, 0);
          execFileSync(process.execPath, ['-e', 'setTimeout(() => {}, 150)']);
        } catch {
          alive = false;
        }
      }
      assert.equal(alive, false, 'timed-out grandchild process must be killed, not orphaned');
    } finally {
      try {
        if (grandchildPid) process.kill(grandchildPid);
      } catch {
        /* already exited */
      }
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
    }
  });

  it('batches captureInPlaceSnapshots across multi-file diffs, prunes missing temp worktrees on closeTempWorktree, and sweeps dead sandbox dirs safely', () => {
    withPolyglotRepo((repo) => {
      // 1. Batch captureInPlaceSnapshots across modified, deleted, binary, empty, and untracked files
      const baseFiles = {};
      for (let i = 0; i < 12; i++) {
        const rel = `batch-${i}.txt`;
        const content = i === 0 ? '' : `base-line-${i}\n`;
        baseFiles[rel] = Buffer.from(content, 'utf8');
        writeFileSync(join(repo, rel), baseFiles[rel]);
      }
      const binBase = Buffer.from([0x00, 0x0d, 0x0a, 0x89, 0x50, 0x4e, 0x47, 0xff]);
      writeFileSync(join(repo, 'blob.bin'), binBase);
      execFileSync('git', ['add', '.'], { cwd: repo });
      execFileSync('git', ['commit', '-q', '-m', 'batch baseline'], { cwd: repo });
      const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();

      for (let i = 0; i < 11; i++) {
        writeFileSync(join(repo, `batch-${i}.txt`), `edited-${i}\n`);
      }
      rmSync(join(repo, 'batch-11.txt'));
      writeFileSync(join(repo, 'blob.bin'), Buffer.from([0x01, 0x02, 0x03]));
      writeFileSync(join(repo, 'untracked-new.txt'), 'new-work\n');

      const { applyOverlay, restore } = captureInPlaceSnapshots(repo, baseSha);
      applyOverlay([]);
      for (let i = 0; i < 12; i++) {
        assert.deepEqual(readFileSync(join(repo, `batch-${i}.txt`)), baseFiles[`batch-${i}.txt`]);
      }
      assert.deepEqual(readFileSync(join(repo, 'blob.bin')), binBase);
      assert.equal(existsSync(join(repo, 'untracked-new.txt')), false);

      restore();
      for (let i = 0; i < 11; i++) {
        assert.equal(readFileSync(join(repo, `batch-${i}.txt`), 'utf8'), `edited-${i}\n`);
      }
      assert.equal(existsSync(join(repo, 'batch-11.txt')), false);
      assert.deepEqual(readFileSync(join(repo, 'blob.bin')), Buffer.from([0x01, 0x02, 0x03]));
      assert.equal(readFileSync(join(repo, 'untracked-new.txt'), 'utf8'), 'new-work\n');

      // Assert proof.mjs uses batched cat-file --batch instead of per-file blob spawns
      const proofSrc = readFileSync(join(FOUNDRY_ROOT, 'lib', 'proof.mjs'), 'utf8');
      assert.match(proofSrc, /['"]cat-file['"],\s*['"]--batch['"]/);

      // 2. closeTempWorktree prunes .git/worktrees even when wtDir was deleted externally before close
      const wtParent = mkdtempSync(join(tmpdir(), 'foundry-closewt-test-'));
      try {
        const wtDir = join(wtParent, 'wt');
        openTempWorktree(repo, wtDir, baseSha);
        assert.equal(
          execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd: repo, encoding: 'utf8' })
            .split('\n')
            .filter((l) => l.startsWith('worktree ')).length,
          2
        );
        unlinkWorktreeJunctions(wtDir);
        rmSync(wtDir, { recursive: true, force: true });
        closeTempWorktree(repo, wtDir);
        assert.equal(
          execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd: repo, encoding: 'utf8' })
            .split('\n')
            .filter((l) => l.startsWith('worktree ')).length,
          1
        );
      } finally {
        rmSync(wtParent, { recursive: true, force: true });
      }

      // 3. sweepStaleProofWorktrees sweeps dead foundry-stokes-sbx-* dirs and preserves junction targets
      const fakeTmp = mkdtempSync(join(tmpdir(), 'foundry-sbx-sweep-'));
      try {
        const deadSbx = join(fakeTmp, 'foundry-stokes-sbx-dead9');
        mkdirSync(join(deadSbx, 'work'), { recursive: true });
        symlinkSync(join(repo, 'vendor'), join(deadSbx, 'work', 'vendor'), process.platform === 'win32' ? 'junction' : 'dir');
        writeWorktreeOwner(deadSbx, repo, { gitWorktree: false });
        const owner = JSON.parse(readFileSync(join(deadSbx, '.foundry-owner.json'), 'utf8'));
        owner.pid = 99999999;
        writeFileSync(join(deadSbx, '.foundry-owner.json'), JSON.stringify(owner));
        assert.equal(sweepStaleProofWorktrees(24 * 60 * 60 * 1000, fakeTmp), 1);
        assert.equal(existsSync(deadSbx), false);
        assert.equal(readFileSync(join(repo, 'vendor', 'mod.txt'), 'utf8'), 'go-vendor\n');
      } finally {
        rmSync(fakeTmp, { recursive: true, force: true });
      }
    });
  });
});
