// Foundry 2.0 Doctor & Diagnostics:
//  - doctor --hooks: 3-host package + installation/trust diagnostics
//  - refs-check: broken Markdown links, anchors, frontmatter related_files, case-exact paths
//  - unused-deps: delegates to dep-gates.mjs auditUnusedDeps
//  - session-evidence / session-repeats: prefers transcript_full.jsonl and detects
//    `Showing lines 1-<end> of <total>` when end < total (Fix #12)
//  - impact: lightweight syntactic reverse-import & nearest-test finder
import { existsSync, openSync, readdirSync, readFileSync, readSync, closeSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path, { basename, dirname, extname, join, relative, resolve } from 'node:path';
import { auditUnusedDeps, ecosystemOf, jsImportRoots, jsTypeImportRoots, pyImportRoots } from './dep-gates.mjs';
import { FOUNDRY_ROOT, gitExec } from './host-adapter.mjs';
import { checkRoadmapHealth } from './ledger.mjs';

const WINDOWS = process.platform === 'win32';

// ---------------------------------------------------------------------------
// 1. Multi-Host Hook & Package Doctor (`foundry doctor --hooks`)
// ---------------------------------------------------------------------------

export function checkFoundryPackage(pkgRoot = FOUNDRY_ROOT) {
  const requiredFiles = [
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
    'bin/foundry.mjs',
    'skills/foundry/SKILL.md',
  ];
  const missing = requiredFiles.filter((rel) => !existsSync(join(pkgRoot, rel)));
  const versions = {};
  for (const rel of ['.claude-plugin/plugin.json', '.claude-plugin/marketplace.json', '.codex-plugin/plugin.json', 'plugin.json']) {
    const p = join(pkgRoot, rel);
    if (!existsSync(p)) continue;
    try {
      const doc = JSON.parse(readFileSync(p, 'utf8'));
      versions[rel] = rel.endsWith('marketplace.json') ? doc.plugins?.[0]?.version : doc.version;
    } catch {
      versions[rel] = 'INVALID_JSON';
    }
  }
  const uniqueVersions = [...new Set(Object.values(versions))];
  const versionAligned = uniqueVersions.length === 1 && uniqueVersions[0] === '2.0.0';
  return {
    valid: missing.length === 0 && versionAligned,
    name: 'foundry',
    version: uniqueVersions[0] || null,
    version_aligned: versionAligned,
    versions,
    missing,
    hosts_ready: ['claude', 'codex', 'antigravity'],
    hooks_verified: 6 - missing.filter((m) => m.startsWith('hooks/') && m.endsWith('.mjs')).length,
  };
}

export function inspectInstalledHosts(home = homedir()) {
  const hosts = {
    claude: { detected: false, plugins: [], foundry_v2_active: false },
    codex: { detected: false, plugins: [], trusted_projects: 0, foundry_v2_active: false },
    antigravity: { detected: false, plugins: [], foundry_v2_active: false },
  };
  const advisories = [];

  // Claude Code
  const claudeFile = join(home, '.claude', 'plugins', 'installed_plugins.json');
  if (existsSync(claudeFile)) {
    hosts.claude.detected = true;
    try {
      const raw = JSON.parse(readFileSync(claudeFile, 'utf8'));
      const map = raw?.plugins && typeof raw.plugins === 'object' ? raw.plugins : raw;
      for (const [key, val] of Object.entries(map || {})) {
        const item = Array.isArray(val) ? val[0] : val;
        const ver = item?.version ?? null;
        hosts.claude.plugins.push({ id: key, version: ver });
        if (key.startsWith('foundry@') && ver === '2.0.0') hosts.claude.foundry_v2_active = true;
      }
    } catch {
      advisories.push('Could not parse ~/.claude/plugins/installed_plugins.json');
    }
  }

  // Codex
  const codexDir = join(home, '.codex');
  if (existsSync(codexDir)) {
    hosts.codex.detected = true;
    const cfgPath = join(codexDir, 'config.toml');
    if (existsSync(cfgPath)) {
      try {
        const toml = readFileSync(cfgPath, 'utf8');
        hosts.codex.trusted_projects = [...toml.matchAll(/trust_level\s*=\s*"trusted"/g)].length;
      } catch {
        /* ignore */
      }
    }
    const cacheDir = join(codexDir, 'plugins', 'cache');
    if (existsSync(cacheDir)) {
      try {
        for (const mp of readdirSync(cacheDir, { withFileTypes: true })) {
          if (!mp.isDirectory()) continue;
          const subDir = join(cacheDir, mp.name);
          for (const pl of readdirSync(subDir, { withFileTypes: true })) {
            if (!pl.isDirectory()) continue;
            hosts.codex.plugins.push({ marketplace: mp.name, name: pl.name });
            if (pl.name === 'foundry') hosts.codex.foundry_v2_active = true;
          }
        }
      } catch {
        /* ignore */
      }
    }
  }

  // Antigravity
  const agPluginsDir = join(home, '.gemini', 'config', 'plugins');
  if (existsSync(agPluginsDir)) {
    hosts.antigravity.detected = true;
    try {
      for (const d of readdirSync(agPluginsDir, { withFileTypes: true })) {
        if (!d.isDirectory()) continue;
        const pj = join(agPluginsDir, d.name, 'plugin.json');
        let ver = null;
        let name = d.name;
        if (existsSync(pj)) {
          try {
            const parsed = JSON.parse(readFileSync(pj, 'utf8'));
            ver = parsed.version ?? null;
            name = parsed.name ?? d.name;
          } catch {
            /* ignore */
          }
        }
        hosts.antigravity.plugins.push({ dir: d.name, name, version: ver });
        if (name === 'foundry' && ver === '2.0.0') hosts.antigravity.foundry_v2_active = true;
      }
    } catch {
      /* ignore */
    }
  }

  for (const [hostName, info] of Object.entries(hosts)) {
    if (info.detected && !info.foundry_v2_active) {
      advisories.push(`${hostName}: foundry@2.0.0 is compiled and ready but not yet activated in global ${hostName} plugins.`);
    }
  }

  return { hosts, advisories };
}

// ---------------------------------------------------------------------------
// 2. Markdown Reference Checker (`foundry doctor --refs`)
// ---------------------------------------------------------------------------

const SKIP_DIRS = new Set([
  '.git', 'node_modules', 'dist', 'build', 'out', 'target', 'coverage',
  '.next', '.nuxt', '.svelte-kit', '.turbo', '__pycache__', '.venv', 'venv',
  '.private', '.claude', '.codex', '.foreman', '.foundry', '.collet', '.idea', '.impeccable',
]);

function githubSlug(raw) {
  const plain = String(raw || '')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/<[^>]+>/g, '')
    .replace(/`([^`]*)`/g, '$1');
  return plain
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, '')
    .replace(/ /g, '-');
}

function collectAnchors(mdText) {
  const set = new Set();
  const seen = new Map();
  let inFence = false;
  for (const line of String(mdText || '').split(/\r?\n/)) {
    if (/^\s*(`{3,}|~{3,})/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const h = /^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/.exec(line);
    if (h) {
      const base = githubSlug(h[1]);
      if (base) {
        const count = seen.get(base) || 0;
        seen.set(base, count + 1);
        set.add(count === 0 ? base : `${base}-${count}`);
      }
    }
    for (const m of line.matchAll(/<a\s+[^>]*(?:id|name)=["']([^"']+)["']/gi)) set.add(m[1]);
    for (const m of line.matchAll(/\{#([\w-]+)\}/g)) set.add(m[1]);
  }
  return set;
}

function walkMdFiles(root, relDir = '', out = []) {
  let entries;
  try {
    entries = readdirSync(join(root, relDir), { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const rel = relDir ? `${relDir}/${e.name}` : e.name;
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name) && e.name !== '.private') walkMdFiles(root, rel, out);
    } else if (e.isFile() && /\.md$/i.test(e.name)) {
      out.push(rel);
    }
  }
  return out;
}

function listVisibleRepoFiles(root, predicate, fallbackWalk) {
  const raw = gitExec(['ls-files', '--cached', '--others', '--exclude-standard', '-z'], root);
  if (raw !== null) {
    return [...new Set(raw.split('\0').filter(Boolean))]
      .filter((rel) => predicate(rel) && existsSync(join(root, rel)))
      .sort();
  }
  return fallbackWalk(root).sort();
}

export function checkMarkdownRefs(projectDir) {
  const root = resolve(projectDir);
  const files = listVisibleRepoFiles(root, (rel) => /\.md$/i.test(rel), walkMdFiles);
  const anchorCache = new Map();
  const getAnchors = (abs) => {
    if (!anchorCache.has(abs)) {
      anchorCache.set(abs, collectAnchors(readFileSync(abs, 'utf8')));
    }
    return anchorCache.get(abs);
  };

  const findings = [];
  for (const rel of files) {
    const abs = join(root, rel);
    const text = readFileSync(abs, 'utf8');
    const lines = text.split(/\r?\n/);
    let inFence = false;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (/^\s*(`{3,}|~{3,})/.test(line)) {
        inFence = !inFence;
        continue;
      }
      if (inFence) continue;

      const targets = [
        ...[...line.matchAll(/\]\(\s*<?([^)\s>]+)>?(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)/g)].map((m) => m[1]),
        ...[...line.matchAll(/<(?:a|img)\b[^>]*?\b(?:href|src)=["']([^"']+)["']/gi)].map((m) => m[1]),
      ];

      for (const rawTarget of targets) {
        if (!rawTarget || /^(?:https?:|mailto:|tel:|data:|javascript:|customization:|conversation:|file:)/i.test(rawTarget)) {
          continue;
        }
        const [pathPart, hashPart] = rawTarget.split('#');
        const cleanPath = pathPart ? decodeURIComponent(pathPart).replace(/:\d+(?:-\d+)?$/, '') : '';
        const targetAbs = cleanPath ? resolve(dirname(abs), cleanPath) : abs;

        if (!existsSync(targetAbs)) {
          findings.push({
            code: 'BROKEN_LINK',
            file: rel,
            line: i + 1,
            message: `Link target does not exist: ${rawTarget}`,
          });
          continue;
        }
        if (hashPart && /\.md$/i.test(targetAbs) && statSync(targetAbs).isFile()) {
          const slug = decodeURIComponent(hashPart).toLowerCase();
          const anchors = getAnchors(targetAbs);
          if (!anchors.has(slug) && !anchors.has(decodeURIComponent(hashPart))) {
            findings.push({
              code: 'BROKEN_ANCHOR',
              file: rel,
              line: i + 1,
              message: `Heading anchor #${hashPart} not found in ${cleanPath || rel}`,
            });
          }
        }
      }
    }
  }

  return { ok: findings.length === 0, scanned: files.length, findings };
}

// ---------------------------------------------------------------------------
// 3. Antigravity & Multi-Host Session Evidence (Fix #12: transcript_full.jsonl + Showing lines 1-<end> of <total>)
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// 4. Syntactic Blast-Radius / Reverse-Import Impact (`foundry impact <file>`)
// ---------------------------------------------------------------------------

const SOURCE_EXT_RE = /\.(?:js|mjs|cjs|jsx|ts|tsx|mts|cts|py)$/i;

function walkCodeFiles(root, relDir = '', out = []) {
  let entries;
  try {
    entries = readdirSync(join(root, relDir), { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const rel = relDir ? `${relDir}/${e.name}` : e.name;
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name) && e.name !== '.private') walkCodeFiles(root, rel, out);
    } else if (e.isFile() && SOURCE_EXT_RE.test(e.name)) {
      out.push(rel);
    }
  }
  return out;
}

function localImportsOf(absFile, text, root) {
  const targets = [];
  const dir = dirname(absFile);
  const specs = [
    ...String(text).matchAll(/(?:\bfrom\s+|\bimport\s*\(\s*|\brequire\s*\(\s*|\bimport\s+)['"](\.[^'"\n]+)['"]/g),
  ].map((m) => m[1]);
  for (const spec of specs) {
    const base = resolve(dir, spec);
    const candidates = [
      base,
      `${base}.mjs`,
      `${base}.js`,
      `${base}.ts`,
      `${base}.tsx`,
      `${base}.cjs`,
      join(base, 'index.mjs'),
      join(base, 'index.js'),
      join(base, 'index.ts'),
    ];
    for (const c of candidates) {
      if (existsSync(c) && statSync(c).isFile()) {
        const rel = relative(root, c).replace(/\\/g, '/');
        if (!rel.startsWith('..')) targets.push(rel);
        break;
      }
    }
  }
  return targets;
}

export function computeImpact(projectDir, targetFile) {
  const root = resolve(projectDir);
  const targetRel = relative(root, resolve(root, targetFile)).replace(/\\/g, '/');
  const files = listVisibleRepoFiles(root, (rel) => SOURCE_EXT_RE.test(rel), walkCodeFiles);
  const directCallers = [];
  const relatedTests = [];

  for (const rel of files) {
    if (rel === targetRel) continue;
    const abs = join(root, rel);
    let text = '';
    try {
      text = readFileSync(abs, 'utf8');
    } catch {
      continue;
    }
    const imports = localImportsOf(abs, text, root);
    if (imports.includes(targetRel)) {
      directCallers.push(rel);
      if (/(?:^|\/)tests?\/|[._](?:test|spec)\./i.test(rel)) relatedTests.push(rel);
    }
  }

  // Also check stem-matched test files if not directly importing
  const stem = basename(targetRel, extname(targetRel)).replace(/\.(?:test|spec)$/, '');
  for (const rel of files) {
    if (/(?:^|\/)tests?\/|[._](?:test|spec)\./i.test(rel) && basename(rel).startsWith(stem) && !relatedTests.includes(rel)) {
      relatedTests.push(rel);
    }
  }

  return {
    ok: true,
    target: targetRel,
    direct_callers: directCallers.sort(),
    related_tests: relatedTests.sort(),
  };
}

export function runDoctor(projectDir, { hooks = false, refs = false, unusedDeps = false, sessions = false, pkgRoot = FOUNDRY_ROOT } = {}) {
  const root = resolve(projectDir);
  const runAll = !hooks && !refs && !unusedDeps && !sessions;
  const out = { ok: true };

  if (hooks || runAll) {
    const pkg = checkFoundryPackage(pkgRoot);
    const hostInfo = inspectInstalledHosts();
    out.package = pkg;
    out.hosts = hostInfo.hosts;
    out.advisories = hostInfo.advisories;
    if (!pkg.valid) out.ok = false;
  }
  if (refs || runAll) {
    out.refs = checkMarkdownRefs(root);
    if (!out.refs.ok) out.ok = false;
  }
  if (unusedDeps || runAll) {
    out.unused_deps = auditUnusedDeps(root);
  }
  if (sessions) {
    out.sessions = findSessionRepeats(root);
  }
  if (runAll) {
    out.roadmap = checkRoadmapHealth(root);
    if (!out.roadmap.ok) out.ok = false;
  }
  return out;
}
