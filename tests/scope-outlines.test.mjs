import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import {
  buildPlannedTouchesMiniMap,
  buildScopeOutlines,
  computeImpact,
  computeImpactMap,
  extractOutline,
  formatScopeOutlineBlock,
} from '../lib/impact.mjs';
import { repoHash } from '../lib/host-adapter.mjs';

const WORKTREE_ROOT = resolve(import.meta.dirname, '..');

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function initGitRepo(dir) {
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@foundry.local'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Foundry Test'], { cwd: dir });
}

function runCli(args, cwd, env = {}) {
  const out = execFileSync(process.execPath, [join(WORKTREE_ROOT, 'cli', 'foundry.mjs'), ...args], {
    cwd,
    env: { ...process.env, ...env },
    encoding: 'utf8',
  });
  return JSON.parse(out.trim());
}

function withPluginData(dataDir, fn) {
  const prev = process.env.FOUNDRY_PLUGIN_DATA;
  process.env.FOUNDRY_PLUGIN_DATA = dataDir;
  try {
    return fn();
  } finally {
    if (prev === undefined) delete process.env.FOUNDRY_PLUGIN_DATA;
    else process.env.FOUNDRY_PLUGIN_DATA = prev;
  }
}

function writeRepoFiles(repo, files) {
  for (const [rel, body] of Object.entries(files)) {
    const abs = join(repo, ...rel.split('/'));
    mkdirSync(resolve(abs, '..'), { recursive: true });
    writeFileSync(abs, body);
  }
  execFileSync('git', ['add', '.'], { cwd: repo });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: repo });
}

function runHook(hookFile, host, payload, cwd, env = {}) {
  return execFileSync(process.execPath, [join(WORKTREE_ROOT, 'hooks', hookFile), host], {
    cwd,
    input: JSON.stringify(payload),
    env: { ...process.env, ...env },
    encoding: 'utf8',
  });
}

describe('extractOutline multi-language line-indexed extraction', () => {
  it('extracts JS/TS exports, top-level functions, arrow functions, classes, and test blocks with 1-based line numbers', () => {
    const src = [
      '// function fakeInComment() {}',
      'export function alpha() { return 1; }',
      'async function helper() {}',
      'export class Engine {}',
      'const arrowFn = (x) => x + 1;',
      'export const LIMIT = 42;',
      "describe('suite one', () => {",
      "  it('nested ignored', () => {});",
      '});',
      "test('top level test', () => {});",
    ].join('\n');

    const jsRes = extractOutline('lib/demo.mjs', src);
    assert.equal(jsRes.lines, 10);
    assert.deepEqual(jsRes.entries, ['alpha:2-2', 'helper:3-3', 'Engine:4-4', 'arrowFn:5-5']);

    const testRes = extractOutline('tests/demo.test.mjs', src);
    assert.equal(testRes.lines, 10);
    assert.deepEqual(testRes.entries, [
      'alpha:2-2',
      'helper:3-3',
      'Engine:4-4',
      'arrowFn:5-5',
      'suite one:7-9',
      'top level test:10-10',
    ]);
  });

  it('extracts Rust, Go, Python, and Markdown outlines while ignoring fenced headings and comments', () => {
    const rs = [
      '// pub fn commented() {}',
      'pub mod core;',
      'pub struct Scene {',
      '  x: f32,',
      '}',
      'impl Scene {',
      '  pub fn method() {}',
      '}',
      'pub async fn render() {}',
      'fn internal_step() {}',
    ].join('\n');
    assert.deepEqual(extractOutline('src/main.rs', rs).entries, [
      'core:2-2',
      'Scene:3-5',
      'impl Scene:6-8',
      'render:9-9',
      'internal_step:10-10',
    ]);

    const go = [
      'package main',
      'type Engine struct{}',
      'func (e *Engine) Run() {}',
      'func helper() {}',
    ].join('\n');
    assert.deepEqual(extractOutline('main.go', go).entries, ['Engine:2-2', 'Run:3-3', 'helper:4-4']);

    const py = [
      '# def commented(): pass',
      'class Runner:',
      '    def method(self): pass',
      'async def fetch(): pass',
      'def _local(): pass',
    ].join('\n');
    assert.deepEqual(extractOutline('app.py', py).entries, ['Runner:2-3', 'fetch:4-4', '_local:5-5']);

    const md = [
      '# Architecture',
      'Intro',
      '```bash',
      '# not a heading inside fence',
      '## also inside fence',
      '```',
      '## Pipeline',
      '### Caching',
      '#### Level 4 ignored',
    ].join('\n');
    assert.deepEqual(extractOutline('docs/architecture.md', md).entries, [
      'Architecture:1-9',
      'Pipeline:7-9',
      'Caching:8-9',
    ]);
  });
});

describe('Scope outlines in impact --map, SessionStart, PreCompact, and task start/widen', () => {
  it('enforces minLines, maxChars, path traversal rejection, invisible-Unicode stripping, and hook integration', () => {
    const repo = makeTempDir('foundry-outlines-');
    const dataDir = makeTempDir('foundry-outlines-data-');
    const env = { FOUNDRY_PLUGIN_DATA: dataDir };

    try {
      initGitRepo(repo);
      mkdirSync(join(repo, 'src'), { recursive: true });
      mkdirSync(join(repo, 'docs'), { recursive: true });

      const pad = Array.from({ length: 155 }, (_, i) => `// pad ${i}`).join('\n');
      writeFileSync(join(repo, 'src', 'small.mjs'), 'export function tiny() { return 1; }\n');
      writeFileSync(
        join(repo, 'src', 'big.rs'),
        `${pad}\npub struct World {}\npub fn step_world() {}\nfn clamp_dt() {}\n`
      );
      writeFileSync(
        join(repo, 'docs', 'arch.md'),
        `# Arch\u200BDoc\n${pad}\n## Rendering\n### Shaders\n`
      );
      execFileSync('git', ['add', '.'], { cwd: repo });
      execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: repo });

      // 1. computeImpactMap includes Rust symbols + line-indexed outlines
      const prevData = process.env.FOUNDRY_PLUGIN_DATA;
      process.env.FOUNDRY_PLUGIN_DATA = dataDir;
      let mapRes;
      try {
        mapRes = computeImpactMap(repo, ['src/big.rs', 'src/small.mjs']);
      } finally {
        if (prevData === undefined) delete process.env.FOUNDRY_PLUGIN_DATA;
        else process.env.FOUNDRY_PLUGIN_DATA = prevData;
      }
      assert.deepEqual(mapRes.files['src/big.rs'], ['World', 'step_world']);
      assert.ok(mapRes.outlines['src/big.rs'].lines > 150);
      assert.deepEqual(mapRes.outlines['src/big.rs'].entries, ['World:156-156', 'step_world:157-157', 'clamp_dt:158-158']);

      // 2. buildScopeOutlines skips small files, globs, and ../ traversal; strips hidden Unicode
      const outlines = buildScopeOutlines(repo, ['src/small.mjs', 'src/*.rs', '../escape.mjs', 'src/big.rs', 'docs/arch.md']);
      assert.deepEqual(outlines.map((o) => o.file), ['src/big.rs', 'docs/arch.md']);
      const block = formatScopeOutlineBlock(repo, ['src/big.rs', 'docs/arch.md'], { maxChars: 1200 });
      assert.match(block, /Scope outlines \(name:start-end, jump with Read offset\/limit\):/);
      assert.match(block, /src\/big\.rs \(\d+L\): World:156-156, step_world:157-157, clamp_dt:158-158/);
      assert.match(block, /docs\/arch\.md \(\d+L\): ArchDoc:1-158, Rendering:157-158, Shaders:158-158/);
      assert.ok(!block.includes('\u200B'), 'must strip invisible Unicode from outline labels');
      assert.ok(block.length <= 1200, 'outline block must respect maxChars');

      // 3. task start & widen emit scope_outlines; SessionStart & PreCompact inject bounded outline
      runCli(
        [
          'task',
          'add',
          '--id',
          '501',
          '--title',
          'Outline test task',
          '--touches',
          'src/small.mjs,src/big.rs',
          '--verify',
          'node -e "process.exit(0)"',
        ],
        repo,
        env
      );
      const started = runCli(['task', 'start', '501'], repo, env);
      assert.equal(started.ok, true);
      assert.equal(started.scope_outlines.length, 1);
      assert.equal(started.scope_outlines[0].file, 'src/big.rs');

      const widened = runCli(['task', 'widen', '--add', 'docs/arch.md', '--why', 'update architecture doc'], repo, env);
      assert.equal(widened.ok, true);
      assert.equal(widened.scope_outlines.length, 1);
      assert.equal(widened.scope_outlines[0].file, 'docs/arch.md');

      const ssOut = runHook('session-start.mjs', 'claude', { cwd: repo, session_id: 'ss-outline' }, repo, env);
      assert.match(ssOut, /Scope outlines \(name:start-end, jump with Read offset\/limit\):/);
      assert.match(ssOut, /step_world:157-157/);
      assert.match(ssOut, /Rendering:157-158/);
      assert.doesNotMatch(ssOut, /tiny:1/, 'files <= 150 lines must not bloat SessionStart');

      const ssOff = runHook(
        'session-start.mjs',
        'claude',
        { cwd: repo, session_id: 'ss-outline-off' },
        repo,
        { ...env, FOUNDRY_SCOPE_OUTLINES: '0' }
      );
      assert.doesNotMatch(ssOff, /Scope outlines/);

      const pcOut = runHook('pre-compact.mjs', 'claude', { cwd: repo, session_id: 'pc-outline' }, repo, env);
      assert.match(pcOut, /Scope outlines \(name:start-end, jump with Read offset\/limit\):/);
      assert.match(pcOut, /step_world:157-157/);
      assert.match(pcOut, /Rendering:157-158/);
    } finally {
      rmSync(repo, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});

describe('impact callers for Rust and Go, JVM and .NET symbols, single outline copy on task start', () => {
  it('resolves Rust mod declarations and crate/super/self use paths, including grouped use trees', () => {
    const repo = makeTempDir('foundry-impact-rs-');
    const dataDir = makeTempDir('foundry-impact-rs-data-');
    try {
      initGitRepo(repo);
      writeRepoFiles(repo, {
        'Cargo.toml': '[package]\nname = "demo"\nversion = "0.1.0"\n',
        'src/lib.rs': 'pub mod engine;\nmod util;\nmod config;\n// use crate::ghost;\n',
        'src/util.rs':
          'pub fn clamp(x: f32) -> f32 { x }\npub fn lerp() {}\n#[cfg(test)]\nmod tests {\n    use super::*;\n    mod deeper {\n        use super::super::clamp;\n    }\n}\n',
        'src/config.rs': 'pub struct Config {}\n',
        'src/engine.rs':
          'mod physics;\nuse crate::{\n    util::{clamp, lerp as mix},\n    config::Config,\n};\npub struct Engine {}\n',
        'src/engine/physics.rs': 'use super::Engine;\nuse self::inner::Step;\nmod inner;\n',
        'src/engine/physics/inner.rs': 'pub struct Step;\nuse super::super::super::config;\n',
        'src/ghost.rs': 'pub fn ghost() {}\n',
        'tests/it.rs': 'mod common;\nuse crate::common::setup;\n',
        'tests/common/mod.rs': 'pub fn setup() {}\n',
      });
      withPluginData(dataDir, () => {
        const util = computeImpact(repo, 'src/util.rs');
        assert.equal(util.ok, true);
        assert.equal(util.callers_supported, true);
        assert.deepEqual(util.direct_callers, ['src/engine.rs', 'src/lib.rs']);

        const config = computeImpact(repo, 'src/config.rs');
        assert.deepEqual(config.direct_callers, ['src/engine.rs', 'src/engine/physics/inner.rs', 'src/lib.rs']);

        const engine = computeImpact(repo, 'src/engine.rs');
        assert.deepEqual(engine.direct_callers, ['src/engine/physics.rs', 'src/lib.rs']);

        const inner = computeImpact(repo, 'src/engine/physics/inner.rs');
        assert.deepEqual(inner.direct_callers, ['src/engine/physics.rs']);

        const common = computeImpact(repo, 'tests/common/mod.rs');
        assert.deepEqual(common.direct_callers, ['tests/it.rs']);

        const ghost = computeImpact(repo, 'src/ghost.rs');
        assert.deepEqual(ghost.direct_callers, [], 'commented-out use paths must not count');

        const lib = computeImpact(repo, 'src/lib.rs');
        assert.deepEqual(
          lib.direct_callers,
          [],
          'super inside an inline test module means the file itself, and crate:: in tests/ means the test crate'
        );
      });
    } finally {
      rmSync(repo, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it('resolves Go module-relative package imports and same-package test files', () => {
    const repo = makeTempDir('foundry-impact-go-');
    const dataDir = makeTempDir('foundry-impact-go-data-');
    try {
      initGitRepo(repo);
      writeRepoFiles(repo, {
        'go.mod': 'module example.com/demo\n\ngo 1.22\n',
        'main.go':
          'package main\n\nimport (\n\t"fmt"\n\tu "example.com/demo/pkg/util"\n\t// "example.com/demo/pkg/ghost"\n)\n\nfunc main() { fmt.Println(u.Clamp(1)) }\n',
        'cmd/tool/main.go': 'package main\n\nimport "example.com/demo/pkg/util"\n\nfunc main() { util.Clamp(2) }\n',
        'pkg/util/util.go': 'package util\n\nfunc Clamp(x int) int { return x }\n',
        'pkg/util/extra.go': 'package util\n\nfunc Extra() {}\n',
        'pkg/util/util_test.go': 'package util\n\nimport "testing"\n\nfunc TestClamp(t *testing.T) {}\n',
        'pkg/ghost/ghost.go': 'package ghost\n\nfunc Ghost() {}\n',
        'other/othermod/go.mod': 'module example.com/other\n',
        'other/othermod/x.go': 'package x\n\nimport "example.com/demo/pkg/util"\n',
      });
      withPluginData(dataDir, () => {
        const util = computeImpact(repo, 'pkg/util/util.go');
        assert.equal(util.callers_supported, true);
        assert.deepEqual(util.direct_callers, ['cmd/tool/main.go', 'main.go', 'pkg/util/util_test.go']);
        assert.ok(util.related_tests.includes('pkg/util/util_test.go'));

        const extra = computeImpact(repo, 'pkg/util/extra.go');
        assert.deepEqual(extra.direct_callers, ['cmd/tool/main.go', 'main.go', 'pkg/util/util_test.go']);

        const ghost = computeImpact(repo, 'pkg/ghost/ghost.go');
        assert.deepEqual(ghost.direct_callers, [], 'commented-out imports must not count');
      });
    } finally {
      rmSync(repo, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it('extracts JVM and .NET symbols and outlines, reports callers_supported per target, and drops duplicate mini-map outlines', () => {
    const java = [
      '/* public class Commented {} */',
      'package demo;',
      '',
      '@Service',
      'public final class Engine {',
      '    private int count;',
      '    public Engine(int count) {}',
      '    public static <T> List<T> run(T input) { return null; }',
      '    private void helper() {}',
      '    // public void commented() {}',
      '}',
      'interface Hidden {}',
      'public enum Mode { ON, OFF }',
      'public record Point(int x, int y) {}',
    ].join('\n');
    assert.deepEqual(extractOutline('src/main/java/demo/Engine.java', java).entries, [
      'Engine:5-11',
      'Engine:7-7',
      'run:8-8',
      'helper:9-9',
      'Hidden:12-12',
      'Mode:13-13',
      'Point:14-14',
    ]);

    const kotlin = [
      'package demo',
      'data class User(val name: String)',
      'private fun secret() {}',
      'fun greet(user: User): String = user.name',
      'object Registry {',
      '    fun <T> register(item: T) {}',
      '    internal fun hidden() {}',
      '}',
      'sealed interface Shape',
      'fun String.shout() = uppercase()',
    ].join('\n');
    assert.deepEqual(extractOutline('src/main/kotlin/demo/User.kt', kotlin).entries, [
      'User:2-2',
      'secret:3-3',
      'greet:4-4',
      'Registry:5-8',
      'register:6-6',
      'hidden:7-7',
      'Shape:9-9',
      'shout:10-10',
    ]);

    const cs = [
      'namespace Demo.Core',
      '{',
      '    public sealed partial class Engine : IEngine',
      '    {',
      '        public Engine() {}',
      '        public async Task<int> RunAsync(int x) { return x; }',
      '        internal void Helper() {}',
      '        public int Count { get; set; }',
      '    }',
      '    public interface IEngine {}',
      '    internal struct Cache {}',
      '    public record Point(int X, int Y);',
      '}',
    ].join('\n');
    assert.deepEqual(extractOutline('src/Engine.cs', cs).entries, [
      'Engine:3-9',
      'Engine:5-5',
      'RunAsync:6-6',
      'Helper:7-7',
      'IEngine:10-10',
      'Cache:11-11',
      'Point:12-12',
    ]);

    const repo = makeTempDir('foundry-impact-jvm-');
    const dataDir = makeTempDir('foundry-impact-jvm-data-');
    try {
      initGitRepo(repo);
      writeRepoFiles(repo, {
        'src/main/java/demo/Engine.java': java,
        'src/main/kotlin/demo/User.kt': kotlin,
        'build.gradle.kts': 'plugins { kotlin("jvm") }\ninclude("**/*.kt")\nfun configureBuild() {}\n',
        'tools/gen.go': 'package main\n\nfunc main() {}\n',
        'src/Engine.cs': cs,
        'src/app.mjs': "import { x } from './dep.mjs';\nexport function app() {}\n",
        'src/dep.mjs': 'export const x = 1;\n',
      });
      withPluginData(dataDir, () => {
        const map = computeImpactMap(repo, ['src/**', 'build.gradle.kts']);
        assert.deepEqual(map.files['src/main/java/demo/Engine.java'], ['Engine', 'Mode', 'Point', 'run']);
        assert.deepEqual(map.files['src/main/kotlin/demo/User.kt'], ['Registry', 'Shape', 'User', 'greet', 'register', 'shout']);
        assert.deepEqual(map.files['build.gradle.kts'], ['configureBuild']);
        assert.deepEqual(map.files['src/Engine.cs'], ['Engine', 'IEngine', 'Point', 'RunAsync']);
        assert.deepEqual(map.outlines['src/Engine.cs'].entries.slice(0, 2), ['Engine:3-9', 'Engine:5-5']);

        const javaImpact = computeImpact(repo, 'src/main/java/demo/Engine.java');
        assert.equal(javaImpact.ok, true);
        assert.equal(javaImpact.callers_supported, false);
        assert.deepEqual(javaImpact.exported_symbols, ['Engine', 'Mode', 'Point', 'run']);

        const goNoModule = computeImpact(repo, 'tools/gen.go');
        assert.equal(goNoModule.callers_supported, false, 'Go callers need a go.mod above the target');

        const multi = computeImpact(repo, ['src/dep.mjs', 'src/Engine.cs']);
        assert.deepEqual(multi.callers_supported, { 'src/dep.mjs': true, 'src/Engine.cs': false });
        assert.deepEqual(
          multi.per_target.map((p) => [p.target, p.callers_supported]),
          [
            ['src/dep.mjs', true],
            ['src/Engine.cs', false],
          ]
        );
        assert.deepEqual(multi.direct_callers, ['src/app.mjs']);

        const mini = buildPlannedTouchesMiniMap(repo, ['src/Engine.cs', 'src/app.mjs']);
        assert.deepEqual(Object.keys(mini.files).sort(), ['src/Engine.cs', 'src/app.mjs']);
        assert.equal('outlines' in mini, false, 'task start emits outlines once, in scope_outlines');
      });

      const pad = Array.from({ length: 155 }, (_, i) => `// pad ${i}`).join('\n');
      writeFileSync(join(repo, 'src', 'Big.java'), `${pad}\npublic class Big {\n    public void go() {}\n}\n`);
      const outlines = buildScopeOutlines(repo, ['src/Big.java']);
      assert.deepEqual(outlines.map((o) => [o.file, o.entries]), [['src/Big.java', ['Big:156-158', 'go:157-157']]]);
    } finally {
      rmSync(repo, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});

describe('Outline entries carry start-end spans that match Read offset/limit', () => {
  it('ends each entry at its last body line across braces, closers, comments, and Python docstrings', () => {
    const js = [
      '/**',
      ' * Doc.',
      ' */',
      'export function build(a,',
      '  b) {',
      '  if (a) {',
      '    return b;',
      '  }',
      '',
      '  // trailing note',
      '  return a;',
      '}',
      '',
      '// between',
      'export const run = async (x) => {',
      '  await x;',
      '};',
      'run(1);',
      'export class Box {',
      '  open() {}',
      '}',
      '',
    ].join('\n');
    assert.deepEqual(extractOutline('lib/build.mjs', js).entries, ['build:4-12', 'run:15-17', 'Box:19-21']);

    const py = [
      'def load(path,',
      '         mode):',
      '    """Read.',
      '',
      'Long text at column zero.',
      '"""',
      '    return path',
      '',
      '# section',
      'class Store:',
      '    pass',
      'VALUE = 1',
    ].join('\n');
    assert.deepEqual(extractOutline('app/store.py', py).entries, ['load:1-7', 'Store:10-11']);
  });

  it('keeps true spans when sampling a large file, fits maxChars, and drops v3 cached outlines', () => {
    const repo = makeTempDir('foundry-spans-');
    const dataDir = makeTempDir('foundry-spans-data-');
    try {
      initGitRepo(repo);
      const many = Array.from({ length: 40 }, (_, n) => `function f${n}() {\n  return ${n};\n}`).join('\n\n');
      writeRepoFiles(repo, { 'src/many.mjs': many });

      const [item] = buildScopeOutlines(repo, ['src/many.mjs']);
      assert.equal(item.lines, 159);
      assert.equal(item.total_entries, 40);
      assert.equal(item.entries.length, 15);
      assert.deepEqual(item.entries.slice(0, 3), ['f0:1-3', 'f3:13-15', 'f6:25-27']);
      assert.equal(item.entries.at(-1), 'f39:157-159');

      const tight = buildScopeOutlines(repo, ['src/many.mjs'], { maxChars: 80 });
      assert.deepEqual(tight, [{ file: 'src/many.mjs', lines: 159, entries: ['f0:1-3', 'f13:53-55', 'f26:105-107', 'f39:157-159'], total_entries: 40 }]);
      assert.deepEqual(buildScopeOutlines(repo, ['src/many.mjs'], { maxChars: 40 }), []);

      const block = formatScopeOutlineBlock(repo, ['src/many.mjs'], { maxChars: 140 });
      assert.equal(
        block,
        'Scope outlines (name:start-end, jump with Read offset/limit):\n- src/many.mjs (159L): f0:1-3, f13:53-55, f26:105-107, f39:157-159 (+36 more)'
      );

      const blob = execFileSync('git', ['hash-object', 'src/many.mjs'], { cwd: repo, encoding: 'utf8' }).trim();
      mkdirSync(join(dataDir, 'impact'), { recursive: true });
      writeFileSync(
        join(dataDir, 'impact', `${repoHash(resolve(repo))}.json`),
        JSON.stringify({
          version: 3,
          files: { 'src/many.mjs': { blob_sha: blob, specifiers: [], symbols: [], lines: 159, outline: ['f0:1'] } },
        })
      );
      const map = withPluginData(dataDir, () => computeImpactMap(repo, ['src/many.mjs']));
      assert.equal(map.cache.hits, 0, 'a version 3 index must be rebuilt');
      assert.equal(map.outlines['src/many.mjs'].entries[0], 'f0:1-3');
    } finally {
      rmSync(repo, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});
