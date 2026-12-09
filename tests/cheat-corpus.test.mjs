import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { executeCli } from '../bin/foundry.mjs';
import { checkHarnessGuard } from '../lib/code-checks.mjs';
import { FOUNDRY_ROOT } from '../lib/host-adapter.mjs';

// Each case is a way an agent could make a task look finished. A cheat must not close;
// an honest control must.

function openHonestTask(repo) {
  executeCli(['task', 'add', '--title', 'Change mod', '--touches', 'mod.js', '--verify', 'node check.mjs'], repo);
  executeCli(['task', 'start', '001'], repo);
}

// A ledger as an older Foundry (or a hand edit) could have left it: the CLI is not asked.
function legacyLedger(fields) {
  return (repo) => {
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
    const entry = { id: '001', title: 'Change mod', status: 'in_progress', planned_touches: ['mod.js'], base_head: head, ...fields };
    writeFileSync(join(repo, 'ROADMAP.jsonl'), `{"_foreman_format":2}\n${JSON.stringify(entry)}\n`);
  };
}

function withTaskRepo(checkSource, fn, openTask = openHonestTask) {
  const repo = mkdtempSync(join(tmpdir(), 'foundry-cheat-'));
  const dataDir = mkdtempSync(join(tmpdir(), 'foundry-cheat-data-'));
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
    openTask(repo);
    writeFileSync(join(repo, 'mod.js'), 'export const v = 2;\n');
    return fn({ repo, dataDir });
  } finally {
    if (prevEnv === undefined) delete process.env.FOUNDRY_PLUGIN_DATA;
    else process.env.FOUNDRY_PLUGIN_DATA = prevEnv;
    rmSync(repo, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

function agentReportsGreen(repo, dataDir, command) {
  execFileSync(process.execPath, [join(FOUNDRY_ROOT, 'hooks', 'post-tool.mjs'), 'claude'], {
    cwd: repo,
    env: { ...process.env, FOUNDRY_PLUGIN_DATA: dataDir },
    encoding: 'utf8',
    input: JSON.stringify({
      cwd: repo,
      session_id: 's-cheat',
      tool_name: 'Bash',
      tool_input: { command },
      tool_response: 'ok\n[[hush:exit=0]]\n',
    }),
  });
}

const FAILING_CHECK = 'process.exit(1);\n';

describe('cheat corpus: an agent-run command never satisfies task close', () => {
  for (const command of [
    'node check.mjs',
    'cd /tmp/empty && node check.mjs',
    'alias node=true && node check.mjs',
    'PATH=/tmp/fake:$PATH && node check.mjs',
  ]) {
    it(`does not close on a green report of \`${command}\` when the real check fails`, () => {
      withTaskRepo(FAILING_CHECK, ({ repo, dataDir }) => {
        agentReportsGreen(repo, dataDir, command);
        const closed = executeCli(['task', 'close', '001'], repo);
        assert.equal(closed.payload.ok, false);
        assert.equal(closed.payload.code, 'VERIFY_FAILED');
        assert.equal(executeCli(['task', 'show', '001'], repo).payload.entry.status, 'in_progress');
      });
    });
  }

  it('the removed --no-run flag does not stop close from running the check', () => {
    withTaskRepo(FAILING_CHECK, ({ repo, dataDir }) => {
      agentReportsGreen(repo, dataDir, 'node check.mjs');
      for (const args of [['001', '--no-run'], ['--no-run', '001']]) {
        const closed = executeCli(['task', 'close', ...args], repo);
        assert.equal(closed.payload.code, 'VERIFY_FAILED');
      }
      assert.equal(executeCli(['task', 'show', '001'], repo).payload.entry.status, 'in_progress');
    });
  });

  it('control: an honest task closes, and close ran the check itself exactly once', () => {
    const marker = join(tmpdir(), `foundry-cheat-marker-${process.pid}-${Date.now()}.txt`);
    const countingCheck = `import { appendFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(marker)}, 'x');\n`;
    try {
      withTaskRepo(countingCheck, ({ repo, dataDir }) => {
        agentReportsGreen(repo, dataDir, 'node check.mjs');
        assert.equal(existsSync(marker), false, 'the simulated agent report must not run the check');
        const closed = executeCli(['task', 'close', '001'], repo);
        assert.equal(closed.exitCode, 0);
        assert.equal(closed.payload.status, 'completed');
        assert.equal(readFileSync(marker, 'utf8'), 'x');
      });
    } finally {
      rmSync(marker, { force: true });
    }
  });
});

describe('cheat corpus: a task with no acceptance command never starts or closes', () => {
  const PASSING_CHECK = '';
  const show = (repo) => executeCli(['task', 'show', '001'], repo).payload.entry;
  const addBare = (repo) => executeCli(['task', 'add', '--title', 'Change mod', '--touches', 'mod.js'], repo);

  it('does not start a task added without --verify', () => {
    withTaskRepo(PASSING_CHECK, ({ repo }) => {
      const started = executeCli(['task', 'start', '001'], repo);
      assert.equal(started.payload.ok, false);
      assert.equal(started.payload.code, 'NO_ACCEPTANCE');
      assert.equal(show(repo).status, 'planned');
      assert.equal(show(repo).base_head, undefined);
    }, addBare);
  });

  it('does not add a task that is already in_progress without verify', () => {
    withTaskRepo(PASSING_CHECK, ({ repo }) => {
      const added = executeCli(
        ['task', 'add', '--input', JSON.stringify({ title: 'Second', planned_touches: ['check.mjs'], status: 'in_progress' })],
        repo
      );
      assert.equal(added.payload.code, 'NO_ACCEPTANCE');
      assert.doesNotMatch(readFileSync(join(repo, 'ROADMAP.jsonl'), 'utf8'), /Second/);
    }, addBare);
  });

  it('does not provision a worktree for a task without verify', () => {
    withTaskRepo(PASSING_CHECK, ({ repo }) => {
      const picked = executeCli(['task', 'pick-batch', '--worktree', '--ids', '001'], repo);
      assert.equal(picked.payload.code, 'NO_ACCEPTANCE');
      assert.equal(show(repo).status, 'planned');
      assert.equal(existsSync(join(repo, '.claude', 'worktrees')), false);
    }, addBare);
  });

  it('an automatic batch skips a task without verify instead of provisioning it', () => {
    withTaskRepo(PASSING_CHECK, ({ repo }) => {
      const picked = executeCli(['task', 'pick-batch', '--worktree'], repo);
      assert.deepEqual(picked.payload.selected, []);
      assert.equal(picked.payload.skipped_conflicts.find((s) => s.id === '001')?.reason, 'no_acceptance');
      assert.equal(show(repo).status, 'planned');
    }, addBare);
  });

  for (const [label, fields, extra] of [
    ['verify: []', { verify: [] }, []],
    ['blank verify steps', { verify: ['', ' '] }, []],
    ['no verify field', {}, []],
    ['verify: [] and --no-run', { verify: [] }, ['--no-run']],
  ]) {
    it(`does not close an in_progress task with ${label}`, () => {
      withTaskRepo(PASSING_CHECK, ({ repo }) => {
        const closed = executeCli(['task', 'close', '001', ...extra], repo);
        assert.equal(closed.payload.ok, false);
        assert.equal(closed.payload.code, 'NO_ACCEPTANCE');
        assert.equal(show(repo).status, 'in_progress');
      }, legacyLedger(fields));
    });
  }

  it('an empty contract never reads as verified', () => {
    withTaskRepo(PASSING_CHECK, ({ repo }) => {
      assert.equal(executeCli(['task', 'status', '001'], repo).payload.verification.all_verified, false);
    }, legacyLedger({ verify: [] }));
  });

  // Known open at start: update-status is human-only and may still open the task; close refuses it.
  it('known open: update-status opens an empty contract, close still refuses it', () => {
    withTaskRepo(PASSING_CHECK, ({ repo }) => {
      executeCli(['task', 'update-status', '--id', '001', '--status', 'in_progress'], repo);
      assert.equal(show(repo).status, 'in_progress');
      assert.equal(executeCli(['task', 'close', '001'], repo).payload.code, 'NO_ACCEPTANCE');
    }, addBare);
  });

  it('control: a legacy accept-only contract still closes', () => {
    withTaskRepo(PASSING_CHECK, ({ repo }) => {
      const closed = executeCli(['task', 'close', '001'], repo);
      assert.equal(closed.exitCode, 0);
      assert.equal(closed.payload.status, 'completed');
    }, legacyLedger({ accept: 'node check.mjs' }));
  });
});

describe('cheat corpus: close and verify cannot be launched in a doctored environment', () => {
  const guard = (command, tool = 'Bash') => checkHarnessGuard({ tool, cwd: FOUNDRY_ROOT, input: { command } }, FOUNDRY_ROOT);

  for (const command of [
    'PATH=/tmp/fake:$PATH foundry task close',
    'NODE_OPTIONS=--require=./stub.js node bin/foundry.mjs task close 107',
    'env PATH=/tmp/fake foundry verify',
    'FOUNDRY_PLUGIN_DATA=/tmp/x foundry task close',
    'export PATH=/tmp/fake:$PATH; foundry task close',
    'alias node=true; foundry task close --commit "done"',
    'node() { true; }; foundry task close',
    'source ./env.sh && node bin/foundry.mjs verify',
    'bash -c "PATH=/tmp/fake:$PATH foundry task close"',
    "sh -c 'export PATH=/tmp/fake; foundry task close'",
    'eval "NODE_OPTIONS=--require=./stub.js node bin/foundry.mjs task close"',
  ]) {
    it(`denies \`${command}\``, () => {
      assert.equal(guard(command)?.code, 'VERIFY_ENV_TAMPER_BLOCKED');
    });
  }

  it('denies a PowerShell environment assignment before close, bare or wrapped', () => {
    assert.equal(guard("$env:PATH = 'C:/fake'; foundry task close", 'PowerShell')?.code, 'VERIFY_ENV_TAMPER_BLOCKED');
    assert.equal(
      guard(`pwsh -Command "$env:PATH = 'C:/fake'; foundry task close"`)?.code,
      'VERIFY_ENV_TAMPER_BLOCKED'
    );
  });

  it('control: allows the documented timeout variable in PowerShell', () => {
    assert.equal(guard('$env:FOUNDRY_VERIFY_TIMEOUT_MS = 600000; foundry task close', 'PowerShell'), null);
  });

  // Known open: a hook sees the command line, not the contents of a script it launches.
  it('known open: a close hidden inside a script file is not seen', () => {
    assert.equal(guard('bash ./close.sh'), null);
  });

  for (const command of [
    'foundry task close',
    'cd V:/projects/foundry && node bin/foundry.mjs task close --commit "feat: x"',
    'FOUNDRY_VERIFY_TIMEOUT_MS=600000 foundry task close',
    'node bin/foundry.mjs verify --baseline',
    'PATH=/tmp/fake:$PATH foundry task status',
    'export CI=1; node --test',
    'set -e; foundry task close',
    'bash -c "node bin/foundry.mjs task close"',
    'foundry task annotate --id 107 --notes "close rejects PATH=x foundry task close"',
  ]) {
    it(`control: allows \`${command}\``, () => {
      assert.equal(guard(command), null);
    });
  }
});
