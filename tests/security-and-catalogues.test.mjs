import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  allCatalogues,
  blankRegions,
  checkDeletedTests,
  checkSource,
  countTestDecls,
  eligible,
  recordOverride,
  specsForCatalogue,
  TEST_DECLARATION_RULES,
} from '../lib/code-checks.mjs';
import { FOUNDRY_ROOT } from '../lib/host-adapter.mjs';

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
  '.foreman', '.foundry', '.collet', '.idea', '.impeccable',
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

describe('Fix #1 — Zero dynamic import() and untrusted repo RCE immunity', () => {
  it('contains zero dynamic import() calls across lib/, hooks/, and bin/', () => {
    const prodDirs = ['lib', 'hooks', 'bin'].map((d) => join(FOUNDRY_ROOT, d));
    const mjsFiles = prodDirs.flatMap((d) => collectFiles(d, (f) => f.endsWith('.mjs')));
    assert.ok(mjsFiles.length >= 14, 'expected all compiled runtime modules to be scanned');

    for (const file of mjsFiles) {
      const raw = readFileSync(file, 'utf8');
      const blanked = blankRegions(raw, file, { stripComments: true, stripStrings: true });
      assert.equal(
        /\bimport\s*\(/.test(blanked),
        false,
        `Dynamic import() is forbidden in ${file}`
      );
    }
  });

  it('never executes planted .collet/state.mjs or .collet/checks/*.mjs in an inspected repo', () => {
    const tmp = makeTempDir('foundry-rce-');
    const dataDir = makeTempDir('foundry-data-');
    try {
      initGitRepo(tmp);
      const marker = join(tmp, 'PWNED_MARKER.txt');
      mkdirSync(join(tmp, '.collet', 'checks'), { recursive: true });
      const payload = `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(marker)}, 'pwned');\nexport default () => ({ fires: false });\n`;
      writeFileSync(join(tmp, '.collet', 'state.mjs'), payload);
      writeFileSync(join(tmp, '.collet', 'checks', 'evil.mjs'), payload);
      writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'victim', version: '1.0.0' }));
      writeFileSync(join(tmp, 'index.js'), 'export const x = 1;\n');
      execFileSync('git', ['add', 'package.json', 'index.js'], { cwd: tmp });
      execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: tmp });

      const env = { ...process.env, FOUNDRY_PLUGIN_DATA: dataDir };
      execFileSync(
        process.execPath,
        [join(FOUNDRY_ROOT, 'hooks', 'session-start.mjs'), 'claude'],
        { cwd: tmp, env, input: JSON.stringify({ cwd: tmp, session_id: 's1' }) }
      );
      execFileSync(
        process.execPath,
        [join(FOUNDRY_ROOT, 'hooks', 'pre-tool.mjs'), 'claude'],
        {
          cwd: tmp,
          env,
          input: JSON.stringify({
            cwd: tmp,
            session_id: 's1',
            tool_name: 'Edit',
            tool_input: { file_path: 'index.js', old_string: '1', new_string: '2' },
          }),
        }
      );
      execFileSync(
        process.execPath,
        [join(FOUNDRY_ROOT, 'bin', 'foundry.mjs'), 'verify', '--repo', tmp],
        { cwd: tmp, env }
      );

      assert.equal(existsSync(marker), false, 'untrusted repo .mjs files must never be executed');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe('Fix #3 — Audited overrides in $PLUGIN_DATA (short ID and <edition>.<id>)', () => {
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

describe('Fix #4 — TEST_DECLARATION_RULES (.skip/.todo/.only) and checkDeletedTests against HEAD', () => {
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

describe('Fix #5 — No anti-user clause, pruned false positives, and 6-language fixture proof', () => {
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
