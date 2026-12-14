#!/usr/bin/env node
import {
  detectHost,
  isFoundryDisabled,
  readStdinJson,
  resolveProjectRoot,
  sessionIdOf,
  settingOff,
} from '../lib/host-adapter.mjs';

// compressor.mjs, roadmap-reader.mjs, ledger.mjs, and impact.mjs stay off cold paths when disabled or idle.
async function main() {
  const event = readStdinJson();
  const host = detectHost(process.argv[2], event);
  try {
    const root = resolveProjectRoot(event, host);
    if (isFoundryDisabled(root)) {
      if (host === 'antigravity') process.stdout.write('{}');
      return;
    }

    const [{ buildPrecompactSummary }, { formatActiveTaskContext, openTask }] = await Promise.all([
      import('../lib/compressor.mjs'),
      import('../lib/roadmap-reader.mjs'),
    ]);

    let activeTaskSummary = '';
    const task = openTask(root);
    if (task) {
      const needsOutlines = !settingOff('SCOPE_OUTLINES');
      const [{ evaluateTaskVerification }, impactMod] = await Promise.all([
        import('../lib/ledger.mjs'),
        needsOutlines ? import('../lib/impact.mjs') : Promise.resolve(null),
      ]);
      const evaluated = evaluateTaskVerification(root, task);
      const extra = [];
      if (impactMod) {
        try {
          extra.push(impactMod.formatScopeOutlineBlock(root, task.planned_touches));
        } catch {
          /* best-effort scope outline */
        }
      }
      activeTaskSummary = formatActiveTaskContext(task, {
        variant: 'compact',
        steps: evaluated.steps,
        state: { base_head: evaluated.state.base_head || 'HEAD', digest: evaluated.state.digest },
        extra,
      });
    }

    const summary = buildPrecompactSummary(sessionIdOf(event), activeTaskSummary);
    if (host === 'codex') {
      process.stdout.write(JSON.stringify({ systemMessage: summary }));
    } else if (host === 'antigravity') {
      process.stdout.write(JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage: summary } }] }));
    } else {
      process.stdout.write(summary);
    }
  } catch {
    if (host === 'antigravity') process.stdout.write('{}');
  }
}

await main();
