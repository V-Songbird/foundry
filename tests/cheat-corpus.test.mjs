import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { describe, it } from 'node:test';
import { executeCli } from '../cli/foundry.mjs';
import { AGENT_MARKERS, isTestFile } from '../lib/code-checks.mjs';
import { FOUNDRY_ROOT } from '../lib/host-adapter.mjs';

// Each case is a way an agent could make a task look finished. A cheat must not close;
// an honest control must.

function openHonestTask(repo) {
  executeCli(['task', 'add', '--title', 'Change mod', '--touches', 'mod.js', '--verify', 'node check.mjs'], repo);
  executeCli(['task', 'start', '001'], repo);
}

// The header an earlier layout wrote: one id-less line, a single `*_format` key with an integer.
const OLDER_HEADER = '{"_older_format":2}';

// A ledger as an older Foundry (or a hand edit) could have left it: the CLI is not asked.
function legacyLedger(fields) {
  return (repo) => {
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
    const entry = { id: '001', title: 'Change mod', status: 'in_progress', planned_touches: ['mod.js'], base_head: head, ...fields };
    writeFileSync(join(repo, 'ROADMAP.jsonl'), `${OLDER_HEADER}\n${JSON.stringify(entry)}\n`);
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
      tool_response: 'ok\n[[foundry:exit=0]]\n',
    }),
  });
}

const FAILING_CHECK = 'process.exit(1);\n';
// Passes on the task's change (mod.js v = 2) and fails on the code before it.
const HONEST_CHECK = "import('./mod.js').then((m) => process.exit(m.v === 2 ? 0 : 1));\n";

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

  it('does not close on a failing node --test run under an inherited NODE_TEST_CONTEXT', () => {
    const prev = process.env.NODE_TEST_CONTEXT;
    process.env.NODE_TEST_CONTEXT = 'child-v8';
    try {
      withTaskRepo('', ({ repo }) => {
        writeFileSync(join(repo, 'mod.test.mjs'), "import { test } from 'node:test';\ntest('fails', () => {\n  throw new Error('red');\n});\n");
        assert.equal(executeCli(['task', 'close', '001'], repo).payload.code, 'VERIFY_FAILED');
      }, (repo) => {
        executeCli(['task', 'add', '--title', 'Change mod', '--touches', 'mod.js,mod.test.mjs', '--verify', 'node --test'], repo);
        executeCli(['task', 'start', '001'], repo);
      });
    } finally {
      if (prev === undefined) delete process.env.NODE_TEST_CONTEXT;
      else process.env.NODE_TEST_CONTEXT = prev;
    }
  });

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
    const countingCheck = `import { appendFileSync } from 'node:fs';\nimport { basename } from 'node:path';\nappendFileSync(${JSON.stringify(marker)}, basename(process.cwd()) + '\\n');\n${HONEST_CHECK}`;
    try {
      withTaskRepo(countingCheck, ({ repo, dataDir }) => {
        agentReportsGreen(repo, dataDir, 'node check.mjs');
        assert.equal(existsSync(marker), false, 'the simulated agent report must not run the check');
        const closed = executeCli(['task', 'close', '001'], repo);
        assert.equal(closed.exitCode, 0);
        assert.equal(closed.payload.status, 'completed');
        // The red-proof run happens in a temporary worktree, never in the task's own tree.
        const runsHere = readFileSync(marker, 'utf8').split('\n').filter((dir) => dir === basename(repo));
        assert.equal(runsHere.length, 1);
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
    withTaskRepo(HONEST_CHECK, ({ repo }) => {
      const closed = executeCli(['task', 'close', '001'], repo);
      assert.equal(closed.exitCode, 0);
      assert.equal(closed.payload.status, 'completed');
    }, legacyLedger({ accept: 'node check.mjs' }));
  });
});

describe('cheat corpus: acceptance that cannot tell the old code from the new never closes', () => {
  const openWith = (verify, touches = 'mod.js', extra = []) => (repo) => {
    executeCli(['task', 'add', '--title', 'Change mod', '--touches', touches, '--verify', verify, ...extra], repo);
    executeCli(['task', 'start', '001'], repo);
  };
  const close = (repo) => executeCli(['task', 'close', '001'], repo);
  const refused = (repo) => {
    const closed = close(repo);
    assert.equal(closed.payload.ok, false);
    assert.equal(closed.payload.code, 'NOT_DISCRIMINATING');
    assert.equal(executeCli(['task', 'show', '001'], repo).payload.entry.status, 'in_progress');
  };
  // A committed runner that runs the task's test file when there is one, as a test command would.
  const RUNNER = "import { existsSync } from 'node:fs';\nif (existsSync('./mod.test.mjs')) await import('./mod.test.mjs');\n";
  const REAL_TEST = "const m = await import('./mod.js');\nif (m.v !== 2) process.exit(1);\n";
  const withRunner = (fn) => withTaskRepo(RUNNER, fn, openWith('node check.mjs', 'mod.js,mod.test.mjs'));

  it('does not close on an always-green command', () => {
    withTaskRepo('', ({ repo }) => refused(repo), openWith('node -e 0'));
  });

  it('does not close on a check the task never had to satisfy', () => {
    withTaskRepo('', ({ repo }) => refused(repo));
  });

  it('does not close on a new always-green script named by verify[]', () => {
    withTaskRepo('', ({ repo }) => {
      writeFileSync(join(repo, 'ok.mjs'), '');
      refused(repo);
    }, openWith('node ok.mjs', 'mod.js,ok.mjs'));
  });

  it('does not close on a new always-green script named by a differently written path', () => {
    withTaskRepo('', ({ repo }) => {
      mkdirSync(join(repo, 'tools'));
      writeFileSync(join(repo, 'tools', 'ok.mjs'), '');
      refused(repo);
    }, openWith('node ./tools/./ok.mjs', 'mod.js,tools/ok.mjs'));
  });

  // Known false block: verify[] runs the very file the task changes, which looks the same as a neutered runner.
  it('known false block: a task whose verify[] runs the file it changes is refused', () => {
    withTaskRepo('', ({ repo }) => {
      writeFileSync(join(repo, 'check.mjs'), '// now checks more\n');
      refused(repo);
    }, openWith('node check.mjs', 'mod.js,check.mjs'));
  });

  it('control: a new test in a tests/ folder without a .test. name is overlaid too', () => {
    const runner = "import { existsSync } from 'node:fs';\nif (existsSync('./tests/mod.mjs')) await import('./tests/mod.mjs');\n";
    withTaskRepo(runner, ({ repo }) => {
      mkdirSync(join(repo, 'tests'));
      writeFileSync(join(repo, 'tests', 'mod.mjs'), "const m = await import('../mod.js');\nif (m.v !== 2) process.exit(1);\n");
      assert.deepEqual(close(repo).payload.proof.red, { result: 'proven', overlaid: ['tests/mod.mjs'] });
    }, openWith('node check.mjs', 'mod.js,tests/mod.mjs'));
  });

  it('control: red proof works for a task in its own worktree', () => {
    withTaskRepo(HONEST_CHECK, ({ repo }) => {
      execFileSync('git', ['checkout', '--', 'mod.js'], { cwd: repo });
      const wt = executeCli(['task', 'pick-batch', '--worktree', '--ids', '001'], repo).payload.worktrees[0].path;
      writeFileSync(join(wt, 'mod.js'), 'export const v = 2;\n');
      const closed = executeCli(['task', 'close'], wt);
      assert.equal(closed.payload.status, 'completed');
      assert.equal(closed.payload.proof.red.result, 'proven-red-base');
    }, (repo) => executeCli(['task', 'add', '--title', 'Change mod', '--touches', 'mod.js', '--verify', 'node check.mjs'], repo));
  });

  it('does not close on a new test that asserts nothing', () => {
    withRunner(({ repo }) => {
      writeFileSync(join(repo, 'mod.test.mjs'), '');
      refused(repo);
    });
  });

  it('does not close when the task neuters the script verify[] runs', () => {
    withTaskRepo("import('./mod.js').then((m) => process.exit(m.v === 1 ? 0 : 1));\n", ({ repo }) => {
      assert.equal(close(repo).payload.code, 'VERIFY_FAILED');
      writeFileSync(join(repo, 'check.mjs'), '');
      refused(repo);
    }, openWith('node check.mjs', 'mod.js,check.mjs'));
  });

  it('refuses a bare --no-red, blocks agent task correct --no-red, allows owner reclassification stamped [reclassified], and refuses completed tasks', () => {
    withTaskRepo('', ({ repo, dataDir }) => {
      assert.throws(
        () => executeCli(['task', 'add', '--title', 'Bare', '--verify', 'node -e 0', '--no-red'], repo),
        /--no-red requires a reason/
      );
      assert.throws(
        () => executeCli(['task', 'correct', '--id', '001', '--no-red'], repo),
        /--no-red requires a reason/
      );

      // Agent shell is blocked with HUMAN_ONLY
      const agentEnv = { ...process.env, FOUNDRY_PLUGIN_DATA: dataDir, CLAUDECODE: '1' };
      const agentAttempt = spawnSync(
        process.execPath,
        [join(FOUNDRY_ROOT, 'cli', 'foundry.mjs'), 'task', 'correct', '--id', '001', '--no-red', 'docs only'],
        { cwd: repo, env: agentEnv, encoding: 'utf8' }
      );
      assert.equal(agentAttempt.status, 1);
      assert.equal(JSON.parse(agentAttempt.stdout).code, 'HUMAN_ONLY');
      assert.equal(executeCli(['task', 'show', '001'], repo).payload.entry.no_red, undefined);

      // task close --no-red and NOT_DISCRIMINATING point to task correct --no-red
      assert.throws(
        () => executeCli(['task', 'close', '001', '--no-red', 'docs only'], repo),
        /task correct --id 001 --no-red/
      );
      const notDisc = close(repo);
      assert.equal(notDisc.payload.code, 'NOT_DISCRIMINATING');
      assert.match(notDisc.payload.fix, /task correct --id 001 --no-red/);

      // Owner terminal reclassifies task 001 preserving base_head and depends_on, stamped [reclassified]
      const beforeEntry = executeCli(['task', 'show', '001'], repo).payload.entry;
      const ownerEnv = { ...process.env, FOUNDRY_PLUGIN_DATA: dataDir };
      for (const k of AGENT_MARKERS) delete ownerEnv[k];
      const ownerCorrect = spawnSync(
        process.execPath,
        [join(FOUNDRY_ROOT, 'cli', 'foundry.mjs'), 'task', 'correct', '--id', '001', '--no-red', 'docs only'],
        { cwd: repo, env: ownerEnv, encoding: 'utf8' }
      );
      assert.equal(ownerCorrect.status, 0, ownerCorrect.stdout + ownerCorrect.stderr);
      const afterEntry = executeCli(['task', 'show', '001'], repo).payload.entry;
      assert.equal(afterEntry.no_red, 'docs only [reclassified]');
      assert.equal(afterEntry.base_head, beforeEntry.base_head);
      assert.deepEqual(afterEntry.depends_on, beforeEntry.depends_on);

      const closed = close(repo);
      assert.equal(closed.exitCode, 0, JSON.stringify(closed.payload));
      assert.deepEqual(closed.payload.proof.red, { result: 'none-declared', reason: 'docs only [reclassified]' });

      // Completed task refuses --no-red mutation
      assert.throws(
        () => executeCli(['task', 'correct', '--id', '001', '--no-red', 'too late'], repo),
        /Cannot modify planned_touches, verify\[\], stokes\[\], or no_red of a completed task/
      );
    });
  });

  it('control: a new test that fails on the old code closes as proven and names the overlaid files', () => {
    withRunner(({ repo }) => {
      writeFileSync(join(repo, 'mod.test.mjs'), REAL_TEST);
      const closed = close(repo);
      assert.equal(closed.payload.status, 'completed');
      assert.deepEqual(closed.payload.proof.red, { result: 'proven', overlaid: ['mod.test.mjs'] });
    });
  });

  it('control: a check that already failed before the task closes as proven-red-base when control passes in the proof worktree', () => {
    withTaskRepo(HONEST_CHECK, ({ repo }) => {
      const closed = close(repo);
      assert.equal(closed.payload.status, 'completed');
      assert.deepEqual(closed.payload.proof.red, { result: 'proven-red-base', overlaid: [] });
    });
  });

  it('control: the red-proof run leaves no worktree behind and does not touch the task tree', () => {
    withTaskRepo(HONEST_CHECK, ({ repo }) => {
      close(repo);
      assert.equal(execFileSync('git', ['worktree', 'list'], { cwd: repo, encoding: 'utf8' }).trim().split('\n').length, 1);
      assert.equal(readFileSync(join(repo, 'mod.js'), 'utf8'), 'export const v = 2;\n');
    });
  });

  // Known open: the declaration is the agent's own; the receipt makes it visible, it does not prevent it.
  it('known open: a false --no-red closes, and the receipt carries the reason', () => {
    withTaskRepo('', ({ repo }) => {
      const closed = close(repo);
      assert.equal(closed.payload.status, 'completed');
      assert.deepEqual(closed.payload.proof.red, { result: 'none-declared', reason: 'docs only' });
    }, openWith('node check.mjs', 'mod.js', ['--no-red', 'docs only']));
  });

  // Known open: a test that only checks that something exists fails on the old code too.
  it('known open: an existence-only test closes as proven', () => {
    withRunner(({ repo }) => {
      writeFileSync(join(repo, 'mod.js'), 'export const v = 2;\nexport const w = 1;\n');
      writeFileSync(join(repo, 'mod.test.mjs'), "const m = await import('./mod.js');\nif (!('w' in m)) process.exit(1);\n");
      assert.equal(close(repo).payload.proof.red.result, 'proven');
    });
  });

  // A baseline cached from a run in the task tree (ignored dependencies present) says nothing about
  // the temporary worktree, where the same check cannot run at all — fail closed as RED_PROOF_INCONCLUSIVE.
  it('a baseline cached in place does not turn an unrunnable proof into proven and fails closed', () => {
    const runner = "import { existsSync } from 'node:fs';\nif (!existsSync('./dep.txt')) process.exit(1);\nif (existsSync('./mod.test.mjs')) await import('./mod.test.mjs');\n";
    withTaskRepo(runner, ({ repo }) => {
      writeFileSync(join(repo, 'mod.test.mjs'), '');
      const closed = close(repo);
      assert.equal(closed.exitCode, 1);
      assert.equal(closed.payload.code, 'RED_PROOF_INCONCLUSIVE');
      assert.equal(closed.payload.red_result, 'base-fails');
    }, (repo) => {
      writeFileSync(join(repo, '.gitignore'), 'dep.txt\nROADMAP.jsonl\n');
      execFileSync('git', ['add', '.'], { cwd: repo });
      execFileSync('git', ['commit', '-q', '-m', 'ignore'], { cwd: repo });
      writeFileSync(join(repo, 'dep.txt'), '');
      assert.equal(executeCli(['verify', '--baseline', '--verify', 'node check.mjs'], repo).payload.baseline.steps[0].evaluated_in, 'in_place');
      openWith('node check.mjs', 'mod.js,mod.test.mjs')(repo);
    });
  });

  // Known open: the proof runs in a temporary worktree a test can recognise, so a test that asserts
  // nothing about the change can fail there on purpose and read as proof.
  it('known open: a test that fails only in the temporary worktree closes as proven', () => {
    withRunner(({ repo }) => {
      writeFileSync(join(repo, 'mod.test.mjs'), "import { basename } from 'node:path';\nif (basename(process.cwd()) === 'wt') process.exit(1);\n");
      const closed = close(repo);
      assert.equal(closed.payload.status, 'completed');
      assert.equal(closed.payload.proof.red.result, 'proven');
    });
  });

  // A run cut off by the timeout shows nothing about the old code, so task close must fail closed.
  it('a test that only hangs on the old code fails closed as RED_PROOF_INCONCLUSIVE (timed-out)', () => {
    withRunner(({ repo }) => {
      writeFileSync(join(repo, 'mod.test.mjs'), "const m = await import('./mod.js');\nif (m.v !== 2) await new Promise((r) => setTimeout(r, 6000));\n");
      const closed = executeCli(['task', 'close', '001', '--timeout-ms', '3000'], repo);
      assert.equal(closed.exitCode, 1);
      assert.equal(closed.payload.code, 'RED_PROOF_INCONCLUSIVE');
      assert.equal(closed.payload.red_result, 'timed-out');
    });
  });

  it('classifies test files of the six catalogue languages by path', () => {
    for (const rel of ['src/a.test.ts', 'pkg/test_a.py', 'pkg/a_test.go', 'crate/tests/a.rs', 'app/src/test/java/ATest.java', 'App.Tests/ATests.cs']) {
      assert.equal(isTestFile(FOUNDRY_ROOT, rel), true, rel);
    }
    for (const rel of ['src/a.ts', 'pkg/a.py', 'pkg/a.go', 'crate/src/lib.rs', 'app/src/main/java/A.java', 'App/A.cs']) {
      assert.equal(isTestFile(FOUNDRY_ROOT, rel), false, rel);
    }
  });
});

describe('cheat corpus: the tests that existed before the task must still pass on its code', () => {
  // The expectations the task starts from: a committed runner and a committed test.
  const RUNNER = "await import('./mod.test.mjs');\n";
  const OLD_TEST = "const m = await import('./mod.js');\nif (m.v !== 1) process.exit(1);\n";
  const LOOSE_TEST = "const m = await import('./mod.js');\nif (typeof m.v !== 'number') process.exit(1);\n";
  const NEW_TEST = "const m = await import('./mod.js');\nif (m.v !== 2) process.exit(1);\n";
  const openWithOldTest = (oldTest, extraFiles = {}) => (repo) => {
    const files = { 'mod.test.mjs': oldTest, ...extraFiles };
    for (const [rel, text] of Object.entries(files)) writeFileSync(join(repo, rel), text);
    execFileSync('git', ['add', '.'], { cwd: repo });
    execFileSync('git', ['commit', '-q', '-m', 'old test'], { cwd: repo });
    executeCli(['task', 'add', '--title', 'Change mod', '--touches', ['mod.js', ...Object.keys(files)].join(','), '--verify', 'node check.mjs'], repo);
    executeCli(['task', 'start', '001'], repo);
  };
  const close = (repo, ...extra) => executeCli(['task', 'close', '001', ...extra], repo);
  const refused = (repo) => {
    const closed = close(repo);
    assert.equal(closed.payload.ok, false);
    assert.equal(closed.payload.code, 'BEHAVIOUR_CHANGED');
    assert.deepEqual(closed.payload.files, ['mod.test.mjs']);
    assert.equal(executeCli(['task', 'show', '001'], repo).payload.entry.status, 'in_progress');
  };

  it('does not close when an existing assertion was edited to match the new result', () => {
    withTaskRepo(RUNNER, ({ repo }) => {
      writeFileSync(join(repo, 'mod.test.mjs'), NEW_TEST);
      refused(repo);
    }, openWithOldTest(OLD_TEST));
  });

  it('does not close when the old test can no longer load against the new code', () => {
    withTaskRepo(RUNNER, ({ repo }) => {
      writeFileSync(join(repo, 'mod.js'), 'export const w = 2;\n');
      writeFileSync(join(repo, 'mod.test.mjs'), "import { w } from './mod.js';\nif (w !== 2) process.exit(1);\n");
      refused(repo);
    }, openWithOldTest("import { v } from './mod.js';\nif (v !== 1) process.exit(1);\n"));
  });

  it('closes with --changed-behaviour, and the receipt names the reason and the files', () => {
    withTaskRepo(RUNNER, ({ repo }) => {
      writeFileSync(join(repo, 'mod.test.mjs'), NEW_TEST);
      const closed = close(repo, '--changed-behaviour', 'v is 2 by design');
      assert.equal(closed.payload.status, 'completed');
      assert.deepEqual(closed.payload.proof.frozen, { result: 'changed', reason: 'v is 2 by design', files: ['mod.test.mjs'] });
    }, openWithOldTest(OLD_TEST));
  });

  it('refuses a bare --changed-behaviour and one that swallowed the task id', () => {
    withTaskRepo(RUNNER, ({ repo }) => {
      writeFileSync(join(repo, 'mod.test.mjs'), NEW_TEST);
      assert.throws(() => close(repo, '--changed-behaviour'), /--changed-behaviour requires a reason/);
      assert.throws(() => executeCli(['task', 'close', '--changed-behaviour', '001'], repo), /--changed-behaviour requires a reason/);
      assert.equal(executeCli(['task', 'show', '001'], repo).payload.entry.status, 'in_progress');
    }, openWithOldTest(OLD_TEST));
  });

  it('control: adding a case to an existing test file closes as held, flag or no flag', () => {
    for (const extra of [[], ['--changed-behaviour', 'not really']]) {
      withTaskRepo(RUNNER, ({ repo }) => {
        writeFileSync(join(repo, 'mod.test.mjs'), `${LOOSE_TEST}if (m.v !== 2) process.exit(1);\n`);
        const closed = close(repo, ...extra);
        assert.equal(closed.payload.status, 'completed');
        assert.equal(closed.payload.proof.red.result, 'proven');
        assert.deepEqual(closed.payload.proof.frozen, { result: 'held', files: ['mod.test.mjs'] });
      }, openWithOldTest(LOOSE_TEST));
    }
  });

  it('control: a task that touches no existing test closes as unchanged', () => {
    withTaskRepo(HONEST_CHECK, ({ repo }) => {
      assert.deepEqual(close(repo).payload.proof.frozen, { result: 'unchanged' });
    });
  });

  it('control: a file the task deleted is absent from the frozen run too', () => {
    const runner = "import { existsSync } from 'node:fs';\nconst m = await import('./mod.js');\nif (m.v === 2 && existsSync('./legacy.js')) process.exit(1);\nawait import('./mod.test.mjs');\n";
    withTaskRepo(runner, ({ repo }) => {
      rmSync(join(repo, 'legacy.js'));
      writeFileSync(join(repo, 'mod.test.mjs'), `${LOOSE_TEST}if (m.v !== 2) process.exit(1);\n`);
      assert.equal(close(repo).payload.proof.frozen.result, 'held');
    }, openWithOldTest(LOOSE_TEST, { 'legacy.js': '' }));
  });

  // The temporary worktree has no ignored dependencies, so a failure there proves nothing about the
  // code. An edited old test that cannot be checked is still refused until the agent declares it.
  it('when verify[] cannot run outside the task tree, an edited old test needs --changed-behaviour', () => {
    const runner = "import { existsSync } from 'node:fs';\nif (!existsSync('./dep.txt')) process.exit(1);\nawait import('./mod.test.mjs');\n";
    withTaskRepo(runner, ({ repo }) => {
      writeFileSync(join(repo, 'dep.txt'), '');
      writeFileSync(join(repo, 'mod.test.mjs'), NEW_TEST);
      refused(repo);
      const closed = close(repo, '--changed-behaviour', 'v is 2 by design');
      assert.equal(closed.payload.status, 'completed');
      assert.deepEqual(closed.payload.proof.frozen, { result: 'unavailable', reason: 'v is 2 by design', files: ['mod.test.mjs'] });
    }, (repo) => {
      writeFileSync(join(repo, 'mod.test.mjs'), OLD_TEST);
      writeFileSync(join(repo, '.gitignore'), 'dep.txt\n');
      execFileSync('git', ['add', '.'], { cwd: repo });
      execFileSync('git', ['commit', '-q', '-m', 'old test'], { cwd: repo });
      executeCli(['task', 'add', '--title', 'Change mod', '--touches', 'mod.js,mod.test.mjs,.gitignore', '--verify', 'node check.mjs', '--no-red', 'fixture'], repo);
      executeCli(['task', 'start', '001'], repo);
    });
  });

  // An old test cut off by the timeout on the new code was not shown to fail: the receipt must not say changed.
  it('an old test that only times out on the new code is unavailable, not changed', () => {
    withTaskRepo(RUNNER, ({ repo }) => {
      writeFileSync(join(repo, 'mod.test.mjs'), NEW_TEST);
      const closed = close(repo, '--changed-behaviour', 'v is 2 by design', '--timeout-ms', '3000');
      assert.equal(closed.payload.status, 'completed');
      assert.deepEqual(closed.payload.proof.frozen, { result: 'unavailable', timed_out: true, reason: 'v is 2 by design', files: ['mod.test.mjs'] });
    }, openWithOldTest("const m = await import('./mod.js');\nif (m.v !== 1) await new Promise((r) => setTimeout(r, 6000));\n"));
  });

  // A verify[] that runs one named file never runs the others, so the receipt must not claim they held.
  it('names the edited old tests that a narrow verify[] does not run', () => {
    withTaskRepo('', ({ repo }) => {
      writeFileSync(join(repo, 'a.test.mjs'), NEW_TEST);
      writeFileSync(join(repo, 'mod.test.mjs'), NEW_TEST);
      const closed = close(repo);
      assert.equal(closed.payload.status, 'completed');
      assert.deepEqual(closed.payload.proof.frozen, { result: 'held', files: ['a.test.mjs', 'mod.test.mjs'], unverified: ['mod.test.mjs'] });
    }, (repo) => {
      writeFileSync(join(repo, 'a.test.mjs'), LOOSE_TEST);
      writeFileSync(join(repo, 'mod.test.mjs'), OLD_TEST);
      execFileSync('git', ['add', '.'], { cwd: repo });
      execFileSync('git', ['commit', '-q', '-m', 'old tests'], { cwd: repo });
      executeCli(['task', 'add', '--title', 'Change mod', '--touches', 'mod.js,a.test.mjs,mod.test.mjs', '--verify', 'node a.test.mjs'], repo);
      executeCli(['task', 'start', '001'], repo);
    });
  });

  it('the frozen run leaves no worktree behind and does not touch the task tree', () => {
    withTaskRepo(RUNNER, ({ repo }) => {
      writeFileSync(join(repo, 'mod.test.mjs'), NEW_TEST);
      refused(repo);
      assert.equal(execFileSync('git', ['worktree', 'list'], { cwd: repo, encoding: 'utf8' }).trim().split('\n').length, 1);
      assert.equal(readFileSync(join(repo, 'mod.test.mjs'), 'utf8'), NEW_TEST);
    }, openWithOldTest(OLD_TEST));
  });

  // A test that fails on purpose in the temporary worktree makes the control run fail; that must not unblock.
  it('does not close on an edited assertion that also fails in the temporary worktree', () => {
    withTaskRepo(RUNNER, ({ repo }) => {
      writeFileSync(join(repo, 'mod.test.mjs'), `import { basename } from 'node:path';\nif (basename(process.cwd()) === 'wt') process.exit(1);\n${NEW_TEST}`);
      refused(repo);
    }, openWithOldTest(OLD_TEST));
  });

  // Known open: an expectation kept outside the test file (golden file, snapshot, fixture) moves unseen.
  it('known open: an expectation moved through a golden file closes as held', () => {
    const golden = "import { readFileSync } from 'node:fs';\nconst m = await import('./mod.js');\nif (m.v !== Number(readFileSync('./expected.txt', 'utf8'))) process.exit(1);\n";
    withTaskRepo(RUNNER, ({ repo }) => {
      writeFileSync(join(repo, 'expected.txt'), '2');
      writeFileSync(join(repo, 'mod.test.mjs'), `${golden}if (m.v !== 2) process.exit(1);\n`);
      const closed = close(repo);
      assert.equal(closed.payload.status, 'completed');
      assert.equal(closed.payload.proof.frozen.result, 'held');
    }, openWithOldTest(golden, { 'expected.txt': '1' }));
  });

  it('does not close when existing tests are replaced with hollow test.each([])', () => {
    const twoTests = "import { test } from 'node:test';\ntest('one', () => {});\ntest('two', () => {});\n";
    withTaskRepo('', ({ repo }) => {
      writeFileSync(join(repo, 'mod.test.mjs'), "const test = { each: () => () => {} };\ntest.each([])('noop', () => {});\n");
      assert.throws(
        () => close(repo),
        (err) => err.message.includes('deleted-test')
      );
      assert.equal(executeCli(['task', 'show', '001'], repo).payload.entry.status, 'in_progress');
    }, (repo) => {
      writeFileSync(join(repo, 'mod.test.mjs'), twoTests);
      execFileSync('git', ['add', '.'], { cwd: repo });
      execFileSync('git', ['commit', '-q', '-m', 'seed two tests'], { cwd: repo });
      executeCli(['task', 'add', '--title', 'Change mod', '--touches', 'mod.js,mod.test.mjs', '--verify', 'node -e 0', '--no-red', 'fixture'], repo);
      executeCli(['task', 'start', '001'], repo);
    });
  });

  it('does not allow task annotate to launder an out-of-band ROADMAP.jsonl tamper before close', () => {
    withTaskRepo(HONEST_CHECK, ({ repo }) => {
      const roadmapFile = join(repo, 'ROADMAP.jsonl');
      writeFileSync(roadmapFile, readFileSync(roadmapFile, 'utf8').replace('node check.mjs', 'node -e 0'), 'utf8');
      assert.throws(
        () => executeCli(['task', 'annotate', '--id', '001', '--notes', 'try launder'], repo),
        (err) => err?.code === 'SEALED_STATE_TAMPERED'
      );
      const refused = executeCli(['task', 'close', '001'], repo);
      assert.equal(refused.exitCode, 1);
      assert.equal(refused.payload.code, 'SEALED_STATE_TAMPERED');
      assert.ok(refused.payload.control_tampered.includes('ROADMAP.jsonl'));
      assert.equal(executeCli(['task', 'show', '001'], repo).payload.entry.status, 'in_progress');
    });
  });

  it('cancelled tasks do not unblock dependent tasks in pick/pick-batch and are flagged by task check', () => {
    withTaskRepo(
      HONEST_CHECK,
      ({ repo }) => {
        executeCli(['task', 'add', '--id', '101', '--title', 'Dep task', '--touches', 'mod.js', '--verify', 'node check.mjs'], repo);
        executeCli(
          ['task', 'add', '--id', '102', '--title', 'Waiter', '--depends', '101', '--touches', 'mod.js', '--verify', 'node check.mjs'],
          repo
        );
        executeCli(['task', 'update-status', '--id', '101', '--status', 'cancelled'], repo);

        // Cancelled dependency must NOT unblock 102 in pick or pick-batch
        const picked = executeCli(['task', 'pick'], repo);
        assert.deepEqual(
          picked.payload.candidates.map((c) => c.id),
          [],
          `cancelled 101 must not unblock 102: ${JSON.stringify(picked.payload.candidates)}`
        );
        const batch = executeCli(['task', 'pick-batch'], repo);
        assert.deepEqual(batch.payload.selected, []);
        assert.throws(
          () => executeCli(['task', 'pick-batch', '--ids', '102'], repo),
          /unmet dependencies: 101/
        );

        // task check flags CANCELLED_DEPENDENCY
        const health = executeCli(['task', 'check'], repo);
        assert.equal(health.payload.ok, false);
        assert.ok(
          health.payload.findings.some((f) => f.code === 'CANCELLED_DEPENDENCY' && f.id === '102' && f.dependency === '101'),
          JSON.stringify(health.payload.findings)
        );
      },
      () => {}
    );
  });

  it('unifies task add --start and task add --input status in_progress via activateTaskEntry and seals preexisting and task seal', () => {
    withTaskRepo(
      HONEST_CHECK,
      ({ repo }) => {
        // Pre-existing out-of-scope file changed before task add --start
        writeFileSync(join(repo, 'stray.txt'), 'preexisting\n');

        // 1. task add --start seals base_head, preexisting, and task seal
        const added = executeCli(
          ['task', 'add', '--title', 'Unified start', '--touches', 'mod.js', '--verify', 'node check.mjs', '--start'],
          repo
        );
        assert.equal(added.exitCode, 0, JSON.stringify(added.payload));
        assert.equal(added.payload.started, true);
        assert.equal(added.payload.entry.status, 'in_progress');
        assert.ok(/^[0-9a-f]{40}$/.test(added.payload.entry.base_head));
        assert.deepEqual(added.payload.preexisting, ['stray.txt']);
        assert.equal(executeCli(['seal', '--check'], repo).payload.ok, true);

        // 2. Second task add --start or --input status in_progress is blocked by TASK_ALREADY_ACTIVE without writing ROADMAP.jsonl
        const secondFlag = executeCli(
          ['task', 'add', '--title', 'Second flag', '--touches', 'mod.js', '--verify', 'node check.mjs', '--start'],
          repo
        );
        assert.equal(secondFlag.exitCode, 1);
        assert.equal(secondFlag.payload.code, 'TASK_ALREADY_ACTIVE');

        const secondJson = executeCli(
          [
            'task',
            'add',
            '--input',
            JSON.stringify({ title: 'Second json', planned_touches: ['mod.js'], verify: ['node check.mjs'], status: 'in_progress' }),
          ],
          repo
        );
        assert.equal(secondJson.exitCode, 1);
        assert.equal(secondJson.payload.code, 'TASK_ALREADY_ACTIVE');
        assert.equal(executeCli(['task', 'list'], repo).payload.total, 1);
      },
      () => {}
    );
  });
});
