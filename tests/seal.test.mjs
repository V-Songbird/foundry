import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { executeCli } from '../cli/foundry.mjs';
import { AGENT_MARKERS, checkDeletedTests, checkHarnessGuard } from '../lib/code-checks.mjs';
import { FOUNDRY_CLI, FOUNDRY_ROOT, runnableFix, sweepStaleProofWorktrees } from '../lib/host-adapter.mjs';
import { buildVerifyEnv, runBoundedVerifyCommand, spawnShellBounded } from '../lib/proof.mjs';
import {
  activeStokesManifestFiles,
  captureTaskSeal,
  clearTaskSeal,
  configureStokesSeal,
  ensureStokesRepoKey,
  listRepoSeal,
  readStokesRepoKey,
  refreshLedgerSeal,
  resolveStokesKey,
  sealedStokesManifests,
  sealFilePath,
  stokesKeyFilePath,
  verifyRepoSeal,
} from '../lib/seal.mjs';
import { computeCodeDigest } from '../lib/stokes/sandbox.mjs';
import { hmacSealMetadata, hmacSigma, sealSigma, verifySigmaSeal } from '../lib/stokes/sigma.mjs';

const CLI_PATH = join(FOUNDRY_ROOT, 'cli', 'foundry.mjs');
const PRE_TOOL_PATH = join(FOUNDRY_ROOT, 'hooks', 'pre-tool.mjs');
const POST_TOOL_PATH = join(FOUNDRY_ROOT, 'hooks', 'post-tool.mjs');
const PROOF_RUNNER_PATH = join(FOUNDRY_ROOT, 'lib', 'proof-runner.mjs');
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

  it('anchors roadmap-less Stokes manifest seals with per-repo HMAC keys in ~/.foundry/stokes-keys/ and detects PostToolUse drift without loading lib/ledger.mjs', () => {
    withSealRepo((repo, dataDir) => {
      // No ROADMAP.jsonl exists in this repo (roadmap-less workflow)
      assert.equal(existsSync(join(repo, 'ROADMAP.jsonl')), false);
      assert.equal(readStokesRepoKey(repo), null);

      const preCodeBefore = computeCodeDigest(repo).digest;
      const sigmaDsl = [
        'sigma v1 math-law',
        'target node mod.js',
        'domain x: int(1..10)',
        'sensor out: stdout',
        'law mono [monotonic]: run(x + 1) >= run(x)',
      ].join('\n');

      const sealed = configureStokesSeal(repo, {
        contract: sigmaDsl,
        out: 'stokes/math.seal.json',
        provenance: 'agent-write-once',
      });
      assert.equal(sealed.ok, true);
      assert.equal(sealed.path, 'stokes/math.seal.json');
      assert.equal(sealed.alg, 'hmac-sha256');
      assert.equal(sealed.provenance, 'agent-write-once');
      assert.equal(sealed.sealed_pre_code, preCodeBefore);
      assert.equal(sealed.key_source, 'repo-key');
      assert.deepEqual(sealed.resolved_sources, ['mod.js']);
      assert.deepEqual(activeStokesManifestFiles(repo), ['stokes/math.seal.json']);
      assert.equal(listRepoSeal(repo).enabled, true);
      assert.deepEqual(listRepoSeal(repo).stokes_seals, ['stokes/math.seal.json']);

      // Key custody in ~/.foundry/stokes-keys/<repoKey>.key passes independent verifySigmaSeal
      const keyInfo = readStokesRepoKey(repo);
      assert.ok(keyInfo);
      assert.equal(keyInfo.path, stokesKeyFilePath(repo));
      assert.match(keyInfo.key, /^[0-9a-f]{64}$/);
      assert.equal(ensureStokesRepoKey(repo).key, keyInfo.key);
      assert.equal(resolveStokesKey(repo, { env: { stokes_sigma_hmac_key: 'env-secret' } }).source, 'env');
      assert.equal(resolveStokesKey(repo, { explicitKey: 'direct-secret', env: { STOKES_SIGMA_HMAC_KEY: 'env-secret' } }).source, 'explicit');

      const manifestDisk = readFileSync(join(repo, 'stokes', 'math.seal.json'), 'utf8');
      const cryptoVerified = verifySigmaSeal(manifestDisk, { key: keyInfo.key, requireHmac: true, repoRoot: repo });
      assert.equal(cryptoVerified.ok, true, JSON.stringify(cryptoVerified));
      assert.equal(cryptoVerified.provenance, 'agent-write-once');
      assert.equal(cryptoVerified.sealed_pre_code, preCodeBefore);
      assert.match(cryptoVerified.metadata_hmac, /^[0-9a-f]{64}$/);

      // Tamper manifest on disk -> PostToolUse catches drift on all 3 hosts without ROADMAP.jsonl or loading lib/ledger.mjs
      writeFileSync(join(repo, 'stokes', 'math.seal.json'), `${manifestDisk}\n// drift\n`);

      const claudeEnv = { ...ownerEnv(dataDir), CLAUDECODE: '1' };
      for (const [host, payload] of [
        [
          'claude',
          {
            hook_event_name: 'PostToolUse',
            session_id: 's-stokes-edit',
            cwd: repo,
            tool_name: 'Edit',
            tool_input: { file_path: join(repo, 'stokes', 'math.seal.json') },
          },
        ],
        [
          'codex',
          {
            hook_event_name: 'PostToolUse',
            session_id: 's-stokes-patch',
            cwd: repo,
            tool_name: 'apply_patch',
            tool_input: { patch: '*** Begin Patch\n*** Update File: stokes/math.seal.json\n*** End Patch' },
          },
        ],
        [
          'claude',
          {
            hook_event_name: 'PostToolUse',
            session_id: 's-stokes-sh',
            cwd: repo,
            tool_name: 'Bash',
            tool_input: { command: 'bash ./mutate.sh' },
            tool_response: { stdout: 'ok\n', stderr: '', exit_code: 0 },
          },
        ],
      ]) {
        const res = spawnSync(process.execPath, ['--import', FORBID_LEDGER_HOOK, POST_TOOL_PATH, host], {
          cwd: repo,
          env: claudeEnv,
          input: JSON.stringify(payload),
          encoding: 'utf8',
        });
        assert.equal(res.status, 0, res.stderr);
        assert.equal(res.stderr, '', `ledger.mjs must not load on roadmap-less Stokes PostToolUse (${host})`);
        const out = JSON.parse(res.stdout);
        assert.match(out.hookSpecificOutput?.additionalContext ?? '', /SEALED_STATE_TAMPERED.*stokes\/math\.seal\.json/);
      }

      // Antigravity PostToolUse also emits overwriteResult without loading lib/ledger.mjs
      const agRes = spawnSync(process.execPath, ['--import', FORBID_LEDGER_HOOK, POST_TOOL_PATH, 'antigravity'], {
        cwd: repo,
        env: { ...ownerEnv(dataDir), ANTIGRAVITY_AGENT: '1' },
        input: JSON.stringify({
          conversationId: 'ag-stokes-1',
          workspacePaths: [repo],
          toolCall: { name: 'edit_file', args: { Path: join(repo, 'stokes', 'math.seal.json') } },
        }),
        encoding: 'utf8',
      });
      assert.equal(agRes.status, 0, agRes.stderr);
      assert.equal(agRes.stderr, '');
      assert.match(JSON.parse(agRes.stdout).overwriteResult ?? '', /SEALED_STATE_TAMPERED.*stokes\/math\.seal\.json/);

      // Even if restored after PostToolUse latched it (and even with allow seal), verifyRepoSeal still fails closed
      writeFileSync(join(repo, 'stokes', 'math.seal.json'), manifestDisk);
      executeCli(['allow', 'seal', '--file', 'stokes/math.seal.json', '--why', 'cannot bypass stokes manifest'], repo);
      const afterRestore = verifyRepoSeal(repo);
      assert.equal(afterRestore.ok, false);
      assert.equal(afterRestore.code, 'SEALED_STATE_TAMPERED');
      assert.deepEqual(afterRestore.stokes_tampered, ['stokes/math.seal.json']);

      // Corrupt key file fails closed with STOKES_KEY_CORRUPT
      writeFileSync(stokesKeyFilePath(repo), 'not-hex\n');
      assert.throws(() => readStokesRepoKey(repo), (err) => err?.code === 'STOKES_KEY_CORRUPT');

      // Corrupt stokes_seals block in seal JSON fails closed
      const sealData = JSON.parse(readFileSync(sealFilePath(repo), 'utf8'));
      sealData.stokes_seals = { 'stokes/math.seal.json': { sigma_id: 'broken' } };
      writeFileSync(sealFilePath(repo), JSON.stringify(sealData));
      assert.equal(verifyRepoSeal(repo).corrupt, true);
    });
  });

  it('authenticates Stokes seal metadata under HMAC so provenance, sealed_pre_code, timestamps, key_id, and sources cannot be forged', () => {
    withSealRepo((repo) => {
      const key = 'e'.repeat(64);
      const sigmaDsl = [
        'sigma v1 meta-auth-law',
        'target node mod.js',
        'domain x: int(1..10)',
        'sensor out: stdout',
        'law mono [monotonic]: run(x + 1) >= run(x)',
      ].join('\n');

      const sealed = sealSigma(sigmaDsl, {
        key,
        keyId: 'key-1234',
        provenance: 'agent-write-once',
        repoRoot: repo,
        sealedPreCode: 'a'.repeat(64),
        createdAt: '2026-12-14T00:00:00.000Z',
      });
      assert.equal(sealed.ok, true);
      assert.equal(sealed.digest, hmacSigma(sealed.manifest.sigma, key));
      assert.equal(sealed.metadata_hmac, hmacSealMetadata(sealed.manifest, key));
      assert.equal(sealed.manifest.seal.metadata_hmac, sealed.metadata_hmac);

      // Untampered manifest verifies both with repoRoot and in keyless-source mode (repoRoot: null)
      assert.equal(verifySigmaSeal(sealed.manifest, { key, requireHmac: true, repoRoot: repo }).ok, true);
      assert.equal(verifySigmaSeal(sealed.manifest, { key, requireHmac: true, repoRoot: null, requireSources: false }).ok, true);

      // Every single metadata forgery / stripping / injection vector must fail closed with HMAC_MISMATCH
      const mutations = [
        ['provenance-upgrade', (m) => { m.seal.provenance = 'owner-sealed'; }],
        ['sealed-pre-code-tamper', (m) => { m.seal.sealed_pre_code = 'b'.repeat(64); }],
        ['sealed-pre-code-strip', (m) => { delete m.seal.sealed_pre_code; }],
        ['sealed-at-tamper', (m) => { m.seal.sealed_at = '2020-01-01T00:00:00.000Z'; }],
        ['key-id-tamper', (m) => { m.seal.key_id = 'forged-key'; }],
        ['resolved-sources-tamper', (m) => { m.seal.resolved_sources = ['mod.js', 'evil.js']; }],
        ['extra-field-inject', (m) => { m.seal.forged_note = 'injected'; }],
        ['metadata-hmac-strip', (m) => { delete m.seal.metadata_hmac; }],
        ['metadata-hmac-corrupt', (m) => { m.seal.metadata_hmac = '0'.repeat(64); }],
      ];
      for (const [label, mutate] of mutations) {
        const tampered = structuredClone(sealed.manifest);
        mutate(tampered);
        const res = verifySigmaSeal(tampered, { key, requireHmac: true, repoRoot: null, requireSources: false });
        assert.equal(res.ok, false, `expected HMAC failure on ${label}`);
        assert.equal(res.code, 'HMAC_MISMATCH', `expected HMAC_MISMATCH on ${label}, got ${res.code}`);
      }
    });
  });

  it('enforces all 5 guards in configureStokesSeal and task-scoped clearTaskSeal(root, taskId)', () => {
    withSealRepo((repo) => {
      writeFileSync(join(repo, 'mod2.js'), 'export const w = 2;\n');
      writeFileSync(join(repo, 'mod3.js'), 'export const z = 3;\n');
      execFileSync('git', ['add', 'mod2.js', 'mod3.js'], { cwd: repo });
      execFileSync('git', ['commit', '-q', '-m', 'add mod2 and mod3'], { cwd: repo });

      const contractFor = (id, file) =>
        [
          `sigma v1 ${id}`,
          `target node ${file}`,
          'domain x: int(1..10)',
          'sensor out: stdout',
          'law mono [monotonic]: run(x + 1) >= run(x)',
        ].join('\n');

      // Guard 4: anti-vacuity, no inline eval flags, >=1 resolved repo source
      assert.throws(
        () =>
          configureStokesSeal(repo, {
            contract: 'sigma v1 vacuous\ntarget node mod.js\ndomain x: int(1..10)\nsensor out: stdout\n',
            out: 'stokes/vac.seal.json',
            provenance: 'agent-write-once',
          }),
        (err) => err?.code === 'VACUOUS_CONTRACT'
      );
      assert.throws(
        () =>
          configureStokesSeal(repo, {
            contract: 'sigma v1 inline\ntarget node -e "console.log(1)"\ndomain x: int(1..10)\nsensor out: stdout\nlaw mono [monotonic]: run(x + 1) >= run(x)\n',
            out: 'stokes/eval.seal.json',
            provenance: 'agent-write-once',
          }),
        (err) => err?.code === 'INLINE_EVAL_FORBIDDEN'
      );
      assert.throws(
        () =>
          configureStokesSeal(repo, {
            contract: 'sigma v1 nosrc\ntarget node nonexistent.js\ndomain x: int(1..10)\nsensor out: stdout\nlaw mono [monotonic]: run(x + 1) >= run(x)\n',
            out: 'stokes/nosrc.seal.json',
            provenance: 'agent-write-once',
          }),
        (err) => err?.code === 'SOURCE_FILE_MISSING' || err?.code === 'NO_RESOLVED_SOURCE'
      );

      // Guard 1 (anti-laundering): tampered fixture blocks configureStokesSeal without laundering
      executeCli(['seal', 'expected.txt'], repo);
      writeFileSync(join(repo, 'expected.txt'), '999');
      assert.throws(
        () =>
          configureStokesSeal(repo, {
            contract: contractFor('law-a', 'mod.js'),
            out: 'stokes/a.seal.json',
            provenance: 'agent-write-once',
          }),
        (err) => err?.code === 'SEALED_STATE_TAMPERED'
      );
      writeFileSync(join(repo, 'expected.txt'), '1');

      // Seal owner-sealed repo-wide manifest (taskId: null) and task 001 + task 002 agent-write-once manifests
      const ownerRes = configureStokesSeal(repo, {
        contract: contractFor('owner-law', 'mod3.js'),
        out: 'stokes/owner.seal.json',
        provenance: 'owner-sealed',
        taskId: null,
      });
      assert.equal(ownerRes.provenance, 'owner-sealed');

      const task1Res = configureStokesSeal(repo, {
        contract: contractFor('law-a', 'mod.js'),
        out: 'stokes/a.seal.json',
        provenance: 'agent-write-once',
        taskId: '001',
      });
      assert.equal(task1Res.provenance, 'agent-write-once');
      assert.equal(task1Res.task_id, '001');

      // Guard 2: write-once immutability on out, sigma.id, and target for agent-write-once
      assert.throws(
        () =>
          configureStokesSeal(repo, {
            contract: contractFor('law-diff', 'mod2.js'),
            out: 'stokes/a.seal.json',
            provenance: 'agent-write-once',
            taskId: '001',
          }),
        (err) => err?.code === 'STOKES_WRITE_ONCE_VIOLATION' && err?.details?.conflict === 'out'
      );
      assert.throws(
        () =>
          configureStokesSeal(repo, {
            contract: contractFor('law-a', 'mod2.js'),
            out: 'stokes/b.seal.json',
            provenance: 'agent-write-once',
            taskId: '001',
          }),
        (err) => err?.code === 'STOKES_WRITE_ONCE_VIOLATION' && err?.details?.conflict === 'sigma.id'
      );
      assert.throws(
        () =>
          configureStokesSeal(repo, {
            contract: contractFor('law-a2', './mod.js'),
            out: 'stokes/a2.seal.json',
            provenance: 'agent-write-once',
            taskId: '001',
          }),
        (err) => err?.code === 'STOKES_WRITE_ONCE_VIOLATION' && err?.details?.conflict === 'target'
      );
      // Refuses overwriting an existing unsealed file on disk under agent-write-once
      writeFileSync(join(repo, 'stokes', 'existing.seal.json'), '{"prior":true}\n');
      assert.throws(
        () =>
          configureStokesSeal(repo, {
            contract: contractFor('law-b', 'mod2.js'),
            out: 'stokes/existing.seal.json',
            provenance: 'agent-write-once',
            taskId: '002',
          }),
        (err) => err?.code === 'STOKES_WRITE_ONCE_VIOLATION' && err?.details?.conflict === 'out'
      );

      // Distinct out + sigma.id + target succeeds for task 002
      const task2Res = configureStokesSeal(repo, {
        contract: contractFor('law-b', 'mod2.js'),
        out: 'stokes/b.seal.json',
        provenance: 'agent-write-once',
        taskId: '002',
      });
      assert.equal(task2Res.ok, true);
      assert.deepEqual(activeStokesManifestFiles(repo), ['stokes/a.seal.json', 'stokes/b.seal.json', 'stokes/owner.seal.json']);

      // Guard 3: tampering ANY active stokes_seals manifest blocks verifyRepoSeal AND task close
      executeCli(
        [
          'task',
          'add',
          '--title',
          'Verify stokes close gate',
          '--touches',
          'mod.js,mod.test.mjs',
          '--verify',
          'node check.mjs',
          '--start',
        ],
        repo
      );
      writeFileSync(join(repo, 'mod.js'), 'export const v = 2;\n');
      writeFileSync(
        join(repo, 'mod.test.mjs'),
        "const m = await import('./mod.js');\nif (m.v !== 2) process.exit(1);\n"
      );
      const origB = readFileSync(join(repo, 'stokes', 'b.seal.json'), 'utf8');
      writeFileSync(join(repo, 'stokes', 'b.seal.json'), `${origB}\n`);
      const badCheck = verifyRepoSeal(repo);
      assert.equal(badCheck.ok, false);
      assert.deepEqual(badCheck.stokes_tampered, ['stokes/b.seal.json']);
      const refusedClose = executeCli(['task', 'close', '001', '--changed-behaviour', 'bump v'], repo);
      assert.equal(refusedClose.exitCode, 1);
      assert.equal(refusedClose.payload.code, 'SEALED_STATE_TAMPERED');
      assert.deepEqual(refusedClose.payload.stokes_tampered, ['stokes/b.seal.json']);
      // Owner IS permitted to re-seal their own manifest, and restoring b clears tamper
      writeFileSync(join(repo, 'stokes', 'b.seal.json'), origB);
      assert.equal(verifyRepoSeal(repo).ok, true);
      const ownerReSeal = configureStokesSeal(repo, {
        contract: contractFor('owner-law-v2', 'mod3.js'),
        out: 'stokes/owner.seal.json',
        provenance: 'owner-sealed',
        taskId: null,
      });
      assert.equal(ownerReSeal.ok, true);
      assert.equal(sealedStokesManifests(repo)['stokes/owner.seal.json'].sigma_id, 'owner-law-v2');

      // Task-scoped clearTaskSeal(repo, '001') removes ONLY task 001's seal, preserving task 002 and repo-wide owner-sealed
      captureTaskSeal(repo, '002');
      clearTaskSeal(repo, '001');
      assert.deepEqual(activeStokesManifestFiles(repo), ['stokes/b.seal.json', 'stokes/owner.seal.json']);
      assert.equal(listRepoSeal(repo).task_id, '002');

      // Closing task 002 clears task 002's seal while preserving repo-wide owner-sealed manifest
      clearTaskSeal(repo, '002');
      assert.deepEqual(activeStokesManifestFiles(repo), ['stokes/owner.seal.json']);

      // Unscoped agent-write-once seal clears on clearTaskSeal(repo, null), still preserving owner-sealed
      configureStokesSeal(repo, {
        contract: contractFor('adhoc-law', 'mod.js'),
        out: 'stokes/adhoc.seal.json',
        provenance: 'agent-write-once',
        taskId: null,
      });
      assert.deepEqual(activeStokesManifestFiles(repo), ['stokes/adhoc.seal.json', 'stokes/owner.seal.json']);
      clearTaskSeal(repo, null);
      assert.deepEqual(activeStokesManifestFiles(repo), ['stokes/owner.seal.json']);
    });
  });

  it('blocks pre-edit and inline-script Stokes manifest mutations (STOKES_MANIFEST_PROTECTED) and key custody access without circular imports', () => {
    // Structural guarantee: lib/code-checks.mjs must NOT import lib/seal.mjs (zero circular imports)
    const codeChecksSrc = readFileSync(join(FOUNDRY_ROOT, 'lib', 'code-checks.mjs'), 'utf8');
    assert.doesNotMatch(codeChecksSrc, /from\s+['"]\.\/seal\.mjs['"]/);

    withSealRepo((repo, dataDir) => {
      configureStokesSeal(repo, {
        contract: 'sigma v1 guard-law\ntarget node mod.js\ndomain x: int(1..10)\nsensor out: stdout\nlaw mono [monotonic]: run(x + 1) >= run(x)\n',
        out: 'stokes/guard.seal.json',
        provenance: 'agent-write-once',
      });

      // Direct file edits blocked with STOKES_MANIFEST_PROTECTED
      for (const call of [
        { tool: 'Edit', cwd: repo, input: { file_path: join(repo, 'stokes', 'guard.seal.json') } },
        { tool: 'Write', cwd: repo, input: { file_path: join(repo, 'stokes', 'guard.seal.json'), content: '{}' } },
        {
          tool: 'apply_patch',
          cwd: repo,
          input: { patch: '*** Begin Patch\n*** Update File: stokes/guard.seal.json\n@@\n-{\n+{}\n*** End Patch' },
        },
        { tool: 'Bash', cwd: repo, input: { command: 'echo {} > stokes/guard.seal.json' } },
        { tool: 'Bash', cwd: repo, input: { command: 'rm -rf stokes' } },
        { tool: 'Bash', cwd: repo, input: { command: `node -e "require('fs').writeFileSync('stokes/guard.seal.json', '{}')"` } },
        { tool: 'Bash', cwd: repo, input: { command: `node -e "require('fs').writeFileSync('stokes/' + 'guard.seal.json', '{}')"` } },
        { tool: 'Bash', cwd: repo, input: { command: `node -e "const p=require('path');require('fs').writeFileSync(p.join('stokes','guard.seal.json'),'{}')"` } },
        { tool: 'Bash', cwd: join(repo, 'stokes'), input: { command: `node -e "require('fs').writeFileSync('guard.seal.json', '{}')"` } },
        { tool: 'PowerShell', cwd: repo, input: { command: `Set-Content -Path 'stokes\\guard.seal.json' -Value '{}'` } },
      ]) {
        const denied = checkHarnessGuard(call, repo);
        assert.equal(denied?.code, 'STOKES_MANIFEST_PROTECTED', `expected STOKES_MANIFEST_PROTECTED for ${JSON.stringify(call)}`);
      }

      // Controls: reading the manifest or writing an unrelated file is allowed
      assert.equal(
        checkHarnessGuard({ tool: 'Bash', cwd: repo, input: { command: `node -e "console.log(require('fs').readFileSync('stokes/guard.seal.json','utf8'))"` } }, repo),
        null
      );
      assert.equal(
        checkHarnessGuard({ tool: 'Bash', cwd: repo, input: { command: `node -e "require('fs').writeFileSync('stokes/notes.txt','ok')"` } }, repo),
        null
      );

      // foundry seal --stokes is HUMAN_ONLY (SEAL_PROTECTED), env-doctored foundry stokes is blocked, runnableFix expands foundry stokes
      assert.equal(
        checkHarnessGuard({ tool: 'Bash', cwd: repo, input: { command: 'foundry seal --stokes contract.sigma --out stokes/x.seal.json' } }, repo)?.code,
        'SEAL_PROTECTED'
      );
      assert.equal(
        checkHarnessGuard({ tool: 'Bash', cwd: repo, input: { command: 'STOKES_SIGMA_HMAC_KEY=fake foundry stokes seal contract.sigma' } }, repo)?.code,
        'VERIFY_ENV_TAMPER_BLOCKED'
      );
      assert.equal(runnableFix('Run foundry stokes verify now.'), `Run ${FOUNDRY_CLI} stokes verify now.`);

      // Key custody: shell access and PreToolUse Read/read_file access to ~/.foundry/stokes-keys are blocked (STOKES_KEY_PROTECTED)
      assert.equal(
        checkHarnessGuard({ tool: 'Bash', cwd: repo, input: { command: `cat "${stokesKeyFilePath(repo)}"` } }, repo)?.code,
        'STOKES_KEY_PROTECTED'
      );
      assert.equal(
        checkHarnessGuard({ tool: 'Bash', cwd: repo, input: { command: `node -e "console.log(require('fs').readdirSync('~/.foundry/stokes-keys'))"` } }, repo)?.code,
        'STOKES_KEY_PROTECTED'
      );

      const env = { ...ownerEnv(dataDir), CLAUDECODE: '1' };
      const blockedRead = spawnSync(process.execPath, [PRE_TOOL_PATH, 'claude'], {
        cwd: repo,
        env,
        input: JSON.stringify({
          hook_event_name: 'PreToolUse',
          cwd: repo,
          tool_name: 'Read',
          tool_input: { file_path: stokesKeyFilePath(repo) },
        }),
        encoding: 'utf8',
      });
      assert.equal(blockedRead.status, 0, blockedRead.stderr);
      assert.match(blockedRead.stdout, /STOKES_KEY_PROTECTED/);

      const blockedAgRead = spawnSync(process.execPath, [PRE_TOOL_PATH, 'antigravity'], {
        cwd: repo,
        env: { ...ownerEnv(dataDir), ANTIGRAVITY_AGENT: '1' },
        input: JSON.stringify({
          conversationId: 'ag-key-1',
          workspacePaths: [repo],
          toolCall: { name: 'read_file', args: { Path: stokesKeyFilePath(repo) } },
        }),
        encoding: 'utf8',
      });
      assert.equal(blockedAgRead.status, 0, blockedAgRead.stderr);
      assert.match(blockedAgRead.stdout, /STOKES_KEY_PROTECTED/);

      // Normal Grep mentioning stokes-keys as a pattern in the repo is allowed
      const allowedGrep = spawnSync(process.execPath, [PRE_TOOL_PATH, 'claude'], {
        cwd: repo,
        env,
        input: JSON.stringify({
          hook_event_name: 'PreToolUse',
          cwd: repo,
          tool_name: 'Grep',
          tool_input: { pattern: 'stokes-keys', path: repo },
        }),
        encoding: 'utf8',
      });
      assert.equal(allowedGrep.status, 0, allowedGrep.stderr);
      assert.equal(allowedGrep.stdout.trim(), '');

      // Malformed PreToolUse stdin referencing stokes-keys, STOKES_SIGMA_HMAC_KEY, or .seal.json fails closed
      for (const badRaw of [
        '{"tool_name":"Bash","tool_input":{"command":"cat ~/.foundry/stokes-keys/abc.key"',
        '{"tool_name":"Bash","tool_input":{"command":"echo $STOKES_SIGMA_HMAC_KEY"',
        '{"tool_name":"Edit","tool_input":{"file_path":"stokes/guard.seal.json"',
      ]) {
        const res = spawnSync(process.execPath, [PRE_TOOL_PATH, 'claude'], {
          cwd: repo,
          env,
          input: badRaw,
          encoding: 'utf8',
        });
        assert.equal(res.status, 0, res.stderr);
        assert.match(res.stdout, /HARNESS_FAIL_CLOSED/);
      }
    });
  });

  it('sweeps stale foundry-stokeswt-* directories safely without touching junction targets and strips STOKES_SIGMA_HMAC_KEY across all verification runners', () => {
    // 1. sweepStaleProofWorktrees handles foundry-stokeswt-* and unlinks wt/node_modules junction first
    const scratch = mkdtempSync(join(tmpdir(), 'foundry-sweep-stokes-'));
    try {
      const realDeps = join(scratch, 'real-node-modules');
      mkdirSync(realDeps, { recursive: true });
      writeFileSync(join(realDeps, 'keep.txt'), 'precious\n');

      const staleDir = join(scratch, 'foundry-stokeswt-stale1');
      mkdirSync(join(staleDir, 'wt'), { recursive: true });
      writeFileSync(join(staleDir, 'wt', 'copy.js'), 'export const x = 1;\n');
      symlinkSync(realDeps, join(staleDir, 'wt', 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
      const oldTime = new Date(Date.now() - 48 * 60 * 60 * 1000);
      utimesSync(staleDir, oldTime, oldTime);

      const freshDir = join(scratch, 'foundry-stokeswt-fresh1');
      mkdirSync(join(freshDir, 'wt'), { recursive: true });

      const swept = sweepStaleProofWorktrees(24 * 60 * 60 * 1000, scratch);
      assert.equal(swept, 1);
      assert.equal(existsSync(staleDir), false);
      assert.equal(existsSync(freshDir), true);
      assert.equal(readFileSync(join(realDeps, 'keep.txt'), 'utf8'), 'precious\n');
    } finally {
      rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }

    // 2. Strip STOKES_SIGMA_HMAC_KEY across buildVerifyEnv, spawnShellBounded / verify-runner.mjs, runBoundedVerifyCommand, and proof-runner.mjs
    withSealRepo((repo) => {
      const built = buildVerifyEnv(repo, {
        PATH: process.env.PATH || '',
        STOKES_SIGMA_HMAC_KEY: 'secret-upper',
        stokes_sigma_hmac_key: 'secret-lower',
        KEEP_ME: 'yes',
      });
      assert.equal(Object.keys(built).some((k) => k.toUpperCase() === 'STOKES_SIGMA_HMAC_KEY'), false);
      assert.equal(built.KEEP_ME, 'yes');

      const probeCmd =
        'node -e "process.exit(Object.keys(process.env).some(k => k.toUpperCase() === \'STOKES_SIGMA_HMAC_KEY\') ? 1 : 0)"';

      // verify-runner via spawnShellBounded even with explicit caller env containing the secret
      const bounded = spawnShellBounded(probeCmd, repo, 15_000, {
        ...process.env,
        STOKES_SIGMA_HMAC_KEY: 'must-not-leak',
      });
      assert.equal(bounded.status, 0, bounded.stderr);

      // runBoundedVerifyCommand with inherited process.env containing the secret
      const prevHmac = process.env.STOKES_SIGMA_HMAC_KEY;
      process.env.STOKES_SIGMA_HMAC_KEY = 'must-not-leak-inherited';
      try {
        const directRun = runBoundedVerifyCommand(probeCmd, repo, 15_000);
        assert.equal(directRun.ok, true, directRun.stderr);

        // proof-runner.mjs directly spawned with secret in env must strip it before running verify-runner
        const proofRun = spawnSync(process.execPath, [PROOF_RUNNER_PATH], {
          env: { ...process.env, STOKES_SIGMA_HMAC_KEY: 'must-not-leak-proof' },
          input: JSON.stringify({
            jobs: [{ name: 'hmac-strip', cwd: repo, commands: [probeCmd], timeoutMs: 15_000 }],
            limit: 1,
          }),
          encoding: 'utf8',
          windowsHide: true,
        });
        assert.equal(proofRun.status, 0, proofRun.stderr);
        assert.deepEqual(JSON.parse(proofRun.stdout), { 'hmac-strip': true });
      } finally {
        if (prevHmac === undefined) delete process.env.STOKES_SIGMA_HMAC_KEY;
        else process.env.STOKES_SIGMA_HMAC_KEY = prevHmac;
      }
    });
  });
});
