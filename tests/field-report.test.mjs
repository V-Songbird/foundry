import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { executeCli } from '../bin/foundry.mjs';
import { allCatalogues, checkScope, checkSource, specsForCatalogue } from '../lib/code-checks.mjs';
import { collapseTemplates } from '../lib/compressor.mjs';
import { checkDepGuard } from '../lib/dep-gates.mjs';
import { computePackagedTreeDigest } from '../lib/doctor-hooks.mjs';

// Frictions an agent reported after real tasks under Foundry: blocks and noise that cost a turn
// without protecting anything.

function withRepo(fn) {
  const repo = mkdtempSync(join(tmpdir(), 'foundry-field-'));
  const dataDir = mkdtempSync(join(tmpdir(), 'foundry-field-data-'));
  const prevEnv = process.env.FOUNDRY_PLUGIN_DATA;
  process.env.FOUNDRY_PLUGIN_DATA = dataDir;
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
    return fn(repo, dataDir);
  } finally {
    if (prevEnv === undefined) delete process.env.FOUNDRY_PLUGIN_DATA;
    else process.env.FOUNDRY_PLUGIN_DATA = prevEnv;
    rmSync(repo, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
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
