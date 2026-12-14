import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { COMMAND_SCHEMAS, executeCli, GLOBAL_FLAG_SCHEMA, parseCliArgs, TASK_SCHEMAS } from '../cli/foundry.mjs';
import { PRIORITY_WEIGHT, splitVerifySteps, TASK_HELP, VALID_STATUSES } from '../lib/ledger.mjs';
import { AGENT_MARKERS, allCatalogues, checkDeletedTests, checkHarnessGuard, checkPreCommitGate, checkScope, checkSource, readOverrides, specsForCatalogue } from '../lib/code-checks.mjs';
import { collapseTemplates } from '../lib/compressor.mjs';
import { FOUNDRY_ROOT, RULESET, SUBAGENT_RULESET } from '../lib/host-adapter.mjs';
import { checkDepGuard, checkImportGuard } from '../lib/dep-gates.mjs';
import { evaluateStopGate } from '../hooks/stop.mjs';
import { checkFoundryPackage, computePackagedTreeDigest, hostSyncCommand, inspectInstalledHosts, installFoundryLinkShim } from '../lib/doctor-hooks.mjs';
import { formatCliOutput, resolveOutputFormat } from '../lib/receipt-format.mjs';

// task --help is an index of usages; each subcommand's own --help carries its flags.
const taskHelpRows = (dir) =>
  Object.fromEntries(Object.keys(executeCli(['task', '--help'], dir).payload.subcommands).map((sub) => [sub, executeCli(['task', sub, '--help'], dir).payload]));

// Frictions an agent reported after real tasks under Foundry: blocks and noise that cost a turn
// without protecting anything.

function withRepo(fn) {
  const repo = mkdtempSync(join(tmpdir(), 'foundry-field-'));
  const dataDir = mkdtempSync(join(tmpdir(), 'foundry-field-data-'));
  const prevEnv = process.env.FOUNDRY_PLUGIN_DATA;
  process.env.FOUNDRY_PLUGIN_DATA = dataDir;
  const cleanup = () => {
    if (prevEnv === undefined) delete process.env.FOUNDRY_PLUGIN_DATA;
    else process.env.FOUNDRY_PLUGIN_DATA = prevEnv;
    rmSync(repo, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  };
  let result;
  try {
    execFileSync('git', ['init', '-q'], { cwd: repo });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
    execFileSync('git', ['config', 'user.name', 'Foundry Test'], { cwd: repo });
    for (const dir of ['src', 'target', 'other']) mkdirSync(join(repo, dir));
    writeFileSync(join(repo, 'src', 'a.js'), 'export const a = 1;\n');
    writeFileSync(join(repo, 'target', 'out.txt'), 'built\n');
    writeFileSync(join(repo, 'other', 'b.js'), 'export const b = 1;\n');
    writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'demo', dependencies: {} }));
    execFileSync('git', ['add', '.'], { cwd: repo });
    execFileSync('git', ['commit', '-q', '-m', 'initial'], { cwd: repo });
    result = fn(repo, dataDir);
  } catch (err) {
    cleanup();
    throw err;
  }
  // An async callback keeps the repo and env until it settles.
  if (typeof result?.then === 'function') return result.finally(cleanup);
  cleanup();
  return result;
}

describe('field report: a copy reads its sources and writes only its destination', () => {
  const scope = (repo, command, tool = 'Bash') =>
    checkScope({ root: repo, task: { id: '1', scope: ['src/**'] }, call: { tool, cwd: repo, input: { command } } });

  it('allows copying an out-of-scope file out of the repository', () => {
    withRepo((repo, scratch) => {
      assert.equal(scope(repo, `cp target/out.txt "${scratch}/out.txt"`).fires, false);
      assert.equal(scope(repo, `cp -r target other "${scratch}"`).fires, false);
      assert.equal(scope(repo, `Copy-Item target/out.txt -Destination "${scratch}"`, 'PowerShell').fires, false);
      assert.equal(scope(repo, `Copy-Item -Destination "${scratch}" -Path target/out.txt`, 'PowerShell').fires, false);
    });
  });

  it('still blocks a copy whose destination is out of scope, wherever the destination is written', () => {
    withRepo((repo) => {
      assert.equal(scope(repo, 'cp src/a.js other/b.js').file, 'other/b.js');
      assert.equal(scope(repo, 'cp -t other src/a.js').file, 'other');
      assert.equal(scope(repo, 'Copy-Item -Destination other/b.js -Path src/a.js', 'PowerShell').file, 'other/b.js');
      assert.equal(scope(repo, 'mv other/b.js src/b.js').file, 'other/b.js');
    });
  });

  it('still names the destination when a redirect follows it or the target flag is combined', () => {
    withRepo((repo) => {
      for (const command of [
        'cp src/a.js other/b.js 2> /dev/null',
        'cp src/a.js other/b.js 2>/dev/null',
        'cp src/a.js other/b.js > src/log.txt',
        'cp src/a.js other/b.js >> src/log.txt 2>&1',
        'cp src/a.js other/b.js < src/a.js',
      ]) {
        assert.equal(scope(repo, command).file, 'other/b.js', command);
      }
      assert.equal(scope(repo, 'cp -rt other src/a.js').file, 'other');
      // What the shell drops or expands after the destination must not become the destination.
      for (const command of ['cp src/a.js other/b.js # src/a.js', 'cp src/a.js other/b.js $EMPTY', 'cp src/a.js other/b.js `true`']) {
        assert.equal(scope(repo, command).file, 'other/b.js', command);
      }
      assert.equal(scope(repo, 'cp src/a.js src/b.js > other/b.js').file, 'other/b.js');
    });
  });
});

describe('field report: the scope guard leaves alone what git ignores, as the close already does', () => {
  const withIgnored = (fn) =>
    withRepo((repo) => {
      writeFileSync(join(repo, '.gitignore'), 'build/\ntarget/\nnode_modules/\nvendor/\n.env\n');
      for (const dir of ['build', 'node_modules/dep', 'vendor/lib']) mkdirSync(join(repo, dir), { recursive: true });
      for (const rel of ['build/out.txt', 'node_modules/dep/index.js', 'vendor/lib/x.go', '.env']) writeFileSync(join(repo, rel), 'x\n');
      const fires = (rel) => {
        const call = (tool, input) => checkScope({ root: repo, task: { id: '1', scope: ['src/**'] }, call: { tool, cwd: repo, input } });
        return [call('Bash', { command: `sed -i s/x/y/ ${rel}` }).fires, call('Edit', { file_path: join(repo, rel) }).fires];
      };
      return fn(fires);
    });

  it('allows a write to an ignored, untracked build file from the shell and from the edit tool', () => {
    withIgnored((fires) => assert.deepEqual(fires('build/out.txt'), [false, false]));
  });

  it('still blocks the ignored folders of other ecosystems that hold code the tests load', () => {
    withRepo((repo) => {
      const dirs = ['.yarn/cache', '.pnpm-store/v3', '.tox/py/lib', '.nox/s', '__pycache__', 'deps/x', 'third_party/y', 'pkg/__pypackages__/3', 'elm-stuff/p', 'Carthage/Build', '.pixi/envs'];
      writeFileSync(join(repo, '.gitignore'), `${dirs.map((d) => `${d.split('/')[0] === 'pkg' ? '__pypackages__' : d.split('/')[0]}/`).join('\n')}\n`);
      for (const dir of dirs) {
        mkdirSync(join(repo, dir), { recursive: true });
        writeFileSync(join(repo, dir, 'f.js'), 'x\n');
        const res = checkScope({ root: repo, task: { id: '1', scope: ['src/**'] }, call: { tool: 'Edit', cwd: repo, input: { file_path: join(repo, dir, 'f.js') } } });
        assert.equal(res.fires, true, dir);
      }
    });
  });

  it('still blocks dependency folders, env files, and a tracked file under an ignored folder', () => {
    withIgnored((fires) => {
      for (const rel of ['node_modules/dep/index.js', 'vendor/lib/x.go', '.env', 'target/out.txt', 'other/b.js']) {
        assert.deepEqual(fires(rel), [true, true], rel);
      }
    });
  });
});

describe('field report: a block on a chained command says that none of it ran', () => {
  const HOOK = fileURLToPath(new URL('../hooks/pre-tool.mjs', import.meta.url));
  const NOTE = 'No part of this command ran: a block refuses the whole call.';
  const deny = (repo, dataDir, command, host = 'claude') => {
    const payload =
      host === 'antigravity'
        ? { conversationId: 'c-chain', workspacePaths: [repo], toolCall: { name: 'run_command', args: { CommandLine: command, Cwd: repo } } }
        : { cwd: repo, session_id: 's-chain', tool_name: 'Bash', tool_input: { command } };
    const out = execFileSync(process.execPath, [HOOK, host], {
      cwd: repo,
      env: { ...process.env, FOUNDRY_PLUGIN_DATA: dataDir },
      encoding: 'utf8',
      input: JSON.stringify(payload),
    });
    const parsed = out ? JSON.parse(out) : {};
    const reason = host === 'antigravity' ? parsed.reason : parsed.hookSpecificOutput?.permissionDecisionReason;
    return reason ? JSON.parse(reason) : null;
  };
  const withTask = (fn) =>
    withRepo((repo, dataDir) => {
      executeCli(['task', 'add', '--title', 'T', '--touches', 'src/a.js', '--verify', 'node -e 0', '--no-red', 'fixture'], repo);
      executeCli(['task', 'start', '001'], repo);
      return fn((command, host) => deny(repo, dataDir, command, host));
    });

  it('adds the note when the blocked command has several parts, on every host', () => {
    withTask((run) => {
      for (const host of ['claude', 'codex', 'antigravity']) {
        const hit = run('git status && echo "a; b" > other/b.js; ls', host);
        assert.equal(hit.code, 'OUT_OF_SCOPE_WRITE', host);
        assert.equal(hit.note, NOTE, host);
      }
    });
  });

  it('adds nothing to a single blocked command or to an allowed chain', () => {
    withTask((run) => {
      const single = run('echo "a && b; c" > other/b.js');
      assert.equal(single.code, 'OUT_OF_SCOPE_WRITE');
      assert.equal('note' in single, false);
      assert.equal(run('git status && ls'), null);
    });
  });
});

describe('the terminal and the hooks keep their state in one folder', () => {
  const ADAPTER = new URL('../lib/host-adapter.mjs', import.meta.url).href;
  const dataDir = (home, extra) => {
    const env = { ...process.env, HOME: home, USERPROFILE: home, ...extra };
    for (const key of ['FOUNDRY_PLUGIN_DATA', 'PLUGIN_DATA', 'CLAUDE_PLUGIN_DATA']) if (!(key in extra)) delete env[key];
    return execFileSync(process.execPath, ['-e', `import(${JSON.stringify(ADAPTER)}).then((m) => console.log(m.pluginDataDir()))`], { env, encoding: 'utf8' }).trim();
  };

  it('resolves the same folder under the home directory with or without the host variables', () => {
    withRepo((home, hostData) => {
      const terminal = dataDir(home, {});
      const hook = dataDir(home, { CLAUDE_PLUGIN_DATA: hostData, PLUGIN_DATA: hostData });
      assert.equal(terminal, resolve(home, '.foundry'));
      assert.equal(hook, terminal);
    });
  });

  it('still honours FOUNDRY_PLUGIN_DATA', () => {
    withRepo((home, chosen) => assert.equal(dataDir(home, { FOUNDRY_PLUGIN_DATA: chosen }), resolve(chosen)));
  });
});

describe('field report: a dry-run install adds no dependency', () => {
  const guard = (repo, command) => checkDepGuard({ tool: 'Bash', cwd: repo, input: { command } }, {}, repo);

  it('lets a dry run through for the managers that have one', () => {
    withRepo((repo) => {
      for (const command of ['cargo add --dry-run toml', 'npm install --dry-run axios', 'pip install requests --dry-run', 'uv pip install --dry-run requests']) {
        assert.equal(guard(repo, command), null, command);
      }
    });
  });

  it('still stops a real install, and a dry-run flag on a manager that has no dry run', () => {
    withRepo((repo) => {
      for (const command of ['cargo add toml', 'npm install axios', 'yarn add --dry-run axios', 'pnpm add --dry-run axios', 'npm install axios && echo --dry-run']) {
        assert.equal(guard(repo, command)?.code, 'NEW_DEPENDENCY_INSTALL', command);
      }
    });
  });
});

describe('field report: a collapse marker says what the collapsed lines have in common', () => {
  it('shows the shared shape of collapsed test results', () => {
    const lines = Array.from({ length: 13 }, (_, i) => `test parser::case_${i} ... ok`);
    assert.deepEqual(collapseTemplates(lines), [
      'test parser::case_0 ... ok',
      '[foundry hook: 12 similar lines collapsed, each of the form: test * ... ok]',
    ]);
  });
});

describe('field report: task widen takes several paths in one call', () => {
  it('widens every listed path with one audit record each', () => {
    withRepo((repo) => {
      executeCli(['task', 'add', '--title', 'T', '--touches', 'src/a.js', '--verify', 'node -e 0', '--no-red', 'fixture'], repo);
      executeCli(['task', 'start', '001'], repo);
      const res = executeCli(['task', 'widen', '--add', 'other/b.js, target/out.txt,src/a.js', '--why', 'companion files'], repo);
      assert.deepEqual(res.payload.planned_touches, ['src/a.js', 'other/b.js', 'target/out.txt']);
      assert.deepEqual(res.payload.widenings.map((w) => [w.path, w.why]), [
        ['other/b.js', 'companion files'],
        ['target/out.txt', 'companion files'],
        ['src/a.js', 'companion files'],
      ]);
      assert.throws(() => executeCli(['task', 'widen', '--add', 'other/c.js,.foundry/x', '--why', 'companion files'], repo), /protected harness path/);
      assert.deepEqual(executeCli(['task', 'show', '001'], repo).payload.entry.planned_touches, ['src/a.js', 'other/b.js', 'target/out.txt']);
    });
  });
});

describe('audit of 2.1.0: an installed copy in use still matches its package', () => {
  it('leaves out the markers a host keeps in the folder while sessions use it', () => {
    withRepo((_repo, installed) => {
      writeFileSync(join(installed, 'plugin.json'), '{}');
      const idle = computePackagedTreeDigest(installed);
      mkdirSync(join(installed, '.in_use'));
      writeFileSync(join(installed, '.in_use', '4242'), '');
      const inUse = computePackagedTreeDigest(installed);
      assert.equal(inUse.file_count, 1);
      assert.equal(inUse.tree_sha256, idle.tree_sha256);
    });
  });
});

describe('audit of 2.1.0: the usage text names what the CLI accepts', () => {
  it('lists every command after an unknown one, and checkpoint among the task subcommands', () => {
    withRepo((repo) => {
      const { commands } = executeCli([], repo).payload;
      assert.throws(
        () => executeCli(['bogus'], repo),
        (err) => commands.every((name) => err.message.includes(name))
      );
      assert.throws(() => executeCli(['task'], repo), /\|checkpoint\|/);
    });
  });
});

describe('audit of 2.1.0: a JVM test disabled on one line with what follows is refused', () => {
  const skipped = specsForCatalogue(allCatalogues().find((c) => c.id === 'jvm')).find((spec) => spec.shortId === 'skipped-test');
  const fires = (repo, file, content) => checkSource({ root: repo, call: { tool: 'Write', cwd: repo, input: { file_path: file, content } } }, skipped).fires;

  it('refuses @Disabled and @Ignore followed by another annotation or the declaration', () => {
    withRepo((repo) => {
      for (const [file, content] of [
        ['src/test/java/YTest.java', 'class YTest {\n  @Disabled @Test void y() {}\n}\n'],
        ['src/test/java/YTest.java', 'public class YTest {\n  @Ignore @Test public void y() {}\n}\n'],
        ['src/test/kotlin/YTest.kt', 'class YTest {\n  @Ignore fun y() {}\n}\n'],
      ]) {
        assert.equal(fires(repo, file, content), true, content);
      }
    });
  });

  it('still allows the conditional annotations and the same words inside a string', () => {
    withRepo((repo) => {
      for (const content of [
        'class YTest {\n  @DisabledOnOs(OS.WINDOWS) @Test void y() {}\n}\n',
        'class YTest {\n  @DisabledIfSystemProperty(named = "ci", matches = "true") @Test void y() {}\n}\n',
        'class YSpec {\n  @IgnoreIf({ os.windows }) def y() {}\n}\n',
        'class YTest {\n  String s = "@Disabled @Test";\n}\n',
      ]) {
        assert.equal(fires(repo, 'src/test/java/YTest.java', content), false, content);
      }
    });
  });
});

// With the CLI path in a variable, `F=…; node $F allow …` and a PowerShell splat of
// `task update-status` used to pass the text guard.
describe('field report: a human-only write refuses inside the agent shell', () => {
  const CLI = fileURLToPath(new URL('../cli/foundry.mjs', import.meta.url));
  const run = (repo, env, args) => {
    const r = spawnSync(process.execPath, [CLI, ...args, '--repo', repo], { env, encoding: 'utf8' });
    return { status: r.status, payload: JSON.parse(r.stdout.trim().split('\n').pop()) };
  };
  const envs = (dataDir) => {
    const owner = { ...process.env, FOUNDRY_PLUGIN_DATA: dataDir };
    for (const marker of AGENT_MARKERS) delete owner[marker];
    return { owner, agent: { ...owner, CLAUDECODE: '1' } };
  };

  it('refuses allow, require-receipt on|off, task correct and task update-status when CLAUDECODE is set', () => {
    withRepo((repo, dataDir) => {
      const { agent } = envs(dataDir);
      for (const args of [
        ['allow', 'deleted-test', '--file', 'src/a.js', '--why', 'retire the old styles'],
        ['allow', '--revoke', 'deleted-test'],
        ['allow', 'deleted-test', '--why', 'retire the old styles', '-h'],
        ['allow', 'deleted-test', '--why', 'retire the old styles', '--help'],
        ['require-receipt', 'off'],
        ['task', 'correct', '--id', '001', '--verify', 'node -e 0'],
        ['task', 'update-status', '--id', '001', '--status', 'planned'],
      ]) {
        const r = run(repo, agent, args);
        assert.equal(r.payload.code, 'HUMAN_ONLY', args.join(' '));
        assert.equal(r.status, 1, args.join(' '));
      }
      assert.deepEqual(readOverrides(repo), []);
    });
  });

  it('still lets the owner write, and the agent read', () => {
    withRepo((repo, dataDir) => {
      const { owner, agent } = envs(dataDir);
      assert.equal(run(repo, agent, ['allow', '--list']).payload.ok, true);
      assert.equal(run(repo, agent, ['require-receipt']).payload.ok, true);
      assert.equal(run(repo, owner, ['allow', 'deleted-test', '--file', 'src/a.js', '--why', 'retire the old styles']).payload.ok, true);
      assert.equal(readOverrides(repo).length, 1);
    });
  });

  it('refuses a shell command that clears or changes the agent marker', () => {
    withRepo((repo) => {
      const guard = (command, tool = 'Bash') => checkHarnessGuard({ tool, cwd: repo, input: { command } }, repo)?.code ?? null;
      for (const [command, tool] of [
        ['CLAUDECODE= node $F allow deleted-test --why "x"'],
        ['env -u CLAUDECODE node $F allow deleted-test --why "x"'],
        ['unset CLAUDECODE; node $F task correct --id 1'],
        ['env -i PATH="$PATH" node $F allow deleted-test --why "x"'],
        ['env - node $F allow deleted-test --why "x"'],
        ['env -vi node $F allow deleted-test --why "x"'],
        ['Start-Process node -ArgumentList $a -UseNewEnvironment', 'PowerShell'],
        ['export CLAUDECODE='],
        ['CLAUDECODE="$EMPTY" node $F allow deleted-test --why "x"'],
        ['Remove-Item Env:CLAUDECODE; node $f @a', 'PowerShell'],
        ["$env:CLAUDECODE = ''; node $f @a", 'PowerShell'],
        ["[Environment]::SetEnvironmentVariable('CLAUDECODE', $null)", 'PowerShell'],
        ['cmd /c "set CLAUDECODE=&& node x.mjs allow deleted-test"', 'PowerShell'],
        ['env -v -u CLAUDECODE node $F allow deleted-test --why "x"'],
        ['env -u CLAUDECODE agy; node $F allow deleted-test --why "x"'],
        ['env -u CLAUDECODE bash -c "node $F allow deleted-test"'],
        ['env -u CLAUDECODE $X'],
        ['node -e "delete process.env.CLAUDECODE; require(\'node:child_process\').spawnSync(\'node\', [f, \'allow\'])"'],
        ['ri Env:\\CLAUDECODE; node $f @a', 'PowerShell'],
        // Forms an independent review found passing the first version of this check.
        ['unset "CLAUDECODE"'],
        ['unset -v "CLAUDECODE"'],
        ['unset CLAUDE""CODE'],
        ['x=CLAUDE; unset ${x}CODE'],
        ['export -n CLAUDECODE'],
        ['declare +x CLAUDECODE'],
        ['typeset +x CLAUDECODE'],
        ['${env:CLAUDECODE}=$null', 'PowerShell'],
        ['Get-ChildItem Env: | ? Name -eq CLAUDECODE | Remove-Item', 'PowerShell'],
        ['node -e "const {CLAUDECODE,...e}=process.env;require(\'child_process\').execFileSync(\'node\',[\'a\'],{env:e})"'],
        ['"env" -i node a.js'],
        ['/usr/bin/env -i node a.js'],
        ['\\env -i node a.js'],
        // The command need not be the first word: keywords, prefixes and subshells come before it.
        ['{ unset CLAUDECODE; node $F allow x; }'],
        ['if true; then unset CLAUDECODE; fi; node $F allow x'],
        ['command env -u CLAUDECODE node $F allow x'],
        ['exec env -u CLAUDECODE node $F allow x'],
        ['time env -i node $F allow x'],
        ['nohup env -i node $F allow x'],
        ['builtin unset CLAUDECODE'],
        ['( env -i node $F allow x )'],
        ['echo $(env -u CLAUDECODE node $F allow x)'],
        ['(CLAUDECODE= node $F allow x)'],
        ['if true; then CLAUDECODE= node $F allow x; fi'],
        ['env -S "-u CLAUDECODE node $F allow x"'],
        ['if ($true) { Remove-Item Env:CLAUDECODE }; node $f @a', 'PowerShell'],
      ]) {
        assert.equal(guard(command, tool), 'AGENT_MARKER_PROTECTED', command);
      }
      // Reading or naming the marker is fine, and so is starting another host's agent with it cleared.
      for (const [command, tool] of [
        ['echo "$CLAUDECODE ${CLAUDECODE}"'],
        ['grep -rn "CLAUDECODE" .'],
        ['printenv CLAUDECODE'],
        ['CLAUDECODE=1 node x.mjs'],
        ['git commit -m "docs: the CLI refuses when CLAUDECODE=1"'],
        ['node -e "console.log(process.env.CLAUDECODE)"'],
        ['node -e "const m = process.env.CLAUDECODE; delete process.env.FORCE_COLOR"'],
        ['node cli/foundry.mjs task add --title "Marker" --summary "keeps CLAUDECODE in the agent shell"'],
        ['node cli/foundry.mjs task close --commit "fix: refuse writes when CLAUDECODE is set"'],
        ['env -u CLAUDECODE agy -p "summarise the diff; then stop"'],
        ['Get-Item Env:CLAUDECODE', 'PowerShell'],
        ["if ($env:CLAUDECODE -eq '1') { 'agent' }", 'PowerShell'],
        ['docker run --env -i alpine true'],
        ['printenv PATH'],
        ['git commit -m "unset CLAUDECODE docs"'],
        ['git commit -m "fix: set CLAUDECODE= handling"'],
        ['grep -rn "CLAUDECODE=" lib'],
        ['git log --oneline  # env -i'],
        ['env -u CLAUDECODE codex\n'],
        ['env | grep CLAUDECODE'],
        ['export CLAUDECODE'],
        ['Get-ChildItem Env: | Select-Object Name', 'PowerShell'],
        ['local x="$1"'],
        ['declare -n ref=$1'],
        ['echo "then unset CLAUDECODE"'],
      ]) {
        assert.equal(guard(command, tool), null, command);
      }
    });
  });

  it('judges a long single-line command in linear time', () => {
    withRepo((repo) => {
      const started = Date.now();
      const verdict = checkHarnessGuard({ tool: 'Bash', cwd: repo, input: { command: `echo ${'env '.repeat(200000)}` } }, repo);
      assert.equal(verdict, null, 'long plain echo must not false-positive in checkHarnessGuard');
      assert.ok(Date.now() - started < 3000, `took ${Date.now() - started} ms`);
    });
  });
});

// With newer hooks and an older cached CLI, a close could seal a proof that lacked the red and frozen
// runs. Every such call names the old path.
describe('field report: a Foundry CLI older than the hooks is refused', () => {
  const OWN_CLI = fileURLToPath(new URL('../cli/foundry.mjs', import.meta.url));
  const withInstall = (version, fn, layout = 'bin') => {
    const dir = mkdtempSync(join(tmpdir(), 'foundry-install-'));
    try {
      mkdirSync(join(dir, layout));
      writeFileSync(join(dir, layout, 'foundry.mjs'), '');
      if (version) writeFileSync(join(dir, 'plugin.json'), JSON.stringify({ name: 'foundry', version }));
      return fn(join(dir, layout, 'foundry.mjs'));
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  };

  for (const layout of ['bin', 'cli']) it(`refuses running an older install under ${layout}/, however the path reaches node`, () => {
    withRepo((repo) => {
      const guard = (command, tool = 'Bash') => checkHarnessGuard({ tool, cwd: repo, input: { command } }, repo);
      withInstall('2.0.3', (old) => {
        for (const [command, tool] of [
          [`$f = '${old}'; foreach ($a in @(@('task','update-status','1605','--status','planned'))) { $u = node $f @a 2>&1 | Out-String }`, 'PowerShell'],
          [`Set-Location ${repo}; (node ${old} task close 1594) | ForEach-Object { $_ }`, 'PowerShell'],
          [`& '${old}' task status`, 'PowerShell'],
          [`F=${old}; node $F task close`],
          [`node "${old}" task status`],
          [`cd ${repo} && node --no-warnings ${old} verify`],
          [`cd ${dirname(dirname(old))} && node ${layout}/foundry.mjs task status`],
          [`cd "${dirname(old)}" && node ./foundry.mjs task status`],
          [`Set-Location '${dirname(dirname(old))}'; node ${layout}/foundry.mjs task status`, 'PowerShell'],
          [`cd ${dirname(dirname(old))} && node -e "import('./${layout}/foundry.mjs')"`],
          [`node -r ./preload.cjs ${old} task status`],
          [`node $(echo C:/Users/u/.claude/plugins/cache/foundry/foundry/2.0.3)/${layout}/foundry.mjs task status`],
          [`D=${dirname(dirname(old))}; node $D/${layout}/foundry.mjs task status`],
          [`$d = '${dirname(dirname(old))}'; node "$d/${layout}/foundry.mjs" task status`, 'PowerShell'],
        ]) {
          const denied = guard(command, tool);
          assert.equal(denied?.code, 'STALE_CLI', command);
          assert.match(denied.fix, /[\\/]cli[\\/]foundry\.mjs"/);
        }
      }, layout);
    });
  });

  it('ships its CLI from cli/ with no tracked file under bin/, which claude.ai refuses', () => {
    assert.equal(execFileSync('git', ['ls-files', 'bin'], { cwd: FOUNDRY_ROOT, encoding: 'utf8' }).trim(), '');
    assert.match(execFileSync('git', ['ls-files', '-s', 'cli/foundry.mjs'], { cwd: FOUNDRY_ROOT, encoding: 'utf8' }), /^100755 /);
    const run = spawnSync(process.execPath, [OWN_CLI, 'task', '--help'], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    assert.match(JSON.parse(run.stdout).identity.cli, /\/cli\/foundry\.mjs"$/);
  });

  it('lets through its own CLI, a newer one, one without a version, and commands that only name the old path', () => {
    withRepo((repo) => {
      const guard = (command) => checkHarnessGuard({ tool: 'Bash', cwd: repo, input: { command } }, repo)?.code ?? null;
      assert.equal(guard(`node "${OWN_CLI}" task status`), null);
      withInstall('99.0.0', (newer) => assert.equal(guard(`node "${newer}" task status`), null));
      withInstall(null, (unknown) => assert.equal(guard(`node "${unknown}" task status`), null));
      withInstall('2.0.3', (old) => {
        for (const command of [
          `ls -la ${old}`,
          `grep -n allow ${old}`,
          `git diff --no-index ${old} ${OWN_CLI}`,
          `echo node ${old} task status`,
          'ls C:/Users/u/.claude/plugins/cache/foundry/foundry/2.0.3; node a.js',
          `cd ${dirname(dirname(old))} && ls bin/foundry.mjs`,
        ]) {
          assert.equal(guard(command), null, command);
        }
      });
    });
  });
});

// A close had to widen to files another session had changed before the task started.
describe('field report: task start records files already changed outside scope', () => {
  const startWithStray = (repo) => {
    writeFileSync(join(repo, 'other', 'b.js'), 'export const b = 2;\n');
    executeCli(['task', 'add', '--title', 'Stray', '--touches', 'src/**', '--verify', 'node -e 0', '--no-red', 'fixture only'], repo);
    const started = executeCli(['task', 'start', '001'], repo).payload;
    writeFileSync(join(repo, 'src', 'a.js'), 'export const a = 2;\n');
    return started;
  };

  it('names the recorded file and closes and commits without it while it is unchanged', async () => {
    await withRepo(async (repo) => {
      const started = startWithStray(repo);
      assert.deepEqual(started.preexisting, ['other/b.js'], JSON.stringify(started));
      const gate = await evaluateStopGate('claude', { cwd: repo, last_assistant_message: 'Done.' }, repo);
      assert.equal(gate?.out_of_scope, undefined, JSON.stringify(gate));
      assert.deepEqual(gate.changed_files, ['src/a.js']);
      const closed = executeCli(['task', 'close', '001', '--commit', 'change a'], repo).payload;
      assert.equal(closed.ok, true, JSON.stringify(closed));
      assert.deepEqual(closed.proof.changed_files, ['src/a.js']);
      assert.deepEqual(closed.proof.preexisting_left_out, ['other/b.js']);
      const committed = execFileSync('git', ['show', '--name-only', '--format=', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
      assert.equal(committed, 'src/a.js');
      assert.match(execFileSync('git', ['status', '--short'], { cwd: repo, encoding: 'utf8' }), /other\/b\.js/);
    });
  });

  it('counts a recorded file again once the task edits it', () => {
    withRepo((repo) => {
      startWithStray(repo);
      writeFileSync(join(repo, 'other', 'b.js'), 'export const b = 3;\n');
      assert.throws(() => executeCli(['task', 'close', '001'], repo), /outside task 001 scope.*other\/b\.js/);
    });
  });

  const startClean = (repo) => {
    executeCli(['task', 'add', '--title', 'Clean', '--touches', 'src/**', '--verify', 'node -e 0', '--no-red', 'fixture only'], repo);
    executeCli(['task', 'start', '001'], repo);
    writeFileSync(join(repo, 'src', 'a.js'), 'export const a = 2;\n');
  };

  it('records nothing when an open task is started again', () => {
    withRepo((repo) => {
      startClean(repo);
      writeFileSync(join(repo, 'other', 'b.js'), 'export const b = 2;\n');
      assert.equal(executeCli(['task', 'start', '001'], repo).payload.preexisting, undefined);
      assert.throws(() => executeCli(['task', 'close', '001'], repo), /outside task 001 scope.*other\/b\.js/);
    });
  });

  it('records nothing when a paused task is started again', () => {
    withRepo((repo) => {
      startClean(repo);
      executeCli(['task', 'update-status', '--id', '001', '--status', 'planned'], repo);
      writeFileSync(join(repo, 'other', 'b.js'), 'export const b = 2;\n');
      assert.equal(executeCli(['task', 'start', '001'], repo).payload.preexisting, undefined);
      assert.throws(() => executeCli(['task', 'close', '001'], repo), /outside task 001 scope.*other\/b\.js/);
    });
  });

  it('never records a file hidden from Git', () => {
    withRepo((repo) => {
      writeFileSync(join(repo, 'other', 'b.js'), 'export const b = 2;\n');
      execFileSync('git', ['update-index', '--assume-unchanged', 'other/b.js'], { cwd: repo });
      executeCli(['task', 'add', '--title', 'Clean', '--touches', 'src/**', '--verify', 'node -e 0', '--no-red', 'fixture only'], repo);
      assert.equal(executeCli(['task', 'start', '001'], repo).payload.preexisting, undefined);
      assert.throws(() => executeCli(['task', 'close', '001'], repo), /other\/b\.js/);
    });
  });
});

// A close that stops at its first blocker makes every finding cost a slow close run of its own.
describe('field report: close reports every blocker it has computed', () => {
  it('names the code-check findings together with files outside scope', () => {
    withRepo((repo) => {
      mkdirSync(join(repo, 'tests'));
      writeFileSync(join(repo, 'tests', 'a.test.js'), "it('a', () => {});\n");
      execFileSync('git', ['add', '.'], { cwd: repo });
      execFileSync('git', ['commit', '-q', '-m', 'tests'], { cwd: repo });
      executeCli(['task', 'add', '--title', 'Two blockers', '--touches', 'tests/a.test.js', '--verify', 'node -e 0', '--no-red', 'fixture only'], repo);
      executeCli(['task', 'start', '001'], repo);
      writeFileSync(join(repo, 'tests', 'a.test.js'), "it.skip('a', () => {});\n");
      writeFileSync(join(repo, 'other', 'b.js'), 'export const b = 2;\n');
      assert.throws(
        () => executeCli(['task', 'close', '001'], repo),
        (err) => /outside task 001 scope.*other\/b\.js/.test(err.message) && /skipped-test \(tests\/a\.test\.js/.test(err.message)
      );
    });
  });

  it('reports changed behaviour together with a red proof that does not discriminate', () => {
    withRepo((repo) => {
      writeFileSync(join(repo, 'mod.js'), 'export const v = 1;\n');
      const oldTest = "import assert from 'node:assert/strict';\nimport { it } from 'node:test';\nimport { v } from './mod.js';\nit('v', () => assert.equal(v, 1));\n";
      writeFileSync(join(repo, 'mod.test.mjs'), oldTest);
      writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'demo', type: 'module' }));
      execFileSync('git', ['add', '.'], { cwd: repo });
      execFileSync('git', ['commit', '-q', '-m', 'mod'], { cwd: repo });
      executeCli(['task', 'add', '--title', 'Both proofs', '--touches', 'mod.js,mod.test.mjs', '--verify', 'node --test mod.test.mjs'], repo);
      executeCli(['task', 'start', '001'], repo);
      writeFileSync(join(repo, 'mod.js'), 'export const v = 2;\n');
      writeFileSync(join(repo, 'mod.test.mjs'), oldTest.replace('assert.equal(v, 1)', "assert.equal(typeof v, 'number')"));
      const closed = executeCli(['task', 'close', '001'], repo).payload;
      assert.equal(closed.code, 'NOT_DISCRIMINATING');
      assert.equal(closed.also?.[0]?.code, 'BEHAVIOUR_CHANGED', JSON.stringify(closed));
      assert.deepEqual(closed.also[0].files, ['mod.test.mjs']);
    });
  });
});

// Repeated stop-gate blocks listing hundreds of changed paths and every override reason cost a lot of
// context. Close and verify still list everything.
describe('field report: the stop gate sends counts and short lists', () => {
  it('keeps the first 20 changed files and overrides, with the totals and no override reasons', async () => {
    await withRepo(async (repo) => {
      executeCli(['task', 'add', '--title', 'Many files', '--touches', 'src/**', '--verify', 'node -e 0', '--no-red', 'fixture only'], repo);
      executeCli(['task', 'start', '001'], repo);
      for (let i = 0; i < 25; i++) {
        writeFileSync(join(repo, 'src', `f${i}.js`), `export const v${i} = ${i};\n`);
        executeCli(['allow', 'skipped-test', '--file', `src/f${i}.js`, '--why', `owner approved retiring file ${i}`], repo);
      }
      const gate = await evaluateStopGate('claude', { cwd: repo, last_assistant_message: 'Done.' }, repo);
      assert.equal(gate?.code, 'OPEN_TASK_UNCLOSED');
      assert.equal(gate.changed_files.length, 20);
      assert.ok(gate.changed_count >= 25, String(gate.changed_count));
      assert.equal(gate.overrides_used.length, 20);
      assert.equal(gate.overrides_count, 25);
      assert.ok(gate.overrides_used.every((o) => o.check === 'skipped-test' && !('why' in o)));
      assert.ok(JSON.stringify(gate).length < 4000, String(JSON.stringify(gate).length));
    });
  });
});

// A deny that suggests a bare `foundry allow` for the first file only and no --repo sends the user's
// paste to the wrong repo or an older CLI's store.
describe('field report: a refusal names the running Foundry and a runnable allow line', () => {
  const CLI = fileURLToPath(new URL('../cli/foundry.mjs', import.meta.url));
  const HOOKS = fileURLToPath(new URL('../hooks/', import.meta.url));
  const VERSION = JSON.parse(readFileSync(new URL('../plugin.json', import.meta.url), 'utf8')).version;
  const slash = (p) => p.replace(/\\/g, '/');
  const same = (a, b) => assert.equal(slash(a).toLowerCase(), slash(b).toLowerCase());
  const hookEnv = (repo, dataDir) => ({ ...process.env, FOUNDRY_PLUGIN_DATA: dataDir, CLAUDE_PROJECT_DIR: repo });

  it('suggests one allow line per deleted test file, with the running CLI and --repo', () => {
    withRepo((repo) => {
      mkdirSync(join(repo, 'tests'));
      writeFileSync(join(repo, 'tests', 'a.test.js'), "it('a', () => {});\n");
      writeFileSync(join(repo, 'tests', 'b.test.js'), "it('b', () => {});\n");
      execFileSync('git', ['add', '.'], { cwd: repo });
      execFileSync('git', ['commit', '-q', '-m', 'tests'], { cwd: repo });
      const patch = '*** Begin Patch\n*** Delete File: tests/a.test.js\n*** Delete File: tests/b.test.js\n*** End Patch\n';
      const hit = checkDeletedTests({ root: repo, call: { tool: 'apply_patch', cwd: repo, input: { patch } } });
      assert.equal(hit.fires, true);
      for (const file of ['tests/a.test.js', 'tests/b.test.js']) {
        assert.ok(hit.fix.includes(`node "${slash(CLI)}" allow deleted-test --repo "${slash(repo)}" --file "${file}"`), hit.fix);
      }
    });
  });

  it('names the running CLI, version, state folder and ledger in every CLI answer', () => {
    withRepo((repo, dataDir) => {
      for (const args of [['task', 'status'], ['task', 'show', '999']]) {
        const r = spawnSync(process.execPath, [CLI, ...args, '--repo', repo], { env: hookEnv(repo, dataDir), encoding: 'utf8' });
        const { identity } = JSON.parse(r.stdout);
        assert.equal(identity?.version, VERSION, args.join(' '));
        assert.equal(identity.cli, `node "${slash(CLI)}"`);
        same(identity.state, realpathSync.native(dataDir));
        same(identity.ledger_root, realpathSync.native(repo));
      }
    });
  });

  it('names the running Foundry in a hook refusal and gives its fix the running CLI', () => {
    withRepo((repo, dataDir) => {
      const event = {
        hook_event_name: 'PreToolUse',
        session_id: 'kf1',
        cwd: repo,
        tool_name: 'Bash',
        tool_input: { command: 'foundry allow skipped-test --why "self pardon here"' },
      };
      const out = execFileSync(process.execPath, [join(HOOKS, 'pre-tool.mjs'), 'claude'], {
        cwd: repo,
        env: hookEnv(repo, dataDir),
        encoding: 'utf8',
        input: JSON.stringify(event),
      });
      const reason = JSON.parse(JSON.parse(out).hookSpecificOutput.permissionDecisionReason);
      assert.equal(reason.code, 'AGENT_OVERRIDE_BLOCKED');
      assert.equal(reason.identity?.version, VERSION);
      assert.ok(reason.fix.includes(`node "${slash(CLI)}" allow`), reason.fix);
    });
  });

  it('names the running Foundry when the stop gate blocks', () => {
    withRepo((repo, dataDir) => {
      executeCli(['task', 'add', '--title', 'Open', '--touches', 'src/a.js', '--verify', 'node -e 0', '--no-red', 'fixture only'], repo);
      executeCli(['task', 'start', '001'], repo);
      writeFileSync(join(repo, 'src', 'a.js'), 'export const a = 2;\n');
      const out = execFileSync(process.execPath, [join(HOOKS, 'stop.mjs'), 'claude'], {
        cwd: repo,
        env: hookEnv(repo, dataDir),
        encoding: 'utf8',
        input: JSON.stringify({ cwd: repo, last_assistant_message: 'Done.' }),
      });
      const reason = JSON.parse(JSON.parse(out).reason);
      assert.equal(reason.code, 'OPEN_TASK_UNCLOSED');
      assert.equal(reason.identity?.version, VERSION);
      assert.ok(reason.fix.includes(`node "${slash(CLI)}" task close`), reason.fix);
    });
  });
});

// Close must not ignore --no-red without a word, and the NOT_DISCRIMINATING fix must say the old entry
// stays in_progress until the owner cancels it.
describe('field report: close and --no-red', () => {
  const CLI = fileURLToPath(new URL('../cli/foundry.mjs', import.meta.url)).replace(/\\/g, '/');

  it('refuses --no-red at close and names the route, without closing', () => {
    withRepo((repo) => {
      executeCli(['task', 'add', '--title', 'T', '--touches', 'src/a.js', '--verify', 'node -e 0'], repo);
      executeCli(['task', 'start', '001'], repo);
      writeFileSync(join(repo, 'src', 'a.js'), 'export const a = 2;\n');
      assert.throws(
        () => executeCli(['task', 'close', '001', '--no-red', 'docs only'], repo),
        (err) => /--no-red is fixed at task add/.test(err.message) && /task add --no-red/.test(err.message) && /--status cancelled/.test(err.message)
      );
      assert.equal(executeCli(['task', 'show', '001'], repo).payload.entry.status, 'in_progress');
    });
  });

  it('NOT_DISCRIMINATING names the owner line that cancels the entry', () => {
    withRepo((repo) => {
      executeCli(['task', 'add', '--title', 'T', '--touches', 'src/a.js', '--verify', 'node -e 0'], repo);
      executeCli(['task', 'start', '001'], repo);
      writeFileSync(join(repo, 'src', 'a.js'), 'export const a = 2;\n');
      const closed = executeCli(['task', 'close', '001'], repo).payload;
      assert.equal(closed.code, 'NOT_DISCRIMINATING');
      assert.ok(closed.fix.includes(`node "${CLI}" task update-status --id 001 --status cancelled`), closed.fix);
    });
  });

  it('the skill does not offer --no-red on close', () => {
    const skill = readFileSync(new URL('../skills/foundry/SKILL.md', import.meta.url), 'utf8');
    const closeLine = skill.split('\n').find((l) => l.includes('foundry task close'));
    assert.ok(closeLine && !/unless `--no-red`/.test(closeLine), closeLine);
  });
});

describe('field report: every command answers --help with its own flags', () => {
  const COMMANDS = ['allow', 'require-receipt', 'doctor', 'verify', 'impact', 'run'];
  const ledgerSrc = readFileSync(new URL('../lib/ledger.mjs', import.meta.url), 'utf8');
  const runTaskSrc = ledgerSrc.slice(ledgerSrc.indexOf('export function runTaskCommand'));
  const SUBS = [...new Set([...runTaskSrc.matchAll(/sub === '([a-z-]+)'/gi)].map((m) => m[1]))];
  const listFiles = (dir) =>
    readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((d) => d.isFile())
      .map((d) => {
        const file = join(d.parentPath ?? d.path, d.name);
        return `${file}:${readFileSync(file, 'utf8')}`;
      })
      .sort();
  const snapshot = (repo, dataDir) => ({
    ledger: readFileSync(join(repo, 'ROADMAP.jsonl'), 'utf8'),
    data: listFiles(dataDir),
    head: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }),
    tree: execFileSync('git', ['status', '--porcelain'], { cwd: repo, encoding: 'utf8' }),
  });
  const withOpenTask = (fn) =>
    withRepo((repo, dataDir) => {
      executeCli(['task', 'add', '--title', 'T', '--touches', 'src/a.js', '--verify', 'node -e 0'], repo);
      executeCli(['task', 'start', '001'], repo);
      writeFileSync(join(repo, 'src', 'a.js'), 'export const a = 2;\n');
      fn(repo, dataDir);
    });
  const isHelp = (payload) => payload?.ok === true && typeof payload.usage === 'string' && payload.flags && typeof payload.flags === 'object';

  it('reads the subcommands from the dispatcher', () => {
    for (const sub of ['add', 'close', 'checkpoint', 'annotate', 'correct', 'get', 'finish']) assert.ok(SUBS.includes(sub), sub);
  });

  it('answers --help and -h for every task subcommand and command, and changes nothing', () => {
    withOpenTask((repo, dataDir) => {
      const before = snapshot(repo, dataDir);
      const calls = [
        ...SUBS.flatMap((sub) => [['task', sub, '001', '--help'], ['task', sub, '001', '-h']]),
        ...COMMANDS.flatMap((cmd) => [[cmd, '--help'], [cmd, '-h']]),
        ['task', 'close', '001', '--commit', '--help'],
        ['task', 'close', '001', '--commit', '-h'],
        ['task', 'checkpoint', '--commit', '--help'],
        ['task', 'add', '--title', 'X', '--verify', 'node -e 0', '--help'],
        ['task', 'update-status', '--id', '001', '--status', 'cancelled', '--help'],
        ['verify', '--commit', '--help'],
        ['allow', 'deleted-test', '--why', 'retire the old styles', '--help'],
        ['require-receipt', 'on', '--help'],
      ];
      for (const args of calls) {
        const r = executeCli(args, repo);
        assert.equal(r.exitCode, 0, args.join(' '));
        assert.ok(isHelp(r.payload), `${args.join(' ')} -> ${JSON.stringify(r.payload)}`);
      }
      assert.deepEqual(snapshot(repo, dataDir), before);
      assert.deepEqual(readOverrides(repo), []);
      assert.equal(executeCli(['task', 'show', '001'], repo).payload.entry.status, 'in_progress');
    });
  });

  it('task --help lists every subcommand, task <sub> --help its flags; bare task points to it', () => {
    withRepo((repo) => {
      const help = executeCli(['task', '--help'], repo).payload;
      assert.equal(help.ok, true);
      for (const sub of SUBS) assert.ok(help.subcommands[sub] || help.aliases[sub], sub);
      assert.ok(executeCli(['task', 'close', '--help'], repo).payload.flags['changed-behaviour']);
      assert.ok(executeCli(['task', 'correct', '--help'], repo).payload.flags.touches);
      assert.throws(() => executeCli(['task'], repo), /task --help/);
      const top = executeCli(['--help'], repo).payload;
      for (const cmd of COMMANDS) assert.ok(isHelp({ ok: true, ...top.help[cmd] }), cmd);
      assert.ok(top.help.allow.flags.why);
      assert.equal(existsSync(join(repo, 'ROADMAP.jsonl')), false);
    });
  });

  it('help rows state the values and forms the parser accepts', () => {
    const dir = mkdtempSync(join(tmpdir(), 'foundry-help-'));
    try {
      const task = taskHelpRows(dir);
      assert.equal(task.add.flags.priority, `${Object.keys(PRIORITY_WEIGHT).join('|')} (default medium)`);
      const statuses = task['update-status'].flags.status.split('|');
      assert.deepEqual(statuses, [...VALID_STATUSES].filter((s) => s !== 'completed'));
      const batch = parseCliArgs(['task', 'pick-batch', '--worktree', 'wt', '--worktree-dir', 'wt']);
      assert.equal(batch.worktree, true);
      assert.deepEqual(batch._, ['task', 'pick-batch', 'wt']);
      assert.equal(batch['worktree-dir'], 'wt');
      assert.ok(!task['pick-batch'].usage.includes('--worktree [<dir>]'), task['pick-batch'].usage);
      assert.ok(task['pick-batch'].usage.includes('--worktree-dir <dir>'), task['pick-batch'].usage);
      const sessions = executeCli(['--help'], dir).payload.help.doctor.flags.sessions;
      assert.match(sessions, /repeated across Antigravity sessions/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('update-status takes the status as a positional word and names the valid ones', () => {
    withOpenTask((repo) => {
      const settable = [...VALID_STATUSES].filter((s) => s !== 'completed').join('|');
      const status = () => executeCli(['task', 'show', '001'], repo).payload.entry.status;
      executeCli(['task', 'update-status', '001', 'planned'], repo);
      assert.equal(status(), 'planned');
      executeCli(['task', 'update-status', '--id', '001', 'blocked'], repo);
      assert.equal(status(), 'blocked');
      executeCli(['task', 'update-status', '001', '--status', 'deferred'], repo);
      assert.equal(status(), 'deferred');
      for (const args of [['001', 'bogus'], ['001'], ['001', '--status'], ['--id', '001', '--status', 'bogus']]) {
        assert.throws(
          () => executeCli(['task', 'update-status', ...args], repo),
          (err) => err.message.includes(settable) && (!args.includes('bogus') || err.message.includes('Invalid status: bogus')),
          args.join(' ')
        );
      }
      assert.throws(() => executeCli(['task', 'update-status', '001', 'completed'], repo), /cannot mark a task completed/);
      assert.equal(status(), 'deferred');
    });
  });

  it('names an unknown flag with the valid ones, without running the command', () => {
    withOpenTask((repo) => {
      for (const [args, unknown, valid] of [
        [['task', 'close', '001', '--frobnicate'], '--frobnicate', '--timeout-ms'],
        [['task', 'annotate', '--id', '001', '--message', 'x'], '--message', '--notes'],
        [['doctor', '--hookz'], '--hookz', '--hooks'],
      ]) {
        assert.throws(
          () => executeCli(args, repo),
          (err) => err.code === 'USAGE_ERROR' && err.message.includes(unknown) && err.message.includes(valid),
          args.join(' ')
        );
      }
      assert.throws(() => executeCli(['task', 'bogus', '--help'], repo), /Unknown task subcommand/);
      assert.equal(executeCli(['task', 'show', '001'], repo).payload.entry.status, 'in_progress');
    });
  });

  it('keeps human-only writes refused in the agent shell, and answers help elsewhere there', () => {
    const CLI = fileURLToPath(new URL('../cli/foundry.mjs', import.meta.url));
    withOpenTask((repo, dataDir) => {
      const owner = { ...process.env, FOUNDRY_PLUGIN_DATA: dataDir };
      for (const marker of AGENT_MARKERS) delete owner[marker];
      const agent = { ...owner, CLAUDECODE: '1' };
      const run = (env, args) => {
        const r = spawnSync(process.execPath, [CLI, ...args, '--repo', repo], { env, encoding: 'utf8' });
        return { status: r.status, payload: JSON.parse(r.stdout.trim().split('\n').pop()) };
      };
      assert.equal(run(agent, ['task', 'correct', '--id', '001', '--help']).payload.code, 'HUMAN_ONLY');
      assert.ok(isHelp(run(owner, ['allow', '--help']).payload));
      const close = run(agent, ['task', 'close', '001', '--help']);
      assert.equal(close.status, 0);
      assert.ok(isHelp(close.payload) && close.payload.identity, JSON.stringify(close.payload));
      assert.equal(executeCli(['task', 'show', '001'], repo).payload.entry.status, 'in_progress');
    });
  });
});

describe('field report: reading the overrides into a file is still a read', () => {
  const guard = (repo, command, tool = 'Bash') => checkHarnessGuard({ tool, cwd: repo, input: { command } }, repo);
  const slashed = (dir) => realpathSync.native(dir).replace(/\\/g, '/');

  it('allows allow --list, --json and --help with their output sent to a plain file', () => {
    withRepo((repo) => {
      for (const command of [
        'foundry allow --list > out.txt',
        'node cli/foundry.mjs allow --list --json >> out.txt',
        `foundry allow --list > "${slashed(repo)}/out.txt"`,
        'foundry allow --help > help.txt',
        'foundry allow --list > /dev/null',
        'foundry allow --list 2>&1',
        'foundry allow --list > out.txt 2>&1',
        'foundry allow --list 2> err.txt > out.txt',
        `git status && foundry allow --list > "${slashed(repo)}/out.txt"`,
      ]) {
        assert.equal(guard(repo, command), null, command);
      }
      for (const command of ['foundry allow --list > out.txt', 'foundry allow --list 2>$null', 'foundry allow --list > src\\out.txt']) {
        assert.equal(guard(repo, command, 'PowerShell'), null, command);
      }
    });
  });

  it('still refuses a redirect, append or tee into the state folder, and any call that writes an override', () => {
    withRepo((repo, dataDir) => {
      const state = slashed(dataDir);
      for (const command of [
        `foundry allow --list > "${state}/list.json"`,
        `foundry allow --list > ${state}/list.json`,
        `foundry allow --list >> "${state}/overrides.jsonl"`,
        `foundry allow --list 2> "${state}"`,
        `foundry allow --list > out.txt 2> "${state}/err.txt"`,
        `foundry allow --list | tee "${state}/list.json"`,
        `foundry allow --list | tee -a "${state}/overrides.jsonl"`,
        'foundry allow scope --why reasons-here > out.txt',
        'foundry allow --list --revoke scope > out.txt',
        'foundry allow --list > out.txt --revoke scope',
      ]) {
        assert.equal(guard(repo, command)?.code, 'AGENT_OVERRIDE_BLOCKED', command);
      }
      assert.equal(guard(repo, `foundry allow --list > "${state}\\list.json"`, 'PowerShell')?.code, 'AGENT_OVERRIDE_BLOCKED');
    });
  });

  it('still refuses a target the shell expands, splits or escapes, since it cannot be shown to be outside', () => {
    withRepo((repo) => {
      for (const command of [
        'foundry allow --list > $HOME/.foundry/list.json',
        'foundry allow --list > ${HOME}/.foundry/list.json',
        'foundry allow --list > "$HOME/.foundry/list.json"',
        'foundry allow --list > $(echo out.txt)',
        'foundry allow --list > `echo out.txt`',
        'foundry allow --list > %USERPROFILE%/.foundry/list.json',
        'foundry allow --list > ~/.foundry/list.json',
        'foundry allow --list > ../.foundry/over*',
        'foundry allow --list > out.{txt,json}',
        'foundry allow --list > >(tee out.txt)',
        'foundry allow --list > .foundr\\y/list.json',
        'foundry allow --list > out.txt 2> $HOME/.foundry/err.txt',
        'foundry allow --list >& ~/.foundry/list.json',
        'foundry allow --list >& out.txt',
        'foundry allow --list >| out.txt',
        'foundry allow --list >&-',
        'foundry allow --list > $null',
        'null=~/.foundry/list.json; foundry allow --list > $null',
      ]) {
        assert.equal(guard(repo, command)?.code, 'AGENT_OVERRIDE_BLOCKED', command);
      }
      // Shell dequoting resolves `.fou"ndry"/list.json` to repo-local `.foundry/list.json` (blocked as HARNESS_STATE_PROTECTED).
      assert.equal(guard(repo, 'foundry allow --list > .fou"ndry"/list.json')?.code, 'HARNESS_STATE_PROTECTED');
      for (const command of [
        'foundry allow --list > $env:USERPROFILE\\.foundry\\list.json',
        'foundry allow --list > "$HOME\\.foundry\\list.json"',
        'foundry allow --list > .foundr`y\\list.json',
      ]) {
        assert.equal(guard(repo, command, 'PowerShell')?.code, 'AGENT_OVERRIDE_BLOCKED', command);
      }
    });
  });

  it('still refuses a relative target once the command changes folder, and any redirect inside a shell wrapper', () => {
    withRepo((repo, dataDir) => {
      const state = slashed(dataDir);
      for (const command of [
        `cd "${state}" && foundry allow --list > list.json`,
        `pushd "${state}"; foundry allow --list > list.json`,
        `(cd "${state}"; foundry allow --list > list.json)`,
        `cd "${state}" && bash -c "foundry allow --list > list.json"`,
        'bash -c "foundry allow --list > out.txt"',
        `\\cd "${state}" && foundry allow --list > list.json`,
        `"cd" "${state}" && foundry allow --list > list.json`,
        `eval "cd ${state}"; foundry allow --list > list.json`,
        `builtin cd "${state}"; foundry allow --list > list.json`,
        'git status && foundry allow --list > out.txt',
      ]) {
        assert.equal(guard(repo, command)?.code, 'AGENT_OVERRIDE_BLOCKED', command);
      }
      for (const command of [
        `Set-Location "${state}"; foundry allow --list > list.json`,
        `Push-Location "${state}"; foundry allow --list > list.json`,
        `& 'Set-Location' "${state}"; foundry allow --list > list.json`,
      ]) {
        assert.equal(guard(repo, command, 'PowerShell')?.code, 'AGENT_OVERRIDE_BLOCKED', command);
      }
    });
  });

  it('still refuses a write flag behind a quoted redirect sign, which the shell passes on as a word', () => {
    withRepo((repo) => {
      for (const command of [
        'foundry allow --list ">" --revoke=scope',
        "foundry allow --list '>>' --revoke=scope",
        'foundry allow --list ">" scope ">" --why=reasons-here',
        'foundry allow --list "2>" --revoke=scope > out.txt',
      ]) {
        assert.equal(guard(repo, command)?.code, 'AGENT_OVERRIDE_BLOCKED', command);
      }
      assert.equal(guard(repo, 'foundry allow --list ">" --revoke=scope', 'PowerShell')?.code, 'AGENT_OVERRIDE_BLOCKED');
    });
  });

  it('still refuses, on Windows, the path forms only the shell or the file system maps to a folder', { skip: process.platform !== 'win32' }, () => {
    withRepo((repo, dataDir) => {
      const state = slashed(dataDir);
      const msys = state.replace(/^([A-Za-z]):/, (m, d) => `/${d.toLowerCase()}`);
      for (const command of [
        `foundry allow --list > ${msys}/list.json`,
        'foundry allow --list > /tmp/list.json',
        `foundry allow --list > ${state.slice(0, 2)}list.json`,
        `foundry allow --list > ${state}./list.json`,
        `foundry allow --list > ${state}/list.json::$DATA`,
        `foundry allow --list > ${state}/list.json:stream`,
      ]) {
        assert.equal(guard(repo, command)?.code, 'AGENT_OVERRIDE_BLOCKED', command);
      }
    });
  });
});

describe('field report: a write into the state folder is judged after the shell resolves its path', () => {
  const guard = (repo, command, tool = 'Bash') => checkHarnessGuard({ tool, cwd: repo, input: { command } }, repo)?.code ?? null;

  // The state folder sits at ~/.foundry, as it does for every installer.
  function withHome(fn) {
    withRepo((repo) => {
      const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'foundry-home-')));
      const state = join(home, '.foundry');
      mkdirSync(state);
      const prev = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
      Object.assign(process.env, { HOME: home, USERPROFILE: home, FOUNDRY_PLUGIN_DATA: state });
      try {
        return fn(repo, state.replace(/\\/g, '/'));
      } finally {
        for (const [key, value] of Object.entries(prev)) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
        rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
    });
  }

  it('refuses ~, $HOME, &>, a tee and a folder change that land in the state folder', () => {
    withHome((repo) => {
      for (const command of [
        'echo hi > ~/.foundry/x',
        'foundry allow --list &> ~/.foundry/x',
        'foundry allow --list | tee $HOME/.foundry/x',
        'cd ~/.foundry && echo hi > x',
        'env -C /tmp foundry allow scope --why reasons-here',
        '(foundry allow scope --why reasons-here)',
      ]) {
        assert.equal(guard(repo, command), 'AGENT_OVERRIDE_BLOCKED', command);
      }
    });
  });

  it('refuses, on Windows, the MSYS drive form of the state folder', { skip: process.platform !== 'win32' }, () => {
    withHome((repo, state) => {
      const msys = state.replace(/^([A-Za-z]):/, (m, d) => `/${d.toLowerCase()}`);
      assert.equal(guard(repo, `echo hi > ${msys}/x`), 'AGENT_OVERRIDE_BLOCKED');
    });
  });

  it('still allows ordinary writes and reads of the state folder', () => {
    withHome((repo) => {
      for (const command of [
        'echo hi > out.txt',
        'echo hi &> out.txt',
        'echo hi > ~/notes.txt',
        'cd src && echo hi > x.txt',
        'cd ~ && echo hi > notes.txt',
        'cd ~/.foundry && ls',
        'ls ~/.foundry',
        'foundry allow --list > out.txt',
        'foundry allow --list &> out.txt',
        '(foundry allow --list)',
        'env -C src foundry allow --list',
        'echo hi | tee $HOME/notes.txt',
      ]) {
        assert.equal(guard(repo, command), null, command);
      }
    });
  });
});

describe('field report: the import guard skips a drive-letter path and the package naming itself', () => {
  function importDenial({ manifest, nested, source, call }) {
    const repo = mkdtempSync(join(tmpdir(), 'foundry-import-'));
    try {
      mkdirSync(join(repo, 'src', 'inner'), { recursive: true });
      if (manifest !== undefined) writeFileSync(join(repo, 'package.json'), typeof manifest === 'string' ? manifest : JSON.stringify(manifest));
      if (nested !== undefined) writeFileSync(join(repo, 'src', 'inner', 'package.json'), JSON.stringify(nested));
      writeFileSync(join(repo, 'src', 'a.js'), 'export const a = 1;\n');
      const file = join(repo, 'src', nested === undefined ? 'main.js' : join('inner', 'main.js'));
      return checkImportGuard(call ? call(repo) : { tool: 'Write', cwd: repo, input: { file_path: file, content: source } }, {}, repo);
    } finally {
      rmSync(repo, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }
  const named = { name: 'demo', exports: { '.': './index.js', './*': './*.js' }, dependencies: {} };

  it('lets a path that starts with a drive letter through', () => {
    for (const source of ["require('D:/work/x/y.js');\n", "import y from 'C:\\\\x\\\\y.mjs';\n", "export * from 'c:/x/y.js';\n"]) {
      assert.equal(importDenial({ manifest: named, source }), null, source);
    }
  });

  it('still refuses a drive letter with no separator after it and an undeclared package', () => {
    assert.deepEqual(importDenial({ manifest: named, source: "require('V:axios');\n" })?.packages, ['V:axios']);
    assert.deepEqual(importDenial({ manifest: named, source: "import axios from 'axios';\n" })?.packages, ['axios']);
  });

  it('lets the package import itself by its own name', () => {
    for (const source of ["import d from 'demo';\n", "import { x } from 'demo/sub';\n", "require('demo/a');\n"]) {
      assert.equal(importDenial({ manifest: named, source }), null, source);
    }
    const scoped = { ...named, name: '@acme/demo' };
    assert.equal(importDenial({ manifest: scoped, source: "import x from '@acme/demo/sub';\n" }), null);
  });

  it('refuses a name that only looks like its own', () => {
    for (const [source, pkg] of [["require('demo-extra/x');\n", 'demo-extra'], ["import x from '@demo/x';\n", '@demo/x'], ["import x from 'Demo';\n", 'Demo']]) {
      assert.deepEqual(importDenial({ manifest: named, source })?.packages, [pkg], source);
    }
    const scoped = { ...named, name: '@acme/demo' };
    assert.deepEqual(importDenial({ manifest: scoped, source: "import x from 'demo';\n" })?.packages, ['demo']);
  });

  it('refuses its own name when the manifest gives Node no way to resolve it to itself', () => {
    const source = "import { x } from 'demo/sub';\n";
    for (const manifest of [
      { name: 'demo', dependencies: {} },
      { name: 'demo', exports: null },
      { exports: { '.': './index.js' } },
      { name: '', exports: { '.': './index.js' } },
      { name: ['demo'], exports: { '.': './index.js' } },
      '{ "name": "demo", "exports": ',
    ]) {
      assert.deepEqual(importDenial({ manifest, source })?.packages, ['demo'], JSON.stringify(manifest));
    }
  });

  it('judges the name by the nearest manifest only', () => {
    const source = "import { x } from 'demo/sub';\n";
    assert.deepEqual(importDenial({ manifest: named, nested: { private: true }, source })?.packages, ['demo']);
    assert.deepEqual(importDenial({ manifest: named, nested: { name: 'other', exports: './i.js' }, source })?.packages, ['demo']);
  });

  it('refuses a name changed in the same edit as the import', () => {
    const call = (repo) => ({
      tool: 'apply_patch',
      cwd: repo,
      input: {
        patch: [
          '*** Begin Patch',
          '*** Update File: package.json',
          `-${JSON.stringify(named)}`,
          `+${JSON.stringify({ ...named, name: 'axios' })}`,
          '*** Update File: src/a.js',
          '@@',
          '-export const a = 1;',
          "+import axios from 'axios';",
          '+export const a = 1;',
          '*** End Patch',
          '',
        ].join('\n'),
      },
    });
    assert.deepEqual(importDenial({ manifest: named, call })?.packages, ['axios']);
  });
});

// Running the CLI by its plugin path and writing a file elsewhere was refused,
// because the rule matched the plugin path anywhere in a command that also had a write verb.
describe('field report: the plugin guard fires only when the plugin folder is the write target', () => {
  const R = FOUNDRY_ROOT.replace(/\\/g, '/');
  const guard = (repo, command, tool = 'PowerShell') => checkHarnessGuard({ tool, cwd: repo, input: { command } }, repo)?.code ?? null;

  it('lets the CLI run by its plugin path with its output written elsewhere', () => {
    withRepo((repo) => {
      const out = `${repo.replace(/\\/g, '/')}/out.txt`;
      const commands = [
        `node ${R}/cli/foundry.mjs task status | Out-File ${out}`,
        `node '${R}/cli/foundry.mjs' task close 1 --json | Out-File -FilePath ${out}`,
        `node --no-warnings "${R}/cli/foundry.mjs" doctor --json; Remove-Item ${out}`,
        `node "$env:CLAUDE_PLUGIN_ROOT/cli/foundry.mjs" task status | Set-Content ${out}`,
        `(node ${R}/cli/foundry.mjs task status) | Add-Content ${out}`,
        `$(node ${R}/cli/foundry.mjs task status) | Out-File ${out}`,
      ];
      if (process.platform === 'win32') commands.push(`node "${FOUNDRY_ROOT}\\cli\\foundry.mjs" task status | Set-Content ${out}`);
      for (const command of commands) assert.equal(guard(repo, command), null, command);
    });
  });

  it('still refuses a write whose target is in the plugin folder', () => {
    withRepo((repo) => {
      for (const [command, tool] of [
        [`node ${R}/cli/foundry.mjs task status; Remove-Item ${R}/lib/x`],
        [`$p = '${R}/lib/x'; Set-Content $p 1`],
        [`cp x ${R}/lib/`, 'Bash'],
        [`node ${R}/cli/foundry.mjs task status; cp x ${R}/lib/`, 'Bash'],
        [`node ${R}/cli/foundry.mjs x > ${R}/lib/y`, 'Bash'],
        [`node ${R}/cli/foundry.mjs x | Out-File ${R}/lib/y`],
        [`node ${R}/cli/foundry.mjs status; node -e "require('fs').writeFileSync('${R}/lib/x','')"`, 'Bash'],
        [`node -e "require('fs').writeFileSync('${R}/cli/foundry.mjs','')"`, 'Bash'],
        [`node -e "require('fs').writeFileSync(process.argv[1],'')" ${R}/lib/x`, 'Bash'],
        [`$f = '${R}/cli/foundry.mjs'; Set-Content $f 1`],
        [`node ${R}/cli/foundry.mjs status; Set-Content "$env:CLAUDE_PLUGIN_ROOT/lib/x" 1`],
        [`node "$env:CLAUDE_PLUGIN_ROOT/cli/foundry.mjs" status; Set-Content "$env:CLAUDE_PLUGIN_ROOT/lib/x" 1`],
        [`node ${R}/cli/foundry.mjs status; Set-Content -Path:${R}/lib/x 1`],
        [`node ${R}/cli/foundry.mjs status; Set-Location ${R}/lib; Remove-Item x`],
        [`node ${R}/cli/foundry.mjs status --out ${R}/lib/x | Out-File o.txt`],
        [`node -r ${R}/cli/foundry.mjs -e "require('fs').writeFileSync('${R}/lib/x','')"`, 'Bash'],
        [`node --require=${R}/lib/x.cjs ${R}/cli/foundry.mjs status | Out-File o.txt`],
        [`node ${R}/cli/foundry.mjs status; $d = '${R}'; Set-Content "$d/lib/x" 1`],
        [`node ${R}/cli/foundry.mjs status; Remove-Item ${R}/cli/foundry.mjs`],
        [`node ${R}/cli/foundry.mjs ${R}/cli/foundry.mjs | Out-File o.txt`],
        [`node ${R}/cli/foundry.mjs.bak status | Out-File o.txt`],
        [`node ${R}/cli/foundry.mjs/../../lib/x status | Out-File o.txt`],
        [`echo node ${R}/cli/foundry.mjs; Set-Content ${R}/lib/x 1`],
        [`node -e "require('fs').writeFileSync(process.argv[1].trim().split(' ').pop(),'')" "; node ${R}/cli/foundry.mjs "`, 'Bash'],
        [`node -e "require('fs').writeFileSync(process.argv[1].split(' ')[3],'')" "a\\" ; node ${R}/cli/foundry.mjs ; \\""`, 'Bash'],
        [`node - <<'E'\nconst p = \`\nnode ${R}/cli/foundry.mjs\n\`.trim().split(' ')[1]; require('fs').writeFileSync(p,'')\nE`, 'Bash'],
        [`$s = @"\nnode ${R}/cli/foundry.mjs\n"@; Set-Content $s.Split(' ')[1].Trim() 1`],
        [`$s = "a\`" ; node ${R}/cli/foundry.mjs ; \`""; Set-Content $s.Split(' ')[3] 1`],
        [`node ${R}/cli/foundry.mjs; truncate -s 0 $_`, 'Bash'],
        [`node ${R}/cli/foundry.mjs; node -e "require('fs').unlinkSync(process.argv[1])" $_`, 'Bash'],
        [`node -e "require('fs').writeFileSync(process.argv.at(-1),'')" \\; node ${R}/cli/foundry.mjs`, 'Bash'],
        [`node -e "require('fs').writeFileSync(process.argv.at(-1),'')" \\\nnode ${R}/cli/foundry.mjs`, 'Bash'],
        [`node -e "require('fs').writeFileSync(process.argv.at(-1),'')" \`\nnode ${R}/cli/foundry.mjs`],
        [`node -e "require('fs').writeFileSync(process.argv.at(-1),'')" --% ; node ${R}/cli/foundry.mjs`],
        [`true # '\nnode -e 'require("fs").writeFileSync(process.argv[1].split(" ")[2],"")' '; node ${R}/cli/foundry.mjs '`, 'Bash'],
        [`$s = “x ; node ${R}/cli/foundry.mjs ; y”; Set-Content $s.Split(' ')[3] 1`],
        [`node ${R}/cli/foundry.mjs; Set-Content ([Environment]::CommandLine.Split(' ')[1]) 1`],
        [`node ${R}/cli/foundry.mjs | Out-File o.txt; Remove-Item $args[0]`],
      ]) {
        assert.equal(guard(repo, command, tool), 'HARNESS_PLUGIN_PROTECTED', command);
      }
    });
  });
});

describe('field report: doctor --hooks reports Foundry, not every installed plugin', () => {
  function writeJson(file, doc) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(doc));
  }
  function withHome(fn) {
    const base = mkdtempSync(join(tmpdir(), 'foundry-doctor-hooks-'));
    try {
      const pkg = join(base, 'pkg');
      const home = join(base, 'home');
      writeJson(join(pkg, 'plugin.json'), { name: 'foundry', version: '2.1.0' });
      mkdirSync(home, { recursive: true });
      return fn(pkg, home);
    } finally {
      rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }

  it('counts third-party plugins instead of listing them, and names the active Foundry version', () => {
    withHome((pkg, home) => {
      const claudeCache = join(home, '.claude', 'plugins', 'cache', 'foundry', 'foundry', '2.1.0');
      writeJson(join(claudeCache, 'plugin.json'), { name: 'foundry', version: '2.1.0' });
      writeJson(join(home, '.claude', 'plugins', 'installed_plugins.json'), {
        plugins: {
          'foundry@foundry': [{ version: '2.1.0', installPath: claudeCache }],
          'alpha@elsewhere': [{ version: '1.0.0' }],
          'beta@other': [{ version: '3.0.0' }],
        },
      });
      mkdirSync(join(home, '.codex', 'plugins', 'cache', 'elsewhere', 'gamma'), { recursive: true });
      mkdirSync(join(home, '.gemini', 'config', 'plugins', 'delta'), { recursive: true });
      const { hosts } = inspectInstalledHosts(home, pkg);
      for (const name of ['claude', 'codex', 'antigravity']) {
        assert.equal(hosts[name].plugins, undefined, `${name} still dumps its plugin inventory`);
      }
      assert.equal(hosts.claude.installed_plugins_count, 3);
      assert.equal(hosts.claude.foundry_version, '2.1.0');
      assert.equal(hosts.codex.installed_plugins_count, 1);
      assert.equal(hosts.antigravity.installed_plugins_count, 1);
      assert.ok(!JSON.stringify(hosts).includes('alpha'));
    });
  });

  it('picks the highest cached version by number, so 2.10.0 beats 2.2.0', () => {
    withHome((pkg, home) => {
      const base = join(home, '.claude', 'plugins', 'cache', 'foundry', 'foundry');
      for (const v of ['2.2.0', '2.10.0', '2.9.1']) writeJson(join(base, v, 'plugin.json'), { name: 'foundry', version: v });
      const codexBase = join(home, '.codex', 'plugins', 'cache', 'foundry', 'foundry');
      for (const v of ['2.3.0', '2.11.0-rc.1', '2.11.0']) mkdirSync(join(codexBase, v), { recursive: true });
      const { hosts } = inspectInstalledHosts(home, pkg);
      assert.match(hosts.claude.cache_path.replace(/\\/g, '/'), /\/2\.10\.0$/);
      assert.equal(hosts.claude.foundry_version, '2.10.0');
      assert.match(hosts.codex.cache_path.replace(/\\/g, '/'), /\/2\.11\.0$/);
    });
  });

  it('reads the manifest version inside a Codex in-place Git cache', () => {
    withHome((pkg, home) => {
      const plRoot = join(home, '.codex', 'plugins', 'cache', 'foundry', 'foundry');
      writeJson(join(plRoot, '.codex-plugin', 'plugin.json'), { name: 'foundry', version: '2.3.4' });
      const { hosts } = inspectInstalledHosts(home, pkg);
      assert.equal(hosts.codex.foundry_v2_active, true);
      assert.equal(hosts.codex.foundry_version, '2.3.4');
    });
  });

  it('lists a drift shared by several hosts once', () => {
    withHome((pkg, home) => {
      const claudeCache = join(home, '.claude', 'plugins', 'cache', 'foundry', 'foundry', '2.1.0');
      const agCache = join(home, '.gemini', 'config', 'plugins', 'foundry');
      for (const dir of [claudeCache, agCache]) {
        writeJson(join(dir, 'plugin.json'), { name: 'foundry', version: '2.1.0' });
        writeFileSync(join(dir, 'README.md'), '# drift\n');
      }
      const { hosts, cache_parity } = inspectInstalledHosts(home, pkg);
      assert.deepEqual(cache_parity.drifted_hosts.sort(), ['antigravity', 'claude']);
      assert.deepEqual(hosts.claude.drifted_files, ['README.md']);
      assert.equal(hosts.antigravity.drifted_files, undefined);
      assert.equal(hosts.antigravity.drifted_files_same_as, 'claude');
    });
  });

  it('checks that every wired hook script exists and every matcher compiles', () => {
    const own = checkFoundryPackage(FOUNDRY_ROOT);
    assert.equal(own.hook_wiring.ok, true, JSON.stringify(own.hook_wiring));
    assert.ok(own.hook_wiring.scripts_checked >= 17, JSON.stringify(own.hook_wiring));
    assert.ok(own.hook_wiring.matchers_checked >= 9, JSON.stringify(own.hook_wiring));
    withHome((pkg) => {
      writeJson(join(pkg, 'hooks', 'hooks.json'), {
        hooks: {
          PreToolUse: [{ matcher: '^(Bash', hooks: [{ type: 'command', command: 'node', args: ['${CLAUDE_PLUGIN_ROOT}/hooks/gone.mjs', 'claude'] }] }],
        },
      });
      writeJson(join(pkg, 'hooks', 'codex-hooks.json'), {
        hooks: {
          Stop: [{ hooks: [{ type: 'command', command: 'node "${PLUGIN_ROOT}/hooks/missing.mjs" codex' }] }],
          PreCompact: [{ hooks: [{ type: 'command', command: 'node hooks/pre-compact.mjs codex' }] }],
        },
      });
      writeFileSync(join(pkg, 'hooks.json'), '{ not json');
      writeJson(join(pkg, '.agents', 'plugins', 'marketplace.json'), { name: 'foundry', plugins: [] });
      const res = checkFoundryPackage(pkg);
      assert.equal(res.valid, false);
      assert.equal(res.hook_wiring.ok, false);
      const codes = res.hook_wiring.problems.map((p) => `${p.code}:${p.file}`);
      assert.ok(codes.includes('HOOK_SCRIPT_MISSING:hooks/hooks.json'), codes.join(' '));
      assert.ok(codes.includes('HOOK_SCRIPT_MISSING:hooks/codex-hooks.json'), codes.join(' '));
      assert.ok(codes.includes('BAD_MATCHER:hooks/hooks.json'), codes.join(' '));
      assert.ok(codes.includes('HOOK_SCRIPT_UNRESOLVED:hooks/codex-hooks.json'), codes.join(' '));
      assert.ok(codes.includes('INVALID_JSON:hooks.json'), codes.join(' '));
      assert.ok(codes.includes('NO_FOUNDRY_PLUGIN:.agents/plugins/marketplace.json'), codes.join(' '));
    });
  });

  it('rejects skill frontmatter that strict YAML cannot parse and accepts quoted or folded scalars', () => {
    const own = checkFoundryPackage(FOUNDRY_ROOT);
    assert.equal(own.skill?.ok, true, JSON.stringify(own.skill));
    const skillCodes = (pkg, body, agent) => {
      mkdirSync(join(pkg, 'skills', 'foundry', 'agents'), { recursive: true });
      writeFileSync(join(pkg, 'skills', 'foundry', 'SKILL.md'), body);
      const agentPath = join(pkg, 'skills', 'foundry', 'agents', 'openai.yaml');
      if (agent === undefined) rmSync(agentPath, { force: true });
      else writeFileSync(agentPath, agent);
      const res = checkFoundryPackage(pkg);
      return { valid: res.valid, codes: (res.skill?.problems ?? []).map((p) => p.code) };
    };
    const goodAgent = 'interface:\n  display_name: "Foundry"\n  short_description: "Tasks"\n';
    withHome((pkg) => {
      const broken = skillCodes(pkg, '---\nname: foundry\ndescription: Drives the CLI (`foundry`): ledger and doctor.\n---\n\n# Foundry\n', goodAgent);
      assert.equal(broken.valid, false);
      assert.deepEqual(broken.codes, ['SKILL_UNQUOTED_COLON']);
      for (const body of [
        '---\nname: foundry\ndescription: "Drives the CLI (`foundry`): ledger and doctor."\n---\n',
        "---\nname: 'foundry'\ndescription: 'Drives the CLI: ledger and doctor.'\n---\n",
        '---\r\nname: foundry\r\ndescription: >-\r\n  Drives the CLI: ledger and doctor.\r\n---\r\n',
        '---\nname: foundry\ndescription: Drives the CLI, ledger and doctor (see https://x.test/a).\n---\n',
      ]) {
        assert.deepEqual(skillCodes(pkg, body, goodAgent).codes, [], body);
      }
      assert.deepEqual(skillCodes(pkg, '# no frontmatter\n', goodAgent).codes, ['SKILL_FRONTMATTER_MISSING']);
      assert.deepEqual(skillCodes(pkg, '---\nname: other\n---\n', goodAgent).codes, ['SKILL_FIELD_MISSING', 'SKILL_NAME_MISMATCH']);
      assert.deepEqual(skillCodes(pkg, `---\nname: foundry\ndescription: "d"\n---\n${'x'.repeat(2048)}\n`, goodAgent).codes, ['SKILL_TOO_LARGE']);
      assert.deepEqual(skillCodes(pkg, '---\nname: foundry\ndescription: "d"\n---\n', 'interface:\n  display_name: "Foundry"\n').codes, ['AGENT_FIELD_MISSING']);
      assert.deepEqual(skillCodes(pkg, '---\nname: foundry\ndescription: "d"\n---\n', 'display_name: "Foundry"\n').codes, ['AGENT_INTERFACE_MISSING']);
      assert.deepEqual(skillCodes(pkg, '---\nname: foundry\ndescription: "d"\n---\n').codes, []);
    });
  });
});

// Flags that swallowed or dropped values, prose-only errors an agent
// had to parse, and a run command with no timeout or JSON form.
describe('field report: the CLI parses what it is given and answers with machine-actionable codes', () => {
  const CLI = fileURLToPath(new URL('../cli/foundry.mjs', import.meta.url));
  const cli = (repo, dataDir, args) => {
    const env = { ...process.env, FOUNDRY_PLUGIN_DATA: dataDir };
    const res = spawnSync(process.execPath, [CLI, ...args], { cwd: repo, env, encoding: 'utf8', windowsHide: true });
    const lines = res.stdout.trim().split('\n');
    return { status: res.status, lines, json: JSON.parse(lines.at(-1)) };
  };
  const withOpen = (fn) =>
    withRepo((repo, dataDir) => {
      executeCli(['task', 'add', '--title', 'T', '--touches', 'src/a.js', '--verify', 'node -e 0'], repo);
      executeCli(['task', 'start', '001'], repo);
      fn(repo, dataDir);
    });

  it('value flags take a next token that starts with --, including --help', () => {
    const annotateFlags = parseCliArgs(['task', 'annotate', '--id', '001', '--notes', '--help is a flag']);
    assert.equal(annotateFlags.notes, '--help is a flag');
    assert.equal(annotateFlags.help, undefined);
    const widenFlags = parseCliArgs(['task', 'widen', '--id', '001', '--add', 'a.js', '--why', '--force']);
    assert.equal(widenFlags.why, '--force');
    const addFlags = parseCliArgs(['task', 'add', '--title', '--help']);
    assert.equal(addFlags.title, '--help');
    assert.equal(addFlags.help, undefined);
    for (const key of ['summary', 'verify', 'cmd']) assert.equal(parseCliArgs([`--${key}`, '--x'])[key], '--x', key);
    const bare = parseCliArgs(['task', 'add', '--summary', '--notes', '--title', '--priority=high']);
    assert.equal(bare.summary, true, 'a known flag after a text flag stays a flag');
    assert.equal(bare.notes, true);
    assert.equal(bare.priority, 'high');
    withOpen((repo) => {
      const r = executeCli(['task', 'annotate', '--id', '001', '--notes', '--help'], repo);
      assert.equal(r.payload.ok, true, JSON.stringify(r.payload));
      assert.match(executeCli(['task', 'show', '001'], repo).payload.entry.notes, /--help/);
    });
  });

  it('--commit no longer swallows --help, so help still wins there', () => {
    for (const help of ['--help', '-h']) {
      const flags = parseCliArgs(['task', 'close', '001', '--commit', help]);
      assert.equal(flags.help, true, help);
      assert.equal(flags.commit, true, help);
    }
    withOpen((repo) => {
      for (const args of [
        ['task', 'close', '001', '--changed-behaviour', '-h'],
        ['task', 'widen', '--add', '-h'],
        ['task', 'update-status', '--id', '001', '--status', '-h'],
        ['verify', '--timeout-ms', '-h'],
      ]) {
        const r = executeCli(args, repo);
        assert.equal(r.exitCode, 0, args.join(' '));
        assert.equal(typeof r.payload.usage, 'string', `${args.join(' ')} -> ${JSON.stringify(r.payload)}`);
      }
      assert.equal(executeCli(['task', 'show', '001'], repo).payload.entry.status, 'in_progress');
    });
  });

  it('repeated list flags accumulate instead of keeping only the last', () => {
    const f = parseCliArgs(['--touches', 'a.js', '--touches=b.js', '--add', 'c', '--add', 'd', '--depends', '1', '--depends', '2', '--files', 'x', '--files', 'y']);
    assert.equal(f.touches, 'a.js,b.js');
    assert.equal(f.add, 'c,d');
    assert.equal(f.depends, '1,2');
    assert.equal(f.files, 'x,y');
    withRepo((repo) => {
      executeCli(['task', 'add', '--title', 'T', '--touches', 'src/a.js', '--touches', 'other/b.js', '--verify', 'node -e 0', '--verify', 'node -e 1'], repo);
      const entry = executeCli(['task', 'show', '001'], repo).payload.entry;
      assert.deepEqual(entry.planned_touches, ['src/a.js', 'other/b.js']);
      assert.deepEqual(entry.verify, ['node -e 0', 'node -e 1']);
    });
  });

  it('rejects unknown root flags and malformed --input with exit 2 USAGE_ERROR', () => {
    withRepo((repo, dataDir) => {
      assert.throws(() => executeCli(['--bogus'], repo), (err) => err.code === 'USAGE_ERROR' && err.message.includes('--bogus'));
      assert.equal(executeCli(['--help'], repo).payload.ok, true);
      const root = cli(repo, dataDir, ['--bogus']);
      assert.equal(root.status, 2);
      assert.equal(root.json.code, 'USAGE_ERROR');
      const bad = cli(repo, dataDir, ['task', 'add', '--input', '{not json']);
      assert.equal(bad.status, 2);
      assert.equal(bad.json.code, 'USAGE_ERROR');
      assert.match(bad.json.error, /--input/);
    });
  });

  it('names ENTRY_NOT_FOUND, DUPLICATE_ID and USAGE_ERROR across task and verify', () => {
    withRepo((repo, dataDir) => {
      executeCli(['task', 'add', '--title', 'T', '--touches', 'src/a.js', '--verify', 'node -e 0'], repo);
      for (const [args, code, status] of [
        [['task', 'show', '999'], 'ENTRY_NOT_FOUND', 1],
        [['task', 'start', '999'], 'ENTRY_NOT_FOUND', 1],
        [['task', 'annotate', '--id', '999', '--notes', 'x'], 'ENTRY_NOT_FOUND', 1],
        [['verify', '999'], 'ENTRY_NOT_FOUND', 1],
        [['task', 'add', '--id', '001', '--title', 'Again'], 'DUPLICATE_ID', 1],
        [['task', 'show'], 'USAGE_ERROR', 2],
        [['task', 'add'], 'USAGE_ERROR', 2],
        [['task', 'annotate', '--id', '001'], 'USAGE_ERROR', 2],
        [['verify', '--commit'], 'USAGE_ERROR', 2],
      ]) {
        const r = cli(repo, dataDir, args);
        assert.equal(r.json.code, code, `${args.join(' ')} -> ${JSON.stringify(r.json)}`);
        assert.equal(r.status, status, args.join(' '));
      }
    });
  });

  it('close and checkpoint scope and code-check refusals carry code, id, outside, findings, fix and also', () => {
    withRepo((repo, dataDir) => {
      mkdirSync(join(repo, 'tests'));
      writeFileSync(join(repo, 'tests', 'a.test.js'), "it('a', () => {});\n");
      execFileSync('git', ['add', '.'], { cwd: repo });
      execFileSync('git', ['commit', '-q', '-m', 'tests'], { cwd: repo });
      executeCli(['task', 'add', '--title', 'Two', '--touches', 'tests/a.test.js', '--verify', 'node -e 0', '--no-red', 'fixture only'], repo);
      executeCli(['task', 'start', '001'], repo);
      writeFileSync(join(repo, 'other', 'b.js'), 'export const b = 2;\n');
      for (const args of [['task', 'close', '001'], ['task', 'checkpoint', '--commit', 'wip']]) {
        const r = cli(repo, dataDir, args);
        assert.equal(r.status, 1, args.join(' '));
        assert.equal(r.lines.length, 1);
        assert.equal(r.json.ok, false);
        assert.equal(r.json.code, 'OUT_OF_SCOPE', JSON.stringify(r.json));
        assert.equal(r.json.id, '001');
        assert.deepEqual(r.json.outside, ['other/b.js']);
        assert.deepEqual(r.json.findings, []);
        assert.match(r.json.fix, /task widen --add other\/b\.js/);
        assert.deepEqual(r.json.also, []);
        assert.match(r.json.error, /outside task 001 scope/);
      }
      writeFileSync(join(repo, 'tests', 'a.test.js'), "it.skip('a', () => {});\n");
      const both = cli(repo, dataDir, ['task', 'close', '001']).json;
      assert.equal(both.code, 'OUT_OF_SCOPE');
      assert.deepEqual(both.also, ['CODE_CHECKS_FAILED']);
      assert.ok(both.findings.some((f) => f.id.endsWith('skipped-test') && f.file === 'tests/a.test.js'), JSON.stringify(both.findings));
      rmSync(join(repo, 'other', 'b.js'));
      execFileSync('git', ['checkout', '--', 'other/b.js'], { cwd: repo });
      const code = cli(repo, dataDir, ['task', 'checkpoint', '--commit', 'wip']).json;
      assert.equal(code.code, 'CODE_CHECKS_FAILED', JSON.stringify(code));
      assert.deepEqual(code.outside, []);
      assert.ok(code.findings.length >= 1);
      assert.equal(typeof code.fix, 'string');
      assert.throws(() => executeCli(['task', 'close', '001'], repo), (err) => err.code === 'CODE_CHECKS_FAILED' && /Live code checks failed/.test(err.message));
    });
  });

  it('run takes --timeout-ms and --json, and refuses unknown flags', () => {
    withRepo((repo) => {
      const help = executeCli(['run', '--help'], repo).payload;
      assert.ok(help.flags['timeout-ms'] && help.flags.json, JSON.stringify(help.flags));
      const fail = executeCli(['run', '--json', '--', 'node -e "process.exit(3)"'], repo);
      assert.equal(fail.exitCode, 3);
      assert.equal(fail.rawOutput, undefined);
      assert.equal(fail.payload.ok, false);
      assert.equal(fail.payload.exit_code, 3);
      assert.equal(fail.payload.timed_out, false);
      assert.equal(typeof fail.payload.duration_ms, 'number');
      assert.equal(fail.payload.command, 'node -e "process.exit(3)"');
      assert.equal(typeof fail.payload.output, 'string');
      const pass = executeCli(['run', '--json', '--', 'node -e "console.log(42)"'], repo);
      assert.equal(pass.exitCode, 0);
      assert.equal(pass.payload.ok, true);
      assert.match(pass.payload.output, /42/);
      const t0 = Date.now();
      const slow = executeCli(['run', '--timeout-ms', '1000', '--json', '--', 'node -e "setTimeout(function(){}, 30000)"'], repo);
      assert.ok(Date.now() - t0 < 20000, `took ${Date.now() - t0} ms`);
      assert.equal(slow.payload.timed_out, true);
      assert.equal(slow.payload.ok, false);
      assert.equal(slow.exitCode, 124);
      const plain = executeCli(['run', '--timeout-ms', '1000', '--', 'node -e "setTimeout(function(){}, 30000)"'], repo);
      assert.equal(plain.exitCode, 124);
      assert.equal(typeof plain.rawOutput, 'string');
      assert.throws(() => executeCli(['run', '--bogus', '--', 'node -e 0'], repo), (err) => err.code === 'USAGE_ERROR' && err.message.includes('--timeout-ms'));
      assert.throws(() => executeCli(['run', '--timeout-ms', '--', 'node -e 0'], repo), (err) => err.code === 'USAGE_ERROR');
    });
  });

  it('SKILL.md names every subcommand and only flags the CLI accepts, under 1750 bytes', () => {
    const skill = readFileSync(new URL('../skills/foundry/SKILL.md', import.meta.url), 'utf8');
    assert.ok(Buffer.byteLength(skill) < 1750, `${Buffer.byteLength(skill)} bytes`);
    const top = executeCli(['--help'], tmpdir()).payload;
    const task = taskHelpRows(tmpdir());
    const global = new Set(Object.keys(top.global_flags));
    const bad = [];
    for (const line of skill.split('\n').filter((l) => l.includes('`foundry '))) {
      for (const m of line.matchAll(/`foundry ([a-z-]+)(?: ([a-z][a-z-]*))?[^`]*`/g)) {
        const [text, cmd, sub] = m;
        const row = cmd === 'task' ? task[sub] : top.help[cmd];
        if (!row) {
          bad.push(`unknown: foundry ${cmd} ${sub ?? ''}`);
          continue;
        }
        for (const [, flag] of text.matchAll(/--([a-z][a-z-]*)/g)) {
          if (!Object.hasOwn(row.flags, flag) && !global.has(flag)) bad.push(`foundry ${cmd}${cmd === 'task' ? ` ${sub}` : ''} --${flag}`);
        }
      }
    }
    assert.deepEqual(bad, []);
    for (const sub of Object.keys(task)) assert.ok(skill.includes(`task ${sub}`), `SKILL.md misses task ${sub}`);
    for (const cmd of top.commands) assert.ok(skill.includes(`foundry ${cmd}`), `SKILL.md misses foundry ${cmd}`);
    const runLine = skill.split('\n').find((l) => l.includes('foundry run'));
    assert.ok(runLine.includes('--timeout-ms') && runLine.includes('--json'), runLine);
  });

  it('SKILL.md states core workflow rules cleanly without internal kernel tags and openai.yaml allows implicit invocation', () => {
    const skill = readFileSync(new URL('../skills/foundry/SKILL.md', import.meta.url), 'utf8');
    assert.doesNotMatch(skill, /\[(?:SKILL|KERNEL):/, 'public SKILL.md must not expose internal kernel tags');
    const rulesLine = skill.split(/\r?\n/).find((l) => l.startsWith('Rules:'));
    assert.ok(rulesLine, 'SKILL.md missing Rules: workflow summary line');
    for (const rule of ['task widen', 'task checkpoint', 'never pre-run', '--changed-behaviour', '`--no-red` is fixed at `task add`', 'HUMAN_ONLY']) {
      assert.ok(rulesLine.includes(rule), `SKILL.md Rules line misses ${rule}`);
    }
    for (const sub of ['list', 'search']) {
      const line = skill.split('\n').find((l) => l.includes(`foundry task ${sub}`) && l.includes(`task ${sub} `));
      const seg = line.slice(line.indexOf(`foundry task ${sub}`));
      assert.ok(/^[^`]*--limit[^`]*--compact/.test(seg), `task ${sub} misses --limit/--compact: ${line}`);
    }
    const agent = readFileSync(new URL('../skills/foundry/agents/openai.yaml', import.meta.url), 'utf8');
    assert.match(agent, /^policy:\s*\n\s+allow_implicit_invocation: true\s*$/m);
    assert.match(agent, /^\s+default_prompt: "[^"]*\$foundry\b[^"]*"\s*$/m);
  });

  it('README states the injected ruleset sizes the code ships', () => {
    const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
    const size = (text) => `\`${text.length}\` chars / \`~${Math.round(text.length / 4)}\` tokens`;
    assert.ok(readme.includes(`(${size(RULESET)}; ${size(SUBAGENT_RULESET)} on coding subagents`), 'README ruleset sizes drifted');
  });
});

describe('audit regressions: commit-tree proofs, corrupt ledger recovery, proveChange boundaries, PowerShell markers, and archived IDs', () => {
  it('verify --commit detects post-close git commit --amend extra files and in-scope edits even when verify[] stays green', () => {
    withRepo((repo) => {
      mkdirSync(join(repo, 'tests'), { recursive: true });
      writeFileSync(join(repo, 'src', 'a.js'), 'export const a = 1;\n');
      writeFileSync(join(repo, 'tests', 'a.test.mjs'), "import assert from 'node:assert/strict';\nimport { a } from '../src/a.js';\nassert.equal(a, 1);\n");
      execFileSync('git', ['add', '.'], { cwd: repo });
      execFileSync('git', ['commit', '-q', '-m', 'seed'], { cwd: repo });

      executeCli(['task', 'add', '--title', 'Bump a', '--touches', 'src/a.js,tests/a.test.mjs', '--verify', 'node tests/a.test.mjs'], repo);
      executeCli(['task', 'start', '001'], repo);
      writeFileSync(join(repo, 'src', 'a.js'), 'export const a = 2;\n');
      writeFileSync(join(repo, 'tests', 'a.test.mjs'), "import assert from 'node:assert/strict';\nimport { a } from '../src/a.js';\nassert.equal(a, 2);\n");

      const closed = executeCli(['task', 'close', '001', '--changed-behaviour', 'a bumped to 2', '--commit', 'feat: bump a'], repo);
      assert.equal(closed.exitCode, 0);
      assert.equal(executeCli(['verify', '--commit', 'HEAD'], repo).payload.match, true);

      // 1. In-scope post-close amendment that keeps verify[] green must fail checked.tree
      writeFileSync(join(repo, 'src', 'a.js'), 'export const a = 2;\nexport const sneaky = true;\n');
      execFileSync('git', ['add', 'src/a.js'], { cwd: repo });
      execFileSync('git', ['commit', '-q', '--amend', '--no-edit'], { cwd: repo });
      const amendedInScope = executeCli(['verify', '--commit', 'HEAD'], repo);
      assert.equal(amendedInScope.exitCode, 1);
      assert.equal(amendedInScope.payload.match, false);
      assert.equal(amendedInScope.payload.checked.tree, false);
      assert.ok(amendedInScope.payload.mismatches.includes('tree'));

      // 2. Out-of-scope backdoor.mjs post-close amendment must also fail checked.tree
      writeFileSync(join(repo, 'backdoor.mjs'), 'export const pwn = 1;\n');
      execFileSync('git', ['add', 'backdoor.mjs'], { cwd: repo });
      execFileSync('git', ['commit', '-q', '--amend', '--no-edit'], { cwd: repo });
      const amendedExtra = executeCli(['verify', '--commit', 'HEAD'], repo);
      assert.equal(amendedExtra.exitCode, 1);
      assert.ok(amendedExtra.payload.mismatches.includes('tree'));
    });
  });

  it('recovers active tasks from partially corrupt ROADMAP.jsonl and blocks raw git commit on corrupt ledgers', async () => {
    const { openTask } = await import('../lib/roadmap-reader.mjs');
    withRepo((repo) => {
      executeCli(['task', 'add', '--title', 'Scoped work', '--touches', 'src/a.js', '--verify', 'node -e 0'], repo);
      executeCli(['task', 'start', '001'], repo);
      const ledgerFile = join(repo, 'ROADMAP.jsonl');
      writeFileSync(ledgerFile, `${readFileSync(ledgerFile, 'utf8')}{"id":"999","truncated":\n`);

      const recovered = openTask(repo);
      assert.equal(recovered?.id, '001', 'openTask must recover valid in_progress entry despite corrupt trailing line');
      assert.equal(
        checkScope({ root: repo, task: recovered, call: { tool: 'Write', cwd: repo, input: { file_path: join(repo, 'other', 'b.js'), content: 'x' } } }).fires,
        true
      );
      const commitBlock = checkPreCommitGate({
        call: { tool: 'Bash', cwd: repo, input: { command: 'git commit -am "bypass"' } },
        root: repo,
        task: null,
      });
      assert.equal(commitBlock?.code, 'CORRUPT_ROADMAP_LEDGER');

      const health = executeCli(['task', 'check'], repo);
      assert.equal(health.payload.ok, false);
      assert.ok(health.payload.findings.some((f) => f.code === 'CORRUPT_JSON_LINE'));
    });
  });

  it('anchors proveChange file matching on path/token boundaries so test-auth.mjs and extra-a.test.mjs never collide', () => {
    withRepo((repo) => {
      mkdirSync(join(repo, 'tests'), { recursive: true });
      writeFileSync(join(repo, 'src', 'auth.mjs'), 'export const ok = (s) => typeof s === "string" && s.length > 0;\n');
      writeFileSync(join(repo, 'tests', 'test-auth.mjs'), "import { ok } from '../src/auth.mjs';\nif (!ok('token')) process.exit(1);\n");
      writeFileSync(
        join(repo, 'tests', 'a.test.mjs'),
        "import assert from 'node:assert/strict';\nimport { it } from 'node:test';\nit('old a', () => { assert.equal(1, 1); });\n"
      );
      writeFileSync(
        join(repo, 'tests', 'extra-a.test.mjs'),
        "import assert from 'node:assert/strict';\nimport { it } from 'node:test';\nit('extra', () => { assert.equal(2, 2); });\n"
      );
      execFileSync('git', ['add', '.'], { cwd: repo });
      execFileSync('git', ['commit', '-q', '-m', 'init auth'], { cwd: repo });

      // 1. Honest fix to src/auth.mjs + tests/test-auth.mjs verified by `node tests/test-auth.mjs` must NOT overlay src/auth.mjs onto base_head
      executeCli(['task', 'add', '--title', 'Fix auth', '--touches', 'src/auth.mjs,tests/test-auth.mjs', '--verify', 'node tests/test-auth.mjs'], repo);
      executeCli(['task', 'start', '001'], repo);
      writeFileSync(join(repo, 'src', 'auth.mjs'), 'export const ok = (s) => typeof s === "string" && s.trim().length > 0;\n');
      writeFileSync(
        join(repo, 'tests', 'test-auth.mjs'),
        "import { ok } from '../src/auth.mjs';\nif (!ok('token') || ok('   ')) process.exit(1);\n"
      );
      const closed = executeCli(['task', 'close', '001'], repo);
      assert.equal(closed.exitCode, 0, JSON.stringify(closed.payload));
      assert.equal(closed.payload.proof.red.result, 'proven');
      assert.deepEqual(closed.payload.proof.red.overlaid, ['tests/test-auth.mjs']);

      // 2. Editing tests/a.test.mjs when verify only runs tests/extra-a.test.mjs must flag tests/a.test.mjs in frozen.unverified
      executeCli(
        ['task', 'add', '--title', 'Touch extra', '--touches', 'tests/a.test.mjs,tests/extra-a.test.mjs', '--verify', 'node --test tests/extra-a.test.mjs', '--no-red', 'test harness'],
        repo
      );
      executeCli(['task', 'start', '002'], repo);
      writeFileSync(
        join(repo, 'tests', 'a.test.mjs'),
        "import assert from 'node:assert/strict';\nimport { it } from 'node:test';\nit('old a', () => { assert.equal(1 + 1, 2); });\n"
      );
      writeFileSync(
        join(repo, 'tests', 'extra-a.test.mjs'),
        "import assert from 'node:assert/strict';\nimport { it } from 'node:test';\nit('extra', () => { assert.equal(2, 2); });\nit('extra 2', () => { assert.equal(3, 3); });\n"
      );
      const closed2 = executeCli(['task', 'close', '002'], repo);
      assert.equal(closed2.exitCode, 0, JSON.stringify(closed2.payload));
      assert.deepEqual(closed2.payload.proof.frozen.unverified, ['tests/a.test.mjs']);
    });
  });

  it('blocks Antigravity Windows PowerShell backslash-quote escapes around agent markers and preserves monotonic IDs across task archive', () => {
    withRepo((repo) => {
      const psBypass = 'Write-Output "C:\\temp\\" ; unset ANTIGRAVITY_AGENT ; Write-Output "C:\\done\\"';
      const hit = checkHarnessGuard(
        { host: 'antigravity', tool: 'Bash', shell: 'powershell', cwd: repo, input: { command: psBypass } },
        repo
      );
      assert.equal(hit?.code, 'AGENT_MARKER_PROTECTED');

      // Monotonic IDs, archived dependency satisfaction, and post-archive verify --commit
      executeCli(['task', 'add', '--title', 'First wave', '--touches', 'src/a.js', '--verify', 'node -e 0', '--no-red', 'seed'], repo);
      executeCli(['task', 'start', '001'], repo);
      writeFileSync(join(repo, 'src', 'a.js'), 'export const a = 10;\n');
      const firstClose = executeCli(['task', 'close', '001', '--commit', 'feat: wave 1'], repo);
      assert.equal(firstClose.exitCode, 0);
      const wave1Sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();

      assert.deepEqual(executeCli(['task', 'archive'], repo).payload.archived, ['001']);
      const addedAfter = executeCli(['task', 'add', '--title', 'Second wave', '--depends', '001', '--touches', 'src/a.js', '--verify', 'node -e 0'], repo);
      assert.equal(addedAfter.exitCode, 0);
      assert.equal(addedAfter.payload.entry.id, '002', 'nextEntryId must advance past archived 001');
      assert.equal(executeCli(['task', 'check'], repo).payload.ok, true, 'archived dependency 001 must satisfy task check');
      assert.equal(executeCli(['task', 'pick'], repo).payload.candidates[0]?.id, '002', 'archived dependency 001 must unblock task pick');
      assert.equal(executeCli(['verify', '--commit', wave1Sha], repo).payload.match, true, 'verify --commit must still resolve archived 001 proof');
    });
  });

  it('rejects non-positive and non-integer CLI flags (--limit, --wave, --max) with USAGE_ERROR and preserves chained cd verify steps', () => {
    assert.deepEqual(
      splitVerifySteps('cd packages/app && node test.mjs && node lint.mjs'),
      ['cd packages/app && node test.mjs', 'cd packages/app && node lint.mjs']
    );
    assert.deepEqual(
      splitVerifySteps('(cd packages/a && node a.mjs) && (cd packages/b && node b.mjs)'),
      ['(cd packages/a && node a.mjs)', '(cd packages/b && node b.mjs)']
    );

    withRepo((repo) => {
      for (const badArgs of [
        ['impact', '--map', '--limit', 'NaN'],
        ['impact', '--map', '--limit', '0'],
        ['impact', '--map', '--limit', '-3'],
        ['impact', '--map', '--limit'],
        ['task', 'list', '--wave', '0'],
        ['task', 'list', '--wave', 'NaN'],
        ['task', 'pick', '--limit', '0'],
        ['task', 'pick', '--wave', '-1'],
        ['task', 'pick-batch', '--max', '0'],
        ['task', 'pick-batch', '--wave', '1.5'],
        ['task', 'pick-batch', '--worktree', '--max', '-2'],
        ['task', 'add', '--title', 'Bad wave', '--touches', 'src/a.js', '--verify', 'node -e 0', '--wave', '0'],
      ]) {
        assert.throws(
          () => executeCli(badArgs, repo),
          (err) => err?.code === 'USAGE_ERROR' && /needs a whole number of at least 1/.test(err.message),
          `expected USAGE_ERROR for ${badArgs.join(' ')}`
        );
      }

      // Chained cd verify step executes subsequent commands inside the target subdirectory during task close
      mkdirSync(join(repo, 'packages', 'sub'), { recursive: true });
      writeFileSync(join(repo, 'packages', 'sub', 'val.mjs'), 'export const v = 1;\n');
      writeFileSync(
        join(repo, 'packages', 'sub', 'check.mjs'),
        "import assert from 'node:assert/strict';\nimport { v } from './val.mjs';\nassert.equal(v, 1);\n"
      );
      writeFileSync(
        join(repo, 'packages', 'sub', 'lint.mjs'),
        "import assert from 'node:assert/strict';\nimport { v } from './val.mjs';\nassert.ok(Number.isInteger(v));\n"
      );
      execFileSync('git', ['add', '.'], { cwd: repo });
      execFileSync('git', ['commit', '-q', '-m', 'seed subpkg'], { cwd: repo });

      executeCli(
        [
          'task',
          'add',
          '--title',
          'Update subpkg',
          '--touches',
          'packages/sub/val.mjs,packages/sub/check.mjs',
          '--verify',
          'cd packages/sub && node check.mjs && node lint.mjs',
        ],
        repo
      );
      executeCli(['task', 'start', '001'], repo);
      writeFileSync(join(repo, 'packages', 'sub', 'val.mjs'), 'export const v = 2;\n');
      writeFileSync(
        join(repo, 'packages', 'sub', 'check.mjs'),
        "import assert from 'node:assert/strict';\nimport { v } from './val.mjs';\nassert.equal(v, 2);\n"
      );
      const closed = executeCli(['task', 'close', '001', '--changed-behaviour', 'bumped v to 2'], repo);
      assert.equal(closed.exitCode, 0, JSON.stringify(closed.payload));
      assert.equal(closed.payload.proof.red.result, 'proven');

      // Installed host cache version mismatch surfaces explicit installed vs package version note
      const fakeHome = mkdtempSync(join(tmpdir(), 'foundry-verdrift-'));
      try {
        const agPluginDir = join(fakeHome, '.gemini', 'config', 'plugins', 'foundry');
        mkdirSync(agPluginDir, { recursive: true });
        writeFileSync(join(agPluginDir, 'plugin.json'), JSON.stringify({ name: 'foundry', version: '2.0.0' }));
        const pkgVer = checkFoundryPackage(FOUNDRY_ROOT).version;
        const hostCheck = inspectInstalledHosts(fakeHome, FOUNDRY_ROOT, repo);
        assert.ok(
          hostCheck.advisories.some((a) => a.includes(`(installed v2.0.0 vs package v${pkgVer})`)),
          `expected version drift note in ${JSON.stringify(hostCheck.advisories)}`
        );
      } finally {
        rmSync(fakeHome, { recursive: true, force: true });
      }
    });
  });
});

describe('CLI flag schemas, --format text|md|json, stderr heartbeats, and doctor --link', () => {
  const CLI = fileURLToPath(new URL('../cli/foundry.mjs', import.meta.url));

  it('has 1:1 per-command flag schema parity with --help and disambiguates overlapping flags per command', () => {
    const top = executeCli(['--help'], tmpdir()).payload;
    assert.deepEqual(Object.keys(COMMAND_SCHEMAS).sort(), Object.keys(top.help).sort());
    for (const [cmd, row] of Object.entries(top.help)) {
      assert.deepEqual(Object.keys(COMMAND_SCHEMAS[cmd]).sort(), Object.keys(row.flags).sort(), `schema mismatch for ${cmd}`);
    }
    assert.deepEqual(Object.keys(TASK_SCHEMAS).sort(), Object.keys(TASK_HELP).sort());
    for (const [sub, row] of Object.entries(TASK_HELP)) {
      assert.deepEqual(Object.keys(TASK_SCHEMAS[sub]).sort(), Object.keys(row.flags).sort(), `schema mismatch for task ${sub}`);
    }
    for (const key of Object.keys(top.global_flags)) {
      assert.ok(Object.hasOwn(GLOBAL_FLAG_SCHEMA, key), `missing global schema for --${key}`);
    }

    // Per-command disambiguation: --summary is boolean on task list, text on task add
    const listFlags = parseCliArgs(['task', 'list', '--summary', 'extra']);
    assert.equal(listFlags.summary, true);
    assert.deepEqual(listFlags._, ['task', 'list', 'extra']);

    const addFlags = parseCliArgs(['task', 'add', '--title', 'T', '--summary', '--not-a-flag']);
    assert.equal(addFlags.summary, '--not-a-flag');

    // Per-command disambiguation: --check is boolean on seal, string on allow
    const sealFlags = parseCliArgs(['seal', '--check', 'extra']);
    assert.equal(sealFlags.check, true);
    assert.deepEqual(sealFlags._, ['seal', 'extra']);

    const allowFlags = parseCliArgs(['allow', '--check', 'deleted-test', '--why', 'owner ok']);
    assert.equal(allowFlags.check, 'deleted-test');

    // Optional-string --commit on task close does not swallow a following known flag
    const closeFlags = parseCliArgs(['task', 'close', '001', '--commit', '--timeout-ms', '5000']);
    assert.equal(closeFlags.commit, true);
    assert.equal(closeFlags['timeout-ms'], '5000');

    // Invalid boolean value fails closed with USAGE_ERROR
    assert.throws(
      () => parseCliArgs(['doctor', '--hooks=banana']),
      (err) => err?.code === 'USAGE_ERROR' && /does not take value/.test(err.message)
    );
  });

  it('resolves --format text|md|json with TTY/agent defaults and renders receipts in text and md', () => {
    const cleanEnv = {};
    const agentEnv = { CLAUDECODE: '1' };
    assert.equal(resolveOutputFormat({ flags: {}, stdoutIsTTY: true, env: cleanEnv }), 'text');
    assert.equal(resolveOutputFormat({ flags: {}, stdoutIsTTY: false, env: cleanEnv }), 'json');
    assert.equal(resolveOutputFormat({ flags: {}, stdoutIsTTY: true, env: agentEnv }), 'json');
    assert.equal(resolveOutputFormat({ flags: { json: true }, stdoutIsTTY: true, env: cleanEnv }), 'json');
    assert.equal(resolveOutputFormat({ flags: { format: 'md' }, stdoutIsTTY: false, env: agentEnv }), 'md');
    assert.equal(resolveOutputFormat({ flags: { format: 'text' }, stdoutIsTTY: false, env: agentEnv }), 'text');

    for (const bad of [{ format: true }, { format: 'yaml' }, { json: true, format: 'md' }]) {
      assert.throws(() => resolveOutputFormat({ flags: bad, stdoutIsTTY: true, env: cleanEnv }), (err) => err?.code === 'USAGE_ERROR');
    }

    withRepo((repo, dataDir) => {
      const env = { ...process.env, FOUNDRY_PLUGIN_DATA: dataDir };
      executeCli(['task', 'add', '--title', 'Format test', '--touches', 'src/a.js', '--verify', 'node -e 0', '--no-red', 'format fixture'], repo);
      executeCli(['task', 'start', '001'], repo);
      writeFileSync(join(repo, 'src', 'a.js'), 'export const a = 42;\n');

      // Subprocess --format text and --format md on task status and task close
      const stText = spawnSync(process.execPath, [CLI, 'task', 'status', '--repo', repo, '--format', 'text'], { env, encoding: 'utf8', windowsHide: true });
      assert.equal(stText.status, 0, stText.stderr);
      assert.match(stText.stdout, /Foundry Task Status/);
      assert.match(stText.stdout, /001/);

      const closed = spawnSync(process.execPath, [CLI, 'task', 'close', '001', '--repo', repo, '--commit', 'feat: bump a', '--format', 'md'], {
        env,
        encoding: 'utf8',
        windowsHide: true,
      });
      assert.equal(closed.status, 0, closed.stdout + closed.stderr);
      assert.match(closed.stdout, /^### Foundry Proof Receipt — Task 001/m);
      assert.match(closed.stdout, /\| Red proof \|/);
      assert.match(closed.stdout, /\| Frozen tests \|/);

      // Verify --commit rendered in text format
      const verText = spawnSync(process.execPath, [CLI, 'verify', '--commit', 'HEAD', '--repo', repo, '--format', 'text'], {
        env,
        encoding: 'utf8',
        windowsHide: true,
      });
      assert.equal(verText.status, 0, verText.stdout + verText.stderr);
      assert.match(verText.stdout, /^\[PASS\] Commit Receipt Verification/m);
      assert.match(verText.stdout, /Result:\s+MATCH/);

      // Invalid --format exits 2 with USAGE_ERROR JSON
      const badFmt = spawnSync(process.execPath, [CLI, 'task', 'status', '--repo', repo, '--format', 'xml'], {
        env,
        encoding: 'utf8',
        windowsHide: true,
      });
      assert.equal(badFmt.status, 2);
      assert.equal(JSON.parse(badFmt.stdout.trim()).code, 'USAGE_ERROR');

      // Direct formatter handles error payloads cleanly in text & md
      const errMd = formatCliOutput({ ok: false, code: 'OUT_OF_SCOPE', error: 'Outside scope', outside: ['other/b.js'], fix: 'Widen' }, 'md');
      assert.match(errMd, /### Foundry Error — `OUT_OF_SCOPE`/);
      assert.match(errMd, /`other\/b\.js`/);
    });
  });

  it('emits concise stderr progress heartbeats during task close and verify while keeping stdout pure JSON', () => {
    withRepo((repo, dataDir) => {
      const env = { ...process.env, FOUNDRY_PLUGIN_DATA: dataDir, FOUNDRY_HEARTBEAT_MS: '100' };
      executeCli(
        [
          'task',
          'add',
          '--title',
          'Slow verify',
          '--touches',
          'src/a.js',
          '--verify',
          'node -e "setTimeout(() => {}, 800)"',
          '--no-red',
          'heartbeat timing fixture',
        ],
        repo
      );
      executeCli(['task', 'start', '001'], repo);
      writeFileSync(join(repo, 'src', 'a.js'), 'export const a = 7;\n');

      const res = spawnSync(process.execPath, [CLI, 'task', 'close', '001', '--repo', repo], {
        env,
        encoding: 'utf8',
        windowsHide: true,
      });
      assert.equal(res.status, 0, res.stdout + res.stderr);
      // stdout must remain strict single-line JSON
      const parsed = JSON.parse(res.stdout.trim());
      assert.equal(parsed.ok, true);
      assert.equal(res.stdout.trim().split('\n').length, 1);
      // stderr carries start, at least one periodic running heartbeat, and completion line
      assert.match(res.stderr, /\[foundry\] task close 001\.\.\./);
      assert.match(res.stderr, /\[foundry\] task close 001: running \(\d+\.\ds\)\.\.\./);
      assert.match(res.stderr, /\[foundry\] task close 001: ok \(\d+\.\ds\)/);

      // FOUNDRY_PROGRESS=0 suppresses heartbeats cleanly
      const quiet = spawnSync(process.execPath, [CLI, 'verify', '--repo', repo], {
        env: { ...env, FOUNDRY_PROGRESS: '0' },
        encoding: 'utf8',
        windowsHide: true,
      });
      assert.equal(quiet.status, 0, quiet.stderr);
      assert.equal(quiet.stderr, '');
      assert.equal(JSON.parse(quiet.stdout.trim()).ok, true);
    });
  });

  it('provides per-host cache sync commands and installs opt-in doctor --link PATH shims safely', () => {
    const base = mkdtempSync(join(tmpdir(), 'foundry-link-'));
    try {
      const home = join(base, 'home');
      const binDir = join(base, 'bin');
      mkdirSync(join(home, '.claude', 'plugins', 'cache', 'foundry', 'foundry', '2.0.0'), { recursive: true });
      mkdirSync(join(home, '.codex', 'plugins', 'cache', 'foundry', 'foundry', '2.0.0'), { recursive: true });
      mkdirSync(join(home, '.gemini', 'config', 'plugins', 'foundry'), { recursive: true });
      for (const dir of [
        join(home, '.claude', 'plugins', 'cache', 'foundry', 'foundry', '2.0.0'),
        join(home, '.codex', 'plugins', 'cache', 'foundry', 'foundry', '2.0.0'),
        join(home, '.gemini', 'config', 'plugins', 'foundry'),
      ]) {
        writeFileSync(join(dir, 'plugin.json'), JSON.stringify({ name: 'foundry', version: '2.0.0' }));
      }

      // Per-host sync commands populated for all drifted hosts
      const hostInfo = inspectInstalledHosts(home, FOUNDRY_ROOT);
      assert.equal(hostInfo.cache_parity.exact_parity, false);
      assert.equal(hostInfo.cache_parity.sync_commands.claude, hostSyncCommand('claude', FOUNDRY_ROOT));
      assert.equal(hostInfo.cache_parity.sync_commands.codex, hostSyncCommand('codex', FOUNDRY_ROOT));
      assert.equal(hostInfo.cache_parity.sync_commands.antigravity, hostSyncCommand('antigravity', FOUNDRY_ROOT));
      assert.match(hostInfo.hosts.claude.sync_command, /claude plugin install foundry@foundry/);
      assert.match(hostInfo.hosts.codex.sync_command, /codex plugin add foundry@foundry/);
      assert.match(hostInfo.hosts.antigravity.sync_command, /agy plugin install/);

      // Dry-run previews shim without creating files
      const dry = installFoundryLinkShim({ pkgRoot: FOUNDRY_ROOT, home, linkDir: binDir, dryRun: true, env: { PATH: '' }, platform: 'linux' });
      assert.equal(dry.ok, true);
      assert.equal(dry.dry_run, true);
      assert.equal(dry.on_path, false);
      assert.match(dry.path_hint, /export PATH=/);
      assert.equal(existsSync(join(binDir, 'foundry')), false);

      // Real install via CLI `doctor --link --link-dir` creates runnable shim and is idempotent
      const cliLink = executeCli(['doctor', '--link', '--link-dir', binDir], FOUNDRY_ROOT, { home });
      assert.equal(cliLink.exitCode, 0, JSON.stringify(cliLink.payload));
      assert.equal(cliLink.payload.link.ok, true);
      assert.equal(existsSync(join(binDir, 'foundry')), true);
      if (process.platform === 'win32') {
        assert.equal(existsSync(join(binDir, 'foundry.cmd')), true);
        const invoked = spawnSync(process.env.ComSpec || 'cmd.exe', ['/c', join(binDir, 'foundry.cmd'), '--help'], {
          encoding: 'utf8',
          windowsHide: true,
        });
        assert.equal(invoked.status, 0, invoked.stderr);
        assert.equal(JSON.parse(invoked.stdout.trim()).name, 'foundry');
      } else {
        const invoked = spawnSync(join(binDir, 'foundry'), ['--help'], { encoding: 'utf8' });
        assert.equal(invoked.status, 0, invoked.stderr);
        assert.equal(JSON.parse(invoked.stdout.trim()).name, 'foundry');
      }
      // Re-running over our managed shim succeeds
      assert.equal(executeCli(['doctor', '--link', '--link-dir', binDir], FOUNDRY_ROOT, { home }).exitCode, 0);

      // Unrelated existing binary or custom wrapper without SHIM_MARKER causes fail-closed SHIM_CONFLICT
      const conflictDir = join(base, 'conflict-bin');
      mkdirSync(conflictDir, { recursive: true });
      const foreignName = process.platform === 'win32' ? 'foundry.cmd' : 'foundry';
      const customWrapper = '@echo custom wrapper referencing cli/foundry.mjs\n';
      writeFileSync(join(conflictDir, foreignName), customWrapper);
      const conflict = executeCli(['doctor', '--link', '--link-dir', conflictDir], FOUNDRY_ROOT, { home });
      assert.equal(conflict.exitCode, 1);
      assert.equal(conflict.payload.link.code, 'SHIM_CONFLICT');
      assert.equal(readFileSync(join(conflictDir, foreignName), 'utf8'), customWrapper);

      // Failed doctor --link formats as error in text/md (never as installed)
      const conflictText = formatCliOutput(conflict.payload, 'text');
      assert.match(conflictText, /\[FAIL\] PATH shim \(SHIM_CONFLICT\)/);
      assert.doesNotMatch(conflictText, /PATH shim \(installed\)/);
      const conflictMd = formatCliOutput(conflict.payload, 'md');
      assert.match(conflictMd, /PATH Shim Error \(`SHIM_CONFLICT`\)/);
      assert.doesNotMatch(conflictMd, /PATH Shim \(installed\)/);
    } finally {
      rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});
