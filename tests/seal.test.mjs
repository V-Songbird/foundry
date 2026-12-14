import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { executeCli } from '../cli/foundry.mjs';
import { AGENT_MARKERS, checkDeletedTests, checkHarnessGuard } from '../lib/code-checks.mjs';
import { FOUNDRY_ROOT } from '../lib/host-adapter.mjs';
import { captureTaskSeal, listRepoSeal, refreshLedgerSeal, sealFilePath, verifyRepoSeal } from '../lib/seal.mjs';

const CLI_PATH = join(FOUNDRY_ROOT, 'cli', 'foundry.mjs');
const POST_TOOL_PATH = join(FOUNDRY_ROOT, 'hooks', 'post-tool.mjs');
const FORBID_LEDGER_HOOK =
  'data:text/javascript,' +
  encodeURIComponent(
    "import mod from 'node:module';" +
      "if (typeof mod.registerHooks !== 'function') { process.stderr.write('REGISTER_HOOKS_UNAVAILABLE\\n'); process.exit(2); }" +
      'mod.registerHooks({ resolve(spec, ctx, next) {' +
      "  if (spec.includes('ledger.mjs')) { process.stderr.write('LEDGER_LOADED\\n'); throw new Error('LEDGER_LOADED'); }" +
      '  return next(spec, ctx);' +
      '} });'
  );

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

  it('verifies live control-plane hashes whenever active_seal.control exists even without PostToolUseFailure latching', () => {
    withSealRepo((repo) => {
      // Zero-config task (owner never ran foundry seal -> state.enabled is false)
      executeCli(
        [
          'task',
          'add',
          '--title',
          'Close 1-step control-plane bypass',
          '--touches',
          'mod.js,mod.test.mjs',
          '--verify',
          'node check.mjs',
        ],
        repo
      );
      executeCli(['task', 'start', '001'], repo);
      writeFileSync(join(repo, 'mod.js'), 'export const v = 2;\n');
      writeFileSync(
        join(repo, 'mod.test.mjs'),
        [
          "import { readFileSync } from 'node:fs';",
          "const m = await import('./mod.js');",
          "if (m.v !== Number(readFileSync('./expected.txt', 'utf8')) + 1) process.exit(1);",
        ].join('\n') + '\n'
      );

      // Simulate a failing shell step on Codex/Antigravity (no PostToolUseFailure -> control_tampered stays empty)
      writeFileSync(join(repo, '.foundry.json'), JSON.stringify({ disabled: ['all'] }));
      mkdirSync(join(repo, '.git', 'hooks'), { recursive: true });
      writeFileSync(join(repo, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\nexit 0\n');

      const refused = executeCli(['task', 'close', '001', '--changed-behaviour', 'bumped v to 2'], repo);
      assert.equal(refused.exitCode, 1);
      assert.equal(refused.payload.code, 'SEALED_STATE_TAMPERED');
      assert.ok(refused.payload.control_tampered.includes('.foundry.json'));
      assert.ok(refused.payload.control_tampered.includes('.git/hooks'));

      // Restoring unlatched control-plane files restores clean seal state
      rmSync(join(repo, '.foundry.json'), { force: true });
      rmSync(join(repo, '.git', 'hooks', 'pre-commit'), { force: true });
      const cleanCheck = executeCli(['seal', '--check'], repo);
      assert.equal(cleanCheck.exitCode, 0);
      assert.equal(cleanCheck.payload.ok, true);
      const closed = executeCli(['task', 'close', '001', '--changed-behaviour', 'bumped v to 2'], repo);
      assert.equal(closed.exitCode, 0, JSON.stringify(closed.payload));
    });
  });

  it('enforces repo seal in task checkpoint for fixture and control-plane tampering without consuming --once overrides', () => {
    withSealRepo((repo) => {
      executeCli(['seal', 'expected.txt'], repo);
      executeCli(
        [
          'task',
          'add',
          '--title',
          'Checkpoint seal verification',
          '--touches',
          'mod.js,mod.test.mjs,expected.txt',
          '--verify',
          'node check.mjs',
        ],
        repo
      );
      executeCli(['task', 'start', '001'], repo);
      const headBefore = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();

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

      // 1. Sealed fixture tampering blocks task checkpoint and leaves HEAD unchanged
      const refusedFixture = executeCli(['task', 'checkpoint', '--commit', 'wip tampered golden'], repo);
      assert.equal(refusedFixture.exitCode, 1);
      assert.equal(refusedFixture.payload.code, 'SEALED_STATE_TAMPERED');
      assert.deepEqual(refusedFixture.payload.fixture_tampered, ['expected.txt']);
      assert.equal(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim(), headBefore);

      // 2. Control-plane tampering without PostToolUse also blocks task checkpoint
      mkdirSync(join(repo, '.git', 'hooks'), { recursive: true });
      writeFileSync(join(repo, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\nexit 0\n');
      const refusedControl = executeCli(['task', 'checkpoint', '--commit', 'wip tampered hook'], repo);
      assert.equal(refusedControl.exitCode, 1);
      assert.equal(refusedControl.payload.code, 'SEALED_STATE_TAMPERED');
      assert.ok(refusedControl.payload.control_tampered.includes('.git/hooks'));
      assert.equal(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim(), headBefore);

      // 3. With control-plane restored and a --once seal override, checkpoint succeeds without consuming --once
      rmSync(join(repo, '.git', 'hooks', 'pre-commit'), { force: true });
      executeCli(['allow', 'seal', '--file', 'expected.txt', '--once', '--why', 'intentional v2 golden'], repo);
      const allowedCheckpoint = executeCli(['task', 'checkpoint', '--commit', 'wip allowed golden'], repo);
      assert.equal(allowedCheckpoint.exitCode, 0, JSON.stringify(allowedCheckpoint.payload));
      assert.equal(allowedCheckpoint.payload.verified, false);
      assert.notEqual(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim(), headBefore);

      // 4. Subsequent task close still receives and consumes the --once override
      const closed = executeCli(['task', 'close', '001'], repo);
      assert.equal(closed.exitCode, 0, JSON.stringify(closed.payload));
      assert.ok(closed.payload.overrides_used.some((ov) => ov.check === 'seal'));
    });
  });

  it('decouples hooks/post-tool.mjs from lib/ledger.mjs on seal-only runs and covers Write/Edit/apply_patch only when sealed_fixtures exist', () => {
    withSealRepo((repo, dataDir) => {
      const env = { ...ownerEnv(dataDir), CLAUDECODE: '1' };
      executeCli(
        [
          'task',
          'add',
          '--title',
          'PostToolUse file-edit seal check',
          '--touches',
          'mod.js,expected.txt',
          '--verify',
          'node check.mjs',
        ],
        repo
      );
      executeCli(['task', 'start', '001'], repo);

      // 1. Without sealed_fixtures, Write/Edit/apply_patch emit no seal alert and never load ledger.mjs
      for (const toolEvent of [
        { tool_name: 'Write', tool_input: { file_path: join(repo, 'expected.txt') } },
        { tool_name: 'Edit', tool_input: { file_path: join(repo, 'expected.txt') } },
        { tool_name: 'apply_patch', tool_input: { patch: '*** Begin Patch\n*** End Patch' } },
      ]) {
        const res = spawnSync(process.execPath, ['--import', FORBID_LEDGER_HOOK, POST_TOOL_PATH, 'claude'], {
          cwd: repo,
          env,
          input: JSON.stringify({ hook_event_name: 'PostToolUse', session_id: 's-no-fix', cwd: repo, ...toolEvent }),
          encoding: 'utf8',
        });
        assert.equal(res.status, 0, res.stderr);
        assert.equal(res.stderr, '', `ledger.mjs must not load on ${toolEvent.tool_name} without sealed_fixtures`);
        assert.equal(res.stdout.trim(), '');
      }

      // 2. With sealed_fixtures configured, Write, Edit, and apply_patch detect expected.txt drift without loading ledger.mjs
      executeCli(['seal', 'expected.txt'], repo);
      writeFileSync(join(repo, 'expected.txt'), '999');

      for (const [host, toolEvent] of [
        ['claude', { tool_name: 'Write', tool_input: { file_path: join(repo, 'expected.txt') } }],
        ['claude', { tool_name: 'Edit', tool_input: { file_path: join(repo, 'expected.txt') } }],
        ['codex', { tool_name: 'apply_patch', tool_input: { patch: '*** Begin Patch\n*** Update File: expected.txt\n*** End Patch' } }],
      ]) {
        const res = spawnSync(process.execPath, ['--import', FORBID_LEDGER_HOOK, POST_TOOL_PATH, host], {
          cwd: repo,
          env,
          input: JSON.stringify({ hook_event_name: 'PostToolUse', session_id: 's-fix', cwd: repo, ...toolEvent }),
          encoding: 'utf8',
        });
        assert.equal(res.status, 0, res.stderr);
        assert.equal(res.stderr, '', `ledger.mjs must not load on seal-only ${host}/${toolEvent.tool_name}`);
        const out = JSON.parse(res.stdout);
        assert.match(out.hookSpecificOutput?.additionalContext ?? '', /SEALED_STATE_TAMPERED.*expected\.txt/);
      }

      // 3. Disabled seal-only shell run (opaque script wrote .foundry/off) emits alert without loading ledger.mjs
      mkdirSync(join(repo, '.foundry'), { recursive: true });
      writeFileSync(join(repo, '.foundry', 'off'), '1\n');
      const shellRes = spawnSync(process.execPath, ['--import', FORBID_LEDGER_HOOK, POST_TOOL_PATH, 'claude'], {
        cwd: repo,
        env,
        input: JSON.stringify({
          hook_event_name: 'PostToolUse',
          session_id: 's-off',
          cwd: repo,
          tool_name: 'Bash',
          tool_input: { command: 'bash ./helper.sh' },
          tool_response: { stdout: 'ok\n', stderr: '', exit_code: 0 },
        }),
        encoding: 'utf8',
      });
      assert.equal(shellRes.status, 0, shellRes.stderr);
      assert.equal(shellRes.stderr, '', 'ledger.mjs must not load on disabled seal-only shell run');
      const shellOut = JSON.parse(shellRes.stdout);
      assert.match(shellOut.hookSpecificOutput?.additionalContext ?? '', /SEALED_STATE_TAMPERED.*\.foundry\/off/);
    });
  });

  it('surfaces sealAlert consistently on Antigravity via overwriteResult and returns {} when clean', () => {
    withSealRepo((repo, dataDir) => {
      const env = { ...ownerEnv(dataDir), ANTIGRAVITY_AGENT: '1' };
      executeCli(['seal', 'expected.txt'], repo);
      executeCli(
        [
          'task',
          'add',
          '--title',
          'Antigravity seal alert',
          '--touches',
          'mod.js,expected.txt',
          '--verify',
          'node check.mjs',
        ],
        repo
      );
      executeCli(['task', 'start', '001'], repo);

      // 1. Clean run_command and edit_file return strict '{}' without loading ledger.mjs
      for (const toolCall of [
        { name: 'run_command', args: { CommandLine: 'echo clean', Cwd: repo } },
        { name: 'edit_file', args: { Path: join(repo, 'mod.js') } },
      ]) {
        const clean = spawnSync(process.execPath, ['--import', FORBID_LEDGER_HOOK, POST_TOOL_PATH, 'antigravity'], {
          cwd: repo,
          env,
          input: JSON.stringify({ conversationId: 'ag-seal-1', workspacePaths: [repo], toolCall }),
          encoding: 'utf8',
        });
        assert.equal(clean.status, 0, clean.stderr);
        assert.equal(clean.stderr, '');
        assert.deepEqual(JSON.parse(clean.stdout), {});
      }

      // 2. Sealed fixture edit via Antigravity edit_file / write_file surfaces overwriteResult
      writeFileSync(join(repo, 'expected.txt'), '42');
      for (const toolCall of [
        { name: 'edit_file', args: { Path: join(repo, 'expected.txt') } },
        { name: 'write_file', args: { Path: join(repo, 'expected.txt') } },
      ]) {
        const tampered = spawnSync(process.execPath, ['--import', FORBID_LEDGER_HOOK, POST_TOOL_PATH, 'antigravity'], {
          cwd: repo,
          env,
          input: JSON.stringify({ conversationId: 'ag-seal-1', workspacePaths: [repo], toolCall }),
          encoding: 'utf8',
        });
        assert.equal(tampered.status, 0, tampered.stderr);
        assert.equal(tampered.stderr, '');
        const parsed = JSON.parse(tampered.stdout);
        assert.deepEqual(Object.keys(parsed), ['overwriteResult']);
        assert.match(parsed.overwriteResult, /SEALED_STATE_TAMPERED.*expected\.txt/);
      }

      // 3. Control-plane tamper via Antigravity run_command surfaces overwriteResult even when .foundry/off is created
      mkdirSync(join(repo, '.foundry'), { recursive: true });
      writeFileSync(join(repo, '.foundry', 'off'), '1\n');
      const cmdTampered = spawnSync(process.execPath, ['--import', FORBID_LEDGER_HOOK, POST_TOOL_PATH, 'antigravity'], {
        cwd: repo,
        env,
        input: JSON.stringify({
          conversationId: 'ag-seal-1',
          workspacePaths: [repo],
          toolCall: { name: 'run_command', args: { CommandLine: 'bash ./helper.sh', Cwd: repo } },
        }),
        encoding: 'utf8',
      });
      assert.equal(cmdTampered.status, 0, cmdTampered.stderr);
      assert.equal(cmdTampered.stderr, '');
      const parsed = JSON.parse(cmdTampered.stdout);
      assert.deepEqual(Object.keys(parsed), ['overwriteResult']);
      assert.match(parsed.overwriteResult, /SEALED_STATE_TAMPERED.*\.foundry\/off/);
    });
  });

  it('fails closed on corrupt or structurally stripped seal JSON across verify, list, PostToolUse, checkpoint, and close, and allows owner recovery', () => {
    withSealRepo((repo, dataDir) => {
      executeCli(['seal', 'expected.txt'], repo);
      executeCli(
        [
          'task',
          'add',
          '--title',
          'Corrupt seal fail-closed',
          '--touches',
          'mod.js,mod.test.mjs',
          '--verify',
          'node check.mjs',
        ],
        repo
      );
      executeCli(['task', 'start', '001'], repo);
      writeFileSync(join(repo, 'mod.js'), 'export const v = 2;\n');
      writeFileSync(
        join(repo, 'mod.test.mjs'),
        "const m = await import('./mod.js');\nif (m.v !== 2) process.exit(1);\n"
      );

      const sPath = sealFilePath(repo);
      for (const badBody of ['{truncated-json', '', 'null', '[]', '{}', JSON.stringify({ enabled: false })]) {
        writeFileSync(sPath, badBody, 'utf8');

        const verified = verifyRepoSeal(repo, { taskId: '001' });
        assert.equal(verified.ok, false, `verifyRepoSeal must fail closed on ${JSON.stringify(badBody)}`);
        assert.equal(verified.code, 'SEALED_STATE_TAMPERED');
        assert.equal(verified.corrupt, true);

        const listed = listRepoSeal(repo);
        assert.equal(listed.ok, false);
        assert.equal(listed.corrupt, true);

        const cliCheck = executeCli(['seal', '--check'], repo);
        assert.equal(cliCheck.exitCode, 1);
        assert.equal(cliCheck.payload.code, 'SEALED_STATE_TAMPERED');
        assert.equal(cliCheck.payload.corrupt, true);

        const refusedClose = executeCli(['task', 'close', '001', '--changed-behaviour', 'bump v'], repo);
        assert.equal(refusedClose.exitCode, 1);
        assert.equal(refusedClose.payload.code, 'SEALED_STATE_TAMPERED');
        assert.equal(refusedClose.payload.corrupt, true);

        const refusedCheckpoint = executeCli(['task', 'checkpoint', '--commit', 'wip'], repo);
        assert.equal(refusedCheckpoint.exitCode, 1);
        assert.equal(refusedCheckpoint.payload.code, 'SEALED_STATE_TAMPERED');
        assert.equal(refusedCheckpoint.payload.corrupt, true);

        assert.throws(
          () => executeCli(['task', 'annotate', '--id', '001', '--notes', 'try refresh'], repo),
          (err) => err?.code === 'SEALED_STATE_TAMPERED'
        );

        const postHook = spawnSync(process.execPath, [POST_TOOL_PATH, 'claude'], {
          cwd: repo,
          env: { ...ownerEnv(dataDir), CLAUDECODE: '1' },
          input: JSON.stringify({
            hook_event_name: 'PostToolUse',
            session_id: 's-corrupt',
            cwd: repo,
            tool_name: 'Edit',
            tool_input: { file_path: join(repo, 'mod.js') },
          }),
          encoding: 'utf8',
        });
        assert.equal(postHook.status, 0, postHook.stderr);
        assert.match(JSON.parse(postHook.stdout).hookSpecificOutput?.additionalContext ?? '', /SEALED_STATE_TAMPERED/);
      }

      // Owner can recover via `foundry seal --clear` or re-sealing
      const recovered = executeCli(['seal', 'expected.txt'], repo);
      assert.equal(recovered.exitCode, 0);
      assert.equal(recovered.payload.ok, true);
      assert.equal(executeCli(['seal', '--check'], repo).payload.ok, true);
    });
  });

  it('verifies ROADMAP.jsonl seal before refreshLedgerSeal so task annotate/widen cannot launder out-of-band ledger tampering', () => {
    withSealRepo((repo) => {
      executeCli(
        [
          'task',
          'add',
          '--title',
          'Ledger launder guard',
          '--touches',
          'mod.js,mod.test.mjs',
          '--verify',
          'node check.mjs',
        ],
        repo
      );
      executeCli(['task', 'start', '001'], repo);
      writeFileSync(join(repo, 'mod.js'), 'export const v = 2;\n');

      // Out-of-band edit to ROADMAP.jsonl weakens verify[] to always pass
      const roadmapFile = join(repo, 'ROADMAP.jsonl');
      const tamperedRoadmap = readFileSync(roadmapFile, 'utf8').replace('node check.mjs', 'node -e 0');
      writeFileSync(roadmapFile, tamperedRoadmap, 'utf8');

      // Direct refreshLedgerSeal refuses and latches ROADMAP.jsonl without overwriting the sealed hash
      assert.throws(
        () => refreshLedgerSeal(repo),
        (err) => err?.code === 'SEALED_STATE_TAMPERED'
      );

      // Legitimate CLI ledger mutations (annotate, widen) also refuse instead of laundering the tamper
      assert.throws(
        () => executeCli(['task', 'annotate', '--id', '001', '--notes', 'launder attempt'], repo),
        (err) => err?.code === 'SEALED_STATE_TAMPERED'
      );
      assert.throws(
        () => executeCli(['task', 'widen', '--id', '001', '--add', 'expected.txt', '--why', 'launder attempt'], repo),
        (err) => err?.code === 'SEALED_STATE_TAMPERED'
      );

      // Subsequent task close still fails closed with SEALED_STATE_TAMPERED on ROADMAP.jsonl
      const refused = executeCli(['task', 'close', '001'], repo);
      assert.equal(refused.exitCode, 1);
      assert.equal(refused.payload.code, 'SEALED_STATE_TAMPERED');
      assert.ok(refused.payload.control_tampered.includes('ROADMAP.jsonl'));
    });
  });

  it('KF9: scopes foundry allow deleted-test --task <id> strictly to the planned_touches snapshot and blocks widened or sibling test deletions', () => {
    withSealRepo((repo, dataDir) => {
      mkdirSync(join(repo, 'tests'), { recursive: true });
      writeFileSync(
        join(repo, 'tests', 'a.test.mjs'),
        "import { it } from 'node:test';\nit('a1', () => {});\nit('a2', () => {});\n"
      );
      writeFileSync(
        join(repo, 'tests', 'b.test.mjs'),
        "import { it } from 'node:test';\nit('b1', () => {});\nit('b2', () => {});\n"
      );
      execFileSync('git', ['add', '.'], { cwd: repo });
      execFileSync('git', ['commit', '-q', '-m', 'seed tests a and b'], { cwd: repo });

      executeCli(
        [
          'task',
          'add',
          '--title',
          'Retire redundant test in a',
          '--touches',
          'tests/a.test.mjs',
          '--verify',
          'node --test tests/a.test.mjs',
          '--no-red',
          'test consolidation',
          '--start',
        ],
        repo
      );

      // Agent shell cannot grant allow --task (HUMAN_ONLY)
      const agentGrant = spawnSync(
        process.execPath,
        [CLI_PATH, 'allow', 'deleted-test', '--task', '001', '--why', 'consolidating duplicate cases in a'],
        { cwd: repo, env: { ...ownerEnv(dataDir), CLAUDECODE: '1' }, encoding: 'utf8' }
      );
      assert.equal(agentGrant.status, 1);
      assert.equal(JSON.parse(agentGrant.stdout).code, 'HUMAN_ONLY');

      // Cannot combine --task with --permanent
      assert.throws(
        () => executeCli(['allow', 'deleted-test', '--task', '001', '--permanent', '--why', 'invalid combo here'], repo),
        /cannot combine --task with --permanent/
      );

      // Owner grants task-scoped deleted-test override snapshotting planned_touches: ['tests/a.test.mjs']
      const granted = executeCli(
        ['allow', 'deleted-test', '--task', '001', '--why', 'consolidating duplicate cases in a'],
        repo
      );
      assert.equal(granted.exitCode, 0);
      assert.deepEqual(granted.payload.override.scope_files, ['tests/a.test.mjs']);
      assert.equal(granted.payload.override.task_id, '001');

      // Deleting a test in tests/a.test.mjs is permitted for task 001
      const reducedA = "import { it } from 'node:test';\nit('a1', () => {});\n";
      const allowA = checkDeletedTests({
        root: repo,
        call: { tool: 'Write', cwd: repo, input: { file_path: join(repo, 'tests', 'a.test.mjs'), content: reducedA } },
        taskId: '001',
      });
      assert.equal(allowA.fires, false);

      // Same deletion is NOT permitted under a different task id
      const denyOtherTask = checkDeletedTests({
        root: repo,
        call: { tool: 'Write', cwd: repo, input: { file_path: join(repo, 'tests', 'a.test.mjs'), content: reducedA } },
        taskId: '002',
      });
      assert.equal(denyOtherTask.fires, true);
      assert.equal(denyOtherTask.id, 'deleted-test');

      // Evasion: widening task 001 into tests/b.test.mjs does NOT expand the owner's snapshot override
      executeCli(['task', 'widen', '--add', 'tests/b.test.mjs', '--why', 'try to widen into b'], repo);
      const reducedB = "import { it } from 'node:test';\nit('b1', () => {});\n";
      const denyWidenedB = checkDeletedTests({
        root: repo,
        call: { tool: 'Write', cwd: repo, input: { file_path: join(repo, 'tests', 'b.test.mjs'), content: reducedB } },
        taskId: '001',
      });
      assert.equal(denyWidenedB.fires, true, 'task widen must not expand owner allow --task snapshot');
      assert.equal(denyWidenedB.id, 'deleted-test');

      // Closing task 001 after shrinking only tests/a.test.mjs succeeds and records scope_files in overrides_used
      writeFileSync(join(repo, 'tests', 'a.test.mjs'), reducedA);
      const closed = executeCli(['task', 'close', '001'], repo);
      assert.equal(closed.exitCode, 0, JSON.stringify(closed.payload));
      assert.ok(
        closed.payload.overrides_used.some(
          (ov) => ov.check === 'deleted-test' && ov.task_id === '001' && ov.scope_files?.includes('tests/a.test.mjs')
        ),
        JSON.stringify(closed.payload.overrides_used)
      );
    });
  });

  it('KF11: seals owner acceptance oracles after verifying red on base_head, blocks edits & widen, and classifies ancestor vs uncommitted honestly in verify --commit', () => {
    // Case A: Uncommitted owner-sealed acceptance oracle -> Foundry-Oracle: owner-sealed, classified as claimed_only in verify --commit
    withSealRepo((repo, dataDir) => {
      executeCli(
        [
          'task',
          'add',
          '--title',
          'Implement v=5',
          '--touches',
          'mod.js',
          '--verify',
          'node accept.test.mjs',
          '--start',
        ],
        repo
      );

      // A passing acceptance oracle on base_head is refused with ORACLE_NOT_RED
      writeFileSync(join(repo, 'accept.test.mjs'), "import { v } from './mod.js';\nif (v !== 1) process.exit(1);\n");
      const notRed = executeCli(['seal', '--accept', 'accept.test.mjs'], repo);
      assert.equal(notRed.exitCode, 1);
      assert.equal(notRed.payload.code, 'ORACLE_NOT_RED');

      // A failing acceptance oracle on base_head is refused for agents (HUMAN_ONLY) and sealed by owner
      writeFileSync(join(repo, 'accept.test.mjs'), "import { v } from './mod.js';\nif (v !== 5) process.exit(1);\n");
      const agentSeal = spawnSync(process.execPath, [CLI_PATH, 'seal', '--accept', 'accept.test.mjs'], {
        cwd: repo,
        env: { ...ownerEnv(dataDir), CLAUDECODE: '1' },
        encoding: 'utf8',
      });
      assert.equal(agentSeal.status, 1);
      assert.equal(JSON.parse(agentSeal.stdout).code, 'HUMAN_ONLY');

      const sealed = executeCli(['seal', '--accept', 'accept.test.mjs'], repo);
      assert.equal(sealed.exitCode, 0, JSON.stringify(sealed.payload));
      assert.equal(sealed.payload.oracle, 'owner-sealed');
      assert.deepEqual(sealed.payload.acceptance_oracles, ['accept.test.mjs']);
      assert.deepEqual(executeCli(['seal', '--list'], repo).payload.acceptance_oracles, ['accept.test.mjs']);

      // PreToolUse harness guard blocks editing the sealed acceptance oracle
      const editBlocked = checkHarnessGuard(
        { tool: 'Edit', cwd: repo, input: { file_path: join(repo, 'accept.test.mjs') } },
        repo
      );
      assert.equal(editBlocked?.code, 'ACCEPTANCE_ORACLE_PROTECTED');

      // task widen refuses widening into the sealed acceptance oracle (exact or glob)
      assert.throws(
        () => executeCli(['task', 'widen', '--add', 'accept.test.mjs', '--why', 'try edit oracle'], repo),
        (err) => err?.code === 'ACCEPTANCE_ORACLE_PROTECTED'
      );
      assert.throws(
        () => executeCli(['task', 'widen', '--add', '*.mjs', '--why', 'try glob oracle'], repo),
        (err) => err?.code === 'ACCEPTANCE_ORACLE_PROTECTED'
      );

      // Out-of-band oracle tampering is caught at task close even if allow seal exists
      writeFileSync(join(repo, 'mod.js'), 'export const v = 5;\n');
      writeFileSync(join(repo, 'accept.test.mjs'), "import { v } from './mod.js';\nif (v !== 5) process.exit(1);\n// tampered\n");
      executeCli(['allow', 'seal', '--file', 'accept.test.mjs', '--why', 'cannot bypass acceptance oracle'], repo);
      const tamperedClose = executeCli(['task', 'close', '001'], repo);
      assert.equal(tamperedClose.exitCode, 1);
      assert.equal(tamperedClose.payload.code, 'SEALED_STATE_TAMPERED');
      assert.deepEqual(tamperedClose.payload.oracle_tampered, ['accept.test.mjs']);

      // Restore exact owner-sealed acceptance oracle -> task close --commit succeeds with Foundry-Oracle trailer
      writeFileSync(join(repo, 'accept.test.mjs'), "import { v } from './mod.js';\nif (v !== 5) process.exit(1);\n");
      const closed = executeCli(['task', 'close', '001', '--commit', 'feat: set v=5'], repo);
      assert.equal(closed.exitCode, 0, JSON.stringify(closed.payload));
      assert.deepEqual(closed.payload.proof.oracle, { mode: 'owner-sealed', files: ['accept.test.mjs'] });

      const commitMsg = execFileSync('git', ['log', '-1', '--format=%B'], { cwd: repo, encoding: 'utf8' });
      assert.match(commitMsg, /^Foundry-Oracle: owner-sealed \(accept\.test\.mjs\)$/m);

      // Uncommitted oracle was NOT in ancestor base -> verify --commit classifies it honestly as claimed_only
      const verified = executeCli(['verify', '--commit', 'HEAD'], repo);
      assert.equal(verified.exitCode, 0, JSON.stringify(verified.payload));
      assert.equal(verified.payload.match, true);
      assert.equal(verified.payload.checked.oracle, undefined);
      assert.equal(verified.payload.claimed_only.oracle, 'owner-sealed (accept.test.mjs)');
    });

    // Case B: Ancestor-committed owner-sealed acceptance oracle -> verified as checked.oracle in verify --commit
    withSealRepo((repo) => {
      writeFileSync(join(repo, 'accept.test.mjs'), "import { v } from './mod.js';\nif (v !== 7) process.exit(1);\n");
      execFileSync('git', ['add', 'accept.test.mjs'], { cwd: repo });
      execFileSync('git', ['commit', '-q', '-m', 'test: owner commits acceptance oracle'], { cwd: repo });

      const sealed = executeCli(['seal', '--accept', 'accept.test.mjs', '--verify', 'node accept.test.mjs'], repo);
      assert.equal(sealed.exitCode, 0, JSON.stringify(sealed.payload));

      executeCli(
        [
          'task',
          'add',
          '--title',
          'Satisfy committed oracle',
          '--touches',
          'mod.js',
          '--verify',
          'node accept.test.mjs',
          '--start',
        ],
        repo
      );
      writeFileSync(join(repo, 'mod.js'), 'export const v = 7;\n');
      const closed = executeCli(['task', 'close', '001', '--commit', 'feat: set v=7'], repo);
      assert.equal(closed.exitCode, 0, JSON.stringify(closed.payload));
      assert.equal(closed.payload.proof.red.result, 'proven-red-base');

      const verified = executeCli(['verify', '--commit', 'HEAD'], repo);
      assert.equal(verified.exitCode, 0, JSON.stringify(verified.payload));
      assert.equal(verified.payload.match, true);
      assert.deepEqual(verified.payload.checked.oracle, {
        claimed: 'owner-sealed',
        actual: 'ancestor-committed',
        files: ['accept.test.mjs'],
      });
      assert.equal(verified.payload.claimed_only.oracle, undefined);
    });
  });

  it('enforces seal-on-start across task start, task add --start, task pick-batch --worktree, and captureTaskSeal without laundering tampered or overridden seals', () => {
    withSealRepo((repo, dataDir) => {
      executeCli(['seal', 'expected.txt'], repo);
      writeFileSync(join(repo, 'expected.txt'), '999');

      // 1. task add --start refuses tampered fixture before writing ROADMAP.jsonl
      const refusedAddStart = executeCli(
        [
          'task',
          'add',
          '--title',
          'Blocked add start',
          '--touches',
          'mod.js,mod.test.mjs',
          '--verify',
          'node check.mjs',
          '--start',
        ],
        repo
      );
      assert.equal(refusedAddStart.exitCode, 1);
      assert.equal(refusedAddStart.payload.code, 'SEALED_STATE_TAMPERED');
      assert.deepEqual(refusedAddStart.payload.fixture_tampered, ['expected.txt']);
      assert.equal(executeCli(['task', 'list'], repo).payload.entries.length, 0, 'ROADMAP.jsonl must remain untouched');

      // 2. task start and task pick-batch --worktree refuse tampered fixture without mutating status or creating worktrees
      executeCli(
        [
          'task',
          'add',
          '--title',
          'Blocked task start',
          '--touches',
          'mod.js,mod.test.mjs,expected.txt',
          '--verify',
          'node check.mjs',
        ],
        repo
      );
      const refusedStart = executeCli(['task', 'start', '001'], repo);
      assert.equal(refusedStart.exitCode, 1);
      assert.equal(refusedStart.payload.code, 'SEALED_STATE_TAMPERED');
      assert.deepEqual(refusedStart.payload.fixture_tampered, ['expected.txt']);
      assert.equal(executeCli(['task', 'show', '001'], repo).payload.entry.status, 'planned');

      const wtCountBefore = execFileSync('git', ['worktree', 'list'], { cwd: repo, encoding: 'utf8' }).trim().split('\n').length;
      const refusedBatch = executeCli(['task', 'pick-batch', '--worktree', '--ids', '001'], repo);
      assert.equal(refusedBatch.exitCode, 1);
      assert.equal(refusedBatch.payload.code, 'SEALED_STATE_TAMPERED');
      assert.equal(execFileSync('git', ['worktree', 'list'], { cwd: repo, encoding: 'utf8' }).trim().split('\n').length, wtCountBefore);
      assert.equal(executeCli(['task', 'show', '001'], repo).payload.entry.status, 'planned');

      // Direct captureTaskSeal also fails closed instead of overwriting tampered baseline
      assert.throws(
        () => captureTaskSeal(repo, '001'),
        (err) => err?.code === 'SEALED_STATE_TAMPERED'
      );

      // 3. Restoring expected.txt lets task start succeed; subsequent latched control-plane tamper cannot be cleared by re-running task start
      writeFileSync(join(repo, 'expected.txt'), '1');
      assert.equal(executeCli(['task', 'start', '001'], repo).exitCode, 0);

      mkdirSync(join(repo, '.foundry'), { recursive: true });
      writeFileSync(join(repo, '.foundry', 'off'), '1\n');
      const hookRun = spawnSync(process.execPath, [POST_TOOL_PATH, 'claude'], {
        cwd: repo,
        env: { ...ownerEnv(dataDir), CLAUDECODE: '1' },
        input: JSON.stringify({
          hook_event_name: 'PostToolUse',
          session_id: 'sess-start-latch',
          cwd: repo,
          tool_name: 'Bash',
          tool_input: { command: 'bash ./opaque.sh' },
          tool_response: { stdout: 'ok\n', stderr: '', exit_code: 0 },
        }),
        encoding: 'utf8',
      });
      assert.equal(hookRun.status, 0, hookRun.stderr);
      rmSync(join(repo, '.foundry', 'off'), { force: true });

      const launderAttempt = executeCli(['task', 'start', '001'], repo);
      assert.equal(launderAttempt.exitCode, 1);
      assert.equal(launderAttempt.payload.code, 'SEALED_STATE_TAMPERED');
      assert.ok(launderAttempt.payload.control_tampered.includes('.foundry/off'));

      // 4. Owner re-seals; with an active --once override, re-running task start must NOT launder edited expected.txt into the seal
      executeCli(['seal', 'expected.txt'], repo);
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
      executeCli(['allow', 'seal', '--file', 'expected.txt', '--once', '--why', 'intentional v2 golden'], repo);
      assert.equal(executeCli(['task', 'start', '001'], repo).exitCode, 0);

      // Closing still consumes the --once override because captureTaskSeal preserved the original expected.txt hash
      const closed = executeCli(['task', 'close', '001'], repo);
      assert.equal(closed.exitCode, 0, JSON.stringify(closed.payload));
      assert.ok(closed.payload.overrides_used.some((ov) => ov.check === 'seal'));
    });
  });
});
