// Human-readable output formatters (`--format text|md|json`) and stderr progress heartbeats.
// Zero runtime dependencies; pure rendering over structured Foundry CLI payloads.
import { Worker } from 'node:worker_threads';
import { AGENT_MARKERS } from './host-adapter.mjs';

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
  const lawsPassed = stokes.laws_passed ?? stokes.laws?.passed;
  const lawsTotal = stokes.laws_total ?? stokes.laws?.total;
  const laws =
    typeof lawsPassed === 'number' && typeof lawsTotal === 'number'
      ? `, ${lawsPassed}/${lawsTotal} laws`
      : '';
  const holPassed = stokes.holonomy_passed ?? stokes.holonomy?.passed;
  const holTotal = stokes.holonomy_total ?? stokes.holonomy?.loops_checked;
  const hol =
    typeof holTotal === 'number' && holTotal > 0
      ? `, ${holPassed ?? 0}/${holTotal} holonomy`
      : '';
  const manifests = Array.isArray(stokes.manifests) && stokes.manifests.length ? ` [${formatListPreview(stokes.manifests, 4)}]` : '';
  return `${state} (${prov}${laws}${hol})${manifests}`;
}

function extractLawFailures(laws) {
  if (!laws || typeof laws !== 'object') return [];
  if (Array.isArray(laws.failures) && laws.failures.length) return laws.failures;
  if (Array.isArray(laws.results)) return laws.results.filter((r) => r && r.ok === false);
  return [];
}

function extractHolonomyFailures(holonomy) {
  if (!holonomy || typeof holonomy !== 'object') return [];
  if (Array.isArray(holonomy.failures) && holonomy.failures.length) return holonomy.failures;
  if (Array.isArray(holonomy.results)) return holonomy.results.filter((r) => r && r.ok === false);
  return [];
}

function formatLawFailureText(lf) {
  if (!lf || typeof lf !== 'object') return String(lf ?? 'failed');
  const base = lf.error || lf.message || 'failed';
  const parts = [base];
  if (lf.code && !base.includes(lf.code)) parts.push(`[${lf.code}]`);
  if (lf.counterexample !== undefined && lf.counterexample !== null) {
    parts.push(`counterexample=${JSON.stringify(lf.counterexample)}`);
  }
  return parts.join(' ');
}

function formatHolonomyFailureText(hf) {
  if (!hf || typeof hf !== 'object') return String(hf ?? 'failed');
  const base = hf.error || hf.message || 'failed';
  const parts = [base];
  if (hf.code && !base.includes(hf.code)) parts.push(`[${hf.code}]`);
  if (typeof hf.defect === 'number' && Number.isFinite(hf.defect) && !base.includes('defect=')) {
    parts.push(`defect=${hf.defect}`);
  }
  return parts.join(' ');
}

function formatAblationSummary(ablation) {
  if (!ablation || typeof ablation !== 'object') return null;
  const details = [];
  if (typeof ablation.sensitive === 'number' && typeof ablation.evaluated === 'number') {
    details.push(`${ablation.sensitive}/${ablation.evaluated} sensitive`);
  }
  if (ablation.reason) details.push(ablation.reason);
  if (ablation.code && ablation.code !== ablation.reason) details.push(ablation.code);
  return `${ablation.result || '-'}${details.length ? ` (${details.join(', ')})` : ''}`;
}

function appendAblationDetails(lines, ablation, md, nested = false) {
  if (!ablation || typeof ablation !== 'object' || ablation.ok !== false) return;
  const summary = formatAblationSummary(ablation);
  const detail = [summary, ablation.error].filter(Boolean).join(' — ');
  if (detail) {
    lines.push(md ? `${nested ? '  - ' : '- '}**Ablation failure:** ${detail}` : `${nested ? '      * ' : '  '}Ablation failure: ${detail}`);
  }
  const badHunks = Array.isArray(ablation.hunks)
    ? ablation.hunks.filter((h) => h && (h.sensitive === false || h.ok === false))
    : [];
  if (badHunks.length) {
    const items = badHunks.slice(0, 8).map((h) => {
      const loc = h.file ? (h.start_line ? `${h.file}:${h.start_line}` : h.file) : (h.id || 'hunk');
      const status = h.error ? h.error : h.sensitive === false ? 'insensitive' : 'failed';
      return `${loc} (${status})`;
    });
    const more = badHunks.length > 8 ? ` (+${badHunks.length - 8} more)` : '';
    lines.push(
      md
        ? `${nested ? '  - ' : '- '}**Ablation hunks:** ${items.map((x) => `\`${mdCell(x)}\``).join(', ')}${more}`
        : `${nested ? '      * ' : '  '}Ablation hunks: ${items.join(', ')}${more}`
    );
  }
}

function appendStokesFailureDetails(lines, payload, md) {
  if (!payload || typeof payload !== 'object') return;
  if (Array.isArray(payload.errors) && payload.errors.length) {
    appendFindingsBlock(lines, 'Validation errors', payload.errors, md, 20);
  }
  const results = Array.isArray(payload.stokes_results)
    ? payload.stokes_results
    : Array.isArray(payload.results)
      ? payload.results
      : [];
  const topLawFails = results.length ? [] : extractLawFailures(payload.laws);
  const topHolFails = results.length ? [] : extractHolonomyFailures(payload.holonomy);
  if (topLawFails.length || topHolFails.length) {
    if (md) lines.push('', '**Failures:**');
    else lines.push('  Failures:');
    for (const lf of topLawFails.slice(0, 10)) {
      const id = lf.id || lf.name || 'law';
      const msg = formatLawFailureText(lf);
      lines.push(md ? `- Law \`${mdCell(id)}\`: ${msg}` : `    * Law ${id}: ${msg}`);
    }
    for (const hf of topHolFails.slice(0, 10)) {
      const id = hf.id || hf.loop || 'loop';
      const msg = formatHolonomyFailureText(hf);
      lines.push(md ? `- Holonomy \`${mdCell(id)}\`: ${msg}` : `    * Holonomy ${id}: ${msg}`);
    }
  }
  if (!results.length && payload.ablation && payload.ablation.ok === false) {
    appendAblationDetails(lines, payload.ablation, md, false);
  }
  const hasAnyNestedFailure = results.some(
    (r) =>
      r &&
      (r.ok === false ||
        extractLawFailures(r.laws).length > 0 ||
        extractHolonomyFailures(r.holonomy).length > 0 ||
        (r.ablation && r.ablation.ok === false))
  );
  if (results.length && (!payload.ok || results.length > 1 || hasAnyNestedFailure)) {
    if (md) {
      lines.push('', '**Manifests:**');
      for (const r of results) {
        const lPass = r.laws_passed ?? r.laws?.passed;
        const lTot = r.laws_total ?? r.laws?.total;
        const hPass = r.holonomy_passed ?? r.holonomy?.passed;
        const hTot = r.holonomy_total ?? r.holonomy?.loops_checked;
        const countParts = [];
        if (typeof lTot === 'number') countParts.push(`${lPass ?? 0}/${lTot} laws`);
        if (typeof hTot === 'number' && hTot > 0) countParts.push(`${hPass ?? 0}/${hTot} holonomy`);
        const counts = countParts.length ? ` (${countParts.join(', ')})` : '';
        lines.push(`- \`${mdCell(r.path || r.sigma_id || '-')}\`: ${mdCell(r.proof_state || (r.ok ? 'proven' : 'failed'))}${counts}${r.error ? ` — ${r.error}` : ''}`);
        for (const lf of extractLawFailures(r.laws).slice(0, 10)) {
          lines.push(`  - Law \`${mdCell(lf.id || lf.name || 'law')}\`: ${formatLawFailureText(lf)}`);
        }
        for (const hf of extractHolonomyFailures(r.holonomy).slice(0, 10)) {
          lines.push(`  - Holonomy \`${mdCell(hf.id || hf.loop || 'loop')}\`: ${formatHolonomyFailureText(hf)}`);
        }
        if (r.ablation && r.ablation.ok === false) {
          appendAblationDetails(lines, r.ablation, md, true);
        }
      }
    } else {
      lines.push('  Manifests:');
      for (const r of results) {
        const lPass = r.laws_passed ?? r.laws?.passed;
        const lTot = r.laws_total ?? r.laws?.total;
        const hPass = r.holonomy_passed ?? r.holonomy?.passed;
        const hTot = r.holonomy_total ?? r.holonomy?.loops_checked;
        const countParts = [];
        if (typeof lTot === 'number') countParts.push(`${lPass ?? 0}/${lTot} laws`);
        if (typeof hTot === 'number' && hTot > 0) countParts.push(`${hPass ?? 0}/${hTot} holonomy`);
        const counts = countParts.length ? ` (${countParts.join(', ')})` : '';
        lines.push(`    - ${r.path || r.sigma_id || '-'}: ${r.proof_state || (r.ok ? 'proven' : 'failed')}${counts}${r.error ? ` — ${r.error}` : ''}`);
        for (const lf of extractLawFailures(r.laws).slice(0, 10)) {
          lines.push(`      * Law ${lf.id || lf.name || 'law'}: ${formatLawFailureText(lf)}`);
        }
        for (const hf of extractHolonomyFailures(r.holonomy).slice(0, 10)) {
          lines.push(`      * Holonomy ${hf.id || hf.loop || 'loop'}: ${formatHolonomyFailureText(hf)}`);
        }
        if (r.ablation && r.ablation.ok === false) {
          appendAblationDetails(lines, r.ablation, md, true);
        }
      }
    }
  }
}

function formatFindingLine(f, md) {
  if (!f || typeof f !== 'object') return String(f ?? '');
  const code = f.code || f.id || 'finding';
  const idTag = f.id && f.code && f.id !== f.code ? `#${f.id}` : null;
  const fileOrPath = f.file || f.path || null;
  const loc = fileOrPath ? (f.line ? `${fileOrPath}:${f.line}` : fileOrPath) : (f.line ? `line ${f.line}` : null);
  const detail = f.message || f.msg || f.detail || f.snippet || (f.target ? `target=${f.target}` : '');
  const hint = f.fix_hint ? ` (fix: ${f.fix_hint})` : '';
  const head = md
    ? `\`${mdCell(code)}\`${idTag ? ` (\`${mdCell(idTag)}\`)` : ''}`
    : `${code}${idTag ? ` (${idTag})` : ''}`;
  const locPart = loc ? (md ? ` (\`${mdCell(loc)}\`)` : ` (${loc})`) : '';
  return `${head}${locPart}${detail ? `: ${detail}` : ''}${hint}`;
}

function appendFindingsBlock(lines, heading, findings, md, max = 25) {
  if (!Array.isArray(findings) || !findings.length) return;
  if (md) {
    lines.push('', `**${heading} (${findings.length}):**`);
    for (const f of findings.slice(0, max)) lines.push(`- ${formatFindingLine(f, true)}`);
    if (findings.length > max) lines.push(`- _...and ${findings.length - max} more._`);
  } else {
    lines.push(`  ${heading} (${findings.length}):`);
    for (const f of findings.slice(0, max)) lines.push(`    - ${formatFindingLine(f, false)}`);
    if (findings.length > max) lines.push(`    ...and ${findings.length - max} more`);
  }
}

const MAX_VERIFY_STREAM_LINES = 40;
const MAX_VERIFY_STREAM_CHARS = 4000;

function clipVerifyStream(raw, maxLines = MAX_VERIFY_STREAM_LINES, maxChars = MAX_VERIFY_STREAM_CHARS) {
  const text = typeof raw === 'string' ? raw.trimEnd() : '';
  if (!text) return '';
  const allLines = text.split(/\r?\n/);
  const kept = allLines.slice(-maxLines);
  let omitted = allLines.length - kept.length;
  while (kept.length > 1 && kept.join('\n').length > maxChars) {
    kept.shift();
    omitted++;
  }
  let body = kept.join('\n');
  let skippedChars = 0;
  if (body.length > maxChars) {
    skippedChars = body.length - maxChars;
    body = body.slice(-maxChars);
  }
  if (!omitted && !skippedChars) return body;
  const parts = [];
  if (omitted > 0) parts.push(`${omitted} earlier line(s)`);
  if (skippedChars > 0) parts.push(`${skippedChars} earlier char(s)`);
  return `...${parts.join(' and ')} omitted\n${body}`;
}

function markdownFence(text) {
  let longest = 2;
  for (const m of text.matchAll(/`+/g)) {
    if (m[0].length > longest) longest = m[0].length;
  }
  return '`'.repeat(longest + 1);
}

function appendVerifyStreams(lines, stdout, stderr, md) {
  for (const [label, raw] of [['Stdout', stdout], ['Stderr', stderr]]) {
    const text = clipVerifyStream(raw);
    if (!text) continue;
    if (md) {
      const fence = markdownFence(text);
      lines.push('', `**${label}:**`, '', `${fence}text`, text, fence);
    } else {
      lines.push(`${label}:`);
      for (const l of text.split(/\r?\n/)) lines.push(`  ${l}`);
    }
  }
}

function appendMutationDiagnostics(lines, mutation, md) {
  if (!mutation || typeof mutation !== 'object') return;
  const summary = formatMutationSummary(mutation);
  const reason = mutation.reason ? ` (${mutation.reason})` : '';
  if (summary) {
    lines.push(md ? `- **Mutation:** ${summary}${reason}` : `Mutation: ${summary}${reason}`);
  }
  if (Array.isArray(mutation.survivors) && mutation.survivors.length) {
    const items = mutation.survivors.slice(0, 12).map((s) => `${s.file}:${s.line} (${s.from} -> ${s.to})`);
    const more = mutation.survivors.length > 12 ? ` (+${mutation.survivors.length - 12} more)` : '';
    lines.push(
      md
        ? `- **Surviving mutants:** ${items.map((x) => `\`${mdCell(x)}\``).join(', ')}${more}`
        : `Surviving mutants: ${items.join(', ')}${more}`
    );
  }
}

function formatStokesPayload(payload, md) {
  const dur = fmtDuration(payload.duration_ms ?? payload.meter?.elapsed_ms);
  const isSeal = Boolean(payload.file_sha256 && payload.sigma_id);
  const lines = [];
  if (isSeal) {
    const metaHmac = payload.metadata_hmac || payload.manifest?.seal?.metadata_hmac || null;
    const preCode = payload.sealed_pre_code || payload.manifest?.seal?.sealed_pre_code || null;
    const rows = [
      ['Status', payload.ok ? 'SEALED' : 'FAIL'],
      ['Sigma ID', payload.sigma_id],
      ['Manifest', payload.path || '-'],
      ['Provenance', payload.provenance || '-'],
      ['Algorithm', payload.alg || '-'],
      ['Sigma SHA-256', shortSha(payload.sigma_sha256)],
      ['File SHA-256', shortSha(payload.file_sha256)],
      ...(metaHmac ? [['Metadata HMAC', shortSha(metaHmac)]] : []),
      ...(preCode ? [['Sealed pre-code', shortSha(preCode)]] : []),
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

  const label = payload.sigma_id || payload.file || formatListPreview(payload.manifests, 4);
  const lawsPassed = payload.laws_passed ?? payload.laws?.passed;
  const lawsTotal = payload.laws_total ?? payload.laws?.total;
  const holPassed = payload.holonomy_passed ?? payload.holonomy?.passed;
  const holTotal = payload.holonomy_total ?? payload.holonomy?.loops_checked;
  const fixText = payload.fix || payload.fix_hint || null;
  const rows = [
    ['Status', payload.ok ? 'PASS' : `FAIL (${payload.code || 'STOKES_VERIFY_FAILED'})`],
    ['Proof state', payload.proof_state || (payload.ok ? 'proven' : 'failed')],
    ['Provenance', payload.provenance || '-'],
    ...(payload.code_digest ? [['Code digest', shortSha(payload.code_digest)]] : []),
    ...(payload.law_code_digest ? [['Law-code digest', payload.law_code_digest]] : []),
    ...(payload.proof_token ? [['Proof token', payload.proof_token]] : []),
    ...(typeof lawsTotal === 'number' ? [['Laws', `${lawsPassed ?? 0}/${lawsTotal}`]] : []),
    ...(typeof holTotal === 'number' && holTotal > 0
      ? [['Holonomy', `${holPassed ?? 0}/${holTotal}`]]
      : []),
    ...(payload.concolic
      ? [['Concolic', `${payload.concolic.probe_vectors ?? 0} probes, ${payload.concolic.branch_sites ?? 0} branches`]]
      : []),
    ...(payload.ablation ? [['Ablation', formatAblationSummary(payload.ablation)]] : []),
    ...(payload.error ? [['Error', payload.error]] : []),
    ...(fixText ? [['Fix', fixText]] : []),
    ...(dur ? [['Duration', dur]] : []),
  ];
  if (md) {
    lines.push(`### Foundry Stokes Verification — ${mdCell(label)}`, '', '| Check | Result |', '| --- | --- |');
    for (const [k, v] of rows) lines.push(`| ${mdCell(k)} | ${mdCell(v)} |`);
  } else {
    lines.push(`[${payload.ok ? 'PASS' : 'FAIL'}] Stokes verification — ${label}${dur ? ` (${dur})` : ''}`);
    for (const [k, v] of rows.slice(1)) lines.push(`  ${`${k}:`.padEnd(18)} ${v}`);
  }
  appendStokesFailureDetails(lines, payload, md);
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
  const metaPairs = [
    ['Task', payload.id],
    ['Commit', payload.commit ? shortSha(payload.commit) : null],
    ['Range', payload.range],
    ['Base', payload.base ? shortSha(payload.base) : payload.base_ref ? shortSha(payload.base_ref) : null],
    ['File', payload.file],
    ['Worktree', payload.worktree],
    ['Red result', payload.red_result],
    ['Mutation result', payload.mutation_result],
    ['Proof state', payload.proof_state],
    ['Provenance', payload.provenance],
    ['HMAC code', payload.hmac_code],
  ].filter(([, v]) => v !== undefined && v !== null && v !== '');
  for (const [k, v] of metaPairs) {
    lines.push(md ? `- **${k}:** \`${mdCell(v)}\`` : `${k}: ${v}`);
  }

  for (const [label, list] of [
    ['Outside scope', Array.isArray(payload.outside) ? payload.outside : payload.scope?.outside],
    ['Overlaid files', payload.overlaid],
    ['Files', payload.files],
    ['Executable files', payload.executable_files],
    ['Missing', payload.missing],
    ['Tampered', payload.tampered],
    ['Control tampered', payload.control_tampered],
    ['Fixture tampered', payload.fixture_tampered],
    ['Oracle tampered', payload.oracle_tampered],
    ['Stokes tampered', payload.stokes_tampered],
    ['Removed checks', payload.removed_checks],
  ]) {
    if (Array.isArray(list) && list.length) {
      lines.push(md ? `- **${label}:** ${list.map((f) => `\`${mdCell(f)}\``).join(', ')}` : `${label}: ${list.join(', ')}`);
    }
  }
  if (payload.details && typeof payload.details === 'object' && !Array.isArray(payload.details)) {
    const detailPairs = [
      ['Conflict', payload.details.conflict],
      ['Existing path', payload.details.existing_path],
      ['Sigma ID', payload.details.sigma_id],
    ].filter(([, v]) => v !== undefined && v !== null && v !== '');
    for (const [k, v] of detailPairs) {
      lines.push(md ? `- **${k}:** \`${mdCell(v)}\`` : `${k}: ${v}`);
    }
  }
  if (Array.isArray(payload.overrides_used) && payload.overrides_used.length) {
    const ov = payload.overrides_used.map((o) => `${o.check || '?'}${o.file ? `(${o.file})` : ''}`).join(', ');
    lines.push(md ? `- **Active overrides:** ${ov}` : `Active overrides: ${ov}`);
  }
  if (Array.isArray(payload.conflicts) && payload.conflicts.length) {
    const items = payload.conflicts.map((c) => `${c.id}${c.conflicts_with ? ` <-> ${c.conflicts_with}` : ''} (${c.reason || 'conflict'})`);
    lines.push(md ? `- **Conflicts:** ${items.join('; ')}` : `Conflicts: ${items.join('; ')}`);
  }
  const findingList = Array.isArray(payload.findings) && payload.findings.length
    ? payload.findings
    : Array.isArray(payload.errors) && payload.errors.length
      ? payload.errors
      : Array.isArray(payload.details?.errors) && payload.details.errors.length
        ? payload.details.errors
        : Array.isArray(payload.code_checks?.findings) && payload.code_checks.findings.length
          ? payload.code_checks.findings
          : [];
  appendFindingsBlock(lines, 'Findings', findingList, md, 20);
  if (payload.command) {
    const exitInfo = payload.timed_out
      ? `timed out${payload.timeout_ms ? ` after ${payload.timeout_ms}ms` : ''}`
      : `exit ${payload.exit_code ?? 1}`;
    lines.push(md ? `- **Command:** \`${payload.command}\` (${exitInfo})` : `Command: ${payload.command} (${exitInfo})`);
  }
  if (payload.baseline && typeof payload.baseline === 'object') {
    const b = payload.baseline;
    const bSummary = `${b.ok ? 'pass' : `fail (exit ${b.exit_code ?? 1})`}${b.cached ? ', cached' : ''}${b.pre_existing_failure ? ', pre-existing failure' : ''}`;
    lines.push(md ? `- **Baseline:** ${bSummary}` : `Baseline: ${bSummary}`);
  }
  appendVerifyStreams(lines, payload.stdout, payload.stderr, md);
  if (!payload.stdout && !payload.stderr && typeof payload.output === 'string' && payload.output.trim()) {
    appendVerifyStreams(lines, payload.output, '', md);
  }
  appendMutationDiagnostics(lines, payload.mutation, md);
  if (Array.isArray(payload.results) && payload.results.length) {
    appendStokesFailureDetails(lines, { ...payload, errors: [] }, md);
  } else if (payload.stokes && typeof payload.stokes === 'object') {
    appendStokesFailureDetails(lines, payload.stokes, md);
  } else if (payload.laws || payload.holonomy || payload.ablation) {
    appendStokesFailureDetails(lines, { ...payload, errors: [] }, md);
  }
  if (Array.isArray(payload.also) && payload.also.length) {
    for (const a of payload.also) {
      if (typeof a === 'string') {
        lines.push(md ? `- **Also:** ${a}` : `Also: ${a}`);
      } else if (a && typeof a === 'object') {
        const extra = [a.error, a.fix ? `Fix: ${a.fix}` : null].filter(Boolean).join(' | ');
        lines.push(md ? `- **Also (\`${mdCell(a.code || 'BLOCKER')}\`):** ${extra || JSON.stringify(a)}` : `Also (${a.code || 'BLOCKER'}): ${extra || JSON.stringify(a)}`);
      }
    }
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
                ? `${v.ok ? 'ok' : 'fail'} (${v.proof_state || '-'}; ${v.provenance || '-'}${v.trust ? `; trust=${v.trust}` : ''}${v.law_code_digest ? `; law=${shortSha(v.law_code_digest)}` : ''}${v.code ? `; code=${v.code}` : ''})`
                : 'ok' in v
                  ? v.ok ? 'ok' : 'fail'
                  : `${v.actual ?? '-'} (claimed: ${v.claimed ?? '-'})`
              : String(v),
        ]),
        ...(payload.checked?.stokes?.error ? [['Stokes error', payload.checked.stokes.error]] : []),
        ...(payload.checked?.stokes && !payload.checked.stokes.ok && payload.checked.stokes.claimed_digest && payload.checked.stokes.claimed_digest !== payload.checked.stokes.law_code_digest
          ? [['Stokes digest', `${shortSha(payload.checked.stokes.law_code_digest)} (claimed: ${shortSha(payload.checked.stokes.claimed_digest)})`]]
          : []),
        ...(payload.checked?.stokes && !payload.checked.stokes.ok && payload.checked.stokes.claimed_token && payload.checked.stokes.claimed_token !== payload.checked.stokes.proof_token
          ? [['Stokes token', `${payload.checked.stokes.proof_token || '-'} (claimed: ${payload.checked.stokes.claimed_token})`]]
          : []),
        ...(Array.isArray(payload.checked?.stokes?.claimed_manifests) && payload.checked.stokes.claimed_manifests.length
          ? [['Claimed stokes manifests', payload.checked.stokes.claimed_manifests.join(', ')]]
          : []),
        ...claimedEntries.map(([k, v]) => [`Claimed only (${k})`, k === 'base' || k === 'proof' ? shortSha(v) : String(v)]),
        ...(dur ? [['Duration', dur]] : []),
      ];

  const commitRows = isRange && Array.isArray(payload.commits) ? payload.commits : [];
  const failedCommitDetails = commitRows.filter((c) => c.receipted && !c.ok && c.error);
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
    if (failedCommitDetails.length) {
      lines.push('', '**Failed commit details:**');
      for (const c of failedCommitDetails) {
        lines.push(`- \`${mdCell(shortSha(c.commit))}\` (\`${mdCell(c.code || 'FAILED')}\`): ${c.error}`);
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
        if (!c.ok && c.error) lines.push(`      ${c.error}`);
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
    ['Scope', payload.scope?.fires ? `out of scope (${formatListPreview(payload.scope.outside, 16)})` : 'ok'],
    ...(payload.baseline ? [['Baseline', payload.baseline.all_passed ? 'pass' : 'fail']] : []),
    ...(payload.mutation ? [['Mutation', formatMutationSummary(payload.mutation)]] : []),
    ...(payload.stokes ? [['Stokes', formatStokesSummary(payload.stokes)]] : []),
    ['Active overrides', String(payload.active_overrides?.length ?? 0)],
    ...(payload.error ? [['Error', payload.error]] : []),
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
  appendFindingsBlock(lines, 'Code check findings', findings, md, 20);
  if (Array.isArray(payload.baseline?.steps)) {
    const failedSteps = payload.baseline.steps.filter((s) => !s.ok);
    if (failedSteps.length) {
      lines.push(md ? '\n**Failed baseline steps:**' : '  Failed baseline steps:');
      for (const s of failedSteps) {
        const info = s.timed_out ? 'timed out' : `exit ${s.exit_code ?? 1}`;
        lines.push(md ? `- \`${mdCell(s.command)}\` (${info})` : `    - ${s.command} (${info})`);
        appendVerifyStreams(lines, s.stdout, s.stderr, md);
      }
    }
  }
  if (payload.mutation) {
    const mLines = [];
    appendMutationDiagnostics(mLines, payload.mutation, md);
    if (mLines.length > 1 || payload.mutation.reason || payload.mutation.survivors?.length) {
      lines.push(...mLines);
    }
  }
  if (payload.stokes && typeof payload.stokes === 'object') {
    if (payload.stokes.ok === false && (payload.stokes.fix || payload.stokes.fix_hint)) {
      const fixText = payload.stokes.fix || payload.stokes.fix_hint;
      lines.push(md ? `- **Stokes fix:** ${fixText}` : `  Stokes fix: ${fixText}`);
    }
    appendStokesFailureDetails(lines, payload.stokes, md);
  }
  if (Array.isArray(payload.active_overrides) && payload.active_overrides.length) {
    lines.push(md ? '\n**Active overrides:**' : '  Active overrides:');
    for (const o of payload.active_overrides) {
      const desc = `${o.check || '?'}${o.file ? ` (${o.file})` : ''}${o.once ? ' [once]' : ''}${o.why ? `: ${o.why}` : ''}`;
      lines.push(md ? `- ${desc}` : `    - ${desc}`);
    }
  }
  if (Array.isArray(payload.active_task?.steps) && payload.active_task.steps.length) {
    lines.push(md ? '\n**Task verify steps:**' : '  Task verify steps:');
    for (const s of payload.active_task.steps) {
      lines.push(md ? `- \`${mdCell(s.command)}\`: ${s.status}` : `    [${s.status}] ${s.command}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

function formatDoctor(payload, md) {
  const lines = [];
  const failTag = !payload.ok && payload.code ? ` (${payload.code})` : '';
  lines.push(md ? `### Foundry Doctor — ${payload.ok ? 'PASS' : 'FAIL'}${failTag}` : `[${payload.ok ? 'PASS' : 'FAIL'}] Foundry Doctor${failTag}`);
  if (!payload.ok && payload.error) {
    lines.push(md ? `- **Error:** ${payload.error}` : `  Error: ${payload.error}`);
  }
  if (!payload.ok && payload.fix) {
    lines.push(md ? `- **Fix:** ${payload.fix}` : `  Fix: ${payload.fix}`);
  }
  if (payload.package) {
    const p = payload.package;
    const summary = `v${p.version || '?'} (${p.valid ? 'valid' : 'invalid'}, ${p.packaged_files ?? 0} files, sha ${shortSha(p.tree_sha256)})`;
    lines.push(md ? `- **Package:** ${summary}` : `  Package: ${summary}`);
    if (Array.isArray(p.missing) && p.missing.length) {
      lines.push(md ? `- **Package missing:** ${p.missing.map((m) => `\`${mdCell(m)}\``).join(', ')}` : `    Missing: ${p.missing.join(', ')}`);
    }
    if (p.version_aligned === false && p.versions) {
      const vers = Object.entries(p.versions).map(([k, v]) => `${k}=${v}`).join(', ');
      lines.push(md ? `- **Version mismatch:** ${vers}` : `    Versions: ${vers}`);
    }
    if (p.hook_wiring && !p.hook_wiring.ok && Array.isArray(p.hook_wiring.problems) && p.hook_wiring.problems.length) {
      appendFindingsBlock(lines, 'Hook wiring problems', p.hook_wiring.problems, md, 15);
    }
    if (Array.isArray(p.skills?.problems) && p.skills.problems.length) {
      appendFindingsBlock(lines, 'Skill package problems', p.skills.problems, md, 15);
    }
  }
  if (payload.hosts && typeof payload.hosts === 'object') {
    if (md) lines.push('', '| Host | Active | Version | Cache Parity | Sync Command |', '| --- | --- | --- | --- | --- |');
    else lines.push('  Hosts:');
    for (const [name, h] of Object.entries(payload.hosts)) {
      const active = h.foundry_v2_active ? 'yes' : h.detected ? 'detected (inactive)' : 'not detected';
      const ver = h.foundry_version || '-';
      const driftSuffix = h.parity === false && h.drifted_files?.length ? ` (${h.drifted_files.length} files)` : '';
      const parity = h.parity === true ? 'synced' : h.parity === false ? `drifted${driftSuffix}` : '-';
      const sync = h.sync_command || '';
      if (md) {
        lines.push(`| ${mdCell(name)} | ${mdCell(active)} | ${mdCell(ver)} | ${mdCell(parity)} | ${sync ? `\`${mdCell(sync)}\`` : '-'} |`);
      } else {
        lines.push(`    - ${name}: ${active}, v=${ver}, parity=${parity}${sync ? ` -> ${sync}` : ''}`);
        if (h.parity === false && Array.isArray(h.drifted_files) && h.drifted_files.length) {
          lines.push(`      drifted: ${formatListPreview(h.drifted_files, 12)}`);
        }
      }
    }
    if (md) {
      for (const [name, h] of Object.entries(payload.hosts)) {
        if (h.parity === false && Array.isArray(h.drifted_files) && h.drifted_files.length) {
          lines.push(`- **Drifted (${mdCell(name)}):** ${h.drifted_files.slice(0, 12).map((f) => `\`${mdCell(f)}\``).join(', ')}${h.drifted_files.length > 12 ? ` (+${h.drifted_files.length - 12} more)` : ''}`);
        }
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
    const refFindings = Array.isArray(payload.refs.findings) ? payload.refs.findings : (payload.refs.broken ?? []);
    const refText = payload.refs.ok
      ? `ok (${payload.refs.scanned ?? 0} scanned)`
      : `${refFindings.length} broken (${payload.refs.scanned ?? 0} scanned)`;
    lines.push(md ? `- **Refs:** ${refText}` : `  Refs: ${refText}`);
    appendFindingsBlock(lines, 'Reference findings', refFindings, md, 25);
  }
  if (payload.unused_deps) {
    const u = payload.unused_deps;
    const confirmed = u.confirmed ?? [];
    const likely = u.likely ?? [];
    const unknown = u.unknown ?? [];
    const count = confirmed.length + likely.length;
    lines.push(md ? `- **Unused deps:** ${count} candidate(s)` : `  Unused deps: ${count} candidate(s)`);
    for (const [label, list] of [['Confirmed unused', confirmed], ['Likely unused', likely], ['Tooling/unverified', unknown]]) {
      if (!list.length) continue;
      const items = list.slice(0, 15).map((d) => `${d.ecosystem}:${d.package}${d.reason ? ` (${d.reason})` : ''}`);
      const more = list.length > 15 ? ` (+${list.length - 15} more)` : '';
      lines.push(md ? `  - **${label}:** ${items.join(', ')}${more}` : `    ${label}: ${items.join(', ')}${more}`);
    }
  }
  if (payload.sessions) {
    const s = payload.sessions;
    const repeats = Array.isArray(s.repeated_commands) ? s.repeated_commands : [];
    const truncated = Array.isArray(s.sessions) ? s.sessions.filter((x) => (x.truncatedReads ?? 0) > 0) : [];
    lines.push(
      md
        ? `- **Sessions:** ${s.sessions_scanned ?? 0} scanned, ${repeats.length} repeated command(s)`
        : `  Sessions: ${s.sessions_scanned ?? 0} scanned, ${repeats.length} repeated command(s)`
    );
    for (const r of repeats.slice(0, 15)) {
      lines.push(md ? `  - \`${mdCell(r.command)}\` (${r.sessions} sessions)` : `    - ${r.command} (${r.sessions} sessions)`);
    }
    for (const t of truncated.slice(0, 10)) {
      lines.push(
        md
          ? `  - Truncated reads in \`${mdCell(t.sessionId || '-')}\`: ${t.truncatedReads}`
          : `    - Truncated reads in ${t.sessionId || '-'}: ${t.truncatedReads}`
      );
    }
  }
  if (payload.release) {
    const r = payload.release;
    const relFindings = Array.isArray(r.findings) ? r.findings : [];
    const relSummary = `${r.ok ? 'PASS' : 'FAIL'} v${r.version || '?'} (${r.tracked_files ?? 0} tracked, ${r.assets_checked ?? 0} assets, ${r.markdown_scanned ?? 0} md${r.online ? ', online' : ''})`;
    lines.push(md ? `- **Release:** ${relSummary}` : `  Release: ${relSummary}`);
    if (r.github) {
      lines.push(md ? `  - **GitHub:** \`${mdCell(r.github.repo)}\` (PVR=${r.github.pvr_enabled ?? 'unknown'})` : `    GitHub: ${r.github.repo} (PVR=${r.github.pvr_enabled ?? 'unknown'})`);
    }
    appendFindingsBlock(lines, 'Release findings', relFindings, md, 25);
    if (Array.isArray(r.advisories) && r.advisories.length) {
      for (const a of r.advisories) {
        if (!Array.isArray(payload.advisories) || !payload.advisories.includes(a)) {
          lines.push(md ? `  - Advisory: ${a}` : `    - Advisory: ${a}`);
        }
      }
    }
  }
  if (payload.roadmap) {
    const rmFindings = Array.isArray(payload.roadmap.findings) ? payload.roadmap.findings : [];
    lines.push(
      md
        ? `- **Roadmap:** ${payload.roadmap.ok ? `ok (${payload.roadmap.entries} entries)` : `${rmFindings.length} finding(s)`}`
        : `  Roadmap: ${payload.roadmap.ok ? `ok (${payload.roadmap.entries} entries)` : `${rmFindings.length} finding(s)`}`
    );
    appendFindingsBlock(lines, 'Roadmap findings', rmFindings, md, 25);
  }
  if (Array.isArray(payload.advisories) && payload.advisories.length) {
    if (md) lines.push('', '**Advisories:**');
    else lines.push('  Advisories:');
    for (const a of payload.advisories) lines.push(md ? `- ${a}` : `    - ${a}`);
  }
  return `${lines.join('\n')}\n`;
}

function formatTaskCheck(payload, md) {
  const findings = Array.isArray(payload.findings) ? payload.findings : [];
  const summary = payload.exists === false ? 'no ROADMAP.jsonl' : `${payload.entries ?? 0} entries, ${findings.length} finding(s)`;
  const lines = [
    md
      ? `### Foundry Roadmap Check — ${payload.ok ? 'PASS' : 'FAIL'} (${summary})`
      : `[${payload.ok ? 'PASS' : 'FAIL'}] Foundry Roadmap Check (${summary})`,
  ];
  appendFindingsBlock(lines, 'Findings', findings, md, 25);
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

function formatSealPayload(payload, md) {
  const lines = [];
  const status = payload.ok === false ? `FAIL (${payload.code || 'SEALED_STATE_TAMPERED'})` : payload.enabled ? 'ENABLED' : 'OFF';
  const rows = [
    ['Status', status],
    ...(payload.oracle ? [['Oracle mode', payload.oracle]] : []),
    ...(payload.task_id ? [['Task', payload.task_id]] : []),
    ...(payload.sealed_at ? [['Sealed at', payload.sealed_at]] : []),
    ...(typeof payload.control_targets === 'number' ? [['Control targets', String(payload.control_targets)]] : []),
    ['Globs', formatListPreview(payload.globs, 16)],
    ['Fixtures', `${Array.isArray(payload.fixtures) ? payload.fixtures.length : (payload.sealed_fixtures ?? 0)}: ${formatListPreview(payload.fixtures, 16)}`],
    ...(Array.isArray(payload.acceptance_oracles) && payload.acceptance_oracles.length
      ? [['Acceptance oracles', formatListPreview(payload.acceptance_oracles, 12)]]
      : []),
    ...(Array.isArray(payload.stokes_seals) && payload.stokes_seals.length
      ? [['Stokes seals', formatListPreview(payload.stokes_seals, 12)]]
      : []),
    ...(payload.error ? [['Error', payload.error]] : []),
    ...(payload.fix ? [['Fix', payload.fix]] : []),
  ];
  if (md) {
    lines.push(`### Foundry Seal — ${status}`, '', '| Field | Value |', '| --- | --- |');
    for (const [k, v] of rows.slice(1)) lines.push(`| ${mdCell(k)} | ${mdCell(v)} |`);
  } else {
    lines.push(`[${payload.ok === false ? 'FAIL' : 'PASS'}] Foundry Seal (${status})`);
    for (const [k, v] of rows.slice(1)) lines.push(`  ${`${k}:`.padEnd(20)} ${v}`);
  }
  for (const [label, list] of [
    ['Control tampered', payload.control_tampered],
    ['Fixture tampered', payload.fixture_tampered],
    ['Oracle tampered', payload.oracle_tampered],
    ['Stokes tampered', payload.stokes_tampered],
  ]) {
    if (Array.isArray(list) && list.length) {
      lines.push(md ? `- **${label}:** ${list.map((f) => `\`${mdCell(f)}\``).join(', ')}` : `  ${label}: ${list.join(', ')}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

function formatOverridesPayload(payload, md) {
  const list = Array.isArray(payload.overrides) ? payload.overrides : [];
  if (!list.length) {
    return md ? '### Foundry Overrides\n\n_None._\n' : 'Foundry Overrides: none\n';
  }
  const lines = [];
  if (md) {
    lines.push(`### Foundry Overrides (${list.length})`, '', '| Check | Scope | Mode | Reason |', '| --- | --- | --- | --- |');
    for (const o of list) {
      const scope = o.file || (Array.isArray(o.scope_files) && o.scope_files.length ? formatListPreview(o.scope_files, 6) : o.task_id ? `task:${o.task_id}` : 'repo');
      const mode = o.permanent ? 'permanent' : o.once ? 'once' : o.task_id ? `task:${o.task_id}` : 'active';
      lines.push(`| \`${mdCell(o.check || '?')}\` | \`${mdCell(scope)}\` | ${mdCell(mode)} | ${mdCell(o.why || '')} |`);
    }
  } else {
    lines.push(`Foundry Overrides (${list.length}):`);
    for (const o of list) {
      const scope = o.file || (Array.isArray(o.scope_files) && o.scope_files.length ? formatListPreview(o.scope_files, 6) : o.task_id ? `task:${o.task_id}` : 'repo');
      const mode = o.permanent ? 'permanent' : o.once ? 'once' : o.task_id ? `task:${o.task_id}` : 'active';
      lines.push(`  - ${o.check || '?'} (${scope}) [${mode}]${o.why ? `: ${o.why}` : ''}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

function formatImpactPayload(payload, md) {
  const lines = [];
  if (payload.files && typeof payload.files === 'object' && !Array.isArray(payload.files)) {
    const entries = Object.entries(payload.files);
    const header = `Foundry Impact Map (${payload.included ?? entries.length}/${payload.total_matched ?? entries.length} files${payload.truncated ? ', truncated' : ''})`;
    if (md) {
      lines.push(`### ${header}`, '', '| File | Exported Symbols |', '| --- | --- |');
      for (const [f, syms] of entries) {
        lines.push(`| \`${mdCell(f)}\` | ${mdCell(Array.isArray(syms) && syms.length ? syms.join(', ') : '-')} |`);
      }
    } else {
      lines.push(header);
      for (const [f, syms] of entries) {
        lines.push(`  - ${f}: ${Array.isArray(syms) && syms.length ? syms.join(', ') : '(no exports)'}`);
      }
    }
    return `${lines.join('\n')}\n`;
  }
  const targets = Array.isArray(payload.targets) ? payload.targets : payload.target ? [payload.target] : [];
  const syms = Array.isArray(payload.exported_symbols)
    ? formatListPreview(payload.exported_symbols, 20)
    : payload.exported_symbols && typeof payload.exported_symbols === 'object'
      ? Object.entries(payload.exported_symbols).map(([f, s]) => `${f}: [${formatListPreview(s, 8)}]`).join('; ')
      : 'none';
  const rows = [
    ['Targets', formatListPreview(targets, 12)],
    ['Exported symbols', syms],
    ['Direct callers', formatListPreview(payload.direct_callers, 20)],
    ['Related tests', formatListPreview(payload.related_tests, 20)],
  ];
  if (md) {
    lines.push('### Foundry Impact', '', '| Field | Value |', '| --- | --- |');
    for (const [k, v] of rows) lines.push(`| ${mdCell(k)} | ${mdCell(v)} |`);
  } else {
    lines.push(`Foundry Impact (${formatListPreview(targets, 4)})`);
    for (const [k, v] of rows.slice(1)) lines.push(`  ${`${k}:`.padEnd(18)} ${v}`);
  }
  return `${lines.join('\n')}\n`;
}

function formatRunPayload(payload, md) {
  const dur = fmtDuration(payload.duration_ms);
  const exitLabel = payload.timed_out ? `timed out, exit ${payload.exit_code}` : `exit ${payload.exit_code}`;
  const outText = String(payload.output ?? '');
  if (md) {
    const lines = [
      `### Foundry Run — ${payload.ok ? 'PASS' : `FAIL (${exitLabel})`}`,
      '',
      `- **Command:** \`${payload.command}\``,
      ...(dur ? [`- **Duration:** ${dur}`] : []),
    ];
    if (outText) {
      const fence = markdownFence(outText);
      lines.push('', `${fence}text`, outText, fence);
    }
    return `${lines.join('\n')}\n`;
  }
  return `[${payload.ok ? 'PASS' : 'FAIL'}] ${payload.command} (${exitLabel}${dur ? `, ${dur}` : ''})\n${outText ? `${outText}\n` : ''}`;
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
        lines.push(`| \`${mdCell(k)}\` | ${mdCell(val.length > 600 ? `${val.slice(0, 597)}...` : val)} |`);
      }
    }
    return `${lines.join('\n')}\n`;
  }
  const lines = [`[${payload.ok === false ? 'FAIL' : 'PASS'}] foundry ${title}`];
  for (const [k, v] of entries) {
    const val = typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' ? String(v) : JSON.stringify(v);
    lines.push(`  ${`${k}:`.padEnd(18)} ${val.length > 600 ? `${val.slice(0, 597)}...` : val}`);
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
  const isRunPayload = payload.command !== undefined && payload.output !== undefined;
  const isStokesPayload = Boolean(
    (payload.file_sha256 && payload.sigma_id) ||
    (payload.proof_token && payload.law_code_digest) ||
    Array.isArray(payload.stokes_results) ||
    (payload.proof_state !== undefined && (Array.isArray(payload.results) || (payload.laws && typeof payload.laws === 'object'))) ||
    (payload.sigma_id && payload.laws && typeof payload.laws === 'object')
  );
  const isDoctorPayload = Boolean(
    payload.package || payload.hosts || payload.link || payload.refs || payload.unused_deps || payload.release || payload.sessions || payload.roadmap
  );
  const isTaskCheckPayload = typeof payload.exists === 'boolean' && Array.isArray(payload.findings);
  const isSealPayload = Boolean(
    payload.ok !== false &&
    (payload.control_targets !== undefined || (typeof payload.enabled === 'boolean' && Array.isArray(payload.globs)))
  );
  const isImpactPayload = Boolean(
    (Array.isArray(payload.targets) && (Array.isArray(payload.direct_callers) || Array.isArray(payload.related_tests))) ||
    (typeof payload.total_matched === 'number' && payload.files && typeof payload.files === 'object' && !Array.isArray(payload.files))
  );
  if (
    payload.ok === false &&
    !isRunPayload &&
    !isStokesPayload &&
    !isDoctorPayload &&
    !isTaskCheckPayload &&
    payload.match === undefined &&
    payload.chain_continuous === undefined &&
    !payload.code_checks
  ) {
    return formatError(payload, md);
  }
  if (payload.help || (payload.usage && payload.flags)) {
    return formatHelp(payload, md);
  }
  if (isRunPayload) {
    return formatRunPayload(payload, md);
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
  if (isDoctorPayload) {
    return formatDoctor(payload, md);
  }
  if (isTaskCheckPayload) {
    return formatTaskCheck(payload, md);
  }
  if (isSealPayload) {
    return formatSealPayload(payload, md);
  }
  if (Array.isArray(payload.overrides)) {
    return formatOverridesPayload(payload, md);
  }
  if (isImpactPayload) {
    return formatImpactPayload(payload, md);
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
  return formatGeneric(payload, md, meta);
}
