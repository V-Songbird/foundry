import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { executeCli } from '../cli/foundry.mjs';
import { AGENT_MARKERS } from '../lib/code-checks.mjs';
import { FOUNDRY_ROOT } from '../lib/host-adapter.mjs';
import { listRepoSeal, refreshLedgerSeal, sealFilePath, verifyRepoSeal } from '../lib/seal.mjs';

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
});
