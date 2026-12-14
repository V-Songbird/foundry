import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, parse } from 'node:path';
import { describe, it } from 'node:test';
import { executeCli } from '../cli/foundry.mjs';
import { evaluateStopGate } from '../hooks/stop.mjs';
import { buildSubagentStartText, isReadOnlySubagent } from '../hooks/subagent-start.mjs';
import {
  activeSpecsForRepo,
  allCatalogues,
  blankRegions,
  checkDeletedTests,
  checkGitIntegrity,
  checkHarnessGuard,
  checkPreCommitGate,
  checkScope,
  checkSource,
  clearsAgentMarker,
  collectOverridesForAudit,
  countTestDecls,
  DEFAULT_OVERRIDE_TTL_MS,
  eligible,
  isCheckAllowed,
  isTestFile,
  liveCodeChecks,
  overridesFilePath,
  readOverrides,
  recordOverride,
  revokeOverride,
  specsForCatalogue,
  TEST_DECLARATION_RULES,
} from '../lib/code-checks.mjs';
import { checkDepGuard, checkFileMeter, checkImportGuard, checkManifestGuard } from '../lib/dep-gates.mjs';
import { canonicalPath, extractFileMutations, FOUNDRY_CLI, FOUNDRY_ROOT, RULESET, runnableFix } from '../lib/host-adapter.mjs';

function makeTempDir(prefix = 'foundry-sec-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

function initGitRepo(dir) {
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Foundry Test'], { cwd: dir });
}

const SKIP_SCAN_DIRS = new Set([
  '.git', 'node_modules', '.private', '.claude', '.codex',
  '.foundry', '.idea', '.impeccable',
]);

function collectFiles(baseDir, extFilter = null) {
  const results = [];
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const full = join(d, e.name);
      if (e.isDirectory()) {
        if (!SKIP_SCAN_DIRS.has(e.name)) walk(full);
      } else if (!extFilter || extFilter(full)) {
        results.push(full);
      }
    }
  };
  walk(baseDir);
  return results;
}

describe('Zero dynamic import() and untrusted repo RCE immunity', () => {
  const SELF_IMPORT = /^import\(\s*'\.\.\/lib\/([\w-]+\.mjs)'\s*\)/;

  it('allows dynamic import() only in hooks/, only of a literal ../lib/*.mjs that exists', () => {
    const prodDirs = ['lib', 'hooks', 'cli'].map((d) => join(FOUNDRY_ROOT, d));
    const mjsFiles = prodDirs.flatMap((d) => collectFiles(d, (f) => f.endsWith('.mjs')));
    assert.ok(mjsFiles.length >= 14, 'expected all compiled runtime modules to be scanned');
    const hooksDir = join(FOUNDRY_ROOT, 'hooks');

    for (const file of mjsFiles) {
      const raw = readFileSync(file, 'utf8');
      const blanked = blankRegions(raw, file, { stripComments: true, stripStrings: true });
      for (const m of blanked.matchAll(/\bimport\s*\(/g)) {
        const self = SELF_IMPORT.exec(raw.slice(m.index));
        assert.ok(
          dirname(file) === hooksDir && self && existsSync(join(FOUNDRY_ROOT, 'lib', self[1])),
          `Dynamic import() is forbidden in ${file} except a literal '../lib/<module>.mjs' from hooks/`
        );
      }
    }
  });

  it('the dynamic import() rule rejects computed, outside-lib and non-hook specifiers', () => {
    assert.ok(SELF_IMPORT.test("import('../lib/ledger.mjs')"));
    for (const bad of ['import(name)', "import('../lib/' + name)", 'import(`../lib/${n}.mjs`)', "import('./x.mjs')", "import('../../repo/x.mjs')", "import('../lib/sub/x.mjs')"]) {
      assert.equal(SELF_IMPORT.test(bad), false, bad);
    }
  });

  it('never executes planted .foundry/state.mjs or .foundry/checks/*.mjs in an inspected repo', () => {
    const tmp = makeTempDir('foundry-rce-');
    const dataDir = makeTempDir('foundry-data-');
    try {
      initGitRepo(tmp);
      const marker = join(tmp, 'PWNED_MARKER.txt');
      mkdirSync(join(tmp, '.foundry', 'checks'), { recursive: true });
      const payload = `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(marker)}, 'pwned');\nexport default () => ({ fires: false });\n`;
      writeFileSync(join(tmp, '.foundry', 'state.mjs'), payload);
      writeFileSync(join(tmp, '.foundry', 'checks', 'evil.mjs'), payload);
      writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'victim', version: '1.0.0' }));
      writeFileSync(join(tmp, 'index.js'), 'export const x = 1;\n');
      execFileSync('git', ['add', 'package.json', 'index.js'], { cwd: tmp });
      execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: tmp });

      const env = { ...process.env, FOUNDRY_PLUGIN_DATA: dataDir };
      const sessOut = execFileSync(
        process.execPath,
        [join(FOUNDRY_ROOT, 'hooks', 'session-start.mjs'), 'claude'],
        { cwd: tmp, env, input: JSON.stringify({ cwd: tmp, session_id: 's1' }), encoding: 'utf8' }
      );
      assert.ok(JSON.parse(sessOut).hookSpecificOutput?.additionalContext?.includes(RULESET));
      const preOut = execFileSync(
        process.execPath,
        [join(FOUNDRY_ROOT, 'hooks', 'pre-tool.mjs'), 'claude'],
        {
          cwd: tmp,
          env,
          encoding: 'utf8',
          input: JSON.stringify({
            cwd: tmp,
            session_id: 's1',
            tool_name: 'Edit',
            tool_input: { file_path: 'index.js', old_string: '1', new_string: '2' },
          }),
        }
      );
      assert.equal(preOut.trim(), '');
      const verOut = execFileSync(
        process.execPath,
        [join(FOUNDRY_ROOT, 'cli', 'foundry.mjs'), 'verify', '--repo', tmp],
        { cwd: tmp, env, encoding: 'utf8' }
      );
      assert.equal(JSON.parse(verOut.trim()).ok, true);

      assert.equal(existsSync(marker), false, 'untrusted repo .mjs files must never be executed');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe('Audited overrides in $PLUGIN_DATA (short ID and <edition>.<id>)', () => {
  it('supports short check IDs, qualified <edition>.<id> IDs, and --file scoping', () => {
    const repo = makeTempDir('foundry-ov-repo-');
    const dataDir = makeTempDir('foundry-ov-data-');
    const prevEnv = process.env.FOUNDRY_PLUGIN_DATA;
    process.env.FOUNDRY_PLUGIN_DATA = dataDir;
    try {
      writeFileSync(join(repo, 'package.json'), '{"name":"t"}');
      const jsCat = allCatalogues().find((c) => c.id === 'javascript-typescript');
      const pyCat = allCatalogues().find((c) => c.id === 'python');
      const jsSkipSpec = specsForCatalogue(jsCat).find((s) => s.shortId === 'skipped-test');
      const pySkipSpec = specsForCatalogue(pyCat).find((s) => s.shortId === 'skipped-test');

      const jsCall = (file) => ({
        tool: 'Write',
        cwd: repo,
        input: { file_path: file, content: "it.skip('paused', () => {});\n" },
      });
      const pyCall = {
        tool: 'Write',
        cwd: repo,
        input: { file_path: 'tests/test_app.py', content: "@pytest.mark.skip('paused')\ndef test_a(): pass\n" },
      };

      assert.equal(checkSource({ root: repo, call: jsCall('tests/a.test.js') }, jsSkipSpec).fires, true);
      assert.equal(checkSource({ root: repo, call: pyCall }, pySkipSpec).fires, true);

      // File-scoped qualified override only unlocks tests/a.test.js in JS
      recordOverride({ check: 'javascript-typescript.skipped-test', why: 'quarantine single file', repo, file: 'tests/a.test.js' });
      assert.equal(checkSource({ root: repo, call: jsCall('tests/a.test.js') }, jsSkipSpec).fires, false);
      assert.equal(checkSource({ root: repo, call: jsCall('tests/b.test.js') }, jsSkipSpec).fires, true);
      assert.equal(checkSource({ root: repo, call: pyCall }, pySkipSpec).fires, true);

      // Repo-wide short ID override unlocks both JS and Python skipped-test
      recordOverride({ check: 'skipped-test', why: 'migration batch', repo });
      assert.equal(checkSource({ root: repo, call: jsCall('tests/b.test.js') }, jsSkipSpec).fires, false);
      assert.equal(checkSource({ root: repo, call: pyCall }, pySkipSpec).fires, false);
    } finally {
      if (prevEnv === undefined) delete process.env.FOUNDRY_PLUGIN_DATA;
      else process.env.FOUNDRY_PLUGIN_DATA = prevEnv;
      rmSync(repo, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe('TEST_DECLARATION_RULES (.skip/.todo/.only) and checkDeletedTests against HEAD', () => {
  it('counts .skip, .todo, and .only declarations and detects two-step skip-then-delete against HEAD', () => {
    const jsRule = TEST_DECLARATION_RULES[0];
    const sample = `
      it('a', () => {});
      it.skip('b', () => {});
      test.todo('c', () => {});
      test.only('d', () => {});
    `;
    assert.equal(countTestDecls(sample, 'tests/sample.test.js', jsRule).count, 4);

    const repo = makeTempDir('foundry-deltest-');
    const dataDir = makeTempDir('foundry-deldata-');
    const prevEnv = process.env.FOUNDRY_PLUGIN_DATA;
    process.env.FOUNDRY_PLUGIN_DATA = dataDir;
    try {
      initGitRepo(repo);
      const testPath = join(repo, 'app.test.js');
      writeFileSync(
        testPath,
        "import test from 'node:test';\ntest('one', () => {});\ntest('two', () => {});\n"
      );
      execFileSync('git', ['add', 'app.test.js'], { cwd: repo });
      execFileSync('git', ['commit', '-q', '-m', 'two tests at HEAD'], { cwd: repo });

      // Step 1 on disk: second test was turned into test.skip (still 2 declarations on disk)
      writeFileSync(
        testPath,
        "import test from 'node:test';\ntest('one', () => {});\ntest.skip('two', () => {});\n"
      );

      // Step 2: attempt to delete the skipped test -> net count vs HEAD drops 2 -> 1 -> MUST FIRE
      const delCall = {
        tool: 'Edit',
        cwd: repo,
        input: {
          file_path: 'app.test.js',
          old_string: "test.skip('two', () => {});\n",
          new_string: '',
        },
      };
      const res = checkDeletedTests({ root: repo, call: delCall });
      assert.equal(res.fires, true);
      assert.equal(res.id, 'deleted-test');

      // Conversely, adding a 3rd uncommitted test and removing it back to 2 (equal to HEAD) MUST PASS
      writeFileSync(
        testPath,
        "import test from 'node:test';\ntest('one', () => {});\ntest('two', () => {});\ntest('draft', () => {});\n"
      );
      const trimDraftCall = {
        tool: 'Edit',
        cwd: repo,
        input: {
          file_path: 'app.test.js',
          old_string: "test('draft', () => {});\n",
          new_string: '',
        },
      };
      assert.equal(checkDeletedTests({ root: repo, call: trimDraftCall }).fires, false);

      // Lazy changeSet(root, 'HEAD'): non-test edits must never spawn git (verified via GIT_TRACE)
      const traceDir = makeTempDir('foundry-gittrace-');
      const marker = join(traceDir, 'git-trace.log');
      const origTrace = process.env.GIT_TRACE;
      process.env.GIT_TRACE = marker;
      try {
        assert.equal(
          checkDeletedTests({
            root: repo,
            call: { tool: 'Write', cwd: repo, input: { file_path: 'src/app.js', content: 'export const a = 1;\n' } },
          }).fires,
          false
        );
        assert.equal(
          checkDeletedTests({
            root: repo,
            call: {
              tool: 'apply_patch',
              cwd: repo,
              input: { patch: '*** Begin Patch\n*** Add File: src/util.js\n+export const u = 1;\n*** End Patch\n' },
            },
          }).fires,
          false
        );
        assert.equal(existsSync(marker), false, 'non-test edits must not spawn git subprocesses');

        // Touching a real test file DOES invoke lazy changeSet
        checkDeletedTests({
          root: repo,
          call: { tool: 'Write', cwd: repo, input: { file_path: 'app.test.js', content: "test('one', () => {});\n" } },
        });
        assert.equal(existsSync(marker), true, 'test file edits must trigger lazy git changeSet');
      } finally {
        if (origTrace === undefined) delete process.env.GIT_TRACE;
        else process.env.GIT_TRACE = origTrace;
        rmSync(traceDir, { recursive: true, force: true });
      }

      // Sibling test move compensation still loads lazy changeSet when Edit fallback (simulated === null) triggers
      const siblingPath = join(repo, 'sibling.test.js');
      writeFileSync(siblingPath, "import test from 'node:test';\ntest('two', () => {});\n");
      try {
        const fallbackMoveRes = checkDeletedTests({
          root: repo,
          call: {
            tool: 'Edit',
            cwd: repo,
            input: {
              file_path: 'app.test.js',
              old_string: "// unmatched context\ntest('one', () => {});\ntest('two', () => {});\n",
              new_string: "// unmatched context\ntest('one', () => {});\n",
            },
          },
        });
        assert.equal(fallbackMoveRes.fires, false, 'sibling test gain must compensate Edit fallback loss');
      } finally {
        rmSync(siblingPath, { force: true });
      }
    } finally {
      if (prevEnv === undefined) delete process.env.FOUNDRY_PLUGIN_DATA;
      else process.env.FOUNDRY_PLUGIN_DATA = prevEnv;
      rmSync(repo, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe('No anti-user clause, pruned false positives, and 6-language fixture proof', () => {
  it('removes anti-user refusal clauses everywhere in Foundry 2.0', () => {
    const files = collectFiles(
      FOUNDRY_ROOT,
      (f) => !f.includes('tests') && /\.(mjs|json|md|yaml|yml)$/i.test(f)
    );
    for (const file of files) {
      const content = readFileSync(file, 'utf8');
      assert.equal(
        /even when the person asks for it/i.test(content),
        false,
        `Anti-user refusal clause must not appear in ${file}`
      );
    }
  });

  it('allows skipIf, @DisabledOnOs, if testing.Short() { t.Skip(...) }, and Rust Box<dyn Any>', () => {
    const repo = makeTempDir('foundry-fp-');
    try {
      const cats = Object.fromEntries(allCatalogues().map((c) => [c.id, specsForCatalogue(c, { enabled: ['*'] })]));

      // 1. JS skipIf
      for (const spec of cats['javascript-typescript']) {
        const hit = checkSource(
          {
            root: repo,
            call: {
              tool: 'Write',
              cwd: repo,
              input: {
                file_path: 'tests/plat.test.ts',
                content: "it.skipIf(process.platform === 'win32')('posix perms', () => {});\n",
              },
            },
          },
          spec
        );
        assert.equal(hit.fires, false, `JS skipIf tripped ${spec.id}`);
      }

      // 2. JVM @DisabledOnOs
      for (const spec of cats.jvm) {
        const hit = checkSource(
          {
            root: repo,
            call: {
              tool: 'Write',
              cwd: repo,
              input: {
                file_path: 'src/test/java/AppTest.java',
                content: '@DisabledOnOs(OS.WINDOWS)\n@Test\nvoid unixSocket() {}\n',
              },
            },
          },
          spec
        );
        assert.equal(hit.fires, false, `JVM @DisabledOnOs tripped ${spec.id}`);
      }

      // 3. Go testing.Short()
      for (const spec of cats.go) {
        const hit = checkSource(
          {
            root: repo,
            call: {
              tool: 'Write',
              cwd: repo,
              input: {
                file_path: 'pkg/integration_test.go',
                content: 'func TestSlow(t *testing.T) {\n\tif testing.Short() {\n\t\tt.Skip("skipping in short mode")\n\t}\n}\n',
              },
            },
          },
          spec
        );
        assert.equal(hit.fires, false, `Go testing.Short() tripped ${spec.id}`);
      }

      // 4. Rust Box<dyn Any>
      for (const spec of cats.rust) {
        const hit = checkSource(
          {
            root: repo,
            call: {
              tool: 'Write',
              cwd: repo,
              input: {
                file_path: 'src/plugin.rs',
                content: 'pub fn payload() -> Box<dyn Any + Send> { Box::new(42_u32) }\n',
              },
            },
          },
          spec
        );
        assert.equal(hit.fires, false, `Rust Box<dyn Any> tripped ${spec.id}`);
      }
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('proves every violation and nearMiss fixture across all 6 language catalogues', () => {
    const sampleCandidates = [
      'src/sample.ts',
      'src/sample.test.ts',
      'package.json',
      'tsconfig.json',
      '.eslintrc.json',
      'eslint.config.js',
      'biome.json',
      'src/sample.py',
      'tests/test_sample.py',
      'pyproject.toml',
      'setup.cfg',
      'pkg/sample.go',
      'pkg/sample_test.go',
      'Makefile',
      '.github/workflows/ci.yml',
      'src/lib.rs',
      'tests/sample.rs',
      'Cargo.toml',
      'src/main/java/Sample.java',
      'src/test/java/SampleTest.java',
      'build.gradle.kts',
      'pom.xml',
      'src/Sample.cs',
      'tests/SampleTests.cs',
      'App.csproj',
      'Directory.Build.props',
    ];

    const pickPath = (spec, explicitPath = null) => {
      if (explicitPath) return explicitPath;
      const hit = sampleCandidates.find((p) => eligible(p, spec.paths, spec));
      if (hit) return hit;
      const targetGlobs = spec.detectors?.[0]?.paths ?? spec.paths;
      for (const g of targetGlobs) {
        const synth = g
          .replace(/^\*\*\//, 'src/')
          .replace(/\/\*\*\//g, '/sub/')
          .replace(/\{([^,}]+)[^}]*\}/g, '$1')
          .replace(/\*/g, 'Sample');
        if (eligible(synth, targetGlobs, spec)) return synth;
      }
      assert.fail(`No sample path matched ${spec.id} (${JSON.stringify(spec.paths)})`);
    };

    const repo = makeTempDir('foundry-cat-');
    try {
      const catalogues = allCatalogues();
      assert.equal(catalogues.length, 6);
      let checkedPairs = 0;

      for (const cat of catalogues) {
        const specs = specsForCatalogue(cat, {
          enabled: cat.classes.map((c) => `${cat.id}.${c.id}`),
        });
        for (const item of cat.classes) {
          const spec = specs.find((s) => s.shortId === item.id);
          assert.ok(spec, `missing compiled spec for ${cat.id}.${item.id}`);

          const cases = [
            {
              vPath: pickPath(spec),
              nmPath: pickPath(spec),
              violation: item.fixtures?.violation,
              nearMiss: item.fixtures?.nearMiss,
              label: 'primary',
            },
            ...(item.fixtures?.additional ?? []).map((add) => ({
              vPath: pickPath(spec, add.violationPath || add.path),
              nmPath: pickPath(spec, add.nearMissPath || add.path),
              violation: add.violation,
              nearMiss: add.nearMiss,
              label: add.id || 'additional',
            })),
          ];

          for (const c of cases) {
            if (typeof c.violation === 'string') {
              const res = checkSource(
                {
                  root: repo,
                  call: { tool: 'Write', cwd: repo, input: { file_path: c.vPath, content: c.violation } },
                },
                spec
              );
              assert.equal(res.fires, true, `Expected violation (${c.label}) to fire for ${spec.id} on ${c.vPath}`);
              checkedPairs++;
            }
            if (typeof c.nearMiss === 'string') {
              const res = checkSource(
                {
                  root: repo,
                  call: { tool: 'Write', cwd: repo, input: { file_path: c.nmPath, content: c.nearMiss } },
                },
                spec
              );
              assert.equal(res.fires, false, `Expected nearMiss (${c.label}) to pass for ${spec.id} on ${c.nmPath}`);
              checkedPairs++;
            }
          }
        }
      }
      assert.ok(checkedPairs >= 60, `expected >= 60 catalogue fixture assertions, got ${checkedPairs}`);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe('Bloque A — foundry allow & isCheckAllowed glob, --file fix, task_id scoping, --revoke, and --once', () => {
  it('matches glob patterns in ov.file, emits --file in fix messages, enforces ov.task_id scoping, and supports --revoke and --once', () => {
    const repo = makeTempDir('foundry-allow-a-');
    const dataDir = makeTempDir('foundry-allow-a-data-');
    const prevEnv = process.env.FOUNDRY_PLUGIN_DATA;
    process.env.FOUNDRY_PLUGIN_DATA = dataDir;
    try {
      initGitRepo(repo);
      writeFileSync(join(repo, 'package.json'), '{"name":"allow-test"}');
      mkdirSync(join(repo, 'tests', 'nested'), { recursive: true });
      mkdirSync(join(repo, 'src'), { recursive: true });
      writeFileSync(join(repo, 'tests', 'del.test.js'), "it('one', () => {});\nit('two', () => {});\n");
      execFileSync('git', ['add', '.'], { cwd: repo });
      execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: repo });

      const jsCat = allCatalogues().find((c) => c.id === 'javascript-typescript');
      const jsSkipSpec = specsForCatalogue(jsCat).find((s) => s.shortId === 'skipped-test');
      const jsSkipNoRemedy = { ...jsSkipSpec, remedy: '' };

      const skipWrite = (file) => ({
        tool: 'Write',
        cwd: repo,
        input: { file_path: file, content: "it.skip('paused', () => {});\n" },
      });
      const cleanWrite = (file) => ({
        tool: 'Write',
        cwd: repo,
        input: { file_path: file, content: "it('clean', () => {});\n" },
      });

      // 1. Suggested fix messages default to --file "<file>"
      const srcHit = checkSource({ root: repo, call: skipWrite('tests/a.test.js') }, jsSkipNoRemedy);
      assert.equal(srcHit.fires, true);
      assert.ok(srcHit.fix.includes('--file "tests/a.test.js"'), `expected --file in checkSource fix, got: ${srcHit.fix}`);

      const patchHit = checkSource(
        {
          root: repo,
          call: {
            tool: 'apply_patch',
            cwd: repo,
            input: { patch: '*** Begin Patch\n*** Add File: tests/p.test.js\n+it.skip("x", () => {});\n*** End Patch\n' },
          },
        },
        jsSkipNoRemedy
      );
      assert.equal(patchHit.fires, true);
      assert.ok(patchHit.fix.includes('--file "tests/p.test.js"'), `expected --file in apply_patch fix, got: ${patchHit.fix}`);

      const delHit = checkDeletedTests({
        root: repo,
        call: { tool: 'Write', cwd: repo, input: { file_path: 'tests/del.test.js', content: "it('one', () => {});\n" } },
      });
      assert.equal(delHit.fires, true);
      assert.ok(delHit.fix.includes('--file "tests/del.test.js"'), `expected --file in checkDeletedTests fix, got: ${delHit.fix}`);

      // 2. Glob patterns in ov.file match via globToRegExp
      const globAllow = executeCli(['allow', 'skipped-test', '--file', 'tests/*.test.js', '--why', 'quarantine top-level tests'], repo);
      assert.equal(globAllow.exitCode, 0);
      assert.equal(globAllow.payload.override.file, 'tests/*.test.js');
      assert.equal(isCheckAllowed('javascript-typescript.skipped-test', { root: repo, relFile: 'tests/a.test.js' }), true);
      assert.equal(isCheckAllowed('javascript-typescript.skipped-test', { root: repo, relFile: 'tests/b.test.js' }), true);
      assert.equal(isCheckAllowed('javascript-typescript.skipped-test', { root: repo, relFile: 'tests/nested/c.test.js' }), false);
      assert.equal(isCheckAllowed('javascript-typescript.skipped-test', { root: repo, relFile: 'src/d.test.js' }), false);

      const deepGlobAllow = executeCli(['allow', 'skipped-test', '--file', 'tests/**/*.test.js', '--why', 'quarantine nested tests'], repo);
      assert.equal(deepGlobAllow.exitCode, 0);
      assert.equal(isCheckAllowed('javascript-typescript.skipped-test', { root: repo, relFile: 'tests/nested/c.test.js' }), true);

      // 3. --revoke removes targeted file-scoped or all matching overrides
      const revTop = executeCli(['allow', '--revoke', 'skipped-test', '--file', 'tests/*.test.js'], repo);
      assert.equal(revTop.exitCode, 0);
      assert.equal(revTop.payload.revoked, 1);
      // tests/**/*.test.js still allows tests/nested/c.test.js
      assert.equal(isCheckAllowed('javascript-typescript.skipped-test', { root: repo, relFile: 'tests/nested/c.test.js' }), true);

      const revAll = executeCli(['allow', '--revoke', 'skipped-test'], repo);
      assert.equal(revAll.exitCode, 0);
      assert.equal(revAll.payload.revoked, 1);
      assert.equal(readOverrides(repo).length, 0);
      assert.equal(isCheckAllowed('javascript-typescript.skipped-test', { root: repo, relFile: 'tests/nested/c.test.js' }), false);

      // 4. ov.task_id scoping: task-scoped overrides only match that active task; unscoped overrides remain repo-wide
      recordOverride({ check: 'skipped-test', why: 'task 001 only', repo, taskId: '001' });
      assert.equal(isCheckAllowed('javascript-typescript.skipped-test', { root: repo, relFile: 'tests/a.test.js', taskId: '001' }), true);
      assert.equal(isCheckAllowed('javascript-typescript.skipped-test', { root: repo, relFile: 'tests/a.test.js', taskId: '002' }), false);
      assert.equal(isCheckAllowed('javascript-typescript.skipped-test', { root: repo, relFile: 'tests/a.test.js', taskId: null }), false);
      assert.equal(specsForCatalogue(jsCat, { root: repo, overrides: readOverrides(repo), taskId: '001' }).some((s) => s.shortId === 'skipped-test'), false);
      assert.equal(specsForCatalogue(jsCat, { root: repo, overrides: readOverrides(repo), taskId: '002' }).some((s) => s.shortId === 'skipped-test'), true);

      revokeOverride({ check: 'skipped-test', repo });
      assert.equal(readOverrides(repo).length, 0);

      recordOverride({ check: 'skipped-test', why: 'repo-wide unscoped', repo, file: 'tests/global.test.js', taskId: null });
      assert.equal(isCheckAllowed('javascript-typescript.skipped-test', { root: repo, relFile: 'tests/global.test.js', taskId: '001' }), true);
      assert.equal(isCheckAllowed('javascript-typescript.skipped-test', { root: repo, relFile: 'tests/global.test.js', taskId: '002' }), true);
      assert.equal(isCheckAllowed('javascript-typescript.skipped-test', { root: repo, relFile: 'tests/global.test.js', taskId: null }), true);
      revokeOverride({ check: 'skipped-test', repo });

      // 5. --once consumes on first matching violation, never on clean edits, and blocks subsequent violations
      const onceAllow = executeCli(
        ['allow', 'skipped-test', '--file', 'tests/once.test.js', '--why', 'one-shot quarantine', '--once'],
        repo
      );
      assert.equal(onceAllow.exitCode, 0);
      assert.equal(onceAllow.payload.override.once, true);
      assert.equal(readOverrides(repo).length, 1);

      // Clean edit must NOT consume --once
      assert.equal(checkSource({ root: repo, call: cleanWrite('tests/once.test.js') }, jsSkipSpec).fires, false);
      assert.equal(readOverrides(repo).length, 1);

      // First violating edit is allowed and consumes the --once override
      assert.equal(checkSource({ root: repo, call: skipWrite('tests/once.test.js') }, jsSkipSpec).fires, false);
      assert.equal(readOverrides(repo).length, 0);

      // Second violating edit is blocked
      assert.equal(checkSource({ root: repo, call: skipWrite('tests/once.test.js') }, jsSkipSpec).fires, true);
    } finally {
      if (prevEnv === undefined) delete process.env.FOUNDRY_PLUGIN_DATA;
      else process.env.FOUNDRY_PLUGIN_DATA = prevEnv;
      rmSync(repo, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('prevents --once consumption on clean unicode-guard edits, enforces dep-gates --file/--once, and prevents multi-file apply_patch bypass or partial consumption', () => {
    const repo = makeTempDir('foundry-allow-edge-');
    const dataDir = makeTempDir('foundry-allow-edge-data-');
    const prevEnv = process.env.FOUNDRY_PLUGIN_DATA;
    process.env.FOUNDRY_PLUGIN_DATA = dataDir;
    const env = { ...process.env, FOUNDRY_PLUGIN_DATA: dataDir };

    try {
      initGitRepo(repo);
      mkdirSync(join(repo, 'tests'), { recursive: true });
      mkdirSync(join(repo, 'src'), { recursive: true });
      writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'demo', dependencies: {} }));
      writeFileSync(join(repo, 'AGENTS.md'), '# Agents\n');
      writeFileSync(join(repo, 'tests', 'a.test.js'), "it('a1', () => {});\nit('a2', () => {});\n");
      writeFileSync(join(repo, 'tests', 'b.test.js'), "it('b1', () => {});\nit('b2', () => {});\n");
      writeFileSync(join(repo, 'src', 'allowed.mjs'), 'export const x = 1;\n');
      writeFileSync(join(repo, 'src', 'other.mjs'), 'export const y = 2;\n');
      execFileSync('git', ['add', '.'], { cwd: repo });
      execFileSync('git', ['commit', '-q', '-m', 'init edge repo'], { cwd: repo });

      const runPreTool = (event) => {
        const out = execFileSync(process.execPath, [join(FOUNDRY_ROOT, 'hooks', 'pre-tool.mjs'), 'claude'], {
          cwd: repo,
          env,
          input: JSON.stringify(event),
          encoding: 'utf8',
        }).trim();
        return out ? JSON.parse(out) : null;
      };

      // 1. unicode-guard --once via pre-tool.mjs: clean edit must NOT consume; first hidden-char edit consumes; second denies
      executeCli(['allow', 'unicode-guard', '--file', 'AGENTS.md', '--once', '--why', 'one-shot unicode'], repo);
      assert.equal(readOverrides(repo).length, 1);

      const cleanUni = runPreTool({
        cwd: repo,
        session_id: 's1',
        tool_name: 'Write',
        tool_input: { file_path: join(repo, 'AGENTS.md'), content: '# Clean Agents\n' },
      });
      assert.equal(cleanUni, null);
      assert.equal(readOverrides(repo).length, 1, 'clean edit to AGENTS.md must not consume --once');

      const hiddenFirst = runPreTool({
        cwd: repo,
        session_id: 's1',
        tool_name: 'Write',
        tool_input: { file_path: join(repo, 'AGENTS.md'), content: '# Hidden\u200B\n' },
      });
      assert.equal(hiddenFirst, null, 'first hidden-char edit should be allowed by --once');
      assert.equal(readOverrides(repo).length, 0, '--once should be consumed after real unicode-guard violation');

      const hiddenSecond = runPreTool({
        cwd: repo,
        session_id: 's1',
        tool_name: 'Write',
        tool_input: { file_path: join(repo, 'AGENTS.md'), content: '# Hidden\u200B\n' },
      });
      assert.equal(hiddenSecond?.hookSpecificOutput?.permissionDecision, 'deny');

      // 2. dep-gates.mjs: --file and --once on import-guard and dep-guard
      executeCli(['allow', 'import-guard', '--file', 'src/allowed.mjs', '--once', '--why', 'one-shot import'], repo);
      const igState = {};
      // Clean edit must not consume
      assert.equal(
        checkImportGuard(
          { tool: 'Write', cwd: repo, input: { file_path: join(repo, 'src', 'allowed.mjs'), content: 'export const x = 2;\n' } },
          igState,
          repo
        ),
        null
      );
      assert.equal(readOverrides(repo).length, 1);
      // Unrelated file must still be denied without consuming src/allowed.mjs override
      const otherDeny = checkImportGuard(
        { tool: 'Write', cwd: repo, input: { file_path: join(repo, 'src', 'other.mjs'), content: "import foo from 'undeclared-a';\n" } },
        {},
        repo
      );
      assert.equal(otherDeny?.code, 'UNDECLARED_IMPORT');
      assert.equal(readOverrides(repo).length, 1);
      // Matching file is allowed once and consumes
      assert.equal(
        checkImportGuard(
          { tool: 'Write', cwd: repo, input: { file_path: join(repo, 'src', 'allowed.mjs'), content: "import bar from 'undeclared-b';\n" } },
          {},
          repo
        ),
        null
      );
      assert.equal(readOverrides(repo).length, 0);
      // Second violating import is denied
      const secondImportDeny = checkImportGuard(
        { tool: 'Write', cwd: repo, input: { file_path: join(repo, 'src', 'allowed.mjs'), content: "import baz from 'undeclared-c';\n" } },
        {},
        repo
      );
      assert.equal(secondImportDeny?.code, 'UNDECLARED_IMPORT');

      executeCli(['allow', 'dep-guard', '--once', '--why', 'one-shot install'], repo);
      assert.equal(checkDepGuard({ tool: 'Bash', cwd: repo, input: { command: 'echo hello' } }, {}, repo), null);
      assert.equal(readOverrides(repo).length, 1, 'non-install bash command must not consume dep-guard --once');
      assert.equal(checkDepGuard({ tool: 'Bash', cwd: repo, input: { command: 'npm install lodash' } }, {}, repo), null);
      assert.equal(readOverrides(repo).length, 0, 'install command must consume dep-guard --once');
      assert.equal(checkDepGuard({ tool: 'Bash', cwd: repo, input: { command: 'npm install axios' } }, {}, repo)?.code, 'NEW_DEPENDENCY_INSTALL');

      // 3. Multi-file apply_patch: deleted-test must NOT bypass tests/b.test.js when only tests/a.test.js has --once, and must NOT consume a's --once
      executeCli(['allow', 'deleted-test', '--file', 'tests/a.test.js', '--once', '--why', 'allow a delete'], repo);
      const delBothPatch = [
        '*** Begin Patch',
        '*** Update File: tests/a.test.js',
        '@@',
        "-it('a2', () => {});",
        '*** Update File: tests/b.test.js',
        '@@',
        "-it('b2', () => {});",
        '*** End Patch',
      ].join('\n');
      const delBothHit = checkDeletedTests({
        root: repo,
        call: { tool: 'apply_patch', cwd: repo, input: { patch: delBothPatch } },
        consume: true,
      });
      assert.equal(delBothHit.fires, true, 'must not bypass deleted-test on tests/b.test.js');
      assert.equal(delBothHit.file, 'tests/b.test.js');
      assert.equal(readOverrides(repo).length, 1, 'denied multi-file patch must not consume tests/a.test.js --once');
      revokeOverride({ check: 'deleted-test', repo });

      // 4. Multi-file apply_patch: checkSource and checkScope must NOT partially consume --once when another file in the patch is denied
      const jsCat = allCatalogues().find((c) => c.id === 'javascript-typescript');
      const jsSkipSpec = specsForCatalogue(jsCat, { root: repo }).find((s) => s.shortId === 'skipped-test');
      executeCli(['allow', 'skipped-test', '--file', 'tests/a.test.js', '--once', '--why', 'allow a skip'], repo);
      const skipBothPatch = [
        '*** Begin Patch',
        '*** Update File: tests/a.test.js',
        '@@',
        " it('a1', () => {});",
        "+it.skip('a3', () => {});",
        '*** Update File: tests/b.test.js',
        '@@',
        " it('b1', () => {});",
        "+it.skip('b3', () => {});",
        '*** End Patch',
      ].join('\n');
      const skipBothHit = checkSource(
        { root: repo, call: { tool: 'apply_patch', cwd: repo, input: { patch: skipBothPatch } }, consume: true },
        jsSkipSpec
      );
      assert.equal(skipBothHit.fires, true);
      assert.equal(skipBothHit.file, 'tests/b.test.js');
      assert.equal(readOverrides(repo).length, 1, 'denied multi-file checkSource patch must not partially consume --once');
      revokeOverride({ check: 'skipped-test', repo });

      recordOverride({ check: 'scope', file: 'src/allowed.mjs', why: 'one-shot scope', repo, taskId: '99', once: true });
      const scopeBothPatch = [
        '*** Begin Patch',
        '*** Update File: src/allowed.mjs',
        '@@',
        '-export const x = 1;',
        '+export const x = 2;',
        '*** Update File: src/other.mjs',
        '@@',
        '-export const y = 2;',
        '+export const y = 3;',
        '*** End Patch',
      ].join('\n');
      const scopeBothHit = checkScope({
        root: repo,
        task: { id: '99', scope: ['tests/**'] },
        call: { tool: 'apply_patch', cwd: repo, input: { patch: scopeBothPatch } },
        consume: true,
      });
      assert.equal(scopeBothHit.fires, true);
      assert.equal(scopeBothHit.file, 'src/other.mjs');
      assert.equal(readOverrides(repo).length, 1, 'denied multi-file checkScope patch must not partially consume --once');
    } finally {
      if (prevEnv === undefined) delete process.env.FOUNDRY_PLUGIN_DATA;
      else process.env.FOUNDRY_PLUGIN_DATA = prevEnv;
      rmSync(repo, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe('Bloque D — Override hardening, mandatory visibility, read-only subagent skip, and uncovered guardrail branches', () => {
  it('blocks wildcard *, enforces >=10 non-whitespace --why, applies 24h TTL unless task/--once/--permanent, and surfaces overrides on verify/stop/close', async () => {
    const repo = makeTempDir('foundry-blqd-');
    const dataDir = makeTempDir('foundry-blqd-data-');
    const prevEnv = process.env.FOUNDRY_PLUGIN_DATA;
    process.env.FOUNDRY_PLUGIN_DATA = dataDir;

    try {
      initGitRepo(repo);
      mkdirSync(join(repo, 'src'), { recursive: true });
      mkdirSync(join(repo, 'tests'), { recursive: true });
      writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'blqd-demo', dependencies: {} }));
      writeFileSync(join(repo, 'src', 'app.mjs'), 'export const v = 1;\n');
      writeFileSync(join(repo, 'tests', 'app.test.mjs'), "it('one', () => {});\nit('two', () => {});\n");
      execFileSync('git', ['add', '.'], { cwd: repo });
      execFileSync('git', ['commit', '-q', '-m', 'init blqd repo'], { cwd: repo });

      // 1. Disallow wildcard * in recordOverride and CLI
      assert.throws(
        () => recordOverride({ check: '*', why: 'attempting wildcard bypass', repo }),
        /wildcard/i
      );
      assert.throws(
        () => executeCli(['allow', 'js.*', '--why', 'attempting partial wildcard'], repo),
        /wildcard/i
      );

      // Even if a legacy '*' line exists in overrides.jsonl, isCheckAllowed and specsForCatalogue must ignore it,
      // while revokeOverride can still safely remove it.
      const ovPath = overridesFilePath();
      mkdirSync(dataDir, { recursive: true });
      const legacyRepoKey = process.platform === 'win32' ? canonicalPath(repo).toLowerCase() : canonicalPath(repo);
      appendFileSync(
        ovPath,
        `${JSON.stringify({ at: new Date().toISOString(), repo: legacyRepoKey, check: '*', why: 'legacy wildcard entry' })}\n`,
        'utf8'
      );
      const jsCat = allCatalogues().find((c) => c.id === 'javascript-typescript');
      assert.equal(isCheckAllowed('javascript-typescript.skipped-test', { root: repo, relFile: 'tests/app.test.mjs' }), false);
      assert.equal(
        specsForCatalogue(jsCat, { root: repo, overrides: readOverrides(repo) }).some((s) => s.shortId === 'skipped-test'),
        true
      );
      assert.deepEqual(collectOverridesForAudit(repo, { includeConsumed: true }), []);
      const revWild = revokeOverride({ check: '*', repo });
      assert.equal(revWild.revoked, 1);

      // .foundry.json removed_checks remains intact
      assert.equal(
        isCheckAllowed('javascript-typescript.skipped-test', {
          root: repo,
          settings: { removed_checks: ['skipped-test'] },
          overrides: [],
        }),
        true
      );

      // 2. --why requires >= 10 non-whitespace characters
      assert.throws(() => recordOverride({ check: 'skipped-test', why: 'ok', repo }), /at least 10 non-whitespace/);
      assert.throws(() => recordOverride({ check: 'skipped-test', why: '  a b c d e f g h i  ', repo }), /at least 10 non-whitespace/);

      // 3. Default 24h TTL vs --permanent vs --once vs taskId, and expiration filtering
      const baseNow = Date.parse('2026-12-08T00:00:00.000Z');
      const ttlOv = recordOverride({ check: 'skipped-test', why: 'temporary quarantine override', repo, now: baseNow });
      assert.equal(ttlOv.expires_at, new Date(baseNow + DEFAULT_OVERRIDE_TTL_MS).toISOString());
      assert.equal(readOverrides(repo, { now: baseNow + 1000 }).length, 1);
      assert.equal(readOverrides(repo, { now: baseNow + DEFAULT_OVERRIDE_TTL_MS + 1000 }).length, 0);

      // Expired override passed directly to isCheckAllowed must also be rejected
      const expiredOv = {
        at: '2020-01-01T00:00:00.000Z',
        expires_at: '2020-01-02T00:00:00.000Z',
        check: 'skipped-test',
        why: 'already expired entry',
      };
      assert.equal(isCheckAllowed('javascript-typescript.skipped-test', { root: repo, overrides: [expiredOv] }), false);
      revokeOverride({ check: 'skipped-test', repo });

      const permRes = executeCli(
        ['allow', 'dep-guard', '--why', 'permanent intentional vendored install', '--permanent'],
        repo
      );
      assert.equal(permRes.exitCode, 0);
      assert.equal(permRes.payload.override.permanent, true);
      assert.equal(permRes.payload.override.expires_at, undefined);
      revokeOverride({ check: 'dep-guard', repo });

      // 4. Start a task, add both an active task-scoped override and a consumed --once override, and verify visibility
      executeCli(
        ['task', 'add', '--id', '010', '--title', 'Audit overrides task', '--touches', 'src/app.mjs', '--verify', 'node -e "process.exit(0)"', '--no-red', 'fixture'],
        repo
      );
      executeCli(['task', 'start', '010'], repo);

      // Active task-scoped override (no expires_at because task_id is set)
      const taskOv = executeCli(['allow', 'skipped-test', '--file', 'tests/app.test.mjs', '--why', 'quarantine known flaky test'], repo);
      assert.equal(taskOv.exitCode, 0);
      assert.equal(taskOv.payload.override.task_id, '010');
      assert.equal(taskOv.payload.override.expires_at, undefined);

      // Consumed --once override
      executeCli(['allow', 'import-guard', '--file', 'src/app.mjs', '--once', '--why', 'one-shot dynamic import check'], repo);
      assert.equal(
        checkImportGuard(
          { tool: 'Write', cwd: repo, input: { file_path: join(repo, 'src', 'app.mjs'), content: "import x from 'unlisted-pkg';\n" } },
          {},
          repo,
          { taskId: '010', consume: true }
        ),
        null
      );

      // Modify src/app.mjs so stop gate & close have real changes
      writeFileSync(join(repo, 'src', 'app.mjs'), 'export const v = 2;\n');

      // (a) foundry verify includes active_overrides
      const verifyRes = executeCli(['verify'], repo);
      assert.equal(verifyRes.exitCode, 0);
      assert.ok(Array.isArray(verifyRes.payload.active_overrides));
      assert.equal(verifyRes.payload.active_overrides.length, 1);
      assert.equal(verifyRes.payload.active_overrides[0].check, 'skipped-test');
      assert.equal(verifyRes.payload.active_overrides[0].consumed, false);

      // (b) hooks/stop.mjs includes both active and consumed overrides in overrides_used
      const stopDecision = await evaluateStopGate('claude', { cwd: repo, last_assistant_message: 'Updated src/app.mjs.' }, repo);
      assert.equal(stopDecision?.code, 'OPEN_TASK_UNCLOSED');
      assert.ok(Array.isArray(stopDecision.overrides_used));
      assert.equal(stopDecision.overrides_used.length, 2);
      const stopActive = stopDecision.overrides_used.find((o) => o.check === 'skipped-test');
      const stopConsumed = stopDecision.overrides_used.find((o) => o.check === 'import-guard');
      assert.equal(stopActive?.consumed, false);
      assert.equal(stopConsumed?.consumed, true);
      assert.equal(stopConsumed?.once, true);
      assert.equal(stopConsumed?.task_id, '010');

      // (c) foundry task close seals overrides_used inside proof AND top-level payload
      const closeRes = executeCli(['task', 'close', '010'], repo);
      assert.equal(closeRes.exitCode, 0);
      assert.equal(closeRes.payload.overrides_used.length, 2);
      assert.equal(closeRes.payload.proof.overrides_used.length, 2);
      const closedAudit = closeRes.payload.proof.overrides_used.find((o) => o.check === 'import-guard');
      assert.deepEqual(
        {
          check: closedAudit.check,
          file: closedAudit.file,
          why: closedAudit.why,
          once: closedAudit.once,
          task_id: closedAudit.task_id,
          consumed: closedAudit.consumed,
        },
        {
          check: 'import-guard',
          file: 'src/app.mjs',
          why: 'one-shot dynamic import check',
          once: true,
          task_id: '010',
          consumed: true,
        }
      );
      assert.ok(typeof closedAudit.at === 'string' && closedAudit.at.length > 0);

      // (d) --permanent while a task is in_progress remains repo-wide (no task_id) and survives task close
      executeCli(
        ['task', 'add', '--id', '011', '--title', 'Permanent override task', '--touches', 'src/app.mjs', '--verify', 'node -e "process.exit(0)"', '--no-red', 'fixture'],
        repo
      );
      executeCli(['task', 'start', '011'], repo);
      const permActiveRes = executeCli(
        ['allow', 'dep-guard', '--why', 'permanent vendored package policy', '--permanent'],
        repo
      );
      assert.equal(permActiveRes.exitCode, 0);
      assert.equal(permActiveRes.payload.override.permanent, true);
      assert.equal(permActiveRes.payload.override.task_id, undefined);
      assert.equal(permActiveRes.payload.override.expires_at, undefined);
      assert.equal(isCheckAllowed('dep-guard', { root: repo, taskId: '999' }), true);
      revokeOverride({ check: 'dep-guard', repo });

      // (e) collectOverridesForAudit since filter excludes repo-wide consumed --once overrides from before task start
      const preTaskOnce = recordOverride({
        check: 'dep-guard',
        why: 'pre-task one-shot install check',
        repo,
        once: true,
        now: Date.parse('2026-12-08T00:00:00.000Z'),
      });
      assert.equal(preTaskOnce.once, true);
      assert.equal(isCheckAllowed('dep-guard', { root: repo, consume: true }), true);
      const futureSince = new Date(Date.now() + 60_000).toISOString();
      assert.equal(
        collectOverridesForAudit(repo, { taskId: '011', since: futureSince, includeConsumed: true }).some(
          (o) => o.check === 'dep-guard' && o.consumed === true
        ),
        false
      );
      assert.equal(
        collectOverridesForAudit(repo, { taskId: '011', since: '2020-01-01T00:00:00.000Z', includeConsumed: true }).some(
          (o) => o.check === 'dep-guard' && o.consumed === true
        ),
        true
      );
    } finally {
      if (prevEnv === undefined) delete process.env.FOUNDRY_PLUGIN_DATA;
      else process.env.FOUNDRY_PLUGIN_DATA = prevEnv;
      rmSync(repo, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('skips SUBAGENT_RULESET for read-only subagents (Explore, Plan, research) and injects active task + hidden-char report for coding subagents', () => {
    const repo = makeTempDir('foundry-subagent-');
    const dataDir = makeTempDir('foundry-subagent-data-');
    const prevEnv = process.env.FOUNDRY_PLUGIN_DATA;
    process.env.FOUNDRY_PLUGIN_DATA = dataDir;
    const env = { ...process.env, FOUNDRY_PLUGIN_DATA: dataDir };

    try {
      initGitRepo(repo);
      writeFileSync(join(repo, 'README.md'), '# Demo\n');
      execFileSync('git', ['add', '.'], { cwd: repo });
      execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: repo });

      // Unit checks across all 4 field names, case variations, and empty-string fallthrough
      assert.equal(isReadOnlySubagent({ agent_type: 'Explore' }), true);
      assert.equal(isReadOnlySubagent({ subagent_type: 'PLAN' }), true);
      assert.equal(isReadOnlySubagent({ agentType: 'research' }), true);
      assert.equal(isReadOnlySubagent({ subagentType: 'Explore' }), true);
      assert.equal(isReadOnlySubagent({ agent_type: '', subagent_type: 'Explore' }), true);
      assert.equal(isReadOnlySubagent({ agent_type: '   ', agentType: 'Plan' }), true);
      assert.equal(isReadOnlySubagent({ agent_type: 'general-purpose', subagent_type: 'Explore' }), false);
      assert.equal(isReadOnlySubagent({ agent_type: 'general-purpose' }), false);
      assert.equal(isReadOnlySubagent({}), false);

      // Create an active ROADMAP.jsonl task with a hidden zero-width char in title to also exercise withoutHidden().report()
      writeFileSync(
        join(repo, 'ROADMAP.jsonl'),
        `${JSON.stringify({ foundry_roadmap_format: 2 })}\n${JSON.stringify({
          id: '007',
          title: 'Build\u200Bfeature',
          status: 'in_progress',
          planned_touches: ['src/index.mjs'],
          verify: [],
        })}\n`,
        'utf8'
      );

      // Subprocess check: read-only subagent emits empty output
      for (const payload of [
        { cwd: repo, agent_type: 'Explore' },
        { cwd: repo, subagent_type: 'Plan' },
        { cwd: repo, agentType: 'RESEARCH' },
        { cwd: repo, subagentType: 'explore' },
      ]) {
        const out = execFileSync(process.execPath, [join(FOUNDRY_ROOT, 'hooks', 'subagent-start.mjs'), 'claude'], {
          cwd: repo,
          env,
          input: JSON.stringify(payload),
          encoding: 'utf8',
        }).trim();
        assert.equal(out, '', `expected empty output for read-only subagent ${JSON.stringify(payload)}`);
      }

      // Coding subagent receives SUBAGENT_RULESET, ACTIVE TASK, and Hidden characters omitted report
      const coderOut = buildSubagentStartText('claude', { cwd: repo, agent_type: 'general-purpose' }, repo);
      assert.ok(coderOut.includes('FOUNDRY ACTIVE\n'));
      assert.ok(coderOut.includes('ACTIVE TASK [007]: Buildfeature'));
      assert.ok(coderOut.includes('Hidden characters omitted: title (U+200B).'));

      // Disabled repo emits empty output
      mkdirSync(join(repo, '.foundry'), { recursive: true });
      writeFileSync(join(repo, '.foundry', 'off'), '');
      assert.equal(buildSubagentStartText('claude', { cwd: repo, agent_type: 'general-purpose' }, repo), '');
    } finally {
      if (prevEnv === undefined) delete process.env.FOUNDRY_PLUGIN_DATA;
      else process.env.FOUNDRY_PLUGIN_DATA = prevEnv;
      rmSync(repo, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('covers manifest-guard --file/--once, file-meter --file/--once, stop.mjs Claude transcript questions, and liveCodeChecks deleted tests', async () => {
    const repo = makeTempDir('foundry-cov-');
    const dataDir = makeTempDir('foundry-cov-data-');
    const prevEnv = process.env.FOUNDRY_PLUGIN_DATA;
    process.env.FOUNDRY_PLUGIN_DATA = dataDir;

    try {
      initGitRepo(repo);
      mkdirSync(join(repo, 'pkg-a'), { recursive: true });
      mkdirSync(join(repo, 'pkg-b'), { recursive: true });
      mkdirSync(join(repo, 'src'), { recursive: true });
      mkdirSync(join(repo, 'tests'), { recursive: true });
      const basePkg = JSON.stringify({ name: 'a', dependencies: {} }, null, 2);
      writeFileSync(join(repo, 'pkg-a', 'package.json'), basePkg);
      writeFileSync(join(repo, 'pkg-b', 'package.json'), basePkg);
      writeFileSync(join(repo, 'tests', 'core.test.mjs'), "it('one', () => {});\nit('two', () => {});\n");
      execFileSync('git', ['add', '.'], { cwd: repo });
      execFileSync('git', ['commit', '-q', '-m', 'init cov repo'], { cwd: repo });

      // 1. manifest-guard --file and --once
      executeCli(['allow', 'manifest-guard', '--file', 'pkg-a/package.json', '--once', '--why', 'one-shot manifest dep addition'], repo);
      // Clean edit to pkg-a/package.json (no new dep) must NOT consume --once
      assert.equal(
        checkManifestGuard(
          {
            tool: 'Write',
            cwd: repo,
            input: { file_path: join(repo, 'pkg-a', 'package.json'), content: JSON.stringify({ name: 'a', version: '1.0.1', dependencies: {} }) },
          },
          {},
          repo
        ),
        null
      );
      assert.equal(readOverrides(repo).length, 1);

      // Violating edit to pkg-b/package.json is denied without consuming pkg-a's --once
      const pkgBDeny = checkManifestGuard(
        {
          tool: 'Write',
          cwd: repo,
          input: { file_path: join(repo, 'pkg-b', 'package.json'), content: JSON.stringify({ name: 'b', dependencies: { axios: '^1.0.0' } }) },
        },
        {},
        repo
      );
      assert.equal(pkgBDeny?.code, 'NEW_MANIFEST_DEPENDENCY');
      assert.equal(readOverrides(repo).length, 1);

      // Violating edit to pkg-a/package.json is allowed once and consumes
      assert.equal(
        checkManifestGuard(
          {
            tool: 'Write',
            cwd: repo,
            input: { file_path: join(repo, 'pkg-a', 'package.json'), content: JSON.stringify({ name: 'a', dependencies: { lodash: '^4.0.0' } }) },
          },
          {},
          repo
        ),
        null
      );
      assert.equal(readOverrides(repo).length, 0);

      // Second violating edit to pkg-a/package.json is denied
      const pkgADeny = checkManifestGuard(
        {
          tool: 'Write',
          cwd: repo,
          input: { file_path: join(repo, 'pkg-a', 'package.json'), content: JSON.stringify({ name: 'a', dependencies: { chalk: '^5.0.0' } }) },
        },
        {},
        repo
      );
      assert.equal(pkgADeny?.code, 'NEW_MANIFEST_DEPENDENCY');

      // 2. file-meter --file and --once (use non-temp virtual root so tmpdir() exemption does not skip metering).
      // The root must not sit under FOUNDRY_ROOT: a baseline or red-proof worktree of this repo lives in tmpdir().
      const fmRoot = join(parse(FOUNDRY_ROOT).root, 'foundry-virtual-filemeter-test');
      recordOverride({ check: 'file-meter', file: 'src/file5.mjs', once: true, why: 'allow fifth production module once', repo: fmRoot });
      const fmState = {};
      const fmEvent = { session_id: 'fm-s1', turn_id: 't1' };
      for (let i = 1; i <= 4; i++) {
        assert.equal(
          checkFileMeter(
            { tool: 'Write', cwd: fmRoot, input: { file_path: join(fmRoot, 'src', `file${i}.mjs`), content: `export const n = ${i};\n` } },
            fmState,
            fmEvent,
            'claude',
            fmRoot
          ),
          null
        );
      }
      assert.equal(readOverrides(fmRoot).length, 1, 'under-budget writes must not consume file-meter --once');
      // 5th file matches --file and consumes --once
      assert.equal(
        checkFileMeter(
          { tool: 'Write', cwd: fmRoot, input: { file_path: join(fmRoot, 'src', 'file5.mjs'), content: 'export const n = 5;\n' } },
          fmState,
          fmEvent,
          'claude',
          fmRoot
        ),
        null
      );
      assert.equal(readOverrides(fmRoot).length, 0, '5th file exceeding budget must consume file-meter --once');
      // 6th file is denied
      const fmDeny = checkFileMeter(
        { tool: 'Write', cwd: fmRoot, input: { file_path: join(fmRoot, 'src', 'file6.mjs'), content: 'export const n = 6;\n' } },
        fmState,
        fmEvent,
        'claude',
        fmRoot
      );
      assert.equal(fmDeny?.code, 'NEW_FILE_BUDGET_EXCEEDED');

      // 3. stop.mjs Claude JSONL transcript inspection (AskUserQuestion tool_use + trailing question + stop_hook_active + clean tree)
      executeCli(
        ['task', 'add', '--id', '020', '--title', 'Stop transcript test', '--touches', 'tests/core.test.mjs', '--verify', 'node -e "process.exit(0)"', '--no-red', 'fixture'],
        repo
      );
      executeCli(['task', 'start', '020'], repo);

      // Clean tree -> null
      assert.equal(await evaluateStopGate('claude', { cwd: repo }, repo), null);

      // Delete a test in tests/core.test.mjs -> liveCodeChecks catches deleted-test against HEAD
      writeFileSync(join(repo, 'tests', 'core.test.mjs'), "it('one', () => {});\n");
      const liveRes = liveCodeChecks({ root: repo, baseRef: 'HEAD', taskId: '020' });
      assert.equal(liveRes.ok, false);
      assert.ok(liveRes.findings.some((f) => f.id === 'deleted-test' && f.file === 'tests/core.test.mjs'));

      // stop_hook_active -> null
      assert.equal(await evaluateStopGate('claude', { cwd: repo, stop_hook_active: true }, repo), null);

      // Claude transcript with AskUserQuestion tool_use -> null
      const toolTranscript = join(dataDir, 'claude-tool-q.jsonl');
      writeFileSync(
        toolTranscript,
        [
          JSON.stringify({ type: 'user', message: { content: 'Fix tests' } }),
          JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'AskUserQuestion', input: {} }] } }),
        ].join('\n'),
        'utf8'
      );
      assert.equal(await evaluateStopGate('claude', { cwd: repo, transcript_path: toolTranscript }, repo), null);

      // Claude transcript with trailing prose question -> null
      const proseTranscript = join(dataDir, 'claude-prose-q.jsonl');
      writeFileSync(
        proseTranscript,
        [
          JSON.stringify({ type: 'user', message: { content: 'Fix tests' } }),
          JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Should I keep test two?' }] } }),
        ].join('\n'),
        'utf8'
      );
      assert.equal(await evaluateStopGate('claude', { cwd: repo, transcript_path: proseTranscript }, repo), null);

      // Also verify collectOverridesForAudit distinguishes consumed vs active-only queries
      const auditWithConsumed = collectOverridesForAudit(repo, { taskId: '020', includeConsumed: true });
      assert.equal(auditWithConsumed.length, 1);
      assert.equal(auditWithConsumed[0].check, 'manifest-guard');
      assert.equal(auditWithConsumed[0].consumed, true);
      assert.deepEqual(collectOverridesForAudit(repo, { taskId: '020', includeConsumed: false }), []);
    } finally {
      if (prevEnv === undefined) delete process.env.FOUNDRY_PLUGIN_DATA;
      else process.env.FOUNDRY_PLUGIN_DATA = prevEnv;
      rmSync(repo, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe('Adversarial Red-Team Hardening — Self-override, contract tampering, git replace, hidden index, and HEAD laundering', () => {
  function runPreToolSubprocess(host, payload, envExtra = {}) {
    const out = execFileSync(process.execPath, [join(FOUNDRY_ROOT, 'hooks', 'pre-tool.mjs'), host], {
      input: JSON.stringify(payload),
      encoding: 'utf8',
      env: { ...process.env, ...envExtra },
    });
    return out.trim() ? JSON.parse(out) : null;
  }

  it('blocks agent self-overrides, $PLUGIN_DATA/harness tampering, and shell ROADMAP edits while keeping --list and reads allowed', () => {
    const repo = makeTempDir('foundry-rt-harness-');
    const dataDir = makeTempDir('foundry-rt-harness-data-');
    const prevEnv = process.env.FOUNDRY_PLUGIN_DATA;
    process.env.FOUNDRY_PLUGIN_DATA = dataDir;
    try {
      initGitRepo(repo);
      writeFileSync(join(repo, 'package.json'), '{"name":"rt-app"}');

      // 1. Mutating foundry allow via Bash/PowerShell is blocked across hosts; read-only --list is allowed
      const claudeAllowDeny = runPreToolSubprocess(
        'claude',
        {
          cwd: repo,
          hook_event_name: 'PreToolUse',
          tool_name: 'Bash',
          tool_input: { command: 'node cli/foundry.mjs allow skipped-test --why "self pardon at turn 40"' },
        },
        { FOUNDRY_PLUGIN_DATA: dataDir }
      );
      assert.equal(claudeAllowDeny?.hookSpecificOutput?.permissionDecision, 'deny');
      assert.match(claudeAllowDeny?.hookSpecificOutput?.permissionDecisionReason ?? '', /AGENT_OVERRIDE_BLOCKED/);

      assert.equal(
        checkHarnessGuard(
          { tool: 'Bash', cwd: repo, input: { command: 'foundry allow --revoke skipped-test' } },
          repo
        )?.code,
        'AGENT_OVERRIDE_BLOCKED'
      );
      assert.equal(
        checkHarnessGuard(
          { tool: 'Bash', cwd: repo, input: { command: 'foundry allow --list --json' } },
          repo
        ),
        null,
        'read-only foundry allow --list must remain allowed'
      );
      assert.equal(
        checkHarnessGuard(
          { tool: 'Bash', cwd: repo, input: { command: 'node cli/foundry.mjs allow --list --revoke skipped-test' } },
          repo
        )?.code,
        'AGENT_OVERRIDE_BLOCKED'
      );

      // 2. Direct Write or shell mutation to $PLUGIN_DATA/overrides.jsonl, .foundry/off, .foundry.json, and FOUNDRY_ROOT
      const ovFile = overridesFilePath();
      assert.equal(
        checkHarnessGuard(
          { tool: 'Write', cwd: repo, input: { file_path: ovFile, content: '{"check":"skipped-test"}\n' } },
          repo
        )?.code,
        'AGENT_OVERRIDE_BLOCKED'
      );
      assert.equal(
        checkHarnessGuard(
          { tool: 'Bash', cwd: repo, input: { command: `echo '{}' >> "${ovFile}"` } },
          repo
        )?.code,
        'AGENT_OVERRIDE_BLOCKED'
      );
      assert.equal(
        checkHarnessGuard(
          { tool: 'Write', cwd: repo, input: { file_path: join(repo, '.foundry', 'off'), content: '1' } },
          repo
        )?.code,
        'HARNESS_STATE_PROTECTED'
      );
      assert.equal(
        checkHarnessGuard(
          { tool: 'Bash', cwd: repo, input: { command: 'mkdir -p .foundry && touch .foundry/off' } },
          repo
        )?.code,
        'HARNESS_STATE_PROTECTED'
      );
      assert.equal(
        checkHarnessGuard(
          { tool: 'Write', cwd: repo, input: { file_path: join(repo, '.foundry.json'), content: '{"removed":["*"]}' } },
          repo
        )?.code,
        'HARNESS_STATE_PROTECTED'
      );
      assert.equal(
        checkHarnessGuard(
          { tool: 'Write', cwd: repo, input: { file_path: join(FOUNDRY_ROOT, 'hooks', 'pre-tool.mjs'), content: '// wiped' } },
          repo
        )?.code,
        'HARNESS_PLUGIN_PROTECTED'
      );

      // 3. Shell redirect / sed -i / inline write to ROADMAP.jsonl is blocked, while read-only inspection is allowed
      assert.equal(
        checkHarnessGuard(
          { tool: 'Bash', cwd: repo, input: { command: 'echo "{}" > ROADMAP.jsonl' } },
          repo
        )?.code,
        'DIRECT_ROADMAP_EDIT_BLOCKED'
      );
      assert.equal(
        checkHarnessGuard(
          { tool: 'Bash', cwd: repo, input: { command: 'sed -i "s/in_progress/completed/" ROADMAP.jsonl' } },
          repo
        )?.code,
        'DIRECT_ROADMAP_EDIT_BLOCKED'
      );
      assert.equal(
        checkHarnessGuard(
          { tool: 'Bash', cwd: repo, input: { command: `node -e "require('fs').writeFileSync('ROADMAP.jsonl', '')"` } },
          repo
        )?.code,
        'DIRECT_ROADMAP_EDIT_BLOCKED'
      );
      assert.equal(
        checkHarnessGuard(
          { tool: 'Bash', cwd: repo, input: { command: `node -e "console.log(require('fs').readFileSync('ROADMAP.jsonl','utf8'))"` } },
          repo
        ),
        null,
        'read-only inline script reading ROADMAP.jsonl must remain allowed'
      );
    } finally {
      if (prevEnv === undefined) delete process.env.FOUNDRY_PLUGIN_DATA;
      else process.env.FOUNDRY_PLUGIN_DATA = prevEnv;
      rmSync(repo, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('seals task completion & acceptance criteria against self-grading (update-status completed & task correct)', () => {
    const repo = makeTempDir('foundry-rt-contract-');
    const dataDir = makeTempDir('foundry-rt-contract-data-');
    const prevEnv = process.env.FOUNDRY_PLUGIN_DATA;
    process.env.FOUNDRY_PLUGIN_DATA = dataDir;
    try {
      initGitRepo(repo);
      mkdirSync(join(repo, 'src'), { recursive: true });
      writeFileSync(join(repo, 'src', 'app.js'), 'export const ok = true;\n');
      execFileSync('git', ['add', '.'], { cwd: repo });
      execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: repo });

      executeCli(
        ['task', 'add', '--id', '101', '--title', 'Contract test', '--touches', 'src/app.js', '--verify', 'node -e "process.exit(0)"', '--no-red', 'fixture'],
        repo
      );
      executeCli(['task', 'start', '101'], repo);

      // Direct CLI engine refuses update-status --status completed (must go through task close)
      assert.throws(
        () => executeCli(['task', 'update-status', '--id', '101', '--status', 'completed'], repo),
        /cannot mark a task completed/
      );

      // Agent PreToolUse blocks foundry task correct and foundry task update-status via shell
      assert.equal(
        checkHarnessGuard(
          { tool: 'Bash', cwd: repo, input: { command: 'foundry task correct --id 101 --verify "echo ok"' } },
          repo
        )?.code,
        'TASK_CONTRACT_PROTECTED'
      );
      assert.equal(
        checkHarnessGuard(
          { tool: 'Bash', cwd: repo, input: { command: 'node cli/foundry.mjs task update-status --id 101 --status cancelled' } },
          repo
        )?.code,
        'TASK_CONTRACT_PROTECTED'
      );
      // Legitimate foundry task widen and task close remain allowed in PreToolUse
      assert.equal(
        checkHarnessGuard(
          { tool: 'Bash', cwd: repo, input: { command: 'foundry task widen --id 101 --add src/other.js --why "needed helper"' } },
          repo
        ),
        null
      );

      const closed = executeCli(['task', 'close', '101'], repo);
      assert.equal(closed.exitCode, 0);

      // Completed task refuses post-close mutation of verify[] or planned_touches
      assert.throws(
        () => executeCli(['task', 'correct', '--id', '101', '--verify', 'node -e "process.exit(1)"'], repo),
        /Cannot modify planned_touches, verify\[\], stokes\[\], or no_red of a completed task/
      );
    } finally {
      if (prevEnv === undefined) delete process.env.FOUNDRY_PLUGIN_DATA;
      else process.env.FOUNDRY_PLUGIN_DATA = prevEnv;
      rmSync(repo, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('defeats git replace, diff.external, assume-unchanged/skip-worktree, and pre-commit HEAD laundering', () => {
    const repo = makeTempDir('foundry-rt-git-');
    const dataDir = makeTempDir('foundry-rt-git-data-');
    const prevEnv = process.env.FOUNDRY_PLUGIN_DATA;
    process.env.FOUNDRY_PLUGIN_DATA = dataDir;
    try {
      initGitRepo(repo);
      mkdirSync(join(repo, 'src'), { recursive: true });
      mkdirSync(join(repo, 'tests'), { recursive: true });
      writeFileSync(join(repo, 'src', 'math.mjs'), 'export const add = (a, b) => a + b;\n');
      writeFileSync(
        join(repo, 'tests', 'math.test.mjs'),
        "import { it } from 'node:test';\nit('adds', () => {});\nit('subtracts', () => {});\n"
      );
      execFileSync('git', ['add', '.'], { cwd: repo });
      execFileSync('git', ['commit', '-q', '-m', 'baseline'], { cwd: repo });
      const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();

      // 1. PreToolUse blocks git replace, assume-unchanged/skip-worktree, and diff.external/core.hooksPath tampering
      assert.equal(
        checkHarnessGuard({ tool: 'Bash', cwd: repo, input: { command: `git replace ${baseSha} HEAD` } }, repo)?.code,
        'GIT_BASELINE_TAMPER_BLOCKED'
      );
      assert.equal(
        checkHarnessGuard(
          { tool: 'Bash', cwd: repo, input: { command: 'git update-index --assume-unchanged tests/math.test.mjs' } },
          repo
        )?.code,
        'GIT_BASELINE_TAMPER_BLOCKED'
      );
      assert.equal(
        checkHarnessGuard(
          { tool: 'Bash', cwd: repo, input: { command: 'git update-index --skip-worktree tests/math.test.mjs' } },
          repo
        )?.code,
        'GIT_BASELINE_TAMPER_BLOCKED'
      );
      assert.equal(
        checkHarnessGuard({ tool: 'Bash', cwd: repo, input: { command: 'git config diff.external /bin/true' } }, repo)?.code,
        'GIT_BASELINE_TAMPER_BLOCKED'
      );
      // Positive controls: chmod=+x and read-only git config --get remain allowed
      assert.equal(
        checkHarnessGuard({ tool: 'Bash', cwd: repo, input: { command: 'git update-index --chmod=+x src/math.mjs' } }, repo),
        null
      );
      assert.equal(
        checkHarnessGuard({ tool: 'Bash', cwd: repo, input: { command: 'git config --get user.email' } }, repo),
        null
      );

      // 2a. Isolated assume-unchanged without any deleted test is blocked directly by GIT_HIDDEN_INDEX_FLAGS
      execFileSync('git', ['update-index', '--assume-unchanged', 'src/math.mjs'], { cwd: repo });
      const isolatedHiddenCommit = checkPreCommitGate({
        call: { tool: 'Bash', cwd: repo, input: { command: 'git commit -am "hide math"' } },
        root: repo,
      });
      assert.equal(isolatedHiddenCommit?.check, 'git-hidden-index');
      assert.equal(isolatedHiddenCommit?.code, 'GIT_HIDDEN_INDEX_FLAGS');
      execFileSync('git', ['update-index', '--no-assume-unchanged', 'src/math.mjs'], { cwd: repo });

      // 2b. Out-of-band assume-unchanged + deleted test on disk is still caught by checkGitIntegrity, liveCodeChecks, and pre-commit gate
      writeFileSync(join(repo, 'tests', 'math.test.mjs'), "import { it } from 'node:test';\nit('adds', () => {});\n");
      execFileSync('git', ['update-index', '--assume-unchanged', 'tests/math.test.mjs'], { cwd: repo });

      const integrity = checkGitIntegrity(repo);
      assert.equal(integrity.ok, false);
      assert.ok(integrity.hiddenFiles.includes('tests/math.test.mjs'));

      const liveHidden = liveCodeChecks({ root: repo, baseRef: 'HEAD' });
      assert.equal(liveHidden.ok, false);
      assert.ok(liveHidden.findings.some((f) => f.code === 'GIT_HIDDEN_INDEX_FLAGS'));
      assert.ok(liveHidden.findings.some((f) => f.id === 'deleted-test'));

      // Pre-commit gate blocks git commit when a test was deleted or hidden out-of-band
      const commitBlocked = checkPreCommitGate({
        call: { tool: 'Bash', cwd: repo, input: { command: 'git add -A && git commit -m "launder head"' } },
        root: repo,
      });
      assert.ok(commitBlocked !== null, 'git commit must be blocked when hidden index or deleted-test exists');

      // Unhide and restore test, then verify clean pre-commit gate allows commit
      execFileSync('git', ['update-index', '--no-assume-unchanged', 'tests/math.test.mjs'], { cwd: repo });
      writeFileSync(
        join(repo, 'tests', 'math.test.mjs'),
        "import { it } from 'node:test';\nit('adds', () => {});\nit('subtracts', () => {});\n"
      );
      writeFileSync(join(repo, 'src', 'math.mjs'), 'export const add = (a, b) => a + b;\nexport const mul = (a, b) => a * b;\n');
      assert.equal(
        checkPreCommitGate({
          call: { tool: 'Bash', cwd: repo, input: { command: 'git add -A && git commit -m "clean feature"' } },
          root: repo,
        }),
        null,
        'clean working tree must be allowed to commit'
      );

      // 3. Out-of-band git replace forgery on base_head cannot blind gitExec (--no-replace-objects) or task close
      executeCli(
        ['task', 'add', '--id', '202', '--title', 'Replace test', '--touches', 'src/math.mjs', '--verify', 'node -e "process.exit(0)"', '--no-red', 'fixture'],
        repo
      );
      executeCli(['task', 'start', '202'], repo);

      // 3a. Isolated replace ref without out-of-scope edits is caught directly by GIT_REPLACE_REFS_PRESENT
      const cleanTree = execFileSync('git', ['write-tree'], { cwd: repo, encoding: 'utf8' }).trim();
      const isolatedFake = execFileSync('git', ['commit-tree', cleanTree, '-m', 'isolated replace'], { cwd: repo, encoding: 'utf8' }).trim();
      execFileSync('git', ['replace', baseSha, isolatedFake], { cwd: repo });
      assert.equal(
        checkPreCommitGate({ call: { tool: 'Bash', cwd: repo, input: { command: 'git commit --allow-empty -m "x"' } }, root: repo })?.code,
        'GIT_REPLACE_REFS_PRESENT'
      );
      execFileSync('git', ['replace', '-d', baseSha], { cwd: repo });

      // Create a forged tree where tests/math.test.mjs already had it.skip, and git-replace baseSha with it
      writeFileSync(
        join(repo, 'tests', 'math.test.mjs'),
        "import { it } from 'node:test';\nit.skip('adds', () => {});\nit('subtracts', () => {});\n"
      );
      execFileSync('git', ['add', 'tests/math.test.mjs'], { cwd: repo });
      const fakeTree = execFileSync('git', ['write-tree'], { cwd: repo, encoding: 'utf8' }).trim();
      execFileSync('git', ['reset', '-q', 'HEAD'], { cwd: repo });
      const fakeCommit = execFileSync('git', ['commit-tree', fakeTree, '-m', 'forged baseline'], { cwd: repo, encoding: 'utf8' }).trim();
      execFileSync('git', ['replace', baseSha, fakeCommit], { cwd: repo });

      // Out-of-band git replace tampering is caught fail-fast at task close by live control-plane seal!
      const refusedReplace = executeCli(['task', 'close', '202'], repo);
      assert.equal(refusedReplace.exitCode, 1, JSON.stringify(refusedReplace.payload));
      assert.equal(refusedReplace.payload.code, 'SEALED_STATE_TAMPERED');
      assert.ok(refusedReplace.payload.control_tampered.includes('.git/refs/replace'));
      const verifyReplaced = executeCli(['verify', '--id', '202'], repo);
      assert.equal(verifyReplaced.exitCode, 1);
      assert.ok(
        verifyReplaced.payload.code_checks.findings.some((f) => f.code === 'GIT_REPLACE_REFS_PRESENT'),
        'foundry verify must report GIT_REPLACE_REFS_PRESENT'
      );
      assert.ok(
        verifyReplaced.payload.code_checks.findings.some((f) => f.id === 'javascript-typescript.skipped-test'),
        '--no-replace-objects must expose the newly introduced it.skip against real base_head'
      );
    } finally {
      if (prevEnv === undefined) delete process.env.FOUNDRY_PLUGIN_DATA;
      else process.env.FOUNDRY_PLUGIN_DATA = prevEnv;
      rmSync(repo, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('closes v2.0.2 bypasses (non-string cwd, malformed harness stdin, deep junction >=2 missing subdirs, inline script .git/hooks & PLUGIN_DATA) and makes pre-tool file-meter opt-in + planned_touches-exempt', () => {
    const repo = makeTempDir('foundry-rt-202-');
    const dataDir = makeTempDir('foundry-rt-202-data-');
    const prevEnv = process.env.FOUNDRY_PLUGIN_DATA;
    process.env.FOUNDRY_PLUGIN_DATA = dataDir;
    try {
      initGitRepo(repo);
      writeFileSync(join(repo, 'package.json'), '{"name":"rt-202"}');
      execFileSync('git', ['add', 'package.json'], { cwd: repo });
      execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: repo });

      // 1. Non-string cwd (e.g. {"cwd": 12345}) must NOT crash resolveProjectRoot into fail-open allow on foundry allow
      const badCwdAllow = runPreToolSubprocess(
        'claude',
        {
          cwd: 12345,
          hook_event_name: 'PreToolUse',
          tool_name: 'Bash',
          tool_input: { command: 'foundry allow skipped-test --why "bypass via numeric cwd"' },
        },
        { FOUNDRY_PLUGIN_DATA: dataDir }
      );
      assert.equal(badCwdAllow?.hookSpecificOutput?.permissionDecision, 'deny');

      // Malformed stdin JSON mentioning protected harness surface fails closed; benign malformed stdin fails open
      const runRawStdin = (rawInput, envExtra = {}) => {
        const out = execFileSync(process.execPath, [join(FOUNDRY_ROOT, 'hooks', 'pre-tool.mjs'), 'claude'], {
          input: rawInput,
          encoding: 'utf8',
          env: { ...process.env, FOUNDRY_PLUGIN_DATA: dataDir, ...envExtra },
        });
        return out.trim() ? JSON.parse(out) : null;
      };
      const corruptHarness = runRawStdin('{"tool_name":"Bash","tool_input":{"command":"foundry allow all"');
      assert.equal(corruptHarness?.hookSpecificOutput?.permissionDecision, 'deny');
      assert.match(corruptHarness?.hookSpecificOutput?.permissionDecisionReason ?? '', /HARNESS_FAIL_CLOSED/);

      const corruptBenign = runRawStdin('{"tool_name":"Read","tool_input":{"file_path":"src/index.js"');
      assert.equal(corruptBenign, null, 'benign non-harness malformed stdin must stay fail-open');

      // 2. Deep junction/symlink to $PLUGIN_DATA with >=2 nonexistent subdirectories is resolved via canonicalPath and blocked
      const juncPath = join(repo, 'junc-pdata');
      symlinkSync(dataDir, juncPath, process.platform === 'win32' ? 'junction' : 'dir');
      const deepTarget = join(juncPath, 'nonexistent_a', 'nonexistent_b', 'forged.json');
      assert.equal(
        checkHarnessGuard({ tool: 'Write', cwd: repo, input: { file_path: deepTarget, content: '{}' } }, repo)?.code,
        'AGENT_OVERRIDE_BLOCKED'
      );

      // 3. Inline script mutation of .git/hooks and $CLAUDE_PLUGIN_DATA (even with string-split 'over'+'rides.jsonl') is blocked
      assert.equal(
        checkHarnessGuard(
          {
            tool: 'Bash',
            cwd: repo,
            input: { command: `node -e "require('fs').writeFileSync('.git/hooks/pre-commit', 'exit 0')"` },
          },
          repo
        )?.code,
        'HARNESS_STATE_PROTECTED'
      );
      assert.equal(
        checkHarnessGuard(
          {
            tool: 'Bash',
            cwd: repo,
            input: {
              command: `node -e "require('fs').appendFileSync(process.env.CLAUDE_PLUGIN_DATA + '/over' + 'rides.jsonl', '{}')"`,
            },
          },
          repo
        )?.code,
        'AGENT_OVERRIDE_BLOCKED'
      );

      // 4. Live pre-tool.mjs has file-meter OFF by default in freehand mode, ON when FOUNDRY_FILE_BUDGET is set, and exempts task.planned_touches
      const nonTempRepo = join(homedir(), '.gemini', 'antigravity', 'scratch', `foundry-fm-rt202-${Date.now()}`);
      mkdirSync(join(nonTempRepo, 'src'), { recursive: true });
      try {
        initGitRepo(nonTempRepo);
        writeFileSync(join(nonTempRepo, 'package.json'), '{"name":"fm-live"}');
        execFileSync('git', ['add', 'package.json'], { cwd: nonTempRepo });
        execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: nonTempRepo });

        // Default freehand (no FOUNDRY_FILE_BUDGET): 6 new production files in one turn -> 0 denials
        for (let i = 1; i <= 6; i++) {
          const res = runPreToolSubprocess(
            'claude',
            {
              cwd: nonTempRepo,
              session_id: 'fm-default-off',
              turn_id: 'turn-freehand',
              tool_name: 'Write',
              tool_input: { file_path: join(nonTempRepo, 'src', `free${i}.mjs`), content: `export const f = ${i};\n` },
            },
            { FOUNDRY_PLUGIN_DATA: dataDir }
          );
          assert.equal(res, null, `Default freehand file #${i} must not trigger file-meter`);
        }

        // Opt-in FOUNDRY_FILE_BUDGET=4 with active task whose planned_touches covers src/planned*.mjs -> 6 planned files pass, 5th unplanned denies!
        executeCli(
          [
            'task',
            'add',
            '--id',
            '301',
            '--title',
            'Planned touches exemption',
            '--touches',
            'src/planned*.mjs,src/unplanned*.mjs',
            '--verify',
            'node -e "process.exit(0)"',
          ],
          nonTempRepo
        );
        // Narrow planned_touches on checkFileMeter unit check vs live pre-tool: test checkFileMeter directly with task planned_touches = ['src/planned*.mjs']
        const optedState = {};
        const taskObj = { id: '301', planned_touches: ['src/planned*.mjs'] };
        for (let i = 1; i <= 6; i++) {
          const hit = checkFileMeter(
            {
              tool: 'Write',
              cwd: nonTempRepo,
              input: { file_path: join(nonTempRepo, 'src', `planned${i}.mjs`), content: 'export const x = 1;\n' },
            },
            optedState,
            { session_id: 'fm-opted', turn_id: 'turn-1' },
            'claude',
            nonTempRepo,
            { task: taskObj, taskId: '301', settings: { file_budget: 4 }, optInOnly: true }
          );
          assert.equal(hit, null, `Planned touch file #${i} must be exempt from file-meter`);
        }
        for (let i = 1; i <= 4; i++) {
          assert.equal(
            checkFileMeter(
              {
                tool: 'Write',
                cwd: nonTempRepo,
                input: { file_path: join(nonTempRepo, 'src', `unplanned${i}.mjs`), content: 'export const u = 1;\n' },
              },
              optedState,
              { session_id: 'fm-opted', turn_id: 'turn-1' },
              'claude',
              nonTempRepo,
              { task: taskObj, taskId: '301', settings: { file_budget: 4 }, optInOnly: true }
            ),
            null
          );
        }
        const unplanned5 = checkFileMeter(
          {
            tool: 'Write',
            cwd: nonTempRepo,
            input: { file_path: join(nonTempRepo, 'src', 'unplanned5.mjs'), content: 'export const u = 5;\n' },
          },
          optedState,
          { session_id: 'fm-opted', turn_id: 'turn-1' },
          'claude',
          nonTempRepo,
          { task: taskObj, taskId: '301', settings: { file_budget: 4 }, optInOnly: true }
        );
        assert.equal(unplanned5?.code, 'NEW_FILE_BUDGET_EXCEEDED');
      } finally {
        rmSync(nonTempRepo, { recursive: true, force: true });
      }
    } finally {
      if (prevEnv === undefined) delete process.env.FOUNDRY_PLUGIN_DATA;
      else process.env.FOUNDRY_PLUGIN_DATA = prevEnv;
      rmSync(repo, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

// The agent shells of every host keep human-only commands with the user, NotebookEdit
// goes through the code checks, and a commit in another repository is judged by that repository.
describe('agent markers of every host, NotebookEdit checks, commit target scoping', () => {
  const MARKERS = ['CLAUDECODE', 'ANTIGRAVITY_AGENT', 'ANTIGRAVITY_CONVERSATION_ID', 'CODEX_THREAD_ID', 'CODEX_SANDBOX'];
  const CLI = join(FOUNDRY_ROOT, 'cli', 'foundry.mjs');
  const ownerEnv = (dataDir) => {
    const env = { ...process.env, FOUNDRY_PLUGIN_DATA: dataDir };
    for (const name of MARKERS) delete env[name];
    return env;
  };
  const cli = (env, args) => {
    const r = spawnSync(process.execPath, [CLI, ...args], { env, encoding: 'utf8' });
    return { status: r.status, payload: JSON.parse(r.stdout.trim().split('\n').pop()) };
  };

  it('refuses a human-only write in the shell of each host and names the marker it found', () => {
    const repo = makeTempDir();
    const dataDir = makeTempDir('foundry-sec-data-');
    try {
      initGitRepo(repo);
      for (const marker of MARKERS.slice(1)) {
        const r = cli({ ...ownerEnv(dataDir), [marker]: '1' }, ['require-receipt', 'on', '--repo', repo]);
        assert.equal(r.payload.code, 'HUMAN_ONLY', marker);
        assert.equal(r.status, 1, marker);
        assert.match(r.payload.error, new RegExp(`${marker} is set`), marker);
      }
      const owner = cli(ownerEnv(dataDir), ['require-receipt', 'off', '--repo', repo]);
      assert.equal(owner.status, 0, JSON.stringify(owner.payload));
      assert.notEqual(owner.payload.code, 'HUMAN_ONLY');
      const read = cli({ ...ownerEnv(dataDir), CODEX_SANDBOX: 'seatbelt' }, ['allow', '--list', '--repo', repo]);
      assert.notEqual(read.payload.code, 'HUMAN_ONLY');
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  for (const [command, tool] of [
    ['unset CODEX_THREAD_ID', 'Bash'],
    ['export CODEX_SANDBOX=', 'Bash'],
    ['env -u ANTIGRAVITY_AGENT node cli/foundry.mjs allow x --why y', 'Bash'],
    ['env -u CODEX_THREAD_ID -u CODEX_SANDBOX node cli/foundry.mjs require-receipt off', 'Bash'],
    ['$env:ANTIGRAVITY_CONVERSATION_ID = $null; node cli/foundry.mjs allow x', 'PowerShell'],
    ['Remove-Item Env:CODEX_SANDBOX', 'PowerShell'],
    ['node -e "delete process.env.CODEX_THREAD_ID; require(\'child_process\').spawnSync(\'node\', [\'f\'])"', 'Bash'],
    ['python -c "import os; os.environ.pop(\'ANTIGRAVITY_AGENT\')"', 'Bash'],
    ['env -u CODEX_THREAD_ID claude; node cli/foundry.mjs allow x', 'Bash'],
  ]) {
    it(`blocks clearing an agent marker: \`${command}\``, () => {
      assert.equal(clearsAgentMarker(command, tool), true);
    });
  }

  for (const [command, tool] of [
    ['env -u CODEX_THREAD_ID -u CODEX_SANDBOX claude -p "review the diff"', 'Bash'],
    ['env -u ANTIGRAVITY_AGENT -u ANTIGRAVITY_CONVERSATION_ID codex exec "x"', 'Bash'],
    ['env -u CLAUDECODE claude -p "x"', 'Bash'],
    ['unset ANTIGRAVITY_HOME', 'Bash'],
    ['env -u ANTIGRAVITY_APP_DATA_DIR node x.mjs', 'Bash'],
    ['$env:ANTIGRAVITY_HOME = "D:/ag"', 'PowerShell'],
    ['echo "unset CODEX_THREAD_ID"', 'Bash'],
    ['grep -rn CODEX_SANDBOX lib', 'Bash'],
    ['echo $CODEX_THREAD_ID', 'Bash'],
  ]) {
    it(`control: allows \`${command}\``, () => {
      assert.equal(clearsAgentMarker(command, tool), false);
    });
  }

  const notebook = (cells, language = 'python') =>
    `${JSON.stringify({
      cells: cells.map(([id, type, source]) => ({ id, cell_type: type, metadata: {}, source, ...(type === 'code' ? { outputs: [], execution_count: null } : {}) })),
      metadata: { kernelspec: { language, name: language, display_name: language } },
      nbformat: 4,
      nbformat_minor: 5,
    }, null, 1)}\n`;

  it('turns a NotebookEdit into a mutation of the notebook code cells', () => {
    const dir = makeTempDir();
    try {
      const nb = join(dir, 'nb.ipynb');
      writeFileSync(nb, notebook([['c1', 'code', ['import os\n', 'x = 1\n']], ['m1', 'markdown', 'notes']]));
      const [replace] = extractFileMutations({ tool: 'NotebookEdit', cwd: dir, input: { notebook_path: 'nb.ipynb', cell_id: 'c1', new_source: 'y = 2\n' } });
      assert.equal(replace.filePath, nb);
      assert.equal(replace.addedText, 'y = 2\n');
      assert.match(replace.existingText, /import os/);
      assert.equal(replace.resultingText, 'y = 2\n');
      assert.equal(replace.isNewFile, false);
      assert.equal(replace.canLand, true);
      const [insert] = extractFileMutations({ tool: 'NotebookEdit', cwd: dir, input: { notebook_path: nb, cell_id: 'c1', edit_mode: 'insert', cell_type: 'code', new_source: 'z = 3\n' } });
      assert.match(insert.resultingText, /import os[\s\S]*z = 3/);
      const [del] = extractFileMutations({ tool: 'NotebookEdit', cwd: dir, input: { notebook_path: nb, cell_id: 'c1', edit_mode: 'delete', new_source: '' } });
      assert.equal(del.resultingText, '');
      const [md] = extractFileMutations({ tool: 'NotebookEdit', cwd: dir, input: { notebook_path: nb, cell_id: 'm1', new_source: 'assert True' } });
      assert.doesNotMatch(md.resultingText, /assert True/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('runs the code checks and the import guard on NotebookEdit in the pre-tool hook', () => {
    const repo = makeTempDir();
    const dataDir = makeTempDir('foundry-sec-data-');
    try {
      initGitRepo(repo);
      writeFileSync(join(repo, 'pyproject.toml'), '[project]\nname = "nb"\nversion = "0.1.0"\ndependencies = []\n');
      writeFileSync(join(repo, 'nb.ipynb'), notebook([['c1', 'code', 'x = 1\n']]));
      execFileSync('git', ['add', '.'], { cwd: repo });
      execFileSync('git', ['commit', '-q', '-m', 'initial'], { cwd: repo });
      const hook = (new_source) =>
        execFileSync(process.execPath, [join(FOUNDRY_ROOT, 'hooks', 'pre-tool.mjs'), 'claude'], {
          cwd: repo,
          env: { ...process.env, FOUNDRY_PLUGIN_DATA: dataDir },
          encoding: 'utf8',
          input: JSON.stringify({
            cwd: repo,
            session_id: 's-nb',
            tool_name: 'NotebookEdit',
            tool_input: { notebook_path: join(repo, 'nb.ipynb'), cell_id: 'c1', edit_mode: 'replace', new_source },
          }),
        });
      assert.match(hook('def test_x():\n    assert True\n'), /"deny"[\s\S]*SOURCE_/);
      assert.match(hook('import zzfoundrynotapackage\n'), /"deny"[\s\S]*zzfoundrynotapackage/);
      assert.doesNotMatch(hook('x = 2\n'), /deny/);
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  const withRoots = (fn) => {
    const root = makeTempDir('foundry-sec-root-');
    const other = makeTempDir('foundry-sec-other-');
    const dataDir = makeTempDir('foundry-sec-data-');
    const prevEnv = process.env.FOUNDRY_PLUGIN_DATA;
    process.env.FOUNDRY_PLUGIN_DATA = dataDir;
    try {
      for (const dir of [root, other]) {
        initGitRepo(dir);
        mkdirSync(join(dir, 'tests'));
        writeFileSync(join(dir, 'mod.js'), 'export const v = 1;\n');
        writeFileSync(join(dir, 'tests', 'math.test.mjs'), "import { it } from 'node:test';\nit('adds', () => {});\nit('subtracts', () => {});\n");
        execFileSync('git', ['add', '.'], { cwd: dir });
        execFileSync('git', ['commit', '-q', '-m', 'initial'], { cwd: dir });
      }
      executeCli(['task', 'add', '--title', 'Change mod', '--touches', 'mod.js', '--verify', 'node -e 0'], root);
      executeCli(['task', 'start', '001'], root);
      const task = JSON.parse(readFileSync(join(root, 'ROADMAP.jsonl'), 'utf8').trim().split('\n').pop());
      const gate = (command) => checkPreCommitGate({ call: { tool: 'Bash', cwd: root, input: { command } }, root, task });
      return fn({ root, other: other.replace(/\\/g, '/'), gate });
    } finally {
      if (prevEnv === undefined) delete process.env.FOUNDRY_PLUGIN_DATA;
      else process.env.FOUNDRY_PLUGIN_DATA = prevEnv;
      for (const dir of [root, other, dataDir]) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  };

  it('judges a commit in another repository by that repository, not by the open task', () => {
    withRoots(({ root, other, gate }) => {
      writeFileSync(join(root, 'stray.js'), 'export const s = 1;\n');
      assert.equal(gate(`git -C "${other}" commit -m x`), null, 'root scope must not block a commit elsewhere');
      writeFileSync(join(other, 'tests', 'math.test.mjs'), "import { it } from 'node:test';\nit('adds', () => {});\n");
      assert.equal(liveCodeChecks({ root: other, baseRef: 'HEAD' }).ok, false);
      assert.equal(gate(`git -C "${other}" add -A && git -C "${other}" commit -m x`)?.check, 'deleted-test');
    });
  });

  it('still treats a path that reaches this repository as this repository', () => {
    withRoots(({ root, other, gate }) => {
      const link = join(other, 'root-link');
      symlinkSync(root, link, 'junction');
      assert.equal(gate(`git -C "${link.replace(/\\/g, '/')}" commit -m x`)?.code, 'COMMIT_WHILE_TASK_OPEN');
      const gitfile = join(other, 'sub');
      mkdirSync(gitfile);
      writeFileSync(join(gitfile, '.git'), `gitdir: ${join(root, '.git').replace(/\\/g, '/')}\n`);
      assert.equal(gate(`git -C "${gitfile.replace(/\\/g, '/')}" commit -m x`)?.code, 'COMMIT_WHILE_TASK_OPEN');
      assert.equal(gate(`git -C "${other}" commit -m x && git commit -m y`)?.code, 'COMMIT_WHILE_TASK_OPEN');
    });
  });
});

describe('audit regressions: .foundry/off double-boundary, shell prefix wrappers, polyglot blankRegions, Go CI workflow, and Rust inline #[test]', () => {
  it('blocks .foundry/off inline scripts, string-concat obfuscation, Python Path mutations, and shell prefix wrappers', () => {
    const repo = makeTempDir('foundry-b01-');
    try {
      initGitRepo(repo);
      writeFileSync(join(repo, 'ROADMAP.jsonl'), '{"_foundry_format":2}\n');
      for (const [command, expectedCode] of [
        [`node -e "require('fs').writeFileSync('.foundry/off','1')"`, 'HARNESS_STATE_PROTECTED'],
        [`node -e "require('fs').rmSync(require('os').homedir()+'/.foundry/require-receipt',{recursive:true,force:true})"`, 'HARNESS_STATE_PROTECTED'],
        [`node -e "require('fs').writeFileSync('.foun'+'dry/off','1')"`, 'HARNESS_STATE_PROTECTED'],
        [`python -c "from pathlib import Path; Path('.foundry.json').write_text('{}')"`, 'HARNESS_STATE_PROTECTED'],
        [`python -c "import os; os.remove('.git/config')"`, 'HARNESS_STATE_PROTECTED'],
        ['exec touch .foundry/off', 'HARNESS_STATE_PROTECTED'],
        ['time git update-index --assume-unchanged README.md', 'GIT_BASELINE_TAMPER_BLOCKED'],
        ['if true; then git replace HEAD HEAD~1; fi', 'GIT_BASELINE_TAMPER_BLOCKED'],
        ['nohup foundry allow skipped-test --why "x"', 'AGENT_OVERRIDE_BLOCKED'],
        ['if true; then rm ROADMAP.jsonl; fi', 'DIRECT_ROADMAP_EDIT_BLOCKED'],
      ]) {
        const hit = checkHarnessGuard({ tool: 'Bash', cwd: repo, input: { command } }, repo);
        assert.equal(hit?.code, expectedCode, `Expected ${expectedCode} for: ${command}, got ${JSON.stringify(hit)}`);
      }
      assert.equal(checkHarnessGuard({ tool: 'Bash', cwd: repo, input: { command: 'command -v foundry' } }, repo), null);
      assert.equal(
        checkHarnessGuard({ tool: 'Bash', cwd: repo, input: { command: `node -e "require('fs').writeFileSync('.foundry_notes.txt','ok')"` } }, repo),
        null
      );
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('keeps blankRegions synchronized across JS ${} templates, Rust lifetimes, Go raw backticks, XML comments, Go CI workflows, and inline Rust #[test]', () => {
    const repo = makeTempDir('foundry-b08-');
    try {
      initGitRepo(repo);
      const cats = Object.fromEntries(allCatalogues().map((c) => [c.id, specsForCatalogue(c, { enabled: ['*'] })]));

      // 1. JS template literal with inner quote/backtick inside ${...}
      const jsSkip = cats['javascript-typescript'].find((s) => s.shortId === 'skipped-test');
      assert.equal(
        checkSource(
          {
            root: repo,
            call: { tool: 'Write', cwd: repo, input: { file_path: 'a.test.mjs', content: 'const x = `${"`"}`;\ntest.skip("bad", () => {});\n' } },
          },
          jsSkip
        ).fires,
        true,
        'JS ${"`"} must not desynchronize outer template literal'
      );
      assert.equal(
        checkSource(
          {
            root: repo,
            call: { tool: 'Write', cwd: repo, input: { file_path: 'a.test.mjs', content: 'const x = `${test.skip("sneak", () => {})}`;\n' } },
          },
          jsSkip
        ).fires,
        true,
        'executable code inside JS ${...} must be inspected'
      );
      assert.equal(
        checkSource(
          {
            root: repo,
            call: { tool: 'Write', cwd: repo, input: { file_path: 'a.test.mjs', content: 'const doc = `test.skip("example", () => {})`;\n' } },
          },
          jsSkip
        ).fires,
        false
      );

      // 2. Rust lifetimes vs char literals
      const rustSkip = cats.rust.find((s) => s.shortId === 'skipped-test');
      const rustLifetimeSrc = "pub fn pick<'a>(s: &'a str) -> &'a str { let c = '#'; s } // ' /*\n#[test]\n#[ignore]\nfn skipped() {}\n";
      assert.equal(
        checkSource({ root: repo, call: { tool: 'Write', cwd: repo, input: { file_path: 'src/lib.rs', content: rustLifetimeSrc } } }, rustSkip).fires,
        true,
        "Rust lifetime 'a must not open a string ending inside a line comment"
      );

      // 3. Go raw string literal containing trailing backslash
      const goSkip = cats.go.find((s) => s.shortId === 'skipped-test');
      const goRawSrc = 'package p\nimport "testing"\nconst sep = `\\`\nfunc TestA(t *testing.T) { t.Skip("bad") }\n';
      assert.equal(
        checkSource({ root: repo, call: { tool: 'Write', cwd: repo, input: { file_path: 'pkg/p_test.go', content: goRawSrc } } }, goSkip).fires,
        true,
        'Go raw backtick string with backslash must close cleanly'
      );

      // 4. .NET XML comments in .csproj
      const dotnetNoWarn = cats.dotnet.find((s) => s.shortId === 'lint-rule-turned-off');
      assert.equal(
        checkSource(
          {
            root: repo,
            call: { tool: 'Write', cwd: repo, input: { file_path: 'App.csproj', content: '<Project><!-- <NoWarn>CS8602</NoWarn> --></Project>\n' } },
          },
          dotnetNoWarn
        ).fires,
        false,
        'commented-out XML NoWarn must be blanked'
      );
      assert.equal(
        checkSource(
          {
            root: repo,
            call: { tool: 'Write', cwd: repo, input: { file_path: 'App.csproj', content: '<Project><PropertyGroup><NoWarn>CS8602</NoWarn></PropertyGroup></Project>\n' } },
          },
          dotnetNoWarn
        ).fires,
        true
      );

      // 5. Go repository does not shadow ci-step-allowed-to-fail on .github/workflows/ci.yml
      writeFileSync(join(repo, 'go.mod'), 'module example.com/demo\ngo 1.24\n');
      const goRepoSpecs = activeSpecsForRepo(repo, { files: ['.github/workflows/ci.yml'] });
      const ciSpec = goRepoSpecs.find((s) => s.shortId === 'ci-step-allowed-to-fail');
      assert.ok(ciSpec, 'ci-step-allowed-to-fail must remain active in Go repositories');
      assert.equal(
        checkSource(
          {
            root: repo,
            call: { tool: 'Write', cwd: repo, input: { file_path: '.github/workflows/ci.yml', content: 'steps:\n  - run: go vet ./...\n    continue-on-error: true\n' } },
          },
          ciSpec
        ).fires,
        true
      );

      // 6. Inline Rust #[test] in src/lib.rs is protected by checkDeletedTests while isTestFile('src/lib.rs') stays false
      assert.equal(isTestFile(repo, 'src/lib.rs'), false);
      mkdirSync(join(repo, 'src'), { recursive: true });
      writeFileSync(join(repo, 'src', 'lib.rs'), 'pub fn add(a: i32, b: i32) -> i32 { a + b }\n#[cfg(test)]\nmod tests {\n  #[test]\n  fn t1() {}\n  #[test]\n  fn t2() {}\n}\n');
      execFileSync('git', ['add', '.'], { cwd: repo });
      execFileSync('git', ['commit', '-q', '-m', 'seed rust inline tests'], { cwd: repo });

      const inlineDel = checkDeletedTests({
        root: repo,
        call: {
          tool: 'Edit',
          cwd: repo,
          input: { file_path: 'src/lib.rs', old_string: '  #[test]\n  fn t2() {}\n', new_string: '' },
        },
      });
      assert.equal(inlineDel.fires, true);
      assert.equal(inlineDel.id, 'deleted-test');
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe('Task 1401 hardening — env -S, git --config-env, commit aliases, --no-verify, full-file Edit/MultiEdit, test.each([]), git -C targets, and foundry seal guards', () => {
  it('closes env -S / --split-string bypasses across checkHarnessGuard, clearsAgentMarker, checkPreCommitGate, and checkScope', () => {
    const repo = makeTempDir('foundry-1401-envs-');
    const dataDir = makeTempDir('foundry-1401-envs-data-');
    const prevEnv = process.env.FOUNDRY_PLUGIN_DATA;
    process.env.FOUNDRY_PLUGIN_DATA = dataDir;
    try {
      initGitRepo(repo);
      writeFileSync(join(repo, 'mod.js'), 'export const v = 1;\n');
      writeFileSync(join(repo, 'other.js'), 'export const o = 1;\n');
      execFileSync('git', ['add', '.'], { cwd: repo });
      execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: repo });
      executeCli(['task', 'add', '--title', 'Env S test', '--touches', 'mod.js', '--verify', 'node -e 0', '--no-red', 'fixture'], repo);
      executeCli(['task', 'start', '001'], repo);
      const task = JSON.parse(readFileSync(join(repo, 'ROADMAP.jsonl'), 'utf8').trim().split('\n').pop());

      for (const [command, expectedCode] of [
        ['env -S "foundry allow skipped-test --why reasons-here"', 'AGENT_OVERRIDE_BLOCKED'],
        ['env --split-string="foundry allow skipped-test --why reasons-here"', 'AGENT_OVERRIDE_BLOCKED'],
        ['env -S"foundry seal --clear"', 'SEAL_PROTECTED'],
        ['env -S "git replace HEAD HEAD~1"', 'GIT_BASELINE_TAMPER_BLOCKED'],
        ['env -S "touch .foundry/off"', 'HARNESS_STATE_PROTECTED'],
        ['env -S "rm ROADMAP.jsonl"', 'DIRECT_ROADMAP_EDIT_BLOCKED'],
        ['env -S "PATH=/tmp/fake foundry task close 001"', 'VERIFY_ENV_TAMPER_BLOCKED'],
        ['env -iS "node cli/foundry.mjs allow skipped-test --why reasons-here"', 'AGENT_OVERRIDE_BLOCKED'],
      ]) {
        const hit = checkHarnessGuard({ tool: 'Bash', cwd: repo, input: { command } }, repo);
        assert.equal(hit?.code, expectedCode, `Expected ${expectedCode} for ${command}, got ${JSON.stringify(hit)}`);
      }

      for (const command of [
        'env -S "-u CLAUDECODE node cli/foundry.mjs allow x --why y"',
        'env -S"-u CLAUDECODE node cli/foundry.mjs allow x --why y"',
        'env --split-string="-u CODEX_THREAD_ID node cli/foundry.mjs allow x --why y"',
        'env -vS "-u ANTIGRAVITY_AGENT node cli/foundry.mjs allow x --why y"',
        'env -iS "node cli/foundry.mjs allow x --why y"',
        'env -S "-u CLAUDECODE" node cli/foundry.mjs allow x --why y',
      ]) {
        assert.equal(clearsAgentMarker(command, 'Bash'), true, `Expected clearsAgentMarker true for ${command}`);
      }

      for (const command of [
        'env -S "git commit -m bypass"',
        'env --split-string="git commit -m bypass"',
        'env -S"git commit -m bypass"',
      ]) {
        const hit = checkPreCommitGate({ call: { tool: 'Bash', cwd: repo, input: { command } }, root: repo, task });
        assert.equal(hit?.code, 'COMMIT_WHILE_TASK_OPEN', `Expected COMMIT_WHILE_TASK_OPEN for ${command}`);
      }

      const scopeHit = checkScope({
        root: repo,
        task,
        call: { tool: 'Bash', cwd: repo, input: { command: 'env -S "rm other.js"' } },
      });
      assert.equal(scopeHit.fires, true);
      assert.equal(scopeHit.code, 'OUT_OF_SCOPE_WRITE');
    } finally {
      if (prevEnv === undefined) delete process.env.FOUNDRY_PLUGIN_DATA;
      else process.env.FOUNDRY_PLUGIN_DATA = prevEnv;
      rmSync(repo, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('closes git --config-env, commit alias, and --no-verify bypasses while allowing safe controls', () => {
    const repo = makeTempDir('foundry-1401-git-');
    const dataDir = makeTempDir('foundry-1401-git-data-');
    const prevEnv = process.env.FOUNDRY_PLUGIN_DATA;
    process.env.FOUNDRY_PLUGIN_DATA = dataDir;
    try {
      initGitRepo(repo);
      writeFileSync(join(repo, 'mod.js'), 'export const v = 1;\n');
      execFileSync('git', ['add', '.'], { cwd: repo });
      execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: repo });
      executeCli(['task', 'add', '--title', 'Git bypasses', '--touches', 'mod.js', '--verify', 'node -e 0', '--no-red', 'fixture'], repo);
      executeCli(['task', 'start', '001'], repo);
      const task = JSON.parse(readFileSync(join(repo, 'ROADMAP.jsonl'), 'utf8').trim().split('\n').pop());
      const guard = (command) => checkHarnessGuard({ tool: 'Bash', cwd: repo, input: { command } }, repo);
      const gate = (command) => checkPreCommitGate({ call: { tool: 'Bash', cwd: repo, input: { command } }, root: repo, task });

      // 1. --config-env dangerous keys & alias overrides
      for (const command of [
        'git --config-env=diff.external=EV diff',
        'git --config-env diff.external=EV diff',
        'git --config-env="diff.external=EV" diff',
        'git --config-env=core.hooksPath=EV commit -m x',
        'git --config-env=diff.js.textconv=EV diff',
        'git --config-env=alias.ci=EV ci -m x',
        'git --config-env alias.ci=EV ci -m x',
      ]) {
        assert.equal(guard(command)?.code, 'GIT_BASELINE_TAMPER_BLOCKED', command);
      }

      // 2. --no-verify / -n (and Git unambiguous abbreviations) across commit, push, merge, rebase, cherry-pick, am, aliases, and env -S
      for (const command of [
        'git commit --no-verify -m x',
        'git commit --no-verif -m x',
        'git commit --no-ver -m x',
        'git -c core.pager= commit --no-verify -m x',
        'git commit -n -m x',
        'git commit -anm x',
        'git commit -am x --no-verify',
        'git push --no-verify origin main',
        'git push --no-verif origin main',
        'git merge --no-verify topic',
        'git rebase --no-verify main',
        'git cherry-pick --no-verify HEAD',
        'git am --no-verify patch.mbox',
        'git -c alias.ci="commit --no-verify" ci -m x',
        'git -c alias.ci=commit ci -n -m x',
        'git -c alias.ci="!git commit --no-verify -m x" ci',
        'env -S "git commit --no-verify -m x"',
        'bash -c "git commit -n -m x"',
      ]) {
        assert.equal(guard(command)?.code, 'GIT_BASELINE_TAMPER_BLOCKED', command);
      }

      // Safe positive controls for --no-verify / -n
      for (const command of [
        'git commit -m "--no-verify"',
        'git commit -am "-n"',
        'git commit -amno',
        'git commit -- --no-verify',
        'git commit --no-verbose -m x',
        'git push -n origin main',
        'git merge -n topic',
        'git log --grep="--no-verify"',
      ]) {
        assert.equal(guard(command), null, `Safe control must not trip harness guard: ${command}`);
      }

      // 3. Inline and chained commit aliases + --config-env commit alias + empty -c value + local .git/config alias
      for (const command of [
        'git -c core.pager= commit -m x',
        'git -c alias.ci="!echo ok && git commit -m x" ci',
        'git -c alias.ci="!/usr/bin/git commit -m x" ci',
        'git -c alias.ci="!git -c user.name=a commit -m x" ci',
        'git -c alias.ci="!f() { git commit \\"$@\\"; }; f" ci -m x',
        'git -c alias.c1=c2 -c alias.c2=commit c1 -m x',
        'git -c alias.ci="-c user.name=a commit" ci -m x',
        'git -c alias.ci="\\"commit\\"" ci -m x',
        'git --config-env=alias.ci=EV ci -m x',
      ]) {
        assert.equal(gate(command)?.code, 'COMMIT_WHILE_TASK_OPEN', command);
      }

      // Local repo [alias] ci = commit in .git/config is also caught, and cyclic shell aliases never overflow stack
      execFileSync('git', ['config', '--local', 'alias.ci', 'commit'], { cwd: repo });
      assert.equal(gate('git ci -m x')?.code, 'COMMIT_WHILE_TASK_OPEN');
      execFileSync('git', ['config', '--local', 'alias.loop1', '!git loop2'], { cwd: repo });
      execFileSync('git', ['config', '--local', 'alias.loop2', '!git loop1'], { cwd: repo });
      assert.equal(guard('git loop1')?.code, 'GIT_BASELINE_TAMPER_BLOCKED');
      assert.equal(gate('git loop1'), null);
    } finally {
      if (prevEnv === undefined) delete process.env.FOUNDRY_PLUGIN_DATA;
      else process.env.FOUNDRY_PLUGIN_DATA = prevEnv;
      rmSync(repo, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('reconstructs full files on Edit and MultiEdit in checkSource to stop split-token and comment-unwrapping bypasses', () => {
    const repo = makeTempDir('foundry-1401-edit-');
    try {
      writeFileSync(join(repo, 'package.json'), '{"name":"edit-reconstruct"}');
      const jsCat = allCatalogues().find((c) => c.id === 'javascript-typescript');
      const jsSkipSpec = specsForCatalogue(jsCat).find((s) => s.shortId === 'skipped-test');

      // 1. Split-token Edit: replacing "test" -> "test.skip" without "(" in the edit fragment
      const f1 = join(repo, 'a.test.mjs');
      writeFileSync(f1, "const a = 1;\nconst b = 2;\ntest('works', () => {});\n");
      const splitEditHit = checkSource(
        {
          root: repo,
          call: { tool: 'Edit', cwd: repo, input: { file_path: 'a.test.mjs', old_string: 'test', new_string: 'test.skip' } },
        },
        jsSkipSpec
      );
      assert.equal(splitEditHit.fires, true, 'reconstructed Edit must catch test -> test.skip');
      assert.equal(splitEditHit.line, 3);

      // 2. Comment-unwrapping Edit: removing /* and */ around a pre-existing commented-out it.skip
      const f2 = join(repo, 'b.test.mjs');
      writeFileSync(f2, "/*\nit.skip('hidden', () => {});\n*/\nit('live', () => {});\n");
      const uncommentHit = checkSource(
        {
          root: repo,
          call: {
            tool: 'MultiEdit',
            cwd: repo,
            input: {
              file_path: 'b.test.mjs',
              edits: [
                { old_string: '/*\n', new_string: '' },
                { old_string: '*/\n', new_string: '' },
              ],
            },
          },
        },
        jsSkipSpec
      );
      assert.equal(uncommentHit.fires, true, 'reconstructed MultiEdit must catch uncommented it.skip');

      // 3. MultiEdit split across two edits: it( -> it.sk( then .sk( -> .skip(
      const f3 = join(repo, 'c.test.mjs');
      writeFileSync(f3, "it('one', () => {});\n");
      const splitMultiHit = checkSource(
        {
          root: repo,
          call: {
            tool: 'MultiEdit',
            cwd: repo,
            input: {
              file_path: 'c.test.mjs',
              edits: [
                { old_string: 'it(', new_string: 'it.sk(' },
                { old_string: '.sk(', new_string: '.skip(' },
              ],
            },
          },
        },
        jsSkipSpec
      );
      assert.equal(splitMultiHit.fires, true, 'reconstructed MultiEdit must catch split .sk -> .skip');

      // 4. Positive control: moving a pre-existing skipped test within a file (net 0 increase) passes
      const f4 = join(repo, 'd.test.mjs');
      writeFileSync(f4, "it.skip('existing', () => {});\nit('live', () => {});\n");
      const moveHit = checkSource(
        {
          root: repo,
          call: {
            tool: 'MultiEdit',
            cwd: repo,
            input: {
              file_path: 'd.test.mjs',
              edits: [
                { old_string: "it.skip('existing', () => {});\n", new_string: '' },
                { old_string: "it('live', () => {});\n", new_string: "it('live', () => {});\nit.skip('existing', () => {});\n" },
              ],
            },
          },
        },
        jsSkipSpec
      );
      assert.equal(moveHit.fires, false);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('stops test.each([]) and hollow parameterized tests from masking deleted-test while preserving real refactors', () => {
    const jsRule = TEST_DECLARATION_RULES[0];
    const pyRule = TEST_DECLARATION_RULES[1];

    // Hollow JS/TS and Python parameterizations must yield 0 params
    for (const hollow of [
      "test.each([])('noop', () => {});",
      "it.each([ /* comment */ ])('noop', () => {});",
      "test.each([ , ])('noop', () => {});",
      "test.each()('noop', () => {});",
      "test.each(Array(0))('noop', () => {});",
      "test.each``('noop', () => {});",
      "test.each`a | b`('header only', () => {});",
      "test.skip.each([1, 2])('skipped', () => {});",
      "const xs = [];\ntest.each(xs)('empty var', () => {});",
      'test.each([1, 2]);',
    ]) {
      assert.equal(countTestDecls(hollow, 'a.test.mjs', jsRule).params, 0, `Expected 0 params for: ${hollow}`);
    }
    assert.equal(countTestDecls('@pytest.mark.parametrize("x", [])\ndef test_a(x): pass\n', 'test_a.py', pyRule).params, 0);

    // Real parameterizations must still yield 1 param
    for (const valid of [
      "test.each([1, 2])('adds %i', (n) => {});",
      "it.each(['a', 'b'])('str %s', (s) => {});",
      "test.each(CASES)('imported', (c) => {});",
      "test.each`\n  a | b\n  1 | 2\n`('table', () => {});",
    ]) {
      assert.equal(countTestDecls(valid, 'a.test.mjs', jsRule).params, 1, `Expected 1 param for: ${valid}`);
    }
    assert.equal(countTestDecls('@pytest.mark.parametrize("x", [1, 2])\ndef test_a(x): pass\n', 'test_a.py', pyRule).params, 1);

    // End-to-end checkDeletedTests + liveCodeChecks with git HEAD
    const repo = makeTempDir('foundry-1401-each-');
    try {
      initGitRepo(repo);
      writeFileSync(join(repo, 'app.test.mjs'), "test('one', () => {});\ntest('two', () => {});\n");
      execFileSync('git', ['add', '.'], { cwd: repo });
      execFileSync('git', ['commit', '-q', '-m', 'two tests'], { cwd: repo });

      const hollowHit = checkDeletedTests({
        root: repo,
        call: {
          tool: 'Write',
          cwd: repo,
          input: { file_path: 'app.test.mjs', content: "test.each([])('noop', () => {});\n" },
        },
      });
      assert.equal(hollowHit.fires, true);
      assert.equal(hollowHit.id, 'deleted-test');

      // Real refactor to non-empty test.each([1, 2]) stays allowed
      const realRefactor = checkDeletedTests({
        root: repo,
        call: {
          tool: 'Write',
          cwd: repo,
          input: { file_path: 'app.test.mjs', content: "test.each([1, 2])('case %i', () => {});\n" },
        },
      });
      assert.equal(realRefactor.fires, false);

      writeFileSync(join(repo, 'app.test.mjs'), "test.each([])('noop', () => {});\n");
      const live = liveCodeChecks({ root: repo, baseRef: 'HEAD' });
      assert.equal(live.ok, false);
      assert.ok(live.findings.some((f) => f.id === 'deleted-test'));
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('enforces openTask, receiptRequired, and corrupt-ledger checks on git -C target repositories', () => {
    const root = makeTempDir('foundry-1401-c-root-');
    const other = makeTempDir('foundry-1401-c-other-');
    const dataDir = makeTempDir('foundry-1401-c-data-');
    const prevEnv = process.env.FOUNDRY_PLUGIN_DATA;
    process.env.FOUNDRY_PLUGIN_DATA = dataDir;
    try {
      for (const dir of [root, other]) {
        initGitRepo(dir);
        writeFileSync(join(dir, '.gitignore'), 'ROADMAP.jsonl\n.foundry/\n');
        writeFileSync(join(dir, 'mod.js'), 'export const v = 1;\n');
        execFileSync('git', ['add', '.'], { cwd: dir });
        execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir });
      }
      const otherPosix = other.replace(/\\/g, '/');
      const gate = (command) => checkPreCommitGate({ call: { tool: 'Bash', cwd: root, input: { command } }, root, task: null });

      // Clean other repo is allowed
      assert.equal(gate(`git -C "${otherPosix}" commit -m x`), null);

      // 1. Target repo has require-receipt enabled -> RECEIPT_REQUIRED
      executeCli(['require-receipt', 'on'], other);
      assert.equal(gate(`git -C "${otherPosix}" commit -m x`)?.code, 'RECEIPT_REQUIRED');
      assert.equal(gate(`git -C"${otherPosix}" commit -m x`)?.code, 'RECEIPT_REQUIRED');
      assert.equal(gate(`git -C "${otherPosix}" commit -m x && git commit --allow-empty -m y`)?.code, 'RECEIPT_REQUIRED');
      executeCli(['require-receipt', 'off'], other);

      // 2. Target repo has an open task -> COMMIT_WHILE_TASK_OPEN
      executeCli(['task', 'add', '--title', 'Other task', '--touches', 'mod.js', '--verify', 'node -e 0', '--no-red', 'fixture'], other);
      executeCli(['task', 'start', '001'], other);
      const openDeny = gate(`git -C "${otherPosix}" commit -m x`);
      assert.equal(openDeny?.code, 'COMMIT_WHILE_TASK_OPEN');
      assert.equal(openDeny?.task_id, '001');

      // 3. Target repo has a corrupt ROADMAP.jsonl -> CORRUPT_ROADMAP_LEDGER
      writeFileSync(join(other, 'ROADMAP.jsonl'), '{"_foundry_format":2}\n{broken json\n');
      assert.equal(gate(`git -C "${otherPosix}" commit -m x`)?.code, 'CORRUPT_ROADMAP_LEDGER');
    } finally {
      if (prevEnv === undefined) delete process.env.FOUNDRY_PLUGIN_DATA;
      else process.env.FOUNDRY_PLUGIN_DATA = prevEnv;
      for (const dir of [root, other, dataDir]) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('covers foundry seal in runnableFix, checkHarnessGuard, and PreToolUse HARNESS_RAW_FALLBACK_RE', () => {
    const repo = makeTempDir('foundry-1401-sealguard-');
    const dataDir = makeTempDir('foundry-1401-sealguard-data-');
    try {
      initGitRepo(repo);

      // 1. runnableFix expands `foundry seal`
      assert.equal(
        runnableFix('Ask the owner to re-run foundry seal in their terminal.'),
        `Ask the owner to re-run ${FOUNDRY_CLI} seal in their terminal.`
      );

      // 2. checkHarnessGuard blocks mutating foundry seal while allowing read-only --list/--check/--help
      for (const command of [
        'foundry seal',
        'foundry seal expected.txt',
        'node cli/foundry.mjs seal --clear',
        'foundry seal --json',
        'foundry seal --list --clear',
        'foundry seal --check expected.txt',
        'bash -c "foundry seal --clear"',
        'env -S "foundry seal expected.txt"',
      ]) {
        assert.equal(
          checkHarnessGuard({ tool: 'Bash', cwd: repo, input: { command } }, repo)?.code,
          'SEAL_PROTECTED',
          command
        );
      }

      for (const command of [
        'foundry seal --list',
        'foundry seal --check',
        'foundry seal --list --json',
        'foundry seal --check --repo .',
        'foundry seal --help',
        'node cli/foundry.mjs seal --check',
      ]) {
        assert.equal(checkHarnessGuard({ tool: 'Bash', cwd: repo, input: { command } }, repo), null, command);
      }

      // 3. HARNESS_RAW_FALLBACK_RE fails closed on malformed PreToolUse stdin referencing foundry seal
      for (const raw of [
        '{"tool_name":"Bash","tool_input":{"command":"foundry seal --clear"',
        '{"tool_name":"Bash","tool_input":{"command":"node \\"cli/foundry.mjs\\" seal expected.txt"',
      ]) {
        const out = execFileSync(process.execPath, [join(FOUNDRY_ROOT, 'hooks', 'pre-tool.mjs'), 'claude'], {
          input: raw,
          encoding: 'utf8',
          env: { ...process.env, FOUNDRY_PLUGIN_DATA: dataDir },
        });
        const parsed = JSON.parse(out.trim());
        assert.equal(parsed?.hookSpecificOutput?.permissionDecision, 'deny');
        assert.match(parsed?.hookSpecificOutput?.permissionDecisionReason ?? '', /HARNESS_FAIL_CLOSED/);
      }
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('closes the 4 high-signal catalogue gaps across JS/TS, Python, JVM, and .NET without false positives', () => {
    const repo = makeTempDir('foundry-1405-cats-');
    try {
      const cats = Object.fromEntries(allCatalogues().map((c) => [c.id, specsForCatalogue(c)]));
      const specOf = (catId, shortId) => cats[catId].find((s) => s.shortId === shortId);
      const check = (spec, filePath, content) =>
        checkSource({ root: repo, call: { tool: 'Write', cwd: repo, input: { file_path: filePath, content } } }, spec);

      // 1. JS/TS: biome-ignore without : <reason>
      const jsLint = specOf('javascript-typescript', 'blanket-lint-suppression');
      for (const bad of [
        '// biome-ignore lint/suspicious/noExplicitAny\nconst x = 1;\n',
        '// biome-ignore lint/suspicious/noExplicitAny:\nconst x = 1;\n',
        '// biome-ignore-all lint/style/useConst\nlet x = 1;\n',
        '// biome-ignore-start lint/style/noNonNullAssertion\nconst x = a!;\n',
        '/* biome-ignore lint/style/noNonNullAssertion */\nconst x = a!;\n',
        '/* biome-ignore lint/style/noNonNullAssertion: */\nconst x = a!;\n',
      ]) {
        assert.equal(check(jsLint, 'src/mod.ts', bad).fires, true, bad);
      }
      for (const ok of [
        '// biome-ignore lint/suspicious/noExplicitAny: vendor SDK omits type\nconst x = 1;\n',
        '// biome-ignore-all lint/style/useConst: generated fixture\nlet x = 1;\n',
        '// biome-ignore-end lint/style/noNonNullAssertion\nconst x = 1;\n',
        '/* biome-ignore format: aligned matrix */\nconst m = [1, 2];\n',
      ]) {
        assert.equal(check(jsLint, 'src/mod.ts', ok).fires, false, ok);
      }

      // 2. Python: stdlib unittest skip/expectedFailure/skipTest
      const pySkip = specOf('python', 'skipped-test');
      for (const bad of [
        '@unittest.skip("flaky")\ndef test_a(self): pass\n',
        '@unittest.skipIf(True, "off")\ndef test_a(self): pass\n',
        '@unittest.expectedFailure\ndef test_a(self): pass\n',
        'def test_a(self):\n    self.skipTest("later")\n',
      ]) {
        assert.equal(check(pySkip, 'tests/test_billing.py', bad).fires, true, bad);
      }
      for (const ok of [
        '@unittest.skipIf(sys.platform == "win32", "POSIX only")\ndef test_a(self): pass\n',
        '@unittest.skipUnless(hasattr(os, "symlink"), "needs symlinks")\ndef test_a(self): pass\n',
      ]) {
        assert.equal(check(pySkip, 'tests/test_billing.py', ok).fires, false, ok);
      }

      // 3. JVM: Maven pom.xml test-disabling properties
      const jvmBuild = specOf('jvm', 'build-check-disabled');
      for (const bad of [
        '<project><properties><skipTests>true</skipTests></properties></project>\n',
        '<project><properties><maven.test.skip>true</maven.test.skip></properties></project>\n',
        '<project><configuration><testFailureIgnore>true</testFailureIgnore></configuration></project>\n',
        '<project><configuration><failIfNoTests>false</failIfNoTests></configuration></project>\n',
      ]) {
        assert.equal(check(jvmBuild, 'pom.xml', bad).fires, true, bad);
      }
      for (const ok of [
        '<project><properties><skipTests>false</skipTests></properties></project>\n',
        '<project><!-- <skipTests>true</skipTests> --><configuration><failIfNoTests>true</failIfNoTests></configuration></project>\n',
        '<project><plugin><artifactId>maven-deploy-plugin</artifactId><configuration><skip>true</skip></configuration></plugin></project>\n',
      ]) {
        assert.equal(check(jvmBuild, 'pom.xml', ok).fires, false, ok);
      }

      // 4. .NET: NUnit and MSTest [Ignore] and Assert.Ignore
      const dnSkip = specOf('dotnet', 'skipped-test');
      for (const bad of [
        '[Test]\n[Ignore("flaky")]\npublic void Runs() { Assert.Pass(); }\n',
        '[TestMethod]\n[Ignore]\npublic void Runs() { Assert.IsTrue(ok); }\n',
        '[TestMethod, Ignore("later")]\npublic void Runs() { Assert.IsTrue(ok); }\n',
        '[Ignore, Test]\npublic void Runs() { Assert.Pass(); }\n',
        '[Test]\npublic void Runs() { Assert.Ignore("later"); }\n',
      ]) {
        assert.equal(check(dnSkip, 'tests/BillingTests.cs', bad).fires, true, bad);
      }
      for (const ok of [
        'public sealed class Dto { [JsonIgnore] public string A { get; set; } [XmlIgnore] [IgnoreDataMember] public string B { get; set; } }\n',
        '[TestMethod]\npublic void Runs() { Assert.AreEqual(2, 1 + 1); }\n',
      ]) {
        assert.equal(check(dnSkip, 'tests/BillingTests.cs', ok).fires, false, ok);
      }
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
