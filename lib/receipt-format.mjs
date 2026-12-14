// Human-readable output formatters (`--format text|md|json`) and stderr progress heartbeats.
// Zero runtime dependencies; pure rendering over structured Foundry CLI payloads.
import { Worker } from 'node:worker_threads';
import { AGENT_MARKERS } from './code-checks.mjs';

export const OUTPUT_FORMATS = new Set(['text', 'md', 'json']);
export const DEFAULT_HEARTBEAT_MS = 5000;

function usageError(message) {
  const err = new Error(message);
  err.code = 'USAGE_ERROR';
  return err;
}

export function isAgentCaller(env = process.env) {
  return AGENT_MARKERS.some((key) => Boolean(env && env[key]));
}

export function resolveOutputFormat({ flags = {}, stdoutIsTTY = Boolean(process.stdout.isTTY), env = process.env } = {}) {
  const rawFormat = flags.format;
  let explicit = null;
  if (rawFormat !== undefined) {
    if (typeof rawFormat !== 'string' || !rawFormat.trim()) {
      throw usageError('Flag --format requires a value: text|md|json.');
    }
    const normalized = rawFormat.trim().toLowerCase();
    if (!OUTPUT_FORMATS.has(normalized)) {
      throw usageError(`Invalid --format ${JSON.stringify(rawFormat)}. Expected text|md|json.`);
    }
    explicit = normalized;
  }
  if (flags.json === true && explicit && explicit !== 'json') {
    throw usageError(`Cannot combine --json with --format ${explicit}.`);
  }
  if (explicit) return explicit;
  if (flags.json === true) return 'json';
  if (isAgentCaller(env) || !stdoutIsTTY) return 'json';
  return 'text';
}

export function resolveHeartbeatOptions({ env = process.env, enabled = false } = {}) {
  if (!enabled) return { enabled: false, intervalMs: DEFAULT_HEARTBEAT_MS };
  if (env?.FOUNDRY_PROGRESS === '0' || env?.FOUNDRY_PROGRESS === 'false' || env?.NO_PROGRESS === '1') {
    return { enabled: false, intervalMs: DEFAULT_HEARTBEAT_MS };
  }
  const raw = env?.FOUNDRY_HEARTBEAT_MS;
  if (raw !== undefined && String(raw).trim() !== '') {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed <= 0) {
      return { enabled: false, intervalMs: 0 };
    }
    if (Number.isFinite(parsed) && parsed >= 50) {
      return { enabled: true, intervalMs: Math.floor(parsed) };
    }
  }
  return { enabled: true, intervalMs: DEFAULT_HEARTBEAT_MS };
}

const HEARTBEAT_WORKER_SOURCE = `
const { workerData } = require('node:worker_threads');
const { writeSync } = require('node:fs');
const stop = new Int32Array(workerData.sab);
while (Atomics.wait(stop, 0, 0, workerData.intervalMs) === 'timed-out') {
  if (Atomics.load(stop, 0) !== 0) break;
  const sec = ((Date.now() - workerData.startedAt) / 1000).toFixed(1);
  try {
    writeSync(2, '[foundry] ' + workerData.label + ': running (' + sec + 's)...\\n');
  } catch {
    break;
  }
}
`;

export function startProgressHeartbeat(
  label,
  { enabled = false, intervalMs = DEFAULT_HEARTBEAT_MS, useWorker = true, write = (chunk) => process.stderr.write(chunk) } = {}
) {
  if (!enabled) {
    return { step() {}, done() {}, stop() {} };
  }
  const startedAt = Date.now();
  let stopped = false;
  let stopArr = null;
  let worker = null;

  const emit = (line) => {
    try {
      write(`${line}\n`);
    } catch {
      /* ignore closed stderr */
    }
  };

  emit(`[foundry] ${label}...`);

  if (useWorker && intervalMs >= 50 && typeof SharedArrayBuffer === 'function') {
    try {
      const sab = new SharedArrayBuffer(4);
      stopArr = new Int32Array(sab);
      worker = new Worker(HEARTBEAT_WORKER_SOURCE, {
        eval: true,
        workerData: { sab, label, intervalMs, startedAt },
      });
      worker.unref();
    } catch {
      worker = null;
      stopArr = null;
    }
  }

  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (stopArr) {
      Atomics.store(stopArr, 0, 1);
      Atomics.notify(stopArr, 0);
    }
    if (worker) {
      worker.terminate().catch(() => {});
      worker = null;
    }
  };

  return {
    step(detail) {
      if (detail) emit(`[foundry] ${label}: ${detail}`);
    },
    done(summary = 'ok') {
      stop();
      const sec = ((Date.now() - startedAt) / 1000).toFixed(1);
      emit(`[foundry] ${label}: ${summary} (${sec}s)`);
    },
    stop,
  };
}

const shortSha = (sha) => (typeof sha === 'string' && sha.length > 12 ? sha.slice(0, 12) : String(sha ?? '-'));
const fmtDuration = (ms) => (typeof ms === 'number' && Number.isFinite(ms) ? `${(ms / 1000).toFixed(2)}s` : null);
const mdCell = (val) => String(val ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');

function formatListPreview(items, max = 12) {
  if (!Array.isArray(items) || !items.length) return 'none';
  if (items.length <= max) return items.join(', ');
  return `${items.slice(0, max).join(', ')} (+${items.length - max} more)`;
}

function formatClaim(claim) {
  if (!claim || typeof claim !== 'object') return '-';
  const parts = [claim.result || '-'];
  if (claim.reason) parts.push(`(${claim.reason})`);
  if (Array.isArray(claim.files) && claim.files.length) parts.push(`[${formatListPreview(claim.files, 6)}]`);
  if (Array.isArray(claim.unverified) && claim.unverified.length) {
    parts.push(`[unverified: ${formatListPreview(claim.unverified, 6)}]`);
  }
  return parts.join(' ');
}

function formatMutationSummary(mutation) {
  if (!mutation || typeof mutation !== 'object') return null;
  if (typeof mutation.killed === 'number' && typeof mutation.total === 'number') {
    const pct = mutation.total > 0 ? Math.round((mutation.killed / mutation.total) * 100) : 100;
    return `${mutation.killed}/${mutation.total} killed (${pct}%)`;
  }
  return mutation.result || (mutation.hollow ? 'hollow' : 'ok');
}

function formatStokesSummary(stokes) {
  if (!stokes || typeof stokes !== 'object') return null;
  const state = stokes.proof_state || (stokes.ok === false ? 'failed' : 'proven');
  const prov = stokes.provenance || '-';
  const laws =
    typeof stokes.laws_passed === 'number' && typeof stokes.laws_total === 'number'
      ? `, ${stokes.laws_passed}/${stokes.laws_total} laws`
      : '';
  const hol =
    typeof stokes.holonomy_total === 'number' && stokes.holonomy_total > 0
      ? `, ${stokes.holonomy_passed ?? 0}/${stokes.holonomy_total} holonomy`
      : '';
  const manifests = Array.isArray(stokes.manifests) && stokes.manifests.length ? ` [${formatListPreview(stokes.manifests, 4)}]` : '';
  return `${state} (${prov}${laws}${hol})${manifests}`;
}

function formatStokesPayload(payload, md) {
  const dur = fmtDuration(payload.duration_ms);
  const isSeal = Boolean(payload.file_sha256 && payload.sigma_id);
  const lines = [];
  if (isSeal) {
    const rows = [
      ['Status', payload.ok ? 'SEALED' : 'FAIL'],
      ['Sigma ID', payload.sigma_id],
      ['Manifest', payload.path || '-'],
      ['Provenance', payload.provenance || '-'],
      ['Algorithm', payload.alg || '-'],
      ['Sigma SHA-256', shortSha(payload.sigma_sha256)],
      ['File SHA-256', shortSha(payload.file_sha256)],
      ...(payload.key_id ? [['Key ID', payload.key_id]] : []),
      ['Sources', formatListPreview(payload.resolved_sources, 8)],
    ];
    if (md) {
      lines.push(`### Foundry Stokes Seal — \`${mdCell(payload.sigma_id)}\``, '', '| Field | Value |', '| --- | --- |');
      for (const [k, v] of rows) lines.push(`| ${mdCell(k)} | ${mdCell(v)} |`);
    } else {
      lines.push(`[SEALED] Stokes manifest ${payload.path || payload.sigma_id}`);
      for (const [k, v] of rows.slice(1)) lines.push(`  ${`${k}:`.padEnd(16)} ${v}`);
    }
    return `${lines.join('\n')}\n`;
  }

  const label = payload.sigma_id || formatListPreview(payload.manifests, 4);
  const rows = [
    ['Status', payload.ok ? 'PASS' : `FAIL (${payload.code || 'STOKES_VERIFY_FAILED'})`],
    ['Proof state', payload.proof_state || (payload.ok ? 'proven' : 'failed')],
    ['Provenance', payload.provenance || '-'],
    ...(payload.law_code_digest ? [['Law-code digest', payload.law_code_digest]] : []),
    ...(payload.proof_token ? [['Proof token', payload.proof_token]] : []),
    ...(typeof payload.laws_total === 'number' ? [['Laws', `${payload.laws_passed ?? 0}/${payload.laws_total}`]] : []),
    ...(typeof payload.holonomy_total === 'number' && payload.holonomy_total > 0
      ? [['Holonomy', `${payload.holonomy_passed ?? 0}/${payload.holonomy_total}`]]
      : []),
    ...(payload.ablation
      ? [['Ablation', `${payload.ablation.result || '-'} (${payload.ablation.sensitive ?? 0}/${payload.ablation.evaluated ?? 0} sensitive)`]]
      : []),
    ...(payload.error ? [['Error', payload.error]] : []),
    ...(dur ? [['Duration', dur]] : []),
  ];
  if (md) {
    lines.push(`### Foundry Stokes Verification — ${mdCell(label)}`, '', '| Check | Result |', '| --- | --- |');
    for (const [k, v] of rows) lines.push(`| ${mdCell(k)} | ${mdCell(v)} |`);
  } else {
    lines.push(`[${payload.ok ? 'PASS' : 'FAIL'}] Stokes verification — ${label}${dur ? ` (${dur})` : ''}`);
    for (const [k, v] of rows.slice(1)) lines.push(`  ${`${k}:`.padEnd(18)} ${v}`);
  }
  return `${lines.join('\n')}\n`;
}

function formatError(payload, md) {
  const code = payload.code || 'FOUNDRY_ERROR';
  const msg = payload.error || payload.msg || 'Command failed.';
  const fix = payload.fix || payload.fix_hint || null;
  const lines = [];
  if (md) {
    lines.push(`### Foundry Error — \`${code}\``, '', msg);
    if (fix) lines.push('', `**Fix:** ${fix}`);
  } else {
    lines.push(`[FAIL] ${code}: ${msg}`);
    if (fix) lines.push(`Fix: ${fix}`);
  }
  if (Array.isArray(payload.outside) && payload.outside.length) {
    lines.push(md ? `- **Outside scope:** ${payload.outside.map((f) => `\`${f}\``).join(', ')}` : `Outside scope: ${payload.outside.join(', ')}`);
  }
  if (Array.isArray(payload.findings) && payload.findings.length) {
    const items = payload.findings.slice(0, 10).map((f) => `${f.id || f.code || 'finding'} (${f.file || '?'}:${f.line || '?'})`);
    lines.push(md ? `- **Findings:** ${items.join('; ')}` : `Findings: ${items.join('; ')}`);
  }
  if (payload.command) {
    const exitInfo = payload.timed_out ? 'timed out' : `exit ${payload.exit_code ?? 1}`;
    lines.push(md ? `- **Command:** \`${payload.command}\` (${exitInfo})` : `Command: ${payload.command} (${exitInfo})`);
  }
  if (Array.isArray(payload.also) && payload.also.length) {
    const also = payload.also.map((a) => (typeof a === 'string' ? a : a?.code || JSON.stringify(a))).join(', ');
    lines.push(md ? `- **Also:** ${also}` : `Also: ${also}`);
  }
  if (payload.claimed_verify) {
    lines.push(md ? `- **Claimed verify (untrusted):** \`${payload.claimed_verify}\`` : `Claimed verify (untrusted): ${payload.claimed_verify}`);
  }
  if (payload.claimed_stokes) {
    lines.push(md ? `- **Claimed stokes (untrusted):** \`${payload.claimed_stokes}\`` : `Claimed stokes (untrusted): ${payload.claimed_stokes}`);
  }
  if (Array.isArray(payload.mismatches) && payload.mismatches.length) {
    lines.push(md ? `- **Mismatches:** ${payload.mismatches.join(', ')}` : `Mismatches: ${payload.mismatches.join(', ')}`);
  }
  return `${lines.join('\n')}\n`;
}

function formatHelp(payload, md) {
  const lines = [];
  if (payload.help && typeof payload.help === 'object') {
    lines.push(md ? `# Foundry v${payload.version || ''}` : `Foundry v${payload.version || ''}`);
    lines.push('');
    if (md) {
      lines.push('| Command | Usage | About |', '| --- | --- | --- |');
      for (const [name, row] of Object.entries(payload.help)) {
        lines.push(`| \`${mdCell(name)}\` | \`${mdCell(row.usage)}\` | ${mdCell(row.about)} |`);
      }
      if (payload.global_flags) {
        lines.push('', '### Global Flags', '', '| Flag | Description |', '| --- | --- |');
        for (const [k, v] of Object.entries(payload.global_flags)) {
          lines.push(`| \`--${mdCell(k)}\` | ${mdCell(v)} |`);
        }
      }
    } else {
      lines.push('Commands:');
      for (const [name, row] of Object.entries(payload.help)) {
        lines.push(`  ${name.padEnd(16)} ${row.about}`);
        lines.push(`  ${''.padEnd(16)} ${row.usage}`);
      }
      if (payload.global_flags) {
        lines.push('', 'Global flags:');
        for (const [k, v] of Object.entries(payload.global_flags)) {
          lines.push(`  --${k.padEnd(14)} ${v}`);
        }
      }
    }
    return `${lines.join('\n')}\n`;
  }

  const title = payload.command ? `foundry ${payload.command}` : 'foundry';
  if (md) {
    lines.push(`## \`${title}\``, '', payload.about || '', '', `**Usage:** \`${payload.usage || title}\``);
    if (payload.alias_of) lines.push('', `**Alias of:** \`foundry task ${mdCell(payload.alias_of)}\``);
  } else {
    lines.push(`Usage: ${payload.usage || title}`);
    if (payload.about) lines.push(payload.about);
    if (payload.alias_of) lines.push(`Alias of: foundry task ${payload.alias_of}`);
  }
  if (payload.subcommands && typeof payload.subcommands === 'object') {
    lines.push('');
    if (md) {
      lines.push('| Subcommand | Usage |', '| --- | --- |');
      for (const [sub, usage] of Object.entries(payload.subcommands)) {
        lines.push(`| \`${mdCell(sub)}\` | \`${mdCell(usage)}\` |`);
      }
    } else {
      lines.push('Subcommands:');
      for (const [sub, usage] of Object.entries(payload.subcommands)) {
        lines.push(`  ${sub.padEnd(14)} ${usage}`);
      }
    }
  }
  const aliasEntries = payload.aliases && typeof payload.aliases === 'object' ? Object.entries(payload.aliases) : [];
  if (aliasEntries.length) {
    const formatted = aliasEntries.map(([a, target]) => (md ? `\`${mdCell(a)}\` -> \`${mdCell(target)}\`` : `${a} -> ${target}`)).join(', ');
    lines.push('', md ? `**Aliases:** ${formatted}` : `Aliases: ${formatted}`);
  }
  const flagEntries = Object.entries(payload.flags || {});
  if (flagEntries.length) {
    lines.push('');
    if (md) {
      lines.push('| Flag | Description |', '| --- | --- |');
      for (const [k, v] of flagEntries) lines.push(`| \`--${mdCell(k)}\` | ${mdCell(v)} |`);
    } else {
      lines.push('Flags:');
      for (const [k, v] of flagEntries) lines.push(`  --${k.padEnd(18)} ${v}`);
    }
  }
  if (payload.more) lines.push('', payload.more);
  return `${lines.join('\n')}\n`;
}

function formatReceipt(payload, md) {
  const proof = payload.proof || {};
  const label = payload.id
    ? `Task ${payload.id} (${payload.status || 'completed'})`
    : payload.dry_run
      ? 'Commit Dry-Run Preview'
      : `Commit ${shortSha(payload.commit?.head || proof.head)}`;
  const steps = Array.isArray(proof.steps) ? proof.steps : [];
  const passed = steps.filter((s) => s.status === 'verified' || s.ok === true).length;
  const overridesCount = Array.isArray(proof.overrides_used) ? proof.overrides_used.length : (payload.overrides_used?.length ?? 0);
  const mutText = formatMutationSummary(proof.mutation);
  const stokesText = formatStokesSummary(proof.stokes);
  const dur = fmtDuration(payload.duration_ms);

  const rows = [
    ['Status', payload.ok ? 'PASS' : 'FAIL'],
    ['Base -> Head', `${shortSha(proof.base_head)} -> ${shortSha(proof.head)}`],
    ...(proof.tree_digest ? [['Tree digest', proof.tree_digest]] : []),
    ['Verify', steps.length ? `${passed}/${steps.length} passed` : 'none'],
    ['Red proof', formatClaim(proof.red)],
    ['Frozen tests', formatClaim(proof.frozen)],
    ...(mutText ? [['Mutation', mutText]] : []),
    ...(proof.oracle?.mode ? [['Oracle', `${proof.oracle.mode} (${formatListPreview(proof.oracle.files, 6)})`]] : []),
    ...(stokesText ? [['Stokes', stokesText]] : []),
    ...(proof.stokes?.law_code_digest ? [['Stokes digest', shortSha(proof.stokes.law_code_digest)]] : []),
    ...(proof.stokes?.proof_token ? [['Stokes token', proof.stokes.proof_token]] : []),
    ['Overrides / Widenings', `${overridesCount} / ${proof.widenings ?? 0}`],
    ['Changed files', `${proof.changed_files?.length ?? 0}: ${formatListPreview(proof.changed_files, 12)}`],
    ...(payload.commit?.head ? [['Commit', `${shortSha(payload.commit.head)} (${payload.commit.files?.length ?? 0} files)`]] : []),
    ...(dur ? [['Duration', dur]] : []),
  ];

  const lines = [];
  if (md) {
    lines.push(`### Foundry Proof Receipt — ${label}`, '', '| Field | Value |', '| --- | --- |');
    for (const [k, v] of rows) lines.push(`| ${mdCell(k)} | ${mdCell(v)} |`);
    if (steps.length) {
      lines.push('', '**Verify steps:**', ...steps.map((s) => `- \`${s.command}\` (${s.status || 'verified'})`));
    }
    if (Array.isArray(payload.trailers) && payload.trailers.length) {
      lines.push('', '```text', ...payload.trailers, '```');
    }
  } else {
    lines.push(`[${payload.ok ? 'PASS' : 'FAIL'}] ${label}${dur ? ` (${dur})` : ''}`);
    for (const [k, v] of rows.slice(1)) lines.push(`  ${`${k}:`.padEnd(22)} ${v}`);
    if (steps.length) {
      lines.push('  Verify steps:');
      for (const s of steps) lines.push(`    - ${s.command}`);
    }
    if (Array.isArray(payload.trailers) && payload.trailers.length) {
      lines.push('  Trailers:');
      for (const t of payload.trailers) lines.push(`    ${t}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

function formatVerifyCommitOrRange(payload, md) {
  const isRange = payload.chain_continuous !== undefined;
  const dur = fmtDuration(payload.duration_ms);
  const title = isRange
    ? `Range Verification — ${payload.range}`
    : `Commit Receipt Verification — ${shortSha(payload.commit)}`;
  const lines = [];
  const claimedEntries =
    !isRange && payload.claimed_only && typeof payload.claimed_only === 'object'
      ? Object.entries(payload.claimed_only).filter(([, v]) => v !== null && v !== undefined && v !== '')
      : [];
  const rows = isRange
    ? [
        ['Result', payload.ok ? 'PASS (continuous chain)' : `FAIL (${payload.code || 'INCOMPLETE_PROOF_CHAIN'})`],
        ...(payload.error ? [['Detail', payload.error]] : []),
        ['Base -> Head', `${shortSha(payload.base)} -> ${shortSha(payload.head)}`],
        ['Commits', `${payload.receipted_commits ?? 0}/${payload.total_commits ?? 0} receipted`],
        ...(payload.uncovered_commits?.length ? [['Uncovered', payload.uncovered_commits.map(shortSha).join(', ')]] : []),
        ...(payload.failed_receipts?.length ? [['Failed receipts', payload.failed_receipts.map(shortSha).join(', ')]] : []),
        ...(dur ? [['Duration', dur]] : []),
      ]
    : [
        ['Result', payload.match ? 'MATCH' : `MISMATCH (${(payload.mismatches || []).join(', ') || payload.code || 'failed'})`],
        ['Task', payload.task || payload.tasks || 'adhoc'],
        ['Base', shortSha(payload.base)],
        ['Commands from', payload.commands_from || '-'],
        ...Object.entries(payload.checked || {}).map(([k, v]) => [
          `Checked ${k}`,
          typeof v === 'boolean'
            ? v ? 'ok' : 'mismatch'
            : typeof v === 'object' && v !== null
              ? k === 'stokes'
                ? `${v.ok ? 'ok' : 'fail'} (${v.proof_state || '-'}; ${v.provenance || '-'}${v.trust ? `; trust=${v.trust}` : ''}${v.law_code_digest ? `; law=${shortSha(v.law_code_digest)}` : ''})`
                : 'ok' in v
                  ? v.ok ? 'ok' : 'fail'
                  : `${v.actual ?? '-'} (claimed: ${v.claimed ?? '-'})`
              : String(v),
        ]),
        ...claimedEntries.map(([k, v]) => [`Claimed only (${k})`, k === 'base' || k === 'proof' ? shortSha(v) : String(v)]),
        ...(dur ? [['Duration', dur]] : []),
      ];

  const commitRows = isRange && Array.isArray(payload.commits) ? payload.commits : [];
  if (md) {
    lines.push(`### Foundry ${title}`, '', '| Check | Result |', '| --- | --- |');
    for (const [k, v] of rows) lines.push(`| ${mdCell(k)} | ${mdCell(v)} |`);
    if (commitRows.length) {
      lines.push('', '| Commit | Receipted | Status | Task | Mismatches |', '| --- | --- | --- | --- | --- |');
      for (const c of commitRows) {
        const status = !c.receipted
          ? c.checkpoint ? 'checkpoint (unverified)' : 'unreceipted'
          : c.ok ? 'verified' : `mismatch (${c.code || 'failed'})`;
        const mm = Array.isArray(c.mismatches) && c.mismatches.length ? c.mismatches.join(', ') : '-';
        lines.push(`| \`${mdCell(shortSha(c.commit))}\` | ${c.receipted ? 'yes' : 'no'} | ${mdCell(status)} | \`${mdCell(c.task || '-')}\` | ${mdCell(mm)} |`);
      }
    }
    if (Array.isArray(payload.squash_trailers) && payload.squash_trailers.length) {
      lines.push('', '```text', ...payload.squash_trailers, '```');
    }
  } else {
    lines.push(`[${payload.ok ? 'PASS' : 'FAIL'}] ${title}${dur ? ` (${dur})` : ''}`);
    for (const [k, v] of rows) lines.push(`  ${`${k}:`.padEnd(18)} ${v}`);
    if (commitRows.length) {
      lines.push('  Commit breakdown:');
      for (const c of commitRows) {
        const status = !c.receipted
          ? c.checkpoint ? 'checkpoint (unverified)' : 'unreceipted'
          : c.ok ? 'verified' : `mismatch (${c.code || 'failed'})`;
        const mm = Array.isArray(c.mismatches) && c.mismatches.length ? ` [${c.mismatches.join(', ')}]` : '';
        lines.push(`    - ${shortSha(c.commit)}  ${status}  task=${c.task || '-'}${mm}`);
      }
    }
    if (Array.isArray(payload.squash_trailers) && payload.squash_trailers.length) {
      lines.push('  Squash trailers:');
      for (const t of payload.squash_trailers) lines.push(`    ${t}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

function formatLiveVerify(payload, md) {
  const dur = fmtDuration(payload.duration_ms);
  const findings = payload.code_checks?.findings ?? [];
  const rows = [
    ['Status', payload.ok ? 'PASS' : 'FAIL'],
    ['Base ref', shortSha(payload.base_ref)],
    ['Active task', payload.active_task ? `${payload.active_task.id} (${payload.active_task.all_verified ? 'all verified' : 'pending'})` : 'none'],
    ['Code checks', payload.code_checks?.ok ? 'ok (0 findings)' : `${findings.length} finding(s)`],
    ['Scope', payload.scope?.fires ? `out of scope (${formatListPreview(payload.scope.outside, 8)})` : 'ok'],
    ...(payload.baseline ? [['Baseline', payload.baseline.all_passed ? 'pass' : 'fail']] : []),
    ...(payload.mutation ? [['Mutation', formatMutationSummary(payload.mutation)]] : []),
    ...(payload.stokes ? [['Stokes', formatStokesSummary(payload.stokes)]] : []),
    ['Active overrides', String(payload.active_overrides?.length ?? 0)],
    ...(dur ? [['Duration', dur]] : []),
  ];
  const lines = [];
  if (md) {
    lines.push('### Foundry Live Verification', '', '| Check | Result |', '| --- | --- |');
    for (const [k, v] of rows) lines.push(`| ${mdCell(k)} | ${mdCell(v)} |`);
  } else {
    lines.push(`[${payload.ok ? 'PASS' : 'FAIL'}] Foundry live verification${dur ? ` (${dur})` : ''}`);
    for (const [k, v] of rows.slice(1)) lines.push(`  ${`${k}:`.padEnd(18)} ${v}`);
  }
  return `${lines.join('\n')}\n`;
}

function formatDoctor(payload, md) {
  const lines = [];
  lines.push(md ? `### Foundry Doctor — ${payload.ok ? 'PASS' : 'FAIL'}` : `[${payload.ok ? 'PASS' : 'FAIL'}] Foundry Doctor`);
  if (payload.package) {
    const p = payload.package;
    const summary = `v${p.version || '?'} (${p.valid ? 'valid' : 'invalid'}, ${p.packaged_files ?? 0} files, sha ${shortSha(p.tree_sha256)})`;
    lines.push(md ? `- **Package:** ${summary}` : `  Package: ${summary}`);
  }
  if (payload.hosts && typeof payload.hosts === 'object') {
    if (md) lines.push('', '| Host | Active | Version | Cache Parity | Sync Command |', '| --- | --- | --- | --- | --- |');
    else lines.push('  Hosts:');
    for (const [name, h] of Object.entries(payload.hosts)) {
      const active = h.foundry_v2_active ? 'yes' : h.detected ? 'detected (inactive)' : 'not detected';
      const ver = h.foundry_version || '-';
      const parity = h.parity === true ? 'synced' : h.parity === false ? 'drifted' : '-';
      const sync = h.sync_command || '';
      if (md) {
        lines.push(`| ${mdCell(name)} | ${mdCell(active)} | ${mdCell(ver)} | ${mdCell(parity)} | ${sync ? `\`${mdCell(sync)}\`` : '-'} |`);
      } else {
        lines.push(`    - ${name}: ${active}, v=${ver}, parity=${parity}${sync ? ` -> ${sync}` : ''}`);
      }
    }
  }
  if (payload.link) {
    const l = payload.link;
    if (l.ok === false) {
      const code = l.code || 'LINK_FAILED';
      const errMsg = l.error || 'Failed to install Foundry PATH shim.';
      if (md) {
        lines.push('', `**PATH Shim Error (\`${code}\`):** ${errMsg}`);
        if (l.fix) lines.push(`- **Fix:** ${l.fix}`);
      } else {
        lines.push(`  [FAIL] PATH shim (${code}): ${errMsg}`);
        if (l.fix) lines.push(`    Fix: ${l.fix}`);
      }
    } else {
      const shims = Array.isArray(l.shims) ? l.shims.join(', ') : '-';
      if (md) {
        lines.push('', `**PATH Shim (${l.dry_run ? 'dry-run' : 'installed'}):** \`${l.bin_dir}\` (${l.on_path ? 'on PATH' : 'not on PATH'})`);
        lines.push(`- Shims: ${l.shims?.map((s) => `\`${s}\``).join(', ') || '-'}`);
        if (l.path_hint) lines.push(`- Add to PATH: \`${l.path_hint}\``);
      } else {
        lines.push(`  PATH shim (${l.dry_run ? 'dry-run' : 'installed'}): ${l.bin_dir} [${l.on_path ? 'on PATH' : 'not on PATH'}]`);
        lines.push(`    Shims: ${shims}`);
        if (l.path_hint) lines.push(`    Add to PATH: ${l.path_hint}`);
      }
    }
  }
  if (payload.refs) {
    lines.push(md ? `- **Refs:** ${payload.refs.ok ? 'ok' : `${payload.refs.broken?.length ?? 0} broken`}` : `  Refs: ${payload.refs.ok ? 'ok' : `${payload.refs.broken?.length ?? 0} broken`}`);
  }
  if (payload.unused_deps) {
    const u = payload.unused_deps;
    const count = (u.confirmed?.length ?? 0) + (u.likely?.length ?? 0);
    lines.push(md ? `- **Unused deps:** ${count} candidate(s)` : `  Unused deps: ${count} candidate(s)`);
  }
  if (payload.roadmap) {
    lines.push(md ? `- **Roadmap:** ${payload.roadmap.ok ? `ok (${payload.roadmap.entries} entries)` : `${payload.roadmap.findings?.length ?? 0} finding(s)`}` : `  Roadmap: ${payload.roadmap.ok ? `ok (${payload.roadmap.entries} entries)` : `${payload.roadmap.findings?.length ?? 0} finding(s)`}`);
  }
  if (Array.isArray(payload.advisories) && payload.advisories.length) {
    if (md) lines.push('', '**Advisories:**');
    else lines.push('  Advisories:');
    for (const a of payload.advisories) lines.push(md ? `- ${a}` : `    - ${a}`);
  }
  return `${lines.join('\n')}\n`;
}

function formatTaskStatus(payload, md) {
  const counts = Object.entries(payload.counts || {})
    .map(([k, v]) => `${k}=${v}`)
    .join(', ') || 'empty';
  const lines = [];
  if (md) {
    lines.push('### Foundry Task Status', '', `- **Ledger:** ${counts}`);
  } else {
    lines.push(`Foundry Task Status (${counts})`);
  }
  if (payload.active_task) {
    const t = payload.active_task;
    if (md) {
      lines.push(`- **Active:** \`${t.id}\` — ${t.title} (base \`${shortSha(t.base_head)}\`)`);
    } else {
      lines.push(`  Active: ${t.id} — ${t.title}`);
      lines.push(`  Base:   ${shortSha(t.base_head)}`);
    }
    const steps = payload.verification?.steps ?? [];
    if (steps.length) {
      for (const s of steps) {
        lines.push(md ? `  - \`${s.command}\`: ${s.status}` : `    [${s.status}] ${s.command}`);
      }
    }
  } else {
    lines.push(md ? '- **Active:** none' : '  Active: none');
  }
  if (Array.isArray(payload.worktree_tasks) && payload.worktree_tasks.length) {
    lines.push(md ? `- **Worktree tasks:** ${payload.worktree_tasks.map((w) => `\`${w.id}\``).join(', ')}` : `  Worktree tasks: ${payload.worktree_tasks.map((w) => w.id).join(', ')}`);
  }
  return `${lines.join('\n')}\n`;
}

function formatTaskList(items, heading, md) {
  const lines = [];
  if (!items.length) {
    return md ? `### ${heading}\n\n_None._\n` : `${heading}: none\n`;
  }
  if (md) {
    lines.push(`### ${heading}`, '', '| ID | Status | Priority | Wave | Title |', '| --- | --- | --- | --- | --- |');
    for (const e of items) {
      lines.push(`| \`${mdCell(e.id)}\` | ${mdCell(e.status || '')} | ${mdCell(e.priority || '')} | ${mdCell(e.wave ?? '')} | ${mdCell(e.title || '')} |`);
    }
  } else {
    lines.push(`${heading} (${items.length}):`);
    for (const e of items) {
      const meta = [e.status, e.priority, e.wave !== undefined ? `w${e.wave}` : null].filter(Boolean).join(' | ');
      lines.push(`  ${String(e.id).padEnd(6)} [${meta}] ${e.title || ''}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

function formatTaskShow(entry, md) {
  const rows = [
    ['ID', entry.id],
    ['Title', entry.title],
    ['Status', entry.status],
    ['Priority', entry.priority || 'medium'],
    ['Wave', entry.wave ?? 1],
    ['Depends on', formatListPreview(entry.depends_on, 12)],
    ['Planned touches', formatListPreview(entry.planned_touches, 16)],
    ['Verify', Array.isArray(entry.verify) && entry.verify.length ? entry.verify.join(' && ') : 'none'],
    ...(Array.isArray(entry.stokes) && entry.stokes.length ? [['Stokes', formatListPreview(entry.stokes, 12)]] : []),
    ...(entry.summary ? [['Summary', entry.summary]] : []),
    ...(entry.notes ? [['Notes', entry.notes]] : []),
  ];
  if (md) {
    const lines = [`### Task \`${entry.id}\` — ${entry.title}`, '', '| Field | Value |', '| --- | --- |'];
    for (const [k, v] of rows.slice(2)) lines.push(`| ${mdCell(k)} | ${mdCell(v)} |`);
    return `${lines.join('\n')}\n`;
  }
  const lines = [`Task ${entry.id}: ${entry.title}`];
  for (const [k, v] of rows.slice(2)) lines.push(`  ${`${k}:`.padEnd(17)} ${v}`);
  return `${lines.join('\n')}\n`;
}

function formatGeneric(payload, md, meta) {
  const title = [meta?.cmd, meta?.sub].filter(Boolean).join(' ') || 'foundry';
  const entries = Object.entries(payload).filter(([k]) => k !== 'ok' && k !== 'identity');
  if (md) {
    const lines = [`### Foundry \`${title}\` — ${payload.ok === false ? 'FAIL' : 'PASS'}`];
    if (entries.length) {
      lines.push('', '| Key | Value |', '| --- | --- |');
      for (const [k, v] of entries) {
        const val = typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' ? String(v) : JSON.stringify(v);
        lines.push(`| \`${mdCell(k)}\` | ${mdCell(val.length > 200 ? `${val.slice(0, 197)}...` : val)} |`);
      }
    }
    return `${lines.join('\n')}\n`;
  }
  const lines = [`[${payload.ok === false ? 'FAIL' : 'PASS'}] foundry ${title}`];
  for (const [k, v] of entries) {
    const val = typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' ? String(v) : JSON.stringify(v);
    lines.push(`  ${`${k}:`.padEnd(18)} ${val.length > 200 ? `${val.slice(0, 197)}...` : val}`);
  }
  return `${lines.join('\n')}\n`;
}

export function formatCliOutput(payload, format = 'json', meta = {}) {
  if (format === 'json') {
    return `${JSON.stringify(payload)}\n`;
  }
  const md = format === 'md';
  if (!payload || typeof payload !== 'object') {
    return `${String(payload ?? '')}\n`;
  }
  const isStokesPayload = Boolean(
    (payload.file_sha256 && payload.sigma_id) ||
    (payload.proof_token && payload.law_code_digest) ||
    Array.isArray(payload.stokes_results)
  );
  if (payload.ok === false && !isStokesPayload && payload.match === undefined && payload.chain_continuous === undefined && !payload.package && !payload.hosts && !payload.link && !payload.code_checks) {
    return formatError(payload, md);
  }
  if (payload.help || (payload.usage && payload.flags)) {
    return formatHelp(payload, md);
  }
  if (isStokesPayload) {
    return formatStokesPayload(payload, md);
  }
  if (payload.proof && typeof payload.proof === 'object') {
    return formatReceipt(payload, md);
  }
  if (payload.match !== undefined || payload.chain_continuous !== undefined) {
    return formatVerifyCommitOrRange(payload, md);
  }
  if (payload.code_checks) {
    return formatLiveVerify(payload, md);
  }
  if (payload.package || payload.hosts || payload.link || payload.refs || payload.unused_deps || payload.release || payload.sessions) {
    return formatDoctor(payload, md);
  }
  if (payload.counts && Object.hasOwn(payload, 'active_task')) {
    return formatTaskStatus(payload, md);
  }
  if (Array.isArray(payload.candidates)) {
    return formatTaskList(payload.candidates, 'Ready Tasks', md);
  }
  if (Array.isArray(payload.entries)) {
    return formatTaskList(payload.entries, 'Tasks', md);
  }
  if (payload.entry && typeof payload.entry === 'object') {
    return formatTaskShow(payload.entry, md);
  }
  if (payload.command !== undefined && payload.output !== undefined) {
    const dur = fmtDuration(payload.duration_ms);
    if (md) {
      return `### Foundry Run — ${payload.ok ? 'PASS' : `FAIL (exit ${payload.exit_code})`}\n\n- **Command:** \`${payload.command}\`${dur ? `\n- **Duration:** ${dur}` : ''}\n\n\`\`\`text\n${payload.output}\n\`\`\`\n`;
    }
    return `[${payload.ok ? 'PASS' : 'FAIL'}] ${payload.command} (exit ${payload.exit_code}${dur ? `, ${dur}` : ''})\n${payload.output ? `${payload.output}\n` : ''}`;
  }
  return formatGeneric(payload, md, meta);
}
