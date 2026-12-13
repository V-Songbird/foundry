import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { executeCli } from '../cli/foundry.mjs';
import { checkLiveScope } from '../lib/code-checks.mjs';
import { FOUNDRY_CLI, FOUNDRY_ROOT } from '../lib/host-adapter.mjs';
import { closeInFlight, markCloseInFlight, treeState } from '../lib/ledger.mjs';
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

  it('hot hooks load ledger.mjs and impact.mjs only on demand, never at module load', () => {
    const post = readFileSync(join(FOUNDRY_ROOT, 'hooks', 'post-tool.mjs'), 'utf8');
    const start = readFileSync(join(FOUNDRY_ROOT, 'hooks', 'session-start.mjs'), 'utf8');
    assert.doesNotMatch(post, /^import [^;]*from '\.\.\/lib\/ledger\.mjs'/m, 'a Read or zero-config run must not parse ledger.mjs');
    assert.doesNotMatch(start, /^import [^;]*from '\.\.\/lib\/impact\.mjs'/m, 'a SessionStart with no open task must not parse impact.mjs');
    assert.match(post, /await import\('\.\.\/lib\/ledger\.mjs'\)/);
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
