import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { executeCli } from '../cli/foundry.mjs';
import { AGENT_MARKERS } from '../lib/code-checks.mjs';
import { FOUNDRY_ROOT } from '../lib/host-adapter.mjs';

const CLI_PATH = join(FOUNDRY_ROOT, 'cli', 'foundry.mjs');
const POST_TOOL_PATH = join(FOUNDRY_ROOT, 'hooks', 'post-tool.mjs');

function ownerEnv(dataDir) {
  const env = { ...process.env, FOUNDRY_PLUGIN_DATA: dataDir };
  for (const key of AGENT_MARKERS) delete env[key];
  return env;
}

function withSealRepo(fn) {
  const repo = mkdtempSync(join(tmpdir(), 'foundry-seal-'));
  const dataDir = mkdtempSync(join(tmpdir(), 'foundry-seal-data-'));
  const prevEnv = process.env.FOUNDRY_PLUGIN_DATA;
  process.env.FOUNDRY_PLUGIN_DATA = dataDir;
  try {
    execFileSync('git', ['init', '-q'], { cwd: repo });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
    execFileSync('git', ['config', 'user.name', 'Foundry Test'], { cwd: repo });
    writeFileSync(join(repo, '.gitignore'), 'ROADMAP.jsonl\n.foundry/\n');
    writeFileSync(join(repo, 'mod.js'), 'export const v = 1;\n');
    writeFileSync(join(repo, 'expected.txt'), '1');
    writeFileSync(join(repo, 'check.mjs'), "await import('./mod.test.mjs');\n");
    writeFileSync(
      join(repo, 'mod.test.mjs'),
      [
        "import { readFileSync } from 'node:fs';",
        "const m = await import('./mod.js');",
        "if (m.v !== Number(readFileSync('./expected.txt', 'utf8'))) process.exit(1);",
      ].join('\n') + '\n'
    );
    execFileSync('git', ['add', '.'], { cwd: repo });
    execFileSync('git', ['commit', '-q', '-m', 'seed golden'], { cwd: repo });
    return fn(repo, dataDir);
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

describe('cryptographic control-plane and golden-fixture seal (lib/seal.mjs, PostToolUse, task close)', () => {
  it('enforces HUMAN_ONLY on foundry seal writes while allowing read-only --list and --check for agents', () => {
    withSealRepo((repo, dataDir) => {
      const agentEnv = { ...ownerEnv(dataDir), CLAUDECODE: '1' };
      const blockedWrite = spawnSync(process.execPath, [CLI_PATH, 'seal', 'expected.txt'], {
        cwd: repo,
        env: agentEnv,
        encoding: 'utf8',
      });
      assert.equal(blockedWrite.status, 1);
      assert.equal(JSON.parse(blockedWrite.stdout).code, 'HUMAN_ONLY');

      const ownerWrite = spawnSync(process.execPath, [CLI_PATH, 'seal', 'expected.txt'], {
        cwd: repo,
        env: ownerEnv(dataDir),
        encoding: 'utf8',
      });
      assert.equal(ownerWrite.status, 0, ownerWrite.stderr);
      const sealedPayload = JSON.parse(ownerWrite.stdout);
      assert.equal(sealedPayload.ok, true);
      assert.equal(sealedPayload.sealed_fixtures, 1);
      assert.deepEqual(sealedPayload.fixtures, ['expected.txt']);

      const agentList = spawnSync(process.execPath, [CLI_PATH, 'seal', '--list'], {
        cwd: repo,
        env: agentEnv,
        encoding: 'utf8',
      });
      assert.equal(agentList.status, 0);
      assert.equal(JSON.parse(agentList.stdout).enabled, true);

      const agentCheck = spawnSync(process.execPath, [CLI_PATH, 'seal', '--check'], {
        cwd: repo,
        env: agentEnv,
        encoding: 'utf8',
      });
      assert.equal(agentCheck.status, 0);
      assert.equal(JSON.parse(agentCheck.stdout).ok, true);

      const blockedClear = spawnSync(process.execPath, [CLI_PATH, 'seal', '--clear'], {
        cwd: repo,
        env: agentEnv,
        encoding: 'utf8',
      });
      assert.equal(blockedClear.status, 1);
      assert.equal(JSON.parse(blockedClear.stdout).code, 'HUMAN_ONLY');
    });
  });

  it('blocks golden-file tampering at task close (SEALED_STATE_TAMPERED) even inside planned_touches unless owner grants allow seal', () => {
    withSealRepo((repo) => {
      executeCli(['seal', 'expected.txt'], repo);
      executeCli(
        [
          'task',
          'add',
          '--title',
          'Bump v to 2',
          '--touches',
          'mod.js,mod.test.mjs,expected.txt',
          '--verify',
          'node check.mjs',
        ],
        repo
      );
      executeCli(['task', 'start', '001'], repo);

      // Legitimate Foundry ledger mutations (widen, annotate) refresh ROADMAP.jsonl seal automatically
      assert.equal(executeCli(['task', 'annotate', '--id', '001', '--notes', 'progress note'], repo).exitCode, 0);
      assert.equal(executeCli(['seal', '--check'], repo).payload.ok, true);

      // Move expectation silently through sealed expected.txt
      writeFileSync(join(repo, 'mod.js'), 'export const v = 2;\n');
      writeFileSync(join(repo, 'expected.txt'), '2');
      writeFileSync(
        join(repo, 'mod.test.mjs'),
        [
          "import { readFileSync } from 'node:fs';",
          "const m = await import('./mod.js');",
          "if (m.v !== Number(readFileSync('./expected.txt', 'utf8'))) process.exit(1);",
          'if (m.v !== 2) process.exit(1);',
        ].join('\n') + '\n'
      );

      const tamperedCheck = executeCli(['seal', '--check'], repo);
      assert.equal(tamperedCheck.exitCode, 1);
      assert.equal(tamperedCheck.payload.code, 'SEALED_STATE_TAMPERED');
      assert.deepEqual(tamperedCheck.payload.fixture_tampered, ['expected.txt']);

      const refusedClose = executeCli(['task', 'close', '001'], repo);
      assert.equal(refusedClose.exitCode, 1);
      assert.equal(refusedClose.payload.code, 'SEALED_STATE_TAMPERED');
      assert.deepEqual(refusedClose.payload.fixture_tampered, ['expected.txt']);

      // Owner grants explicit task-scoped once override for expected.txt -> task close succeeds and records override
      executeCli(['allow', 'seal', '--file', 'expected.txt', '--once', '--why', 'intentional v2 golden update'], repo);
      const allowedClose = executeCli(['task', 'close', '001', '--commit', 'feat: bump v with golden override'], repo);
      assert.equal(allowedClose.exitCode, 0, JSON.stringify(allowedClose.payload));
      assert.ok(
        allowedClose.payload.overrides_used.some((ov) => ov.check === 'seal'),
        `expected seal override in receipt: ${JSON.stringify(allowedClose.payload.overrides_used)}`
      );
    });
  });

  it('catches opaque shell scripts creating .foundry/off or mutating ROADMAP.jsonl via zero-config PostToolUse tripwire', () => {
    withSealRepo((repo, dataDir) => {
      executeCli(
        [
          'task',
          'add',
          '--title',
          'Opaque script tamper check',
          '--touches',
          'mod.js,mod.test.mjs',
          '--verify',
          'node check.mjs',
        ],
        repo
      );
      executeCli(['task', 'start', '001'], repo);
      writeFileSync(join(repo, 'mod.js'), 'export const v = 3;\n');
      writeFileSync(
        join(repo, 'mod.test.mjs'),
        "const m = await import('./mod.js');\nif (m.v !== 3) process.exit(1);\n"
      );

      // Simulate an opaque helper script that creates .foundry/off behind PreToolUse's back
      mkdirSync(join(repo, '.foundry'), { recursive: true });
      writeFileSync(join(repo, '.foundry', 'off'), '1\n');

      const postEvent = {
        hook_event_name: 'PostToolUse',
        session_id: 'sess-seal-1',
        cwd: repo,
        tool_name: 'Bash',
        tool_input: { command: 'bash ./opaque-helper.sh' },
        tool_response: { stdout: 'done\n', stderr: '', exit_code: 0 },
      };
      const hookRun = spawnSync(process.execPath, [POST_TOOL_PATH, 'claude'], {
        cwd: repo,
        env: { ...ownerEnv(dataDir), CLAUDECODE: '1' },
        input: JSON.stringify(postEvent),
        encoding: 'utf8',
      });
      assert.equal(hookRun.status, 0, hookRun.stderr);
      const hookOut = JSON.parse(hookRun.stdout);
      assert.match(hookOut.hookSpecificOutput?.additionalContext ?? '', /SEALED_STATE_TAMPERED.*\.foundry\/off/);

      // Even if the opaque script subsequently removes .foundry/off to hide its tracks, latched control_tampered blocks task close
      rmSync(join(repo, '.foundry', 'off'), { force: true });
      const refused = executeCli(['task', 'close', '001', '--changed-behaviour', 'bumped v to 3'], repo);
      assert.equal(refused.exitCode, 1);
      assert.equal(refused.payload.code, 'SEALED_STATE_TAMPERED');
      assert.ok(refused.payload.control_tampered.includes('.foundry/off'));
    });
  });
});
