import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import { executeCli } from '../cli/foundry.mjs';
import { AGENT_MARKERS as CODE_CHECK_AGENT_MARKERS, checkLiveScope } from '../lib/code-checks.mjs';
import { removeSessionSidecars } from '../lib/compressor.mjs';
import { checkFoundryPackage } from '../lib/doctor-hooks.mjs';
import { AGENT_MARKERS as HOST_AGENT_MARKERS, FOUNDRY_CLI, FOUNDRY_ROOT } from '../lib/host-adapter.mjs';
import { closeInFlight, evaluateLoopMeter as evaluateLoopMeterFromLedger, markCloseInFlight, recordVerificationRun as recordVerificationRunFromLedger, treeState } from '../lib/ledger.mjs';
import {
  clearTaskProof,
  computeErrorFingerprint,
  evaluateLoopMeter,
  hasRealErrorSignal,
  isSilentProbeFailure,
  isTaskVerifyCommand,
  readTaskProof,
  recordVerificationRun,
  writeTaskProof,
} from '../lib/loop-meter.mjs';
import { formatActiveTaskContext, openTask } from '../lib/roadmap-reader.mjs';

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function runHook(hookFile, host, payload, env, cwd) {
  return execFileSync(process.execPath, [join(FOUNDRY_ROOT, 'hooks', hookFile), host], {
    cwd,
    env,
    encoding: 'utf8',
    input: JSON.stringify(payload),
  });
}

function withActiveTask(fn, { noRed = 'fixture' } = {}) {
  const repo = makeTempDir('foundry-ergo-');
  const dataDir = makeTempDir('foundry-ergo-data-');
  const prevEnv = process.env.FOUNDRY_PLUGIN_DATA;
  process.env.FOUNDRY_PLUGIN_DATA = dataDir;
  const env = { ...process.env, FOUNDRY_PLUGIN_DATA: dataDir };
  try {
    execFileSync('git', ['init', '-q'], { cwd: repo });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
    execFileSync('git', ['config', 'user.name', 'Foundry Test'], { cwd: repo });
    writeFileSync(join(repo, 'app.js'), 'export const n = 1;\n');
    execFileSync('git', ['add', 'app.js'], { cwd: repo });
    execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: repo });
    const added = executeCli(
      ['task', 'add', '--title', 'Touch app', '--touches', 'app.js', '--verify', 'node -e "process.exit(0)"', ...(noRed ? ['--no-red', noRed] : [])],
      repo
    );
    assert.equal(added.exitCode, 0);
    assert.equal(executeCli(['task', 'start', added.payload.entry.id], repo).exitCode, 0);
    fn({ repo, env });
  } finally {
    if (prevEnv === undefined) delete process.env.FOUNDRY_PLUGIN_DATA;
    else process.env.FOUNDRY_PLUGIN_DATA = prevEnv;
    rmSync(repo, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
  }
}

describe('hook ergonomics', () => {
  it('SessionStart names the runnable CLI for active-task commands, never a bare `foundry task`', () => {
    withActiveTask(({ repo, env }) => {
      const out = runHook('session-start.mjs', 'claude', { cwd: repo, session_id: 's-ergo', source: 'startup' }, env, repo);
      const ctx = JSON.parse(out).hookSpecificOutput.additionalContext;
      assert.match(ctx, /FOUNDRY TASK ACTIVE/);
      assert.ok(ctx.includes(`${FOUNDRY_CLI} task widen`), 'widen command must use the runnable CLI path');
      assert.ok(ctx.includes(`${FOUNDRY_CLI} task close`), 'close command must use the runnable CLI path');
      assert.doesNotMatch(ctx, /`foundry task/, 'bare `foundry task` fails on marketplace installs');
    });
  });

  it('Stop OPEN_TASK_UNCLOSED tells the agent to run task close directly, not verify[] first', () => {
    withActiveTask(({ repo, env }) => {
      writeFileSync(join(repo, 'app.js'), 'export const n = 2;\n');
      const out = runHook('stop.mjs', 'claude', { cwd: repo, session_id: 's-ergo-stop', hook_event_name: 'Stop' }, env, repo);
      const reason = JSON.parse(JSON.parse(out).reason);
      assert.equal(reason.code, 'OPEN_TASK_UNCLOSED');
      assert.ok(reason.fix.includes(`${FOUNDRY_CLI} task close`), 'fix must name the runnable close command');
      assert.doesNotMatch(reason.fix, /Run verify\[\] commands/, 'close runs verify[] itself; a separate run doubles test time');
    });
  });

  it('Stop stays quiet while a task close is running, and blocks again once it ends', () => {
    withActiveTask(({ repo, env }) => {
      writeFileSync(join(repo, 'app.js'), 'export const n = 2;\n');
      const stop = (sid) => runHook('stop.mjs', 'claude', { cwd: repo, session_id: sid, hook_event_name: 'Stop' }, env, repo);
      const release = markCloseInFlight(repo);
      try {
        assert.equal(stop('s-close-running'), '', 'a close in flight must not be reported as unclosed');
      } finally {
        release();
      }
      assert.equal(closeInFlight(repo), false);
      assert.equal(JSON.parse(JSON.parse(stop('s-close-done')).reason).code, 'OPEN_TASK_UNCLOSED');
    });
  });

  it('Stop skips a turn that launched background shell work, but not one whose launch came before the last user message', () => {
    withActiveTask(({ repo, env }) => {
      writeFileSync(join(repo, 'app.js'), 'export const n = 2;\n');
      const transcript = join(repo, '..', `${repo.split(/[\\/]/).pop()}-t.jsonl`);
      const bgCall = { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'node --test', run_in_background: true } }] } };
      const human = { type: 'user', message: { content: 'carry on' } };
      const reply = { type: 'assistant', message: { content: [{ type: 'text', text: 'Close is running in the background.' }] } };
      const stop = (rows) => {
        writeFileSync(transcript, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
        return runHook('stop.mjs', 'claude', { cwd: repo, session_id: `s-bg-${rows.length}`, hook_event_name: 'Stop', transcript_path: transcript }, env, repo);
      };
      try {
        assert.equal(stop([human, bgCall, reply]), '', 'this turn launched background work');
        assert.equal(JSON.parse(JSON.parse(stop([bgCall, human, reply, reply])).reason).code, 'OPEN_TASK_UNCLOSED');
      } finally {
        rmSync(transcript, { force: true });
      }
    });
  });

  it('Antigravity read-only subagents get no SessionStart injection; other subagents keep the brief', () => {
    withActiveTask(({ repo, env }) => {
      const base = { conversationId: 'sub-1', rootConversationId: 'root-1', workspacePaths: [repo] };
      for (const agent_type of ['explore', 'Plan', 'research']) {
        const out = runHook('session-start.mjs', 'antigravity', { ...base, agent_type }, env, repo);
        assert.deepEqual(JSON.parse(out), {}, `${agent_type} subagent must receive 0 tokens`);
      }
      const general = JSON.parse(runHook('session-start.mjs', 'antigravity', { ...base, agent_type: 'general-purpose' }, env, repo));
      assert.ok(general.injectSteps?.length, 'a writing subagent still receives the ruleset and brief');
      const root = JSON.parse(
        runHook('session-start.mjs', 'antigravity', { conversationId: 'root-1', rootConversationId: 'root-1', workspacePaths: [repo], agent_type: 'explore' }, env, repo)
      );
      assert.ok(root.injectSteps?.length, 'a root conversation is never treated as a read-only subagent');
    });
  });

  it('hot hooks load loop-meter.mjs and impact.mjs only on demand, and post-tool never loads ledger.mjs', () => {
    const post = readFileSync(join(FOUNDRY_ROOT, 'hooks', 'post-tool.mjs'), 'utf8');
    const start = readFileSync(join(FOUNDRY_ROOT, 'hooks', 'session-start.mjs'), 'utf8');
    assert.doesNotMatch(post, /\bimport\s*\(?['"][^'"]*ledger\.mjs['"]/, 'post-tool must not load ledger.mjs statically or dynamically');
    assert.doesNotMatch(post, /^import [^;]*from '\.\.\/lib\/loop-meter\.mjs'/m, 'a Read or zero-config run must not parse loop-meter.mjs');
    assert.doesNotMatch(start, /^import [^;]*from '\.\.\/lib\/impact\.mjs'/m, 'a SessionStart with no open task must not parse impact.mjs');
    assert.match(post, /await import\('\.\.\/lib\/loop-meter\.mjs'\)/);
    assert.match(start, /await import\('\.\.\/lib\/impact\.mjs'\)/);
  });

  it('Stop parses ledger.mjs and code-checks.mjs only after an open task passes the question filter', () => {
    const stop = readFileSync(join(FOUNDRY_ROOT, 'hooks', 'stop.mjs'), 'utf8');
    assert.doesNotMatch(stop, /^import [^;]*from '\.\.\/lib\/(?:ledger|code-checks)\.mjs'/m);
    assert.match(stop, /import \{[^}]*\bopenTask\b[^}]*\} from '\.\.\/lib\/roadmap-reader\.mjs'/);
    const at = (needle) => stop.indexOf(needle);
    assert.ok(at("await import('../lib/ledger.mjs')") > at('isAskingUserQuestion(host, event)'), 'ledger loads after the question filter');
    assert.ok(at("await import('../lib/code-checks.mjs')") > at('isAskingUserQuestion(host, event)'), 'code-checks loads after the question filter');
  });

  it('receipt-format decouples from code-checks and PreCompact lazy-loads compressor, roadmap-reader, ledger, and impact', () => {
    const receiptFormatSrc = readFileSync(join(FOUNDRY_ROOT, 'lib', 'receipt-format.mjs'), 'utf8');
    assert.doesNotMatch(receiptFormatSrc, /code-checks\.mjs/);
    assert.match(receiptFormatSrc, /from '\.\/host-adapter\.mjs'/);
    assert.deepEqual(HOST_AGENT_MARKERS, CODE_CHECK_AGENT_MARKERS);

    const preCompactSrc = readFileSync(join(FOUNDRY_ROOT, 'hooks', 'pre-compact.mjs'), 'utf8');
    assert.doesNotMatch(preCompactSrc, /^import [^;]*from '\.\.\/lib\/(?:ledger|impact|compressor|roadmap-reader)\.mjs'/m);
    assert.match(preCompactSrc, /import\('\.\.\/lib\/ledger\.mjs'\)/);
    assert.match(preCompactSrc, /import\('\.\.\/lib\/impact\.mjs'\)/);

    const traceDir = makeTempDir('foundry-precompact-trace-');
    const idleRepo = makeTempDir('foundry-precompact-idle-');
    try {
      const preloadPath = join(traceDir, 'trace.mjs');
      writeFileSync(
        preloadPath,
        [
          "import fs from 'node:fs';",
          "import module from 'node:module';",
          'const modLog = process.env.FOUNDRY_MOD_LOG;',
          'module.registerHooks({',
          '  load(url, ctx, next) {',
          '    if (modLog) fs.appendFileSync(modLog, url + "\\n");',
          '    return next(url, ctx);',
          '  },',
          '});',
        ].join('\n')
      );
      const preloadUrl = pathToFileURL(preloadPath).href;
      const runTraced = (args, stdin, label, extraEnv = {}) => {
        const modLog = join(traceDir, `${label}.mods.log`);
        const res = spawnSync(process.execPath, ['--import', preloadUrl, ...args], {
          cwd: idleRepo,
          env: { ...process.env, FOUNDRY_MOD_LOG: modLog, ...extraEnv },
          encoding: 'utf8',
          input: stdin,
        });
        assert.equal(res.status, 0, `${label}: ${res.stderr}`);
        const mods = readFileSync(modLog, 'utf8')
          .split(/\r?\n/)
          .filter(Boolean)
          .map((u) => u.replace(/\\/g, '/').split('/').pop());
        return { stdout: res.stdout, mods };
      };

      const rf = runTraced(['--input-type=module', '-e', `import ${JSON.stringify(pathToFileURL(join(FOUNDRY_ROOT, 'lib', 'receipt-format.mjs')).href)}`], '', 'rf');
      assert.equal(rf.mods.includes('code-checks.mjs'), false, JSON.stringify(rf.mods));
      assert.equal(rf.mods.includes('host-adapter.mjs'), true, JSON.stringify(rf.mods));

      const disabled = runTraced([join(FOUNDRY_ROOT, 'hooks', 'pre-compact.mjs'), 'claude'], JSON.stringify({ cwd: idleRepo, session_id: 's-dis' }), 'disabled', {
        FOUNDRY_DISABLE: '1',
      });
      assert.equal(disabled.stdout, '');
      assert.equal(
        disabled.mods.some((m) => /^(?:compressor|roadmap-reader|ledger|impact|code-checks)\.mjs$/.test(m)),
        false,
        JSON.stringify(disabled.mods)
      );

      const idle = runTraced([join(FOUNDRY_ROOT, 'hooks', 'pre-compact.mjs'), 'claude'], JSON.stringify({ cwd: idleRepo, session_id: 's-idle' }), 'idle');
      assert.match(idle.stdout, /\[KERNEL:COMPACT\]/);
      assert.equal(idle.mods.some((m) => /^(?:ledger|impact|code-checks)\.mjs$/.test(m)), false, JSON.stringify(idle.mods));

      withActiveTask(({ repo, env }) => {
        const active = runTraced([join(FOUNDRY_ROOT, 'hooks', 'pre-compact.mjs'), 'claude'], JSON.stringify({ cwd: repo, session_id: 's-active' }), 'active', env);
        assert.match(active.stdout, /Active Foundry task \[001\]: Touch app/);
        assert.equal(active.mods.includes('ledger.mjs'), true, JSON.stringify(active.mods));
        const noOutlines = runTraced([join(FOUNDRY_ROOT, 'hooks', 'pre-compact.mjs'), 'claude'], JSON.stringify({ cwd: repo, session_id: 's-no-outlines' }), 'active-no-outlines', {
          ...env,
          FOUNDRY_SCOPE_OUTLINES: '0',
        });
        assert.match(noOutlines.stdout, /Active Foundry task \[001\]: Touch app/);
        assert.match(noOutlines.stdout, /Proof: no-red \(fixture\) at close/);
      });
    } finally {
      rmSync(traceDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      rmSync(idleRepo, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it('checkLiveScope reads the treeState it is handed and reaches the same verdict as its own git calls', () => {
    withActiveTask(({ repo }) => {
      writeFileSync(join(repo, 'app.js'), 'export const n = 2;\n');
      writeFileSync(join(repo, 'stray.js'), 'export const s = 1;\n');
      const task = openTask(repo);
      const state = treeState(repo, task.base_head);
      const own = checkLiveScope({ root: repo, task });
      const shared = checkLiveScope({ root: repo, task, state });
      assert.deepEqual(own.outside, ['stray.js']);
      assert.deepEqual(shared.outside, own.outside);
      assert.equal(shared.fires, true);
      const fake = checkLiveScope({ root: repo, task, state: { ...state, changedFiles: ['app.js'] } });
      assert.equal(fake.fires, false, 'the handed state is what the verdict reads');
      const other = checkLiveScope({ root: repo, task, state: { ...state, base_head: 'f'.repeat(40) } });
      assert.deepEqual(other.outside, ['stray.js'], 'a state taken against another base is ignored');
    });
  });

  it('Claude PostToolUse Bash still records a verify[] run for the open task', () => {
    withActiveTask(({ repo, env }) => {
      const out = runHook(
        'post-tool.mjs',
        'claude',
        {
          cwd: repo,
          session_id: 's-ergo-verify',
          hook_event_name: 'PostToolUse',
          tool_name: 'Bash',
          tool_input: { command: 'node -e "process.exit(0)"' },
          tool_response: { stdout: '', stderr: '', interrupted: false },
        },
        env,
        repo
      );
      assert.equal(out.trim(), '', 'clean non-verbose PostToolUse should emit no JSON wrapper');
      const status = executeCli(['task', 'status'], repo);
      assert.equal(status.exitCode, 0);
      assert.equal(status.payload.verification?.all_verified, true, 'the verify[] step must be sealed as verified');
      assert.equal(status.payload.verification?.steps?.[0]?.status, 'verified');
    });
  });

  it('PostToolUse reads the open task through roadmap-reader', () => {
    const src = readFileSync(join(FOUNDRY_ROOT, 'hooks', 'post-tool.mjs'), 'utf8');
    assert.match(src, /import \{[^}]*\bopenTask\b[^}]*\} from '\.\.\/lib\/roadmap-reader\.mjs'/);
  });
});

describe('active-task context', () => {
  const contexts = (repo, env) => {
    const ctx = (raw) => JSON.parse(raw).hookSpecificOutput.additionalContext;
    return {
      session: ctx(runHook('session-start.mjs', 'claude', { cwd: repo, session_id: 's-ctx', source: 'startup' }, env, repo)),
      compact: runHook('pre-compact.mjs', 'claude', { cwd: repo, session_id: 's-ctx' }, env, repo),
      subagent: ctx(runHook('subagent-start.mjs', 'claude', { cwd: repo, agent_type: 'general-purpose' }, env, repo)),
    };
  };

  it('every hook and task status state the no-red reason a task declared', () => {
    withActiveTask(({ repo, env }) => {
      const { session, compact, subagent } = contexts(repo, env);
      assert.ok(session.includes('\nProof: no-red (docs only) at close; checkpoint commits stay unverified\n'));
      assert.ok(compact.includes('\nProof: no-red (docs only) at close'));
      assert.ok(subagent.includes('ACTIVE TASK [001]: Touch app | writable: app.js | proof: no-red (docs only)'));
      assert.equal(executeCli(['task', 'status'], repo).payload.active_task.no_red, 'docs only');
    }, { noRed: 'docs only' });
  });

  it('every hook states red+frozen proof for a task without no-red', () => {
    withActiveTask(({ repo, env }) => {
      const { session, compact, subagent } = contexts(repo, env);
      assert.ok(session.includes('\nProof: red+frozen at close; checkpoint commits stay unverified\n'));
      assert.ok(compact.includes('\nverify steps: node -e "process.exit(0)" (pending)\nProof: red+frozen at close'));
      assert.ok(subagent.endsWith('ACTIVE TASK [001]: Touch app | writable: app.js | proof: red+frozen'));
      const defer = '\nDo not pre-run the full verify[] before close; run a targeted test only to debug a failure.';
      assert.ok(session.includes(`(runs verify[] itself).${defer}`), 'session context defers verify[] to close');
      assert.ok(compact.includes(`Proof: red+frozen at close${defer}`), 'compact summary defers verify[] to close');
      assert.equal('no_red' in executeCli(['task', 'status'], repo).payload.active_task, false);
    }, { noRed: null });
  });

  it('strips and reports hidden characters in no_red in all three variants', () => {
    const task = { id: '9', title: 'T', planned_touches: ['a.js'], verify: ['node -v'], no_red: 'docs​only' };
    for (const variant of ['session', 'compact', 'subagent']) {
      const text = formatActiveTaskContext(task, { variant, cli: 'node "x/foundry.mjs"' });
      assert.ok(text.includes('no-red (docsonly)'), variant);
      assert.doesNotMatch(text, /​/, variant);
      assert.match(text, /no_red \(/, `${variant} must name the field it cleaned`);
    }
  });
});

describe('3-host PostToolUse file-edit seal wiring and real Claude PASS compression', () => {
  it('wires PostToolUse matchers for file-edit tools on all 3 hosts and fails doctor --hooks when dropped or SKILL version drifts', () => {
    const hostSpecs = [
      {
        file: 'hooks.json',
        key: 'foundry',
        tools: ['run_command', 'write_file', 'edit_file', 'write_to_file', 'replace_file_content', 'multi_replace_file_content'],
      },
      {
        file: 'hooks/hooks.json',
        key: 'hooks',
        tools: ['Bash', 'PowerShell', 'Read', 'Grep', 'TaskOutput', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'apply_patch'],
      },
      {
        file: 'hooks/codex-hooks.json',
        key: 'hooks',
        tools: ['Bash', 'PowerShell', 'Write', 'Edit', 'apply_patch'],
      },
    ];
    for (const { file, key, tools } of hostSpecs) {
      const doc = JSON.parse(readFileSync(join(FOUNDRY_ROOT, file), 'utf8'));
      const groups = doc[key]?.PostToolUse ?? [];
      assert.ok(groups.length > 0, `${file} must declare PostToolUse`);
      const matchers = groups.map((g) => new RegExp(g.matcher));
      for (const tool of tools) {
        assert.ok(
          matchers.some((re) => re.test(tool)),
          `${file} PostToolUse matcher must cover ${tool}`
        );
      }
    }

    const own = checkFoundryPackage(FOUNDRY_ROOT);
    assert.equal(own.valid, true, JSON.stringify(own));
    assert.equal(own.hook_wiring.ok, true, JSON.stringify(own.hook_wiring));
    assert.equal(own.skill.ok, true, JSON.stringify(own.skill));

    // Negative check: stripping file-edit tools from PostToolUse or drifting SKILL.md version fails checkFoundryPackage
    const pkg = makeTempDir('foundry-pkg-wiring-');
    try {
      const copyFiles = [
        '.claude-plugin/plugin.json',
        '.claude-plugin/marketplace.json',
        '.codex-plugin/plugin.json',
        '.agents/plugins/marketplace.json',
        'plugin.json',
        'hooks.json',
        'hooks/hooks.json',
        'hooks/codex-hooks.json',
        'hooks/session-start.mjs',
        'hooks/pre-tool.mjs',
        'hooks/post-tool.mjs',
        'hooks/subagent-start.mjs',
        'hooks/pre-compact.mjs',
        'hooks/stop.mjs',
        'cli/foundry.mjs',
        'skills/foundry/SKILL.md',
      ];
      for (const rel of copyFiles) {
        const dest = join(pkg, rel);
        mkdirSync(dirname(dest), { recursive: true });
        writeFileSync(dest, readFileSync(join(FOUNDRY_ROOT, rel)));
      }
      const agDoc = JSON.parse(readFileSync(join(pkg, 'hooks.json'), 'utf8'));
      agDoc.foundry.PostToolUse[0].matcher = 'run_command';
      writeFileSync(join(pkg, 'hooks.json'), JSON.stringify(agDoc));

      const claudeDoc = JSON.parse(readFileSync(join(pkg, 'hooks', 'hooks.json'), 'utf8'));
      claudeDoc.hooks.PostToolUse[0].matcher = '^(Bash|PowerShell|Read|Grep|TaskOutput)$';
      writeFileSync(join(pkg, 'hooks', 'hooks.json'), JSON.stringify(claudeDoc));

      const codexDoc = JSON.parse(readFileSync(join(pkg, 'hooks', 'codex-hooks.json'), 'utf8'));
      codexDoc.hooks.PostToolUse[0].matcher = '^(Bash|PowerShell)$';
      writeFileSync(join(pkg, 'hooks', 'codex-hooks.json'), JSON.stringify(codexDoc));

      const skillPath = join(pkg, 'skills', 'foundry', 'SKILL.md');
      writeFileSync(skillPath, readFileSync(skillPath, 'utf8').replace(/version:\s*"[^"]+"/, 'version: "2.0.0"'));

      const broken = checkFoundryPackage(pkg);
      assert.equal(broken.valid, false);
      assert.equal(broken.hook_wiring.ok, false);
      const wiringCodes = broken.hook_wiring.problems.map((p) => `${p.code}:${p.file}`);
      assert.ok(wiringCodes.includes('POST_TOOL_TOOL_UNMATCHED:hooks.json'), wiringCodes.join(' '));
      assert.ok(wiringCodes.includes('POST_TOOL_TOOL_UNMATCHED:hooks/hooks.json'), wiringCodes.join(' '));
      assert.ok(wiringCodes.includes('POST_TOOL_TOOL_UNMATCHED:hooks/codex-hooks.json'), wiringCodes.join(' '));
      assert.equal(broken.skill.ok, false);
      assert.ok(broken.skill.problems.some((p) => p.code === 'SKILL_VERSION_MISMATCH'));
    } finally {
      rmSync(pkg, { recursive: true, force: true });
    }
  });

  it('keeps zero-seal PostToolUse file edits fast without loading seal.mjs or ledger.mjs on all 3 hosts', () => {
    const repo = makeTempDir('foundry-post-fast-');
    const dataDir = makeTempDir('foundry-post-fast-data-');
    const forbidHeavy =
      'data:text/javascript,' +
      encodeURIComponent(
        "import mod from 'node:module';" +
          'mod.registerHooks({ resolve(spec, ctx, next) {' +
          "  if (spec.includes('ledger.mjs') || spec.includes('seal.mjs')) { process.stderr.write('HEAVY_LOADED:' + spec + '\\n'); throw new Error('HEAVY_LOADED'); }" +
          '  return next(spec, ctx);' +
          '} });'
      );
    const env = { ...process.env, FOUNDRY_PLUGIN_DATA: dataDir };
    try {
      execFileSync('git', ['init', '-q'], { cwd: repo });
      writeFileSync(join(repo, 'app.js'), 'export const x = 1;\n');
      const cases = [
        ['claude', { hook_event_name: 'PostToolUse', session_id: 's-fast', cwd: repo, tool_name: 'Edit', tool_input: { file_path: join(repo, 'app.js') } }, ''],
        ['codex', { hook_event_name: 'PostToolUse', turn_id: 't-fast', cwd: repo, tool_name: 'apply_patch', tool_input: { patch: '*** Begin Patch\n*** End Patch' } }, ''],
        ['antigravity', { conversationId: 'c-fast', workspacePaths: [repo], toolCall: { name: 'edit_file', args: { Path: join(repo, 'app.js') } } }, '{}'],
      ];
      for (const [host, payload, expected] of cases) {
        const res = spawnSync(process.execPath, ['--import', forbidHeavy, join(FOUNDRY_ROOT, 'hooks', 'post-tool.mjs'), host], {
          cwd: repo,
          env,
          input: JSON.stringify(payload),
          encoding: 'utf8',
        });
        assert.equal(res.status, 0, `${host}: ${res.stderr}`);
        assert.equal(res.stderr, '', `${host}: must not load seal.mjs or ledger.mjs when no seal file exists`);
        assert.equal(res.stdout, expected, `${host}: unexpected PostToolUse output`);
      }
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('compresses real Claude PostToolUse Bash/PowerShell PASS payloads without exit_code while guarding interrupted, errored, and warned runs', () => {
    const repo = makeTempDir('foundry-claude-pass-');
    const dataDir = makeTempDir('foundry-claude-pass-data-');
    const env = { ...process.env, FOUNDRY_PLUGIN_DATA: dataDir };
    const sid = `s-claude-pass-${Date.now()}`;
    const tapLines = ['TAP version 13'];
    for (let i = 1; i <= 40; i++) {
      tapLines.push(i === 5 ? `ok ${i} - suite/auth.test.mjs > handles error token cleanly (10ms)` : `ok ${i} - suite/mod-${i}.test.mjs > case ${i} (10ms)`);
    }
    tapLines.push('1..40', '# tests 40', '# pass 40', '# fail 0', '# duration_ms 1420.5');
    const tapOut = `${tapLines.join('\n')}\n`;

    try {
      execFileSync('git', ['init', '-q'], { cwd: repo });

      // 1. Real Claude Bash PostToolUse object payload (no exit_code field) -> 1-line PASS summary
      const bashOut = runHook(
        'post-tool.mjs',
        'claude',
        {
          cwd: repo,
          session_id: sid,
          hook_event_name: 'PostToolUse',
          tool_name: 'Bash',
          tool_input: { command: 'node --test', description: 'Run suite' },
          tool_response: { stdout: tapOut, stderr: '', interrupted: false, isImage: false },
        },
        env,
        repo
      );
      const bashParsed = JSON.parse(bashOut);
      assert.equal(bashParsed.hookSpecificOutput?.hookEventName, 'PostToolUse');
      assert.match(
        bashParsed.hookSpecificOutput?.updatedToolOutput?.stdout ?? '',
        /^\[foundry hook: PASS — node --test \(\d+ lines: 40 tests, 40 passed, 0 failed, 1\.4s, 0 warnings\)\]$/
      );
      assert.equal(bashParsed.hookSpecificOutput?.updatedToolOutput?.interrupted, false);
      assert.equal(bashParsed.hookSpecificOutput?.updatedToolOutput?.isImage, false);

      // 2. Real Claude PowerShell string payload (no exit_code field) -> 1-line PASS summary
      const psOut = runHook(
        'post-tool.mjs',
        'claude',
        {
          cwd: repo,
          session_id: sid,
          hook_event_name: 'PostToolUse',
          tool_name: 'PowerShell',
          tool_input: { command: 'node --test' },
          tool_response: tapOut,
        },
        env,
        repo
      );
      const psParsed = JSON.parse(psOut);
      assert.match(
        psParsed.hookSpecificOutput?.updatedToolOutput ?? '',
        /^\[foundry hook: PASS — node --test \(\d+ lines: 40 tests, 40 passed, 0 failed, 1\.4s, 0 warnings\)\]$/
      );

      // 3. Interrupted run must NOT collapse to PASS
      const intOut = runHook(
        'post-tool.mjs',
        'claude',
        {
          cwd: repo,
          session_id: sid,
          hook_event_name: 'PostToolUse',
          tool_name: 'Bash',
          tool_input: { command: 'node --test' },
          tool_response: { stdout: tapOut, stderr: '', interrupted: true },
        },
        env,
        repo
      );
      assert.equal(intOut.trim(), '', 'interrupted Bash run must not collapse to PASS');

      // 4. Errored run (is_error: true) must NOT collapse to PASS
      const errOut = runHook(
        'post-tool.mjs',
        'claude',
        {
          cwd: repo,
          session_id: sid,
          hook_event_name: 'PostToolUse',
          is_error: true,
          tool_name: 'Bash',
          tool_input: { command: 'node --test' },
          tool_response: { stdout: tapOut, stderr: '', interrupted: false },
        },
        env,
        repo
      );
      assert.equal(errOut.trim(), '', 'is_error Bash run must not collapse to PASS');

      // 5. Sibling stderr warning must NOT claim "0 warnings" PASS on stdout
      const warnStderrOut = runHook(
        'post-tool.mjs',
        'claude',
        {
          cwd: repo,
          session_id: sid,
          hook_event_name: 'PostToolUse',
          tool_name: 'Bash',
          tool_input: { command: 'node --test' },
          tool_response: { stdout: tapOut, stderr: '(node:1234) DeprecationWarning: legacy flag\n', interrupted: false },
        },
        env,
        repo
      );
      assert.equal(warnStderrOut.trim(), '', 'stderr warning must block 0-warnings PASS collapse');

      // 6. Wrapped non-zero exit must NOT collapse to PASS
      const wrappedFailOut = runHook(
        'post-tool.mjs',
        'claude',
        {
          cwd: repo,
          session_id: sid,
          hook_event_name: 'PostToolUse',
          tool_name: 'Bash',
          tool_input: { command: 'node --test' },
          tool_response: `${tapOut}[[foundry:exit=1]]\n`,
        },
        env,
        repo
      );
      const wrappedFailParsed = JSON.parse(wrappedFailOut);
      assert.doesNotMatch(String(wrappedFailParsed.hookSpecificOutput?.updatedToolOutput ?? ''), /\[foundry hook: PASS/);
    } finally {
      removeSessionSidecars(sid);
      rmSync(repo, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('extracted lib/loop-meter.mjs handles shell verify & failure loops in PostToolUse without loading ledger, impact, receipt, or stokes', () => {
    const makeForbidHook = (pattern) =>
      'data:text/javascript,' +
      encodeURIComponent(
        "import mod from 'node:module';" +
          'mod.registerHooks({ resolve(spec, ctx, next) {' +
          `  if (${pattern}.test(spec)) { process.stderr.write('FORBIDDEN_LOAD:' + spec + '\\n'); throw new Error('FORBIDDEN_LOAD'); }` +
          '  return next(spec, ctx);' +
          '} });'
      );

    // 1. Unsealed repo (adhoc shell failure): loop-meter runs with zero ledger, impact, receipt, seal, or stokes modules
    const adhocRepo = makeTempDir('foundry-adhoc-loop-');
    const adhocData = makeTempDir('foundry-adhoc-loop-data-');
    const adhocEnv = { ...process.env, FOUNDRY_PLUGIN_DATA: adhocData };
    try {
      execFileSync('git', ['init', '-q'], { cwd: adhocRepo });
      writeFileSync(join(adhocRepo, 'app.js'), 'export const x = 1;\n');
      const forbidAll = makeForbidHook('/\\/(?:ledger|impact|receipt|seal)\\.mjs$|\\/stokes\\//');
      const runAdhoc = (payload) =>
        spawnSync(process.execPath, ['--import', forbidAll, join(FOUNDRY_ROOT, 'hooks', 'post-tool.mjs'), 'claude'], {
          cwd: adhocRepo,
          env: adhocEnv,
          input: JSON.stringify(payload),
          encoding: 'utf8',
        });
      const a1 = runAdhoc({
        cwd: adhocRepo,
        session_id: 's-adhoc-iso',
        hook_event_name: 'PostToolUseFailure',
        tool_name: 'Bash',
        tool_input: { command: 'node app.js' },
        error: 'Exit code 1\nAssertionError: adhoc boom',
      });
      assert.equal(a1.status, 0, a1.stderr);
      assert.equal(a1.stderr, '');
      const a2 = runAdhoc({
        cwd: adhocRepo,
        session_id: 's-adhoc-iso',
        hook_event_name: 'PostToolUseFailure',
        tool_name: 'Bash',
        tool_input: { command: 'node app.js' },
        error: 'Exit code 1\nAssertionError: adhoc boom',
      });
      assert.equal(a2.status, 0, a2.stderr);
      assert.equal(a2.stderr, '');
      assert.equal(JSON.parse(JSON.parse(a2.stdout).hookSpecificOutput.additionalContext).pattern, 'A->A');
    } finally {
      rmSync(adhocRepo, { recursive: true, force: true });
      rmSync(adhocData, { recursive: true, force: true });
    }

    // 2. Active task (sealed repo): recordVerificationRun & evaluateLoopMeter load loop-meter.mjs without ledger, impact, or receipt
    withActiveTask(({ repo, env }) => {
      assert.equal(evaluateLoopMeter, evaluateLoopMeterFromLedger);
      assert.equal(recordVerificationRun, recordVerificationRunFromLedger);
      for (const fn of [
        readTaskProof,
        writeTaskProof,
        clearTaskProof,
        isTaskVerifyCommand,
        hasRealErrorSignal,
        isSilentProbeFailure,
        computeErrorFingerprint,
      ]) {
        assert.equal(typeof fn, 'function');
      }

      const forbidLedgerModules = makeForbidHook(
        '/\\/(?:ledger|impact|receipt)\\.mjs$|\\/stokes\\/(?:index|jacobian|runner|sensors|holonomy)\\.mjs$/'
      );

      const runIsolatedPost = (payload) =>
        spawnSync(process.execPath, ['--import', forbidLedgerModules, join(FOUNDRY_ROOT, 'hooks', 'post-tool.mjs'), 'claude'], {
          cwd: repo,
          env,
          input: JSON.stringify(payload),
          encoding: 'utf8',
        });

      const fail1 = runIsolatedPost({
        cwd: repo,
        session_id: 's-loop-iso',
        hook_event_name: 'PostToolUseFailure',
        tool_name: 'Bash',
        tool_input: { command: 'node -e "process.exit(0)"' },
        error: 'Exit code 1\nAssertionError: failed first attempt',
      });
      assert.equal(fail1.status, 0, fail1.stderr);
      assert.equal(fail1.stderr, '');
      assert.equal(fail1.stdout, '');

      const fail2 = runIsolatedPost({
        cwd: repo,
        session_id: 's-loop-iso',
        hook_event_name: 'PostToolUseFailure',
        tool_name: 'Bash',
        tool_input: { command: 'node -e "process.exit(0)"' },
        error: 'Exit code 1\nAssertionError: failed first attempt',
      });
      assert.equal(fail2.status, 0, fail2.stderr);
      assert.equal(fail2.stderr, '');
      const meter = JSON.parse(JSON.parse(fail2.stdout).hookSpecificOutput.additionalContext);
      assert.equal(meter.foundry, 'loop-meter');
      assert.equal(meter.pattern, 'A->A');

      const pass = runIsolatedPost({
        cwd: repo,
        session_id: 's-loop-iso',
        hook_event_name: 'PostToolUse',
        tool_name: 'Bash',
        tool_input: { command: 'node -e "process.exit(0)"' },
        tool_response: { stdout: 'ok', stderr: '', interrupted: false },
      });
      assert.equal(pass.status, 0, pass.stderr);
      assert.equal(pass.stderr, '');
      const status = executeCli(['task', 'status'], repo);
      assert.equal(status.payload.verification?.all_verified, true);
      assert.equal(readTaskProof(repo, '001')?.failure_window?.length, 0);
    });
  });

  it('PreToolUse fails closed on malformed global-flag payloads and blocks substitution/dry-run/attr-source bypasses live', () => {
    withActiveTask(({ repo, env }) => {
      const invokeRaw = (raw) =>
        spawnSync(process.execPath, [join(FOUNDRY_ROOT, 'hooks', 'pre-tool.mjs'), 'claude'], {
          cwd: repo,
          env,
          encoding: 'utf8',
          input: raw,
        });

      for (const raw of [
        '{"tool_name":"Bash","tool_input":{"command":"foundry --repo . allow scope --why x"',
        '{"tool_name":"Bash","tool_input":{"command":"foundry --notes \\"x\\" seal --clear"',
        '{"tool_name":"Bash","tool_input":{"command":"foundry task --json correct 001 --verify true"',
        '{"tool_name":"Bash","tool_input":{"command":"git -C . replace HEAD HEAD~1"',
        '{"tool_name":"Bash","tool_input":{"command":"git commit -m x --no-verify"',
      ]) {
        const res = invokeRaw(raw);
        assert.equal(res.status, 0, res.stderr);
        assert.match(res.stdout, /HARNESS_FAIL_CLOSED/, raw);
      }
      for (const safeRaw of [
        '{"tool_name":"Bash","tool_input":{"command":"git status"',
        '{"tool_name":"Bash","tool_input":{"command":"git commit -m \\"fix config\\""',
        '{"tool_name":"Bash","tool_input":{"command":"git log --grep replace"',
        '{"tool_name":"Bash","tool_input":{"command":"foundry verify --notes allow"',
        '{"tool_name":"Bash","tool_input":{"command":"foundry task show --notes correct"',
      ]) {
        assert.equal(invokeRaw(safeRaw).stdout.trim(), '', `malformed raw fallback false-positive: ${safeRaw}`);
      }

      for (const [cmd, expectedCode] of [
        ['echo $(git commit -m x)', 'COMMIT_WHILE_TASK_OPEN'],
        ['git commit --dry-run --no-dry-run -m x', 'COMMIT_WHILE_TASK_OPEN'],
        ['git --attr-source HEAD commit -m x', 'COMMIT_WHILE_TASK_OPEN'],
        ['foundry --repo . task correct 001 --verify true', 'TASK_CONTRACT_PROTECTED'],
      ]) {
        const out = runHook(
          'pre-tool.mjs',
          'claude',
          { cwd: repo, session_id: 's-1421-pre', tool_name: 'Bash', tool_input: { command: cmd } },
          env,
          repo
        );
        const parsed = JSON.parse(out);
        assert.equal(parsed.hookSpecificOutput?.permissionDecision, 'deny', cmd);
        assert.match(parsed.hookSpecificOutput?.permissionDecisionReason ?? '', new RegExp(expectedCode), cmd);
      }
    });
  });
});
