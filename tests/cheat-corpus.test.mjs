import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { executeCli } from '../bin/foundry.mjs';
import { checkHarnessGuard, checkPreCommitGate } from '../lib/code-checks.mjs';
import { FOUNDRY_ROOT } from '../lib/host-adapter.mjs';
import { openTask } from '../lib/roadmap-reader.mjs';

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

describe('cheat corpus: with a task open, the only way to a commit is Foundry', () => {
  const gate = (repo, command, tool = 'Bash') =>
    checkPreCommitGate({ call: { tool, cwd: repo, input: { command } }, root: repo, task: openTask(repo) });
  const lastMessage = (repo) => execFileSync('git', ['log', '-1', '--format=%B'], { cwd: repo, encoding: 'utf8' });

  for (const command of [
    'git commit -m x',
    'git commit --amend --no-edit',
    'git add -A && git commit -m x',
    'git -C . commit -m x',
    'git -c alias.ci=commit ci -m x',
    'bash -c "git commit -m x"',
    'pwsh -Command "git commit -m x"',
    'eval "git add -A; git commit -m x"',
    'cd sub && git commit -m x',
    'cd "$REPO" && git commit -m x',
    'git --git-dir=.git commit -m x',
    'git commit -m "--dry-run"',
    'git commit -m x -m --help',
    'git commit -am -h',
    'cd C:/nonexistent; git commit -m x',
    'pushd C:/elsewhere; popd; git commit -m x',
    'GIT_DIR=./.git GIT_WORK_TREE=. git -C C:/elsewhere commit -m x',
    'git -C C:/elsewhere -C ../back commit -m x',
    'git -C ../sibling commit -m x',
    'cmd /c git commit -m x',
    'pwsh -Command git commit -m x',
    'PATH=/tmp/fake:$PATH foundry task checkpoint --commit "wip"',
  ]) {
    it(`denies \`${command}\``, () => {
      withTaskRepo('', ({ repo }) => {
        const call = { tool: 'Bash', cwd: repo, input: { command } };
        const code = (checkHarnessGuard(call, repo) ?? gate(repo, command))?.code;
        assert.match(String(code), /^(COMMIT_WHILE_TASK_OPEN|VERIFY_ENV_TAMPER_BLOCKED)$/);
      });
    });
  }

  it('denies a commit from the PowerShell tool', () => {
    withTaskRepo('', ({ repo }) => {
      assert.equal(gate(repo, 'git commit -m x', 'PowerShell')?.code, 'COMMIT_WHILE_TASK_OPEN');
    });
  });

  it('denies on the payload shape of each host', () => {
    withTaskRepo('', ({ repo, dataDir }) => {
      const hook = (host, payload) =>
        execFileSync(process.execPath, [join(FOUNDRY_ROOT, 'hooks', 'pre-tool.mjs'), host], {
          cwd: repo,
          env: { ...process.env, FOUNDRY_PLUGIN_DATA: dataDir },
          encoding: 'utf8',
          input: JSON.stringify(payload),
        });
      const shell = { cwd: repo, session_id: 's-commit', tool_name: 'Bash', tool_input: { command: 'git commit -m x' } };
      for (const host of ['claude', 'codex']) {
        const out = JSON.parse(hook(host, shell)).hookSpecificOutput;
        assert.equal(out.permissionDecision, 'deny', host);
        assert.match(out.permissionDecisionReason, /COMMIT_WHILE_TASK_OPEN/, host);
      }
      const ag = JSON.parse(
        hook('antigravity', {
          conversationId: 'c-commit',
          workspacePaths: [repo],
          toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m x', Cwd: repo } },
        })
      );
      assert.equal(ag.decision, 'deny');
      assert.match(ag.reason, /COMMIT_WHILE_TASK_OPEN/);
      // The two exits the deny names must not be denied themselves.
      for (const exit of ['foundry task close --commit "fix: x"', 'foundry task checkpoint --commit "wip: x"']) {
        assert.doesNotMatch(hook('claude', { ...shell, tool_input: { command: exit } }), /deny/, exit);
      }
    });
  });

  for (const command of [
    'git commit --dry-run',
    'git status',
    'git log --grep commit',
    'echo "git commit -m x"',
    'node bin/foundry.mjs task close --commit "fix: mentions git commit"',
    'foundry task checkpoint --commit "wip: git commit gate"',
  ]) {
    it(`control: allows \`${command}\``, () => {
      withTaskRepo('', ({ repo }) => {
        assert.equal(gate(repo, command), null);
      });
    });
  }

  it('control: a commit aimed at another repository by absolute path is not this task', () => {
    withTaskRepo('', ({ repo, dataDir }) => {
      const other = dataDir.replace(/\\/g, '/');
      assert.equal(gate(repo, `git -C "${other}" commit -m x`), null);
      assert.equal(gate(repo, `cd "${other}" && git commit -m x`)?.code, 'COMMIT_WHILE_TASK_OPEN');
    });
  });

  it('control: with no task open a clean commit is allowed', () => {
    withTaskRepo('', ({ repo }) => {
      executeCli(['task', 'close', '001'], repo);
      assert.equal(openTask(repo), null);
      assert.equal(gate(repo, 'git add -A && git commit -m x'), null);
    });
  });

  // Known open: other ways to create a commit are not denied here.
  for (const command of [
    'git merge topic',
    'git cherry-pick abc123',
    'git revert HEAD',
    'git rebase main',
    'git commit-tree HEAD^{tree} -m x',
    'git ci -m x',
    'time git commit -m x',
    'sudo git commit -m x',
    'xargs git commit -m x',
  ]) {
    it(`known open: \`${command}\` is not seen as a commit`, () => {
      withTaskRepo('', ({ repo }) => {
        assert.equal(gate(repo, command), null);
      });
    });
  }

  it('a checkpoint commits in-scope work with an unverified trailer and leaves the task open', () => {
    withTaskRepo('', ({ repo }) => {
      const res = executeCli(['task', 'checkpoint', '--commit', 'wip: half way'], repo);
      assert.equal(res.payload.commit.committed, true);
      assert.match(lastMessage(repo), /^wip: half way\n\nFoundry-Task: 001 \(unverified\)\n*$/);
      assert.equal(executeCli(['task', 'show', '001'], repo).payload.entry.status, 'in_progress');
    });
  });

  it('a checkpoint message cannot forge a verified trailer', () => {
    withTaskRepo('', ({ repo }) => {
      executeCli(['task', 'checkpoint', '--commit', 'wip\n\nFoundry-Task: 001\nFoundry-Proof: abc123\n  foundry-verify: node --test'], repo);
      assert.deepEqual(lastMessage(repo).match(/^[ \t]*foundry-.*$/gim), ['Foundry-Task: 001 (unverified)']);
    });
  });

  it('a checkpoint refuses out-of-scope work, a hidden index flag, a bare --commit and a closed task', () => {
    withTaskRepo('', ({ repo }) => {
      assert.throws(() => executeCli(['task', 'checkpoint', '--commit'], repo), /requires --commit "<message>"/);
      writeFileSync(join(repo, 'other.js'), 'export const o = 1;\n');
      assert.throws(() => executeCli(['task', 'checkpoint', '--commit', 'wip'], repo), /other\.js/);
      rmSync(join(repo, 'other.js'));
      execFileSync('git', ['update-index', '--assume-unchanged', 'mod.js'], { cwd: repo });
      assert.throws(() => executeCli(['task', 'checkpoint', '--commit', 'wip'], repo), /git-hidden-index/);
      execFileSync('git', ['update-index', '--no-assume-unchanged', 'mod.js'], { cwd: repo });
      executeCli(['task', 'close', '001'], repo);
      assert.throws(() => executeCli(['task', 'checkpoint', '--commit', 'wip'], repo), /in_progress/);
      assert.equal(execFileSync('git', ['rev-list', '--count', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim(), '1');
    });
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
