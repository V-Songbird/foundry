// Deterministic PostToolUse output compressor (Claude Code), subagent brief,
// PreCompact state preservation, and exit-code unwrapper (Fix #6 & Fix #13).
// Voice/knobs/output-styles are removed.
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path, { dirname, join, resolve } from 'node:path';
import { pluginDataDir, readTailLines, safeWriteFileSync, settingOff } from './host-adapter.mjs';

export const SUBAGENT_BRIEF =
  'Your final message is consumed by the calling agent as a tool result, not read as chat: ' +
  'return the findings themselves — data, paths, identifiers, verbatim errors — in complete ' +
  'clauses, with no preamble, no restating of your instructions, and no offers of further help. ' +
  'Mark what you could not confirm, and say where you looked. ' +
  'Emit no text between tool calls either: nobody reads it. Chain the calls and put everything in that one final message.';

export const PRECOMPACT_STATIC_BLOCK =
  'Summary format: a compact structured list, not prose. Preserve verbatim every file path, ' +
  'identifier, command, version number, error message, decision, and open thread — losing one ' +
  'forces re-exploration that costs more than the summary saves. Drop narration, pleasantries, ' +
  'step-by-step retellings, and content restated from tool outputs. One fact per line.';

const SIDECAR_ROOT = join(tmpdir(), 'foundry-sidecar');
const STALE_MS = 24 * 60 * 60 * 1000;
const SIDECAR_MIN_CHARS = 12000;
export const RANGED_READ_MIN_CHARS = 15000;
const GREP_MIN_CHARS = 4000;
const GREP_MIN_SAVED_CHARS = 600;
const GREP_KEEP_PER_FILE = 3;
const CAP_PASS = 60;
const CAP_FAIL = 250;
const DIGEST_HEAD = 20;
const DIGEST_TAIL = 15;
const DIGEST_SIGNAL_SAMPLE = 10;
const DIGEST_SECTION_SAMPLE = 20;
const MAX_KEPT_SECTION_HEADERS = 16;

export const SECTION_HEADER_RE = /^(?:={2,}\s+[^=\s].*|#{2,6}\s+\S.*|-{3,}\s+(?![ab]\/\S|[-]+$)\S.*)$/;

export const NOTE_TEXT =
  "Foundry's output compressor is active in this session. Telemetry notes appear only in " +
  'Bash/PowerShell output, Reads of logs/generated/sidecar files, and long Grep results, each opening with ' +
  '[foundry hook:. Short ranged Reads (offset/limit < 15k chars) return verbatim. Omission is deterministic: warning/error/failure ' +
  'lines are preserved, and oversized outputs without secrets are saved to a 128-bit sha256 sidecar file named in the digest.';

// ---------------------------------------------------------------------------
// Sidecar & Sentinel Store (Fix #13: 128-bit sha256 + sentinel survives --resume)
// ---------------------------------------------------------------------------

export function sidecarHash(content) {
  return createHash('sha256').update(String(content ?? ''), 'utf8').digest('hex').slice(0, 32);
}

export function sessionSidecarDir(sessionId) {
  const safe = String(sessionId || 'unknown').replace(/[^a-zA-Z0-9-]/g, '_');
  return join(SIDECAR_ROOT, process.platform === 'win32' ? safe.toLowerCase() : safe);
}

export function isSidecarPath(filePath) {
  if (typeof filePath !== 'string' || !filePath.trim()) return false;
  const fold = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
  const resolved = fold(resolve(filePath.trim()));
  const root = fold(resolve(SIDECAR_ROOT) + path.sep);
  return resolved.startsWith(root);
}

export function removeSessionSidecars(sessionId) {
  const dir = sessionSidecarDir(sessionId);
  try {
    if (!existsSync(dir)) return false;
    rmSync(dir, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

export function sweepStaleSidecars(maxAgeMs = STALE_MS, now = Date.now()) {
  const cutoff = now - maxAgeMs;
  let entries;
  try {
    entries = readdirSync(SIDECAR_ROOT);
  } catch {
    return 0;
  }
  let removed = 0;
  for (const name of entries) {
    const full = join(SIDECAR_ROOT, name);
    try {
      if (statSync(full).mtimeMs >= cutoff) continue;
      rmSync(full, { recursive: true, force: true });
      removed++;
    } catch {
      /* ignore */
    }
  }
  return removed;
}

/**
 * Fix #13: Sentinel lives in $PLUGIN_DATA/notes/, strictly outside SIDECAR_ROOT/<session>,
 * so SessionEnd sidecar cleanup never wipes it and `--resume` preserves prompt cache.
 */
export function noteSentinelPath(sessionId) {
  const safe = String(sessionId || 'unknown').replace(/[^a-zA-Z0-9-]/g, '_');
  const key = process.platform === 'win32' ? safe.toLowerCase() : safe;
  return join(pluginDataDir(), 'notes', `${key}.note`);
}

export function claimSessionNote(sessionId, customDir = null) {
  if (typeof sessionId !== 'string' || !sessionId.trim()) return false;
  try {
    const target = customDir
      ? join(customDir, `${sessionId.replace(/[^a-zA-Z0-9-]/g, '_')}.note`)
      : noteSentinelPath(sessionId);
    try {
      if (lstatSync(target).isSymbolicLink()) return false;
    } catch (err) {
      if (err.code !== 'ENOENT') return false;
    }
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, '', { flag: 'wx', mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Expanded Secret Screen (Fix #13: github_pat_, glpat-, AIza, eyJ JWT + existing)
// ---------------------------------------------------------------------------

export const SECRET_RES = [
  /\bsk-[A-Za-z0-9_-]{16,}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
  /\bglpat-[A-Za-z0-9_-]{16,}\b/,
  /\bAIza[0-9A-Za-z_-]{30,}\b/,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY[A-Z0-9 ]*-----/,
  /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/,
  /\b\w+:\/\/[^\s/:@]+:[^\s/:@]+@[^\s/]+/,
];

export function containsSecret(text) {
  return SECRET_RES.some((re) => re.test(String(text ?? '')));
}

export function sidecarTarget(content, sessionId) {
  if (settingOff('SIDECAR') || !sessionId) return null;
  if (containsSecret(content)) return null;
  return join(sessionSidecarDir(sessionId), `${sidecarHash(content)}.txt`);
}

function writeSidecar(file, content) {
  try {
    mkdirSync(dirname(file), { recursive: true });
    if (!existsSync(file)) safeWriteFileSync(file, content);
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Exit-Code Unwrapping (Fix #6: [[hush:exit=N]] + top-level event.exit_code)
// ---------------------------------------------------------------------------

const WRAPPED_EXIT_RE = /(?:\r?\n|^)\[\[(?:hush|foundry):exit=([^\]]*)\]\][ \t]*\r?\n?$/;
const EXIT_WRAP_TAIL_RE = /\r?\n(?:__(?:hush|foundry)_exit=\$\?|Write-Output '\[\[(?:hush|foundry):exit=)[\s\S]*$/;
const PS_WRAP_RE = /^& \{ (.*) \} 2>&1 \| Out-String -Width 4096$/;

export function extractWrappedExit(text) {
  if (typeof text !== 'string') return null;
  const m = WRAPPED_EXIT_RE.exec(text);
  if (!m) return null;
  const raw = m[1].trim();
  const parsed = /^-?\d+$/.test(raw) ? Number.parseInt(raw, 10) : null;
  return {
    exitCode: Number.isFinite(parsed) ? parsed : null,
    cleanText: text.slice(0, m.index),
  };
}

export function unwrapCommand(command) {
  if (typeof command !== 'string') return '';
  const line = command.replace(EXIT_WRAP_TAIL_RE, '').trim();
  const ps = PS_WRAP_RE.exec(line);
  return (ps ? ps[1] : line).replace(/\s+2>\S*/g, '').trim();
}

/**
 * Fix #6 & Task 102: Unified shell execution outcome extractor for PostToolUse / PostToolUseFailure
 * across all 3 hosts (Claude Code, Codex 0.170.0 without top-level exit_code, Antigravity).
 */
export function extractExecutionOutcome(host, event = {}) {
  const hookEvent = String(event.hook_event_name ?? event.hookEventName ?? 'PostToolUse');
  const isFailureEvent = hookEvent === 'PostToolUseFailure';

  if (host === 'antigravity') {
    const name = event.toolCall?.name ?? '';
    if (name !== 'run_command') {
      return { isShell: false, command: '', exitCode: null, ok: true, interrupted: false, outputText: '' };
    }
    const command = unwrapCommand(String(event.toolCall?.args?.CommandLine ?? ''));
    const rawOut = String(event.toolResponse ?? event.output ?? event.result ?? event.error ?? '');
    let topCode =
      typeof event.exit_code === 'number'
        ? event.exit_code
        : typeof event.exitCode === 'number'
          ? event.exitCode
          : null;
    if (topCode === null && rawOut) {
      const m = /^Command exited with code (-?\d+)\./m.exec(rawOut);
      if (m) topCode = Number.parseInt(m[1], 10);
    }
    const hasErr = isFailureEvent || Boolean(event.error) || (topCode !== null && topCode !== 0);
    return {
      isShell: true,
      command,
      exitCode: topCode ?? (hasErr ? 1 : 0),
      ok: !hasErr,
      interrupted: false,
      outputText: rawOut,
    };
  }

  const tool = String(event.tool_name ?? '');
  if (!['Bash', 'PowerShell'].includes(tool)) {
    return { isShell: false, command: '', exitCode: null, ok: true, interrupted: false, outputText: '' };
  }
  const rawCmd = String(event.tool_input?.command ?? '');
  const command = unwrapCommand(rawCmd);
  const resp = event.tool_response ?? event.tool_result;

  let parsedRespJson = null;
  if (typeof resp === 'string' && resp.trim().startsWith('{')) {
    try {
      const candidate = JSON.parse(resp);
      if (candidate && typeof candidate === 'object') parsedRespJson = candidate;
    } catch {
      /* plain text response */
    }
  }

  const pickNumericExit = (obj) => {
    if (!obj || typeof obj !== 'object') return null;
    for (const k of ['exit_code', 'exitCode', 'code']) {
      if (typeof obj[k] === 'number') return obj[k];
    }
    if (obj.metadata && typeof obj.metadata === 'object') {
      for (const k of ['exit_code', 'exitCode', 'code']) {
        if (typeof obj.metadata[k] === 'number') return obj.metadata[k];
      }
    }
    return null;
  };

  let exitCode =
    typeof event.exit_code === 'number'
      ? event.exit_code
      : typeof event.exitCode === 'number'
        ? event.exitCode
        : (pickNumericExit(resp) ?? pickNumericExit(parsedRespJson));

  const textParts = [];
  if (typeof resp === 'string' && !parsedRespJson) {
    textParts.push(resp);
  } else {
    const obj = parsedRespJson ?? (resp && typeof resp === 'object' ? resp : null);
    if (obj) {
      for (const field of ['stdout', 'stderr', 'output', 'content', 'aggregated_output', 'formatted_output']) {
        if (typeof obj[field] === 'string' && obj[field]) textParts.push(obj[field]);
      }
    }
  }
  if (typeof event.error === 'string' && event.error) {
    textParts.push(event.error);
  }

  let wrapped = null;
  for (const piece of typeof resp === 'string' ? [resp, ...textParts] : textParts) {
    const w = extractWrappedExit(piece);
    if (w) {
      wrapped = w;
      break;
    }
  }
  if (wrapped && wrapped.exitCode !== null) {
    exitCode = wrapped.exitCode;
  }

  const combinedText = textParts.join('\n');
  if (exitCode === null && combinedText) {
    if (isFailureEvent) {
      const m =
        /^(?:Command failed with )?Exit code:?\s*(-?\d+)\b/im.exec(combinedText) ||
        /\bexited with (?:exit )?code (-?\d+)\b/i.exec(combinedText);
      if (m) exitCode = Number.parseInt(m[1], 10);
    } else if (host === 'codex') {
      const m =
        /\bProcess exited with code (-?\d+)\b/.exec(combinedText) ||
        /^\s*Exit code:\s*(-?\d+)\b/im.exec(combinedText);
      if (m) exitCode = Number.parseInt(m[1], 10);
    }
  }

  const interrupted = event.is_interrupt === true || resp?.interrupted === true;
  const ok =
    !isFailureEvent &&
    event.is_error !== true &&
    !interrupted &&
    !(exitCode !== null && exitCode !== 0) &&
    !(wrapped && wrapped.exitCode === null && event.is_error);

  if (exitCode === null) {
    exitCode = ok ? 0 : 1;
  }

  const outputText = wrapped ? combinedText.replace(WRAPPED_EXIT_RE, '') : combinedText;
  return { isShell: true, command, rawCommand: rawCmd, exitCode, ok, interrupted, wrapped, outputText };
}

// ---------------------------------------------------------------------------
// Bounded Print & Tabular Listing Exemption (Fix #13: chained ls -la)
// ---------------------------------------------------------------------------

const LINE_RANGE_SRC = String.raw`sed\s+-n\s|(?:head|tail)\s+-(?:n\s*)?\+?\d`;
const BOUNDED_PRINT_RE = new RegExp(
  String.raw`^(?=(?:\\(?:[^|;&<>\r\n]|$)|"[^"]*"|'[^']*'|[^|;&<>\r\n"'\\])*$)(?:(?:ls|dir|gci|Get-ChildItem)(?:\s|$)|find(?!.*\s-(?:exec|ok)(?:dir)?(?:\s|$))(?:\s|$)|${LINE_RANGE_SRC}|(?:cat|type|gc|Get-Content)\s.*\s-(?:TotalCount|Head|First|Tail|Last)\s+\d|git\s+(?:diff|show|status)(?:\s|$))`,
  'i'
);
const NEUTRAL_STEP_RE = /^(?:cd|Set-Location|sl|pushd|popd|pwd|Get-Location|gl|echo|printf|Write-Output|Write-Host|true)(?:\s|$)/i;
const WHOLE_READ_RE = /^(?:cat|type|gc|Get-Content)\s+\S/i;
const ARG_RE = /"[^"]*"|'[^']*'|\S+/g;
const STEP_SEP_RE = /\\["']|"[^"]*"|'[^']*'|&&|\|\||;|\r?\n/g;

function isPlainStep(step) {
  const bare = step.replace(ARG_RE, (a) => (a[0] === "'" ? "''" : a[0] === '"' ? a.replace(/[|<>&]/g, '') : a));
  return !/[|<>&`]|\$\(/.test(bare);
}

export function isBoundedPrint(command) {
  if (typeof command !== 'string' || !command.trim()) return false;
  const steps = unwrapCommand(command)
    .replace(STEP_SEP_RE, (m) => (/^\\|^["']/.test(m) ? m : '\0'))
    .split('\0')
    .map((s) => s.trim().replace(/^\(+|\)+$/g, '').trim())
    .filter(Boolean);
  if (!steps.length) return false;
  const isStepOk = (s) =>
    (NEUTRAL_STEP_RE.test(s) && isPlainStep(s)) ||
    (BOUNDED_PRINT_RE.test(s) && isPlainStep(s)) ||
    (WHOLE_READ_RE.test(s) && isPlainStep(s) && !/\.(?:log|ndjson)$/i.test(s));
  return steps.some((s) => !(NEUTRAL_STEP_RE.test(s) && isPlainStep(s))) && steps.every(isStepOk);
}

// POSIX `ls -la` rows (`-rw-r--r-- 1 user group ...`, `drwxr-xr-x ...`, `total 48`)
// and Windows `dir` / PowerShell `Get-ChildItem` rows (`-a---- 12/07/2026 ...`).
const POSIX_LS_ROW_RE = /^(?:total\s+\d+\s*$|[dclpsb-](?:[r-][w-][xsStT-]){3}[+@.]?\s+\d+\s+\S+\s+\S+\s+\d+)/;
const WIN_DIR_ROW_RE = /^(?:[d-][a-][r-][h-][s-][l-]\s+\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}\s+|\d{2,4}[/.-]\d{1,2}[/.-]\d{1,2}\s+\d{1,2}:\d{2})/;

export function isTabularListingLine(line) {
  const t = String(line || '').trim();
  return POSIX_LS_ROW_RE.test(t) || WIN_DIR_ROW_RE.test(t);
}

// ---------------------------------------------------------------------------
// Deterministic Compression Transforms
// ---------------------------------------------------------------------------

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*(?:\x07|\x1b\\)/g;
const SIGNAL_RE = /\b(?:WARN(?:INGS?)?|ERR(?:OR)?|FAIL(?:URE|ED)?|DEPRECATED|CRITICAL|panic|fatal|Traceback)\b|(?:Error|Warning|Exception)\b/i;
const KEEP_ONLY_RE =
  /\b(?:permission denied|connection (?:refused|reset|timed out)|timed out|command not found|cannot find module|no such file or directory|segmentation fault|assertion|E(?:CONNREFUSED|CONNRESET|TIMEDOUT|NOENT|ACCES))\b/i;
const ZERO_COUNT_RE =
  /\b(?:0|no)\s+(?:\w+\s+){0,2}?(?:fail\w*|error\w*)\b|\b(?:fail\w*|error\w*)\s*[:=]\s*0\b(?![ \t]*\w)|\b(?:fail\w*|error\w*)[ \t]+0[ \t]*(?=\r?\n|$)/gi;
const MARKER_RE = /^\[(?:foundry|hush)(?: hook)?: /;
const RAW_MARKER_PREFIX_RE = /^(\[(?:foundry|hush))/gim;
const HAS_RAW_MARKER_RE = /^\[(?:foundry|hush)/im;
const INJECTED_FOUNDRY_MARKER_RE = /(?:^|\n)\[foundry hook: /;

export function escapeRawMarkers(text) {
  return String(text ?? '').replace(RAW_MARKER_PREFIX_RE, '\\$1');
}

function hasRawMarkerLine(text) {
  return HAS_RAW_MARKER_RE.test(String(text ?? ''));
}

function hasInjectedFoundryMarker(val) {
  if (typeof val === 'string') return INJECTED_FOUNDRY_MARKER_RE.test(val);
  if (Array.isArray(val)) return val.some(hasInjectedFoundryMarker);
  if (val && typeof val === 'object') return Object.values(val).some(hasInjectedFoundryMarker);
  return false;
}

export function stripAnsi(text) {
  return String(text ?? '').replace(ANSI_RE, '');
}

export function resolveCarriageReturns(text) {
  return String(text ?? '')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => {
      const idx = line.lastIndexOf('\r');
      return idx === -1 ? line : line.slice(idx + 1);
    })
    .join('\n');
}

export function isKeepLine(line) {
  const cleaned = String(line ?? '').replace(ZERO_COUNT_RE, '');
  return SIGNAL_RE.test(cleaned) || KEEP_ONLY_RE.test(cleaned);
}

export function looksLikeFailure(text, exitCode) {
  if (typeof exitCode === 'number') return exitCode !== 0;
  return /\b(?:FAIL(?:URE|ED)?|ERR(?:OR)?|panic|fatal|Traceback)\b|(?:Error|Exception)\b/i.test(
    String(text ?? '').replace(ZERO_COUNT_RE, '')
  );
}

function dedupeConsecutive(lines) {
  const out = [];
  let run = 0;
  for (let i = 0; i <= lines.length; i++) {
    if (i < lines.length && out.length && lines[i] === out.at(-1) && lines[i].trim() !== '' && !isKeepLine(lines[i])) {
      run++;
      continue;
    }
    if (run > 0) out.push(`[foundry hook: previous line repeated ${run}x]`);
    run = 0;
    if (i < lines.length) out.push(lines[i]);
  }
  return out;
}

function shareTemplate(a, b) {
  if (!a.length || a.length !== b.length) return false;
  let same = 0;
  let anchors = 0;
  for (let i = 0; i < a.length; i++) {
    if (a[i] === b[i]) {
      same++;
      if (a[i].length >= 3 && !/\d/.test(a[i])) anchors++;
    }
  }
  return same / a.length >= 0.5 && anchors >= 2;
}

export function collapseTemplates(lines, relevanceTokens = []) {
  const lowerTokens = (relevanceTokens || []).map((t) => t.toLowerCase());
  const isRelevant = (line) => lowerTokens.length > 0 && lowerTokens.some((t) => line.toLowerCase().includes(t));
  const exempt = (line) =>
    MARKER_RE.test(line) || isKeepLine(line) || SECTION_HEADER_RE.test(line) || isTabularListingLine(line) || isRelevant(line);

  const out = [];
  let runStart = -1;
  let anchorTokens = null;
  let shared = [];
  let runLen = 0;

  const flush = (end) => {
    if (runLen >= 5) {
      out.push(lines[runStart]);
      out.push(`[foundry hook: ${runLen - 1} similar lines collapsed, each of the form: ${shared.join(' ')}]`);
    } else {
      out.push(...lines.slice(runStart, end));
    }
    runStart = -1;
    anchorTokens = null;
    runLen = 0;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (exempt(line)) {
      if (runLen > 0) flush(i);
      out.push(line);
      continue;
    }
    const toks = line.trim().split(/\s+/).filter(Boolean);
    if (runLen > 0 && shareTemplate(anchorTokens, toks)) {
      shared = shared.map((t, at) => (t === toks[at] ? t : '*'));
      runLen++;
      continue;
    }
    if (runLen > 0) flush(i);
    runStart = i;
    anchorTokens = toks;
    shared = toks;
    runLen = 1;
  }
  if (runLen > 0) flush(lines.length);
  return out;
}

export function capLines(lines, cap, relevanceTokens = []) {
  if (!Number.isFinite(cap) || lines.length <= cap) return lines;
  const lowerTokens = (relevanceTokens || []).map((t) => t.toLowerCase());
  const isRelevant = (line) => lowerTokens.length > 0 && lowerTokens.some((t) => line.toLowerCase().includes(t));

  const headerIndices = [];
  for (let i = 0; i < lines.length; i++) {
    if (SECTION_HEADER_RE.test(lines[i])) headerIndices.push(i);
  }
  const reservedHeaders = Math.min(headerIndices.length, MAX_KEPT_SECTION_HEADERS);
  const effectiveWindow = Math.max(18, cap - reservedHeaders * 2);
  const headCount = Math.max(10, Math.floor(effectiveWindow * 0.55));
  const tailCount = Math.max(8, effectiveWindow - headCount);

  const keep = new Uint8Array(lines.length);
  for (let i = 0; i < Math.min(headCount, lines.length); i++) keep[i] = 1;
  for (let i = Math.max(0, lines.length - tailCount); i < lines.length; i++) keep[i] = 1;
  for (let i = 0; i < lines.length; i++) {
    if (isKeepLine(lines[i]) || MARKER_RE.test(lines[i]) || isRelevant(lines[i])) keep[i] = 1;
  }

  let keptExtraHeaders = 0;
  for (const hIdx of headerIndices) {
    if (!keep[hIdx]) {
      if (keptExtraHeaders >= MAX_KEPT_SECTION_HEADERS) continue;
      keep[hIdx] = 1;
      keptExtraHeaders++;
    }
    const anchorIdx = hIdx + 1;
    if (
      anchorIdx < lines.length &&
      !keep[anchorIdx] &&
      !SECTION_HEADER_RE.test(lines[anchorIdx]) &&
      lines[anchorIdx].trim() !== '' &&
      keptExtraHeaders <= MAX_KEPT_SECTION_HEADERS
    ) {
      keep[anchorIdx] = 1;
    }
  }

  const formatOmissionMarker = (count, crossedHeaders) => {
    if (!crossedHeaders.length) {
      return `[foundry hook: ${count} lines omitted from this view, none with warnings/errors/failures]`;
    }
    const trimHdr = (s) => JSON.stringify(s.trim().slice(0, 60));
    const shown = crossedHeaders.slice(0, 5).map(trimHdr);
    const extraCount = crossedHeaders.length - shown.length;
    const more = extraCount > 0 ? ` (+${extraCount} more), enters ${trimHdr(crossedHeaders[crossedHeaders.length - 1])}` : '';
    const noun = crossedHeaders.length === 1 ? 'section' : 'sections';
    return `[foundry hook: ${count} lines omitted from this view (crosses ${noun} ${shown.join(', ')}${more}), none with warnings/errors/failures]`;
  };

  const out = [];
  let omitted = 0;
  let crossedHeaders = [];
  for (let i = 0; i < lines.length; i++) {
    if (keep[i]) {
      if (omitted > 0) {
        out.push(formatOmissionMarker(omitted, crossedHeaders));
        omitted = 0;
        crossedHeaders = [];
      }
      out.push(lines[i]);
    } else {
      omitted++;
      if (SECTION_HEADER_RE.test(lines[i])) crossedHeaders.push(lines[i]);
    }
  }
  if (omitted > 0) {
    out.push(formatOmissionMarker(omitted, crossedHeaders));
  }
  return out;
}

function buildSidecarDigest(cleaned, sidecarFile) {
  const lines = cleaned.split('\n');
  const total = lines.length;
  const signalIdx = [];
  const sectionIdx = [];
  for (let i = 0; i < total; i++) {
    if (isKeepLine(lines[i])) signalIdx.push(i);
    if (SECTION_HEADER_RE.test(lines[i])) sectionIdx.push(i);
  }
  const sample = [...new Set([...signalIdx.slice(0, DIGEST_SIGNAL_SAMPLE), ...signalIdx.slice(-DIGEST_SIGNAL_SAMPLE)])].sort(
    (a, b) => a - b
  );
  const sampleSet = new Set(sample);
  const out = [
    `[foundry hook: output is ${total} lines (${signalIdx.length} signal lines) and saved in full to ${sidecarFile.replace(/\\/g, '/')}; Read with offset/limit around L<n> for detail.]`,
  ];
  if (sample.length) {
    out.push(`Signal lines (${signalIdx.length} total):`);
    for (const idx of sample) out.push(`L${idx + 1}: ${lines[idx]}`);
    out.push('');
  }
  if (sectionIdx.length) {
    out.push(`Sections (${sectionIdx.length} total):`);
    for (const idx of sectionIdx.slice(0, DIGEST_SECTION_SAMPLE)) {
      out.push(`L${idx + 1}: ${lines[idx]}`);
      sampleSet.add(idx);
    }
    if (sectionIdx.length > DIGEST_SECTION_SAMPLE) {
      out.push(`  ... ${sectionIdx.length - DIGEST_SECTION_SAMPLE} more sections in sidecar file ...`);
    }
    out.push('');
  }
  out.push('Structure (head + tail):');
  const struct = [];
  for (let i = 0; i < Math.min(DIGEST_HEAD, total); i++) if (!sampleSet.has(i)) struct.push(i);
  for (let i = Math.max(0, total - DIGEST_TAIL); i < total; i++) if (!sampleSet.has(i)) struct.push(i);
  const uniqueStruct = [...new Set(struct)].sort((a, b) => a - b);
  let last = -1;
  for (const idx of uniqueStruct) {
    if (idx - last > 1 && last !== -1) out.push(`  ... ${idx - last - 1} lines in sidecar file ...`);
    out.push(`L${idx + 1}: ${lines[idx]}`);
    last = idx;
  }
  return out.join('\n');
}

export function compressText(text, { command = '', exitCode = undefined, sessionId = '', noSidecar = false, relevanceTokens = [] } = {}) {
  const original = String(text ?? '');
  const rawCleaned = resolveCarriageReturns(stripAnsi(original));
  const hadRawMarker = hasRawMarkerLine(rawCleaned);
  const cleaned = hadRawMarker ? escapeRawMarkers(rawCleaned) : rawCleaned;
  const bounded = isBoundedPrint(command);
  const lines = cleaned.split('\n');
  const lineCount = lines.length - (cleaned.endsWith('\n') ? 1 : 0);

  if (bounded && lineCount <= CAP_FAIL) {
    return cleaned;
  }

  if (!noSidecar && !bounded && rawCleaned.length >= SIDECAR_MIN_CHARS && sessionId) {
    const target = sidecarTarget(rawCleaned, sessionId);
    if (target) {
      const digest = buildSidecarDigest(cleaned, target);
      if (digest.length + 200 < rawCleaned.length && writeSidecar(target, rawCleaned)) {
        return digest;
      }
    }
  }

  if (rawCleaned.length < GREP_MIN_CHARS) {
    const dedupedShort = dedupeConsecutive(lines).join('\n');
    return dedupedShort.length < cleaned.length ? dedupedShort : cleaned;
  }

  const failed = looksLikeFailure(rawCleaned, exitCode);
  const cap = bounded || failed ? CAP_FAIL : CAP_PASS;
  const deduped = dedupeConsecutive(lines);
  const folded = bounded ? deduped : collapseTemplates(deduped, relevanceTokens);
  const capped = capLines(folded, cap, relevanceTokens);
  let out = capped.join('\n');

  if (!noSidecar && sessionId && out !== cleaned && out.length < cleaned.length) {
    const target = sidecarTarget(rawCleaned, sessionId);
    if (target && writeSidecar(target, rawCleaned)) {
      const cited = `${out}\n[foundry hook: full output saved to ${target.replace(/\\/g, '/')}]`;
      if (cited.length < cleaned.length) out = cited;
    }
  }

  if (hadRawMarker) {
    return out.length < cleaned.length ? out : cleaned;
  }
  return out.length < original.length ? out : cleaned.length < original.length ? cleaned : original;
}

export function compressGrepOutput(content, sessionId = '') {
  const raw = String(content ?? '');
  const hadRawMarker = hasRawMarkerLine(raw);
  const safeContent = hadRawMarker ? escapeRawMarkers(raw) : raw;
  if (raw.length < GREP_MIN_CHARS) return safeContent;
  const lines = safeContent.split('\n');
  const byFile = new Map();
  const order = [];
  for (const line of lines) {
    const m = /^([^:\n]+):(\d+):(.*)$/.exec(line);
    const key = m ? m[1] : '__raw__';
    if (!byFile.has(key)) {
      byFile.set(key, []);
      order.push(key);
    }
    byFile.get(key).push(line);
  }
  let collapsedCount = 0;
  const out = [];
  for (const key of order) {
    const list = byFile.get(key);
    if (key === '__raw__' || list.length <= GREP_KEEP_PER_FILE) {
      out.push(...list);
      continue;
    }
    const kept = [];
    let dropped = 0;
    for (let i = 0; i < list.length; i++) {
      if (i < GREP_KEEP_PER_FILE || isKeepLine(list[i])) kept.push(list[i]);
      else dropped++;
    }
    out.push(...kept);
    if (dropped > 0) {
      collapsedCount += dropped;
      out.push(`[foundry hook: +${dropped} more matches in ${key}]`);
    }
  }
  if (!collapsedCount) return safeContent;
  const parked = sidecarTarget(raw, sessionId);
  if (parked && writeSidecar(parked, raw)) {
    out.push(`[foundry hook: full grep matches saved to ${parked.replace(/\\/g, '/')}]`);
  }
  const joined = out.join('\n');
  return raw.length - joined.length >= GREP_MIN_SAVED_CHARS ? joined : safeContent;
}

function extractPromptRelevance(transcriptPath) {
  if (!transcriptPath || !existsSync(transcriptPath)) return [];
  const lines = readTailLines(transcriptPath, 128 * 1024);
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const row = JSON.parse(lines[i]);
      if (row.type === 'user' && typeof row.message?.content === 'string') {
        const spans = [];
        for (const m of row.message.content.matchAll(/`([^`\n]{3,80})`|"([^"\n]{3,80})"/g)) {
          const tok = (m[1] || m[2] || '').trim();
          if (tok && !spans.includes(tok)) spans.push(tok);
        }
        return spans.slice(0, 8);
      }
    } catch {
      /* continue */
    }
  }
  return [];
}

function isLogOrGeneratedPath(filePath) {
  if (typeof filePath !== 'string') return false;
  const norm = filePath.replace(/\\/g, '/').toLowerCase();
  return (
    /\.(?:log|ndjson|out|trace)$/.test(norm) ||
    /(?:^|\/)(?:logs?|dist|build|coverage|__generated__)\//.test(norm) ||
    /\.min\.js$|package-lock\.json$|pnpm-lock\.yaml$|cargo\.lock$/.test(norm)
  );
}

/**
 * Run Claude Code PostToolUse compression. No-op on Antigravity and Codex (where PostToolUse
 * either receives no result on stdin or does not support tool output replacement).
 */
export function runPostToolCompression(host, event = {}) {
  if (host !== 'claude' || settingOff('COMPRESS')) return null;
  if (event.hook_event_name === 'PostToolUseFailure' || event.hookEventName === 'PostToolUseFailure') return null;
  const tool = String(event.tool_name ?? '');
  if (!['Bash', 'PowerShell', 'Read', 'Grep', 'TaskOutput'].includes(tool)) return null;

  const resp = event.tool_response;
  if (resp === undefined || resp === null) return null;
  const sessionId = String(event.session_id ?? '');
  const relevanceTokens = extractPromptRelevance(event.transcript_path);
  let updated;

  if (tool === 'Read') {
    const file = resp && typeof resp === 'object' ? resp.file : null;
    const filePath = event.tool_input?.file_path || file?.filePath;
    const isRange = event.tool_input && (event.tool_input.offset !== undefined || event.tool_input.limit !== undefined);
    const sideRead = isSidecarPath(filePath);
    const allowRangeDigest = !isRange || (typeof file?.content === 'string' && file.content.length >= RANGED_READ_MIN_CHARS);
    if (file && typeof file.content === 'string' && allowRangeDigest && (sideRead || isLogOrGeneratedPath(filePath))) {
      const out = compressText(file.content, { sessionId, noSidecar: sideRead, relevanceTokens });
      if (out !== file.content) {
        updated = { ...resp, file: { ...file, content: out, numLines: out.split('\n').length } };
      }
    }
  } else if (tool === 'Grep') {
    const ti = event.tool_input || {};
    const contextual = ti['-A'] !== undefined || ti['-B'] !== undefined || ti['-C'] !== undefined || ti.context !== undefined;
    if (!contextual && resp && typeof resp === 'object' && typeof resp.content === 'string') {
      const out = compressGrepOutput(resp.content, sessionId);
      if (out !== resp.content) {
        updated = { ...resp, content: out, numLines: out.split('\n').length };
      }
    }
  } else {
    const command = String(event.tool_input?.command ?? '');
    if (typeof resp === 'string') {
      const wrapped = extractWrappedExit(resp);
      const rawText = wrapped ? wrapped.cleanText : resp;
      const hadRaw = hasRawMarkerLine(rawText);
      const exitCode = wrapped ? wrapped.exitCode : (typeof event.exit_code === 'number' ? event.exit_code : undefined);
      let out = compressText(rawText, { command, exitCode: exitCode ?? undefined, sessionId, relevanceTokens });
      if (wrapped && exitCode !== null) out += `\n[foundry hook: exit ${exitCode}]`;
      if (out !== resp && (wrapped || hadRaw || out.length < resp.length)) updated = out;
    } else if (resp && typeof resp === 'object') {
      const next = { ...resp };
      let changed = false;
      const topExit =
        typeof event.exit_code === 'number'
          ? event.exit_code
          : typeof resp.exit_code === 'number'
            ? resp.exit_code
            : typeof resp.exitCode === 'number'
              ? resp.exitCode
              : undefined;
      for (const field of ['stdout', 'stderr', 'output', 'content']) {
        if (typeof next[field] !== 'string') continue;
        const wrapped = extractWrappedExit(next[field]);
        const rawText = wrapped ? wrapped.cleanText : next[field];
        const hadRaw = hasRawMarkerLine(rawText);
        const code = wrapped?.exitCode ?? topExit;
        let out = compressText(rawText, { command, exitCode: code, sessionId, relevanceTokens });
        if (wrapped && wrapped.exitCode !== null) out += `\n[foundry hook: exit ${wrapped.exitCode}]`;
        if (out !== next[field] && (wrapped || hadRaw || out.length < next[field].length)) {
          next[field] = out;
          changed = true;
        }
      }
      if (tool === 'TaskOutput' && resp.task && typeof resp.task.output === 'string') {
        const wrapped = extractWrappedExit(resp.task.output);
        const rawText = wrapped ? wrapped.cleanText : resp.task.output;
        const code = wrapped?.exitCode ?? resp.task.exit_code ?? resp.task.exitCode ?? topExit;
        let out = compressText(rawText, { exitCode: code, sessionId, relevanceTokens });
        if (wrapped && wrapped.exitCode !== null) out += `\n[foundry hook: exit ${wrapped.exitCode}]`;
        if (out !== resp.task.output && (wrapped || hasRawMarkerLine(rawText) || out.length < resp.task.output.length)) {
          next.task = { ...resp.task, output: out };
          changed = true;
        }
      }
      if (changed) updated = next;
    }
  }

  if (updated === undefined) return null;
  const hasMarker = hasInjectedFoundryMarker(updated);
  const injectNote = !settingOff('NOTE') && hasMarker && claimSessionNote(sessionId);
  return {
    hookSpecificOutput: {
      hookEventName: 'PostToolUse',
      updatedToolOutput: updated,
      ...(injectNote ? { additionalContext: NOTE_TEXT } : {}),
    },
  };
}

export function buildPrecompactSummary(sessionId, activeTaskSummary = '') {
  const blocks = [PRECOMPACT_STATIC_BLOCK];
  if (activeTaskSummary) blocks.push(activeTaskSummary);
  if (typeof sessionId === 'string' && sessionId) {
    const dir = sessionSidecarDir(sessionId);
    try {
      const live = readdirSync(dir)
        .filter((f) => f.endsWith('.txt'))
        .sort()
        .filter((f) => {
          try {
            return statSync(join(dir, f)).isFile();
          } catch {
            return false;
          }
        });
      if (live.length) {
        const shown = live.slice(0, 20).map((f) => join(dir, f).replace(/\\/g, '/'));
        const extra = live.length > 20 ? ` (+${live.length - 20} more)` : '';
        blocks.push(`Recovery sidecar files parked on disk (keep paths, do not inline contents): ${shown.join(', ')}${extra}.`);
      }
    } catch {
      /* no sidecars */
    }
  }
  return blocks.join('\n\n');
}
