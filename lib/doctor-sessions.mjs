// Antigravity & Multi-Host Session Evidence (Fix #12: transcript_full.jsonl + Showing lines 1-<end> of <total>)
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

const WINDOWS = process.platform === 'win32';

export function antigravityHome(env = process.env) {
  return env.ANTIGRAVITY_HOME || env.ANTIGRAVITY_APP_DATA_DIR || join(homedir(), '.gemini', 'antigravity');
}

/**
 * Resolve an Antigravity log path to `transcript_full.jsonl` whenever available (Fix #12).
 */
export function resolveAntigravityTranscriptPath(fileOrDir) {
  const p = resolve(fileOrDir);
  if (p.endsWith('transcript_full.jsonl') && existsSync(p)) return p;
  if (/transcript\.jsonl$/i.test(p)) {
    const fullSibling = join(dirname(p), 'transcript_full.jsonl');
    if (existsSync(fullSibling)) return fullSibling;
    return existsSync(p) ? p : null;
  }
  const fullInLogs = join(p, '.system_generated', 'logs', 'transcript_full.jsonl');
  if (existsSync(fullInLogs)) return fullInLogs;
  const compactInLogs = join(p, '.system_generated', 'logs', 'transcript.jsonl');
  if (existsSync(compactInLogs)) return compactInLogs;
  return null;
}

export function discoverAntigravityTranscripts(repoPaths, home = antigravityHome()) {
  if (!home) return [];
  const brain = join(home, 'brain');
  let entries;
  try {
    entries = readdirSync(brain, { withFileTypes: true });
  } catch {
    return [];
  }
  const needles = (repoPaths || []).map((d) => d.replace(/\\/g, '/').replace(/\/+$/, '')).filter(Boolean);
  if (!needles.length) return [];
  const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`(?:${needles.map(escape).join('|')})(?=[/"'\\s;|&)\\\\]|$)`, WINDOWS ? 'i' : '');

  const matched = [];
  const buf = Buffer.alloc(65536);
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const chosen = resolveAntigravityTranscriptPath(join(brain, e.name));
    if (!chosen) continue;
    let fd;
    try {
      fd = openSync(chosen, 'r');
      const n = readSync(fd, buf, 0, buf.length, 0);
      const head = buf.toString('utf8', 0, n).replace(/\\+/g, '/');
      if (pattern.test(head)) matched.push(chosen);
    } catch {
      /* skip unreadable */
    } finally {
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {
          /* ignore */
        }
      }
    }
  }
  return matched.sort();
}

/**
 * Fix #12: Detect truncated reads in Antigravity tool outputs, including
 * `Showing lines 1-<end> of <total>` ONLY when `<end> < <total>` (or `<start> > 1` on an unranged read),
 * so complete reads like `Showing lines 1-81 of 81` are NOT false positives!
 */
export function detectAntigravityReadTruncation(output, { unranged = true } = {}) {
  const text = String(output ?? '');
  const showing = /^Showing lines (\d+)-(\d+) of (\d+)\b/m.exec(text);
  if (showing) {
    const start = Number(showing[1]);
    const end = Number(showing[2]);
    const total = Number(showing[3]);
    if (unranged && (start > 1 || end < total)) {
      return showing[0];
    }
  }
  const explicit = /^(?:Partial read \(lines .*\)|The tool's output was truncated due to being too long\.|<truncated \d+ bytes>)/m.exec(text);
  return explicit ? explicit[0] : null;
}

function decodeAntigravityArgs(rawArgs) {
  if (!rawArgs || typeof rawArgs !== 'object') return {};
  const out = {};
  for (const [k, v] of Object.entries(rawArgs)) {
    if (typeof v !== 'string') {
      out[k] = v;
      continue;
    }
    try {
      out[k] = JSON.parse(v);
    } catch {
      out[k] = v;
    }
  }
  return out;
}

function stripAgTimestamps(content) {
  const lines = String(content ?? '').split(/\r?\n/);
  let i = 0;
  while (i < lines.length && /^(?:Created At|Completed At):\s+/.test(lines[i])) i++;
  return lines.slice(i).join('\n');
}

export function analyzeAntigravityTranscript(filePath) {
  const resolvedFile = resolveAntigravityTranscriptPath(filePath) || resolve(filePath);
  const raw = readFileSync(resolvedFile, 'utf8');
  const lines = raw.split(/\r?\n/).filter(Boolean);

  const pending = [];
  const truncatedReads = [];
  const commandCounts = new Map();
  const failures = [];
  let userTurns = 0;

  for (let i = 0; i < lines.length; i++) {
    let row;
    try {
      row = JSON.parse(lines[i]);
    } catch {
      continue;
    }
    if (row.type === 'USER_INPUT') {
      userTurns++;
      continue;
    }
    if (row.type === 'PLANNER_RESPONSE' && Array.isArray(row.tool_calls)) {
      for (const tc of row.tool_calls) {
        const name = String(tc?.name || '');
        const args = decodeAntigravityArgs(tc?.args);
        const unranged =
          (name === 'read_file' || name === 'view_file') &&
          args.StartLine === undefined &&
          args.EndLine === undefined &&
          args.ByteOffset === undefined;
        if (name === 'run_command' && typeof args.CommandLine === 'string') {
          const cmd = args.CommandLine.trim().replace(/\s+/g, ' ');
          if (cmd) commandCounts.set(cmd, (commandCounts.get(cmd) || 0) + 1);
        }
        pending.push({
          line: i + 1,
          tool: name,
          path: args.Path ?? args.AbsolutePath ?? args.TargetFile ?? null,
          unranged,
        });
      }
      continue;
    }
    if (row.type === 'GENERIC') {
      const call = pending.shift() || { line: i + 1, tool: 'unknown', path: null, unranged: false };
      const output = stripAgTimestamps(row.content);
      const exitMatch = /^Command exited with code (-?\d+)\./m.exec(output);
      const exitCode = exitMatch ? Number(exitMatch[1]) : null;
      const failed = row.status === 'ERROR' || Boolean(row.error) || (exitCode !== null && exitCode !== 0);
      if (failed) {
        failures.push({ line: i + 1, tool: call.tool, exitCode, error: row.error || output.slice(0, 160) });
      } else if (call.tool === 'read_file' || call.tool === 'view_file') {
        const cut = detectAntigravityReadTruncation(output, { unranged: call.unranged });
        if (cut) {
          truncatedReads.push({ line: i + 1, path: call.path, marker: cut });
        }
      }
    }
  }

  const convMatch = /[\\/]brain[\\/]([^\\/]+)[\\/]/i.exec(resolvedFile);
  return {
    sessionFile: resolvedFile,
    usesFullTranscript: resolvedFile.endsWith('transcript_full.jsonl'),
    sessionId: convMatch ? convMatch[1] : basename(resolvedFile),
    userTurns,
    truncatedReads,
    failures,
    commands: Object.fromEntries(commandCounts),
  };
}

export function findSessionRepeats(projectDir, { antigravityDir = antigravityHome(), minSessions = 2 } = {}) {
  const root = resolve(projectDir);
  const transcripts = discoverAntigravityTranscripts([root], antigravityDir);
  const cmdSessions = new Map();
  const analyzed = [];

  for (const tf of transcripts) {
    try {
      const report = analyzeAntigravityTranscript(tf);
      analyzed.push({ sessionId: report.sessionId, file: report.sessionFile, truncatedReads: report.truncatedReads.length, failures: report.failures.length });
      for (const cmd of Object.keys(report.commands)) {
        if (!cmdSessions.has(cmd)) cmdSessions.set(cmd, new Set());
        cmdSessions.get(cmd).add(report.sessionId);
      }
    } catch {
      /* ignore corrupt transcript */
    }
  }

  const repeatedCommands = [...cmdSessions.entries()]
    .filter(([, sessions]) => sessions.size >= minSessions)
    .map(([command, sessions]) => ({ command, sessions: sessions.size }))
    .sort((a, b) => b.sessions - a.sessions);

  return {
    ok: true,
    sessions_scanned: analyzed.length,
    repeated_commands: repeatedCommands.slice(0, 20),
    sessions: analyzed.slice(-15),
  };
}
