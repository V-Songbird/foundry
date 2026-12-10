import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import {
  buildScopeOutlines,
  computeImpactMap,
  extractOutline,
  formatScopeOutlineBlock,
} from '../lib/impact.mjs';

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
  const out = execFileSync(process.execPath, [join(WORKTREE_ROOT, 'bin', 'foundry.mjs'), ...args], {
    cwd,
    env: { ...process.env, ...env },
    encoding: 'utf8',
  });
  return JSON.parse(out.trim());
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
    assert.deepEqual(jsRes.entries, ['alpha:2', 'helper:3', 'Engine:4', 'arrowFn:5']);

    const testRes = extractOutline('tests/demo.test.mjs', src);
    assert.equal(testRes.lines, 10);
    assert.deepEqual(testRes.entries, [
      'alpha:2',
      'helper:3',
      'Engine:4',
      'arrowFn:5',
      'suite one:7',
      'top level test:10',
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
      'core:2',
      'Scene:3',
      'impl Scene:6',
      'render:9',
      'internal_step:10',
    ]);

    const go = [
      'package main',
      'type Engine struct{}',
      'func (e *Engine) Run() {}',
      'func helper() {}',
    ].join('\n');
    assert.deepEqual(extractOutline('main.go', go).entries, ['Engine:2', 'Run:3', 'helper:4']);

    const py = [
      '# def commented(): pass',
      'class Runner:',
      '    def method(self): pass',
      'async def fetch(): pass',
      'def _local(): pass',
    ].join('\n');
    assert.deepEqual(extractOutline('app.py', py).entries, ['Runner:2', 'fetch:4', '_local:5']);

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
      'Architecture:1',
      'Pipeline:7',
      'Caching:8',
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
      assert.deepEqual(mapRes.outlines['src/big.rs'].entries, ['World:156', 'step_world:157', 'clamp_dt:158']);

      // 2. buildScopeOutlines skips small files, globs, and ../ traversal; strips hidden Unicode
      const outlines = buildScopeOutlines(repo, ['src/small.mjs', 'src/*.rs', '../escape.mjs', 'src/big.rs', 'docs/arch.md']);
      assert.deepEqual(outlines.map((o) => o.file), ['src/big.rs', 'docs/arch.md']);
      const block = formatScopeOutlineBlock(repo, ['src/big.rs', 'docs/arch.md'], { maxChars: 1200 });
      assert.match(block, /Scope outlines \(jump with Read offset\/limit\):/);
      assert.match(block, /src\/big\.rs \(\d+L\): World:156, step_world:157, clamp_dt:158/);
      assert.match(block, /docs\/arch\.md \(\d+L\): ArchDoc:1, Rendering:157, Shaders:158/);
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
      assert.match(ssOut, /Scope outlines \(jump with Read offset\/limit\):/);
      assert.match(ssOut, /step_world:157/);
      assert.match(ssOut, /Rendering:157/);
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
      assert.match(pcOut, /Scope outlines \(jump with Read offset\/limit\):/);
      assert.match(pcOut, /step_world:157/);
      assert.match(pcOut, /Rendering:157/);
    } finally {
      rmSync(repo, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});
