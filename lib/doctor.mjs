// Foundry 2.0 Doctor & Diagnostics:
//  - doctor --hooks: 3-host package + installation/trust diagnostics
//  - refs-check: broken Markdown links, anchors, frontmatter related_files, case-exact paths
//  - unused-deps: delegates to dep-gates.mjs auditUnusedDeps
//  - session-evidence / session-repeats: prefers transcript_full.jsonl and detects
//    `Showing lines 1-<end> of <total>` when end < total (Fix #12)
//  - impact: lightweight syntactic reverse-import & nearest-test finder
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path, { basename, dirname, extname, isAbsolute, join, posix, relative, resolve } from 'node:path';
import { blankRegions } from './code-checks.mjs';
import { auditUnusedDeps } from './dep-gates.mjs';
import { canonicalPath, FOUNDRY_ROOT, gitExec, pluginDataDir, repoHash, resolveLedgerRoot, safeWriteFileSync } from './host-adapter.mjs';
import { checkRoadmapHealth } from './ledger.mjs';

const WINDOWS = process.platform === 'win32';

// ---------------------------------------------------------------------------
// 1. Multi-Host Hook & Package Doctor (`foundry doctor --hooks`) + SHA-256 Cache Parity
// ---------------------------------------------------------------------------

const NON_PACKAGED_ENTRIES = new Set([
  '.git',
  'node_modules',
  '.private',
  '.foreman',
  '.foundry',
  '.collet',
  '.idea',
  '.impeccable',
  'ROADMAP.jsonl',
  'ROADMAP.md',
  '.DS_Store',
  'Thumbs.db',
  'Desktop.ini',
  '.orphaned_at',
]);

function walkPackagedFiles(rootDir, relDir = '', out = []) {
  let entries;
  try {
    entries = readdirSync(join(rootDir, relDir), { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    if (
      NON_PACKAGED_ENTRIES.has(e.name) ||
      /^ROADMAP\.jsonl\.backup-/.test(e.name) ||
      /^\..+\.[0-9]+\.[0-9a-f]{8}\.tmp$/i.test(e.name)
    ) {
      continue;
    }
    const rel = relDir ? `${relDir}/${e.name}` : e.name;
    if (rel === '.claude' || rel.startsWith('.claude/') || rel === 'docs/tasks' || rel === 'docs/decisions') continue;
    if (rel.startsWith('.agents/') && rel !== '.agents/plugins' && !rel.startsWith('.agents/plugins/')) continue;
    if (e.isDirectory()) {
      walkPackagedFiles(rootDir, rel, out);
    } else if (e.isFile()) {
      out.push(rel);
    }
  }
  return out;
}

export function computePackagedTreeDigest(dir) {
  const absDir = resolve(dir);
  if (!existsSync(absDir)) {
    return { exists: false, hasGit: false, file_count: 0, tree_sha256: null, files: new Map() };
  }
  const hasGit = existsSync(join(absDir, '.git'));
  let relFiles = null;
  if (hasGit) {
    const trackedRaw = gitExec(['ls-files', '-z'], absDir);
    if (trackedRaw !== null) {
      relFiles = [...new Set(trackedRaw.split('\0').filter(Boolean))].filter((rel) => {
        const full = join(absDir, rel);
        try {
          return existsSync(full) && statSync(full).isFile();
        } catch {
          return false;
        }
      });
    }
  }
  if (!relFiles) {
    relFiles = walkPackagedFiles(absDir);
  }
  relFiles.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const treeHash = createHash('sha256');
  const fileMap = new Map();
  for (const rel of relFiles) {
    let buf;
    try {
      buf = readFileSync(join(absDir, rel));
    } catch (err) {
      if (err?.code === 'ENOENT') continue;
      throw err;
    }
    const sha = createHash('sha256').update(buf).digest('hex');
    fileMap.set(rel, sha);
    treeHash.update(`${rel}\0${sha}\n`);
  }
  return {
    exists: true,
    hasGit,
    file_count: fileMap.size,
    tree_sha256: treeHash.digest('hex'),
    files: fileMap,
  };
}

function comparePackagedTrees(pkgTree, cacheTree) {
  const missing = [];
  const modified = [];
  const extra = [];
  for (const [rel, sha] of pkgTree.files.entries()) {
    if (!cacheTree.files.has(rel)) missing.push(rel);
    else if (cacheTree.files.get(rel) !== sha) modified.push(rel);
  }
  for (const rel of cacheTree.files.keys()) {
    if (!pkgTree.files.has(rel)) extra.push(rel);
  }
  const parity = Boolean(pkgTree.tree_sha256 && cacheTree.tree_sha256 && pkgTree.tree_sha256 === cacheTree.tree_sha256);
  return { parity, missing, modified, extra };
}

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
  const pkgTree = computePackagedTreeDigest(pkgRoot);
  return {
    valid: missing.length === 0 && versionAligned,
    name: 'foundry',
    version: uniqueVersions[0] || null,
    version_aligned: versionAligned,
    versions,
    missing,
    hasGit: pkgTree.hasGit,
    packaged_files: pkgTree.file_count,
    tree_sha256: pkgTree.tree_sha256,
    hosts_ready: ['claude', 'codex', 'antigravity'],
    hooks_verified: 6 - missing.filter((m) => m.startsWith('hooks/') && m.endsWith('.mjs')).length,
  };
}

function attachCacheParity(hostObj, hostName, cacheDir, pkgTree, advisories) {
  if (!cacheDir || !existsSync(cacheDir)) return;
  const cacheTree = computePackagedTreeDigest(cacheDir);
  const diff = comparePackagedTrees(pkgTree, cacheTree);
  hostObj.cache_path = cacheDir;
  hostObj.hasGit = cacheTree.hasGit;
  hostObj.packaged_files = cacheTree.file_count;
  hostObj.tree_sha256 = cacheTree.tree_sha256;
  hostObj.parity = diff.parity;
  hostObj.drifted_files = [...diff.modified, ...diff.missing, ...diff.extra];
  if (!diff.parity) {
    advisories.push(
      `${hostName}: installed cache tree_sha256 (${String(cacheTree.tree_sha256).slice(0, 12)}) differs from package (${String(pkgTree.tree_sha256).slice(0, 12)}); modified=${diff.modified.length}, missing=${diff.missing.length}, extra=${diff.extra.length}.`
    );
  }
}

function normalizeCodexProjectPath(rawPath) {
  const stripped = String(rawPath || '').trim().replace(/^\\\\\?\\/, '');
  if (!stripped) return '';
  const norm = canonicalPath(stripped).replace(/\\/g, '/').replace(/\/+$/, '');
  return WINDOWS || /^[A-Za-z]:/.test(norm) ? norm.toLowerCase() : norm;
}

function parseCodexProjectTrust(tomlText) {
  const trustByProject = new Map();
  let currentProject = null;
  for (const rawLine of String(tomlText || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const sec = /^\[((?:'[^']*'|"(?:\\.|[^"\\])*"|[^[\]#])+)\]\s*(?:#.*)?$/.exec(line);
    if (sec) {
      const header = sec[1].trim();
      const pm = /^projects\s*\.\s*(?:'([^']*)'|"((?:\\.|[^"\\])*)"|([A-Za-z0-9_./:-]+))$/.exec(header);
      if (pm) {
        const rawKey =
          pm[1] !== undefined
            ? pm[1]
            : pm[2] !== undefined
              ? pm[2].replace(/\\(["\\nrt/])/g, (_, ch) =>
                  ch === 'n' ? '\n' : ch === 'r' ? '\r' : ch === 't' ? '\t' : ch
                )
              : pm[3];
        currentProject = normalizeCodexProjectPath(rawKey);
      } else {
        currentProject = null;
      }
      continue;
    }
    if (currentProject) {
      const tm = /^trust_level\s*=\s*(?:"([^"]*)"|'([^']*)')/.exec(line);
      if (tm) {
        trustByProject.set(currentProject, tm[1] ?? tm[2] ?? '');
      }
    }
  }
  return trustByProject;
}

function parseCodexPluginEnablement(tomlText) {
  const enabledByPlugin = new Map();
  let currentPlugin = null;
  for (const rawLine of String(tomlText || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const sec = /^\[((?:'[^']*'|"(?:\\.|[^"\\])*"|[^[\]#])+)\]\s*(?:#.*)?$/.exec(line);
    if (sec) {
      const header = sec[1].trim();
      const pm = /^plugins\s*\.\s*(?:'([^']*)'|"((?:\\.|[^"\\])*)"|([A-Za-z0-9_.@/-]+))$/.exec(header);
      currentPlugin = pm ? String(pm[1] ?? pm[2] ?? pm[3] ?? '').trim().toLowerCase() : null;
      continue;
    }
    if (currentPlugin) {
      const em = /^enabled\s*=\s*(true|false)\b/i.exec(line);
      if (em) enabledByPlugin.set(currentPlugin, em[1].toLowerCase() === 'true');
    }
  }
  return enabledByPlugin;
}

const RETIRED_V1_PLUGINS = new Set(['anneal', 'collet', 'foreman', 'hush', 'razor']);

export function inspectInstalledHosts(home = homedir(), pkgRoot = FOUNDRY_ROOT, projectDir = null) {
  const pkgTree = computePackagedTreeDigest(pkgRoot);
  const hosts = {
    claude: { detected: false, plugins: [], foundry_v2_active: false },
    codex: { detected: false, plugins: [], trusted_projects: 0, foundry_v2_active: false },
    antigravity: { detected: false, plugins: [], foundry_v2_active: false },
  };
  const advisories = [];

  // Claude Code
  const claudeFile = join(home, '.claude', 'plugins', 'installed_plugins.json');
  const defaultClaudeCache = join(home, '.claude', 'plugins', 'cache', 'foundry', 'foundry', '2.0.0');
  let claudeCacheDir = existsSync(defaultClaudeCache) ? defaultClaudeCache : null;
  if (existsSync(claudeFile)) {
    hosts.claude.detected = true;
    try {
      const raw = JSON.parse(readFileSync(claudeFile, 'utf8'));
      const map = raw?.plugins && typeof raw.plugins === 'object' ? raw.plugins : raw;
      for (const [key, val] of Object.entries(map || {})) {
        const entries = Array.isArray(val)
          ? val.filter((x) => x && typeof x === 'object')
          : val && typeof val === 'object'
            ? [val]
            : [];
        if (entries.length === 0) continue;
        const v2Item = key.startsWith('foundry@') ? entries.find((x) => x?.version === '2.0.0') : null;
        const chosen = v2Item || entries[0];
        const ver = chosen?.version ?? null;
        hosts.claude.plugins.push({ id: key, version: ver });
        if (v2Item) {
          hosts.claude.foundry_v2_active = true;
          if (typeof v2Item.installPath === 'string' && existsSync(v2Item.installPath)) {
            claudeCacheDir = v2Item.installPath;
          }
        }
      }
    } catch {
      advisories.push('Could not parse ~/.claude/plugins/installed_plugins.json');
    }
  } else if (claudeCacheDir) {
    hosts.claude.detected = true;
    hosts.claude.foundry_v2_active = true;
  }
  if (hosts.claude.foundry_v2_active && claudeCacheDir) {
    attachCacheParity(hosts.claude, 'claude', claudeCacheDir, pkgTree, advisories);
  }

  // Codex
  const codexDir = join(home, '.codex');
  let codexCacheDir = null;
  if (existsSync(codexDir)) {
    hosts.codex.detected = true;
    let codexTrustMap = new Map();
    let codexPluginEnabled = new Map();
    const cfgPath = join(codexDir, 'config.toml');
    if (existsSync(cfgPath)) {
      try {
        const toml = readFileSync(cfgPath, 'utf8');
        codexTrustMap = parseCodexProjectTrust(toml);
        codexPluginEnabled = parseCodexPluginEnablement(toml);
        hosts.codex.trusted_projects = [...codexTrustMap.values()].filter((v) => v === 'trusted').length;
      } catch {
        /* ignore */
      }
    }
    if (projectDir) {
      const normDirect = normalizeCodexProjectPath(projectDir);
      const normLedger = normalizeCodexProjectPath(resolveLedgerRoot(projectDir));
      const trusted =
        codexTrustMap.get(normDirect) === 'trusted' || codexTrustMap.get(normLedger) === 'trusted';
      hosts.codex.project_trusted = trusted;
      if (!trusted) {
        advisories.push(
          `codex: project '${resolve(projectDir)}' does not have trust_level = "trusted" in ~/.codex/config.toml.`
        );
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
            const plRoot = join(subDir, pl.name);
            if (existsSync(join(plRoot, '.orphaned_at'))) continue;
            if (codexPluginEnabled.get(`${pl.name}@${mp.name}`.toLowerCase()) === false) continue;
            hosts.codex.plugins.push({ marketplace: mp.name, name: pl.name });
            if (pl.name === 'foundry') {
              hosts.codex.foundry_v2_active = true;
              const verCandidate = join(plRoot, '2.0.0');
              if (existsSync(verCandidate)) {
                codexCacheDir = verCandidate;
              } else if (existsSync(join(plRoot, 'plugin.json')) || existsSync(join(plRoot, '.codex-plugin', 'plugin.json'))) {
                codexCacheDir = plRoot;
              }
            }
          }
        }
      } catch {
        /* ignore */
      }
    }
  }
  if (hosts.codex.foundry_v2_active && codexCacheDir) {
    attachCacheParity(hosts.codex, 'codex', codexCacheDir, pkgTree, advisories);
  }

  // Antigravity
  const agPluginsDir = join(home, '.gemini', 'config', 'plugins');
  let agCacheDir = null;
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
        if (name === 'foundry' && ver === '2.0.0') {
          hosts.antigravity.foundry_v2_active = true;
          agCacheDir = join(agPluginsDir, d.name);
        }
      }
    } catch {
      /* ignore */
    }
  }
  if (hosts.antigravity.foundry_v2_active && agCacheDir) {
    attachCacheParity(hosts.antigravity, 'antigravity', agCacheDir, pkgTree, advisories);
  }

  const retiredByHost = {
    claude: [
      ...new Set(
        hosts.claude.plugins
          .map((p) => String(p.id || '').split('@')[0].toLowerCase())
          .filter((n) => RETIRED_V1_PLUGINS.has(n))
      ),
    ].sort(),
    codex: [
      ...new Set(
        hosts.codex.plugins
          .map((p) => String(p.name || '').toLowerCase())
          .filter((n) => RETIRED_V1_PLUGINS.has(n))
      ),
    ].sort(),
    antigravity: [
      ...new Set(
        hosts.antigravity.plugins
          .flatMap((p) => [String(p.name || '').toLowerCase(), String(p.dir || '').toLowerCase()])
          .filter((n) => RETIRED_V1_PLUGINS.has(n))
      ),
    ].sort(),
  };

  for (const [hostName, info] of Object.entries(hosts)) {
    if (info.detected && !info.foundry_v2_active) {
      advisories.push(`${hostName}: foundry@2.0.0 is compiled and ready but not yet activated in global ${hostName} plugins.`);
    }
    const retired = retiredByHost[hostName] || [];
    if (info.foundry_v2_active && retired.length > 0) {
      info.retired_v1_plugins = retired;
      advisories.push(
        `${hostName}: retired Foundry 1.x plugin(s) installed alongside foundry@2.0.0 (${retired.join(', ')}); uninstall them to prevent duplicate hooks.`
      );
    }
  }

  const activeHosts = Object.entries(hosts)
    .filter(([, h]) => h.foundry_v2_active && h.cache_path)
    .map(([name]) => name);
  const syncedHosts = activeHosts.filter((name) => hosts[name].parity === true);
  const driftedHosts = activeHosts.filter((name) => hosts[name].parity !== true);

  return {
    hosts,
    cache_parity: {
      package_tree_sha256: pkgTree.tree_sha256,
      active_hosts: activeHosts,
      synced_hosts: syncedHosts,
      drifted_hosts: driftedHosts,
      exact_parity: driftedHosts.length === 0,
    },
    advisories,
  };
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

function stripBlockquotePrefix(line) {
  let depth = 0;
  let rest = String(line ?? '');
  while (true) {
    const m = /^[ \t]{0,3}>[ \t]?/.exec(rest);
    if (!m) break;
    depth++;
    rest = rest.slice(m[0].length);
  }
  return { depth, rest };
}

function findFrontmatterCloseLine(lines) {
  if (lines[0]?.trim() !== '---') return -1;
  for (let k = 1; k < lines.length; k++) {
    const t = lines[k].trim();
    if (t === '---' || t === '...') return k;
  }
  return -1;
}

function advanceFenceState(line, fence) {
  const { depth, rest } = stripBlockquotePrefix(line);
  const activeFence = fence && depth < fence.quoteDepth ? null : fence;
  if (!activeFence) {
    const open = /^\s*(`{3,}|~{3,})(.*)$/.exec(rest);
    if (!open) return { inFence: false, fence: null };
    const char = open[1][0];
    if (char === '`' && open[2].includes('`')) {
      return { inFence: false, fence: null };
    }
    return { inFence: true, fence: { char, len: open[1].length, quoteDepth: depth } };
  }
  const close = /^\s*(`{3,}|~{3,})[ \t]*$/.exec(rest);
  if (close && close[1][0] === activeFence.char && close[1].length >= activeFence.len) {
    return { inFence: true, fence: null };
  }
  return { inFence: true, fence: activeFence };
}

function maskInlineCodeSpans(line) {
  const src = String(line ?? '');
  if (!src.includes('`')) return src;
  const out = src.split('');
  let i = 0;
  while (i < src.length) {
    if (src[i] === '\\' && i + 1 < src.length) {
      i += 2;
      continue;
    }
    if (src[i] !== '`') {
      i++;
      continue;
    }
    let openEnd = i;
    while (openEnd < src.length && src[openEnd] === '`') openEnd++;
    const tickLen = openEnd - i;
    let j = openEnd;
    let closeStart = -1;
    while (j < src.length) {
      if (src[j] !== '`') {
        j++;
        continue;
      }
      let runEnd = j;
      while (runEnd < src.length && src[runEnd] === '`') runEnd++;
      if (runEnd - j === tickLen) {
        closeStart = j;
        break;
      }
      j = runEnd;
    }
    if (closeStart === -1) {
      i = openEnd;
      continue;
    }
    for (let k = i; k < closeStart + tickLen; k++) {
      if (out[k] !== '\n') out[k] = ' ';
    }
    i = closeStart + tickLen;
  }
  return out.join('');
}

function extractMarkdownLinkTargets(maskedLine) {
  const targets = [];
  const s = String(maskedLine ?? '');
  let idx = 0;
  while (idx < s.length) {
    const open = s.indexOf('](', idx);
    if (open === -1) break;
    if (open > 0 && s[open - 1] === '\\') {
      idx = open + 2;
      continue;
    }
    let p = open + 2;
    while (p < s.length && (s[p] === ' ' || s[p] === '\t')) p++;
    if (p >= s.length) break;

    let dest = '';
    if (s[p] === '<') {
      p++;
      const start = p;
      while (p < s.length && s[p] !== '>' && s[p] !== '<' && s[p] !== '\n') {
        if (s[p] === '\\' && p + 1 < s.length) p += 2;
        else p++;
      }
      if (p >= s.length || s[p] !== '>') {
        idx = open + 2;
        continue;
      }
      dest = s.slice(start, p).replace(/\\([<>\\])/g, '$1').trim();
      p++;
    } else {
      const start = p;
      let parenDepth = 0;
      while (p < s.length && s[p] !== ' ' && s[p] !== '\t' && s[p] !== '\n') {
        if (s[p] === '\\' && p + 1 < s.length) {
          p += 2;
          continue;
        }
        if (s[p] === '(') {
          parenDepth++;
          p++;
          continue;
        }
        if (s[p] === ')') {
          if (parenDepth === 0) break;
          parenDepth--;
          p++;
          continue;
        }
        p++;
      }
      if (parenDepth !== 0) {
        idx = open + 2;
        continue;
      }
      dest = s.slice(start, p).replace(/\\([()])/g, '$1');
    }

    while (p < s.length && (s[p] === ' ' || s[p] === '\t')) p++;
    if (p < s.length && (s[p] === '"' || s[p] === "'" || s[p] === '(')) {
      const closeQuote = s[p] === '(' ? ')' : s[p];
      p++;
      while (p < s.length && s[p] !== closeQuote) {
        if (s[p] === '\\' && p + 1 < s.length) p += 2;
        else p++;
      }
      if (p >= s.length || s[p] !== closeQuote) {
        idx = open + 2;
        continue;
      }
      p++;
      while (p < s.length && (s[p] === ' ' || s[p] === '\t')) p++;
    }

    if (p < s.length && s[p] === ')') {
      if (dest) targets.push(dest);
      idx = p + 1;
    } else {
      idx = open + 2;
    }
  }
  return targets;
}

function collectAnchors(mdText) {
  const set = new Set();
  const seen = new Map();
  const lines = String(mdText || '').split(/\r?\n/);
  const fmCloseLine = findFrontmatterCloseLine(lines);
  let fence = null;
  for (let i = fmCloseLine !== -1 ? fmCloseLine + 1 : 0; i < lines.length; i++) {
    const line = lines[i];
    const nextFence = advanceFenceState(line, fence);
    fence = nextFence.fence;
    if (nextFence.inFence) continue;
    const { rest } = stripBlockquotePrefix(line);
    const h = /^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/.exec(rest);
    if (h) {
      const base = githubSlug(h[1]);
      if (base) {
        const count = seen.get(base) || 0;
        seen.set(base, count + 1);
        set.add(count === 0 ? base : `${base}-${count}`);
      }
    }
    const masked = maskInlineCodeSpans(line);
    for (const m of masked.matchAll(/<a\s+[^>]*(?:id|name)=["']([^"']+)["']/gi)) set.add(m[1]);
    for (const m of masked.matchAll(/\{#([\w-]+)\}/g)) set.add(m[1]);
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

function unquoteYamlScalar(raw) {
  let s = String(raw ?? '').trim();
  if (!s) return '';
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1).trim();
  }
  const commentIdx = s.search(/\s+#/);
  if (commentIdx !== -1) s = s.slice(0, commentIdx).trim();
  return s;
}

function extractFrontmatterRelatedFiles(lines) {
  if (!lines.length || lines[0].trim() !== '---') return [];
  let fmEnd = -1;
  for (let i = 1; i < lines.length; i++) {
    const t = lines[i].trim();
    if (t === '---' || t === '...') {
      fmEnd = i;
      break;
    }
  }
  if (fmEnd === -1) return [];

  const items = [];
  for (let i = 1; i < fmEnd; i++) {
    const m = /^related_files\s*:\s*(.*)$/.exec(lines[i]);
    if (!m) continue;
    const rawRest = m[1].trim();
    if (rawRest.startsWith('[')) {
      let combined = rawRest;
      let endLine = i;
      while (!combined.includes(']') && endLine + 1 < fmEnd) {
        combined += ` ${lines[++endLine].trim()}`;
      }
      const closeIdx = combined.indexOf(']');
      const inner = closeIdx !== -1 ? combined.slice(1, closeIdx) : combined.slice(1);
      const tokenRe = /"([^"]*)"|'([^']*)'|([^,]+)/g;
      for (const tok of inner.matchAll(tokenRe)) {
        const val = (tok[1] ?? tok[2] ?? unquoteYamlScalar(tok[3])).trim();
        if (val && val !== 'null' && val !== '~') items.push({ path: val, line: i + 1 });
      }
      i = endLine;
      continue;
    }
    const scalar = unquoteYamlScalar(rawRest);
    if (scalar && scalar !== '|' && scalar !== '>') {
      if (scalar !== 'null' && scalar !== '~' && scalar !== '[]') {
        items.push({ path: scalar, line: i + 1 });
      }
      continue;
    }
    for (let j = i + 1; j < fmEnd; j++) {
      const sub = lines[j];
      if (/^\s*(?:#|$)/.test(sub)) continue;
      const itemMatch = /^\s+-\s+(.+)$/.exec(sub);
      if (itemMatch) {
        const val = unquoteYamlScalar(itemMatch[1]);
        if (val && val !== 'null' && val !== '~') items.push({ path: val, line: j + 1 });
        i = j;
        continue;
      }
      if (/^\S/.test(sub)) break;
    }
  }
  return items;
}

function resolveCaseExactPath(baseDir, rawTargetPath, dirEntriesCache) {
  const getEntries = (d) => {
    const key = resolve(d);
    if (!dirEntriesCache.has(key)) {
      try {
        dirEntriesCache.set(key, readdirSync(key));
      } catch {
        dirEntriesCache.set(key, null);
      }
    }
    return dirEntriesCache.get(key);
  };

  const norm = String(rawTargetPath || '').replace(/\\/g, '/').replace(/\/+$/, '');
  if (!norm) return { exists: existsSync(baseDir), mismatch: false, actualAbs: resolve(baseDir), expectedRel: '' };
  if (isAbsolute(norm) && !norm.startsWith('/')) {
    const abs = resolve(norm);
    return { exists: existsSync(abs), mismatch: false, actualAbs: abs, expectedRel: norm };
  }
  const leadingSlash = norm.startsWith('/');
  const relSource = leadingSlash ? norm.slice(1) : norm;
  const parts = relSource.split('/');
  let cur = resolve(baseDir);
  let mismatch = false;
  const expectedParts = [];

  for (const seg of parts) {
    if (!seg) continue;
    if (seg === '.') {
      expectedParts.push('.');
      continue;
    }
    if (seg === '..') {
      cur = dirname(cur);
      expectedParts.push('..');
      continue;
    }
    const entries = getEntries(cur);
    if (!entries) return { exists: false, mismatch: false, actualAbs: null, expectedRel: null };
    if (entries.includes(seg)) {
      cur = join(cur, seg);
      expectedParts.push(seg);
      continue;
    }
    const ciHit = entries.find((e) => e.toLowerCase() === seg.toLowerCase());
    if (ciHit) {
      mismatch = true;
      cur = join(cur, ciHit);
      expectedParts.push(ciHit);
      continue;
    }
    return { exists: false, mismatch: false, actualAbs: null, expectedRel: null };
  }

  return {
    exists: existsSync(cur),
    mismatch,
    actualAbs: cur,
    expectedRel: `${leadingSlash ? '/' : ''}${expectedParts.join('/')}`,
  };
}

export function checkMarkdownRefs(projectDir, { trackedOnly = false } = {}) {
  const root = resolve(projectDir);
  const files = trackedOnly
    ? (() => {
        const raw = gitExec(['ls-files', '-z'], root);
        if (raw === null) return listVisibleRepoFiles(root, (rel) => /\.md$/i.test(rel), walkMdFiles);
        return [...new Set(raw.split('\0').filter(Boolean))]
          .filter((rel) => /\.md$/i.test(rel) && existsSync(join(root, rel)))
          .sort();
      })()
    : listVisibleRepoFiles(root, (rel) => /\.md$/i.test(rel), walkMdFiles);
  const anchorCache = new Map();
  const dirEntriesCache = new Map();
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

    // 1. YAML frontmatter related_files validation (repo-root-relative + case-exact)
    for (const item of extractFrontmatterRelatedFiles(lines)) {
      if (/^(?:https?:|mailto:)/i.test(item.path)) continue;
      const cleanRel = item.path.split('#')[0].replace(/:\d+(?:-\d+)?$/, '').trim();
      if (!cleanRel || /[*?[\]{}]/.test(cleanRel)) continue;
      const baseForItem = cleanRel.startsWith('./') || cleanRel.startsWith('../') ? dirname(abs) : root;
      const res = resolveCaseExactPath(baseForItem, cleanRel, dirEntriesCache);
      if (!res.exists) {
        findings.push({
          code: 'BROKEN_RELATED_FILE',
          file: rel,
          line: item.line,
          target: item.path,
          message: `Frontmatter related_files target does not exist: ${item.path}`,
        });
      } else if (res.mismatch) {
        findings.push({
          code: 'CASE_MISMATCH',
          file: rel,
          line: item.line,
          target: item.path,
          expected: res.expectedRel,
          message: `Frontmatter related_files path casing mismatch: '${item.path}' vs '${res.expectedRel}'`,
        });
      }
    }

    // 2. Markdown links, HTML href/src, case-exact filesystem targets, and heading anchors
    let fence = null;
    const fmCloseLine = findFrontmatterCloseLine(lines);

    for (let i = fmCloseLine !== -1 ? fmCloseLine + 1 : 0; i < lines.length; i++) {
      const line = lines[i];
      const nextFence = advanceFenceState(line, fence);
      fence = nextFence.fence;
      if (nextFence.inFence) continue;

      const maskedLine = maskInlineCodeSpans(line);
      const targets = [
        ...extractMarkdownLinkTargets(maskedLine),
        ...[...maskedLine.matchAll(/<(?:a|img)\b[^>]*?\b(?:href|src)=["']([^"']+)["']/gi)].map((m) => m[1]),
      ];

      for (const rawTarget of targets) {
        if (!rawTarget || /^(?:https?:|mailto:|tel:|data:|javascript:|customization:|conversation:|file:)/i.test(rawTarget)) {
          continue;
        }
        const [pathPart, hashPart] = rawTarget.split('#');
        const cleanPath = pathPart ? decodeURIComponent(pathPart).replace(/:\d+(?:-\d+)?$/, '') : '';
        let targetAbs = abs;

        if (cleanPath) {
          const linkBase = cleanPath.startsWith('/') ? root : dirname(abs);
          const resolved = resolveCaseExactPath(linkBase, cleanPath, dirEntriesCache);
          if (!resolved.exists) {
            findings.push({
              code: 'BROKEN_LINK',
              file: rel,
              line: i + 1,
              target: rawTarget,
              message: `Link target does not exist: ${rawTarget}`,
            });
            continue;
          }
          if (resolved.mismatch) {
            findings.push({
              code: 'CASE_MISMATCH',
              file: rel,
              line: i + 1,
              target: rawTarget,
              expected: resolved.expectedRel,
              message: `Link path casing mismatch: '${cleanPath}' vs '${resolved.expectedRel}'`,
            });
          }
          targetAbs = resolved.actualAbs;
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
// 4. Pull-Only Blob-SHA-Cached Blast-Radius / Symbol Impact (`foundry impact <files>`)
// ---------------------------------------------------------------------------

const SOURCE_EXT_RE = /\.(?:js|mjs|cjs|jsx|ts|tsx|mts|cts|py)$/i;
const TEST_FILE_RE = /(?:^|\/)(?:tests?|__tests__)\/|[._](?:test|spec)\.|(?:^|\/)test_[^/]+\.py$|_test\.py$/i;
const IMPACT_INDEX_VERSION = 1;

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

function gitBlobShaForBuffer(buf) {
  return createHash('sha1').update(`blob ${buf.length}\0`).update(buf).digest('hex');
}

function impactCachePath(root) {
  return join(pluginDataDir(), 'impact', `${repoHash(root)}.json`);
}

function extractLocalSpecifiers(rel, text) {
  if (/\.py$/i.test(rel)) {
    const clean = blankRegions(text, rel, { stripComments: true, stripStrings: true });
    const specs = [];
    for (const line of clean.split(/\r?\n/)) {
      const fm = /^\s*from\s+(\.+[A-Za-z0-9_.]*|[A-Za-z_][A-Za-z0-9_.]*)\s+import\b/.exec(line);
      if (fm) specs.push(`py:${fm[1]}`);
      const im = /^\s*import\s+([A-Za-z_][A-Za-z0-9_.,\s]*)/.exec(line);
      if (im) {
        for (const part of im[1].split(',')) {
          const mod = part.trim().split(/\s+as\s+/)[0].trim();
          if (mod) specs.push(`py:${mod}`);
        }
      }
    }
    return [...new Set(specs)];
  }
  const clean = blankRegions(text, rel, { stripComments: true, stripStrings: true, keepImportStrings: true });
  const specs = [
    ...clean.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|\bimport\s+)['"](\.[^'"\n]+)['"]/g),
  ].map((m) => m[1]);
  return [...new Set(specs)];
}

function extractExportedSymbols(rel, text) {
  const symbols = new Set();
  if (/\.py$/i.test(rel)) {
    const clean = blankRegions(text, rel, { stripComments: true, stripStrings: true });
    for (const m of clean.matchAll(/^(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(|^class\s+([A-Za-z_][A-Za-z0-9_]*)\b/gm)) {
      const name = m[1] || m[2];
      if (name && !name.startsWith('_')) symbols.add(name);
    }
    return [...symbols].sort();
  }
  const clean = blankRegions(text, rel, { stripComments: true, stripStrings: true });
  for (const m of clean.matchAll(/\bexport\s+(?:async\s+)?(?:function\*?|class|const|let|var|type|interface|enum)\s+([A-Za-z_$][\w$]*)/g)) {
    symbols.add(m[1]);
  }
  for (const m of clean.matchAll(/\bexport\s*\{([^}]+)\}/g)) {
    for (const part of m[1].split(',')) {
      const tok = part.trim().replace(/^type\s+/, '');
      if (!tok) continue;
      const alias = tok.split(/\s+as\s+/).map((s) => s.trim()).filter(Boolean);
      const exported = alias.at(-1);
      if (exported && /^[A-Za-z_$][\w$]*$/.test(exported)) symbols.add(exported);
    }
  }
  if (/\bexport\s+default\b/.test(clean)) symbols.add('default');
  return [...symbols].sort();
}

function resolveSpecifierInVisibleSet(fromRel, spec, visibleSet) {
  if (spec.startsWith('py:')) {
    const pyMod = spec.slice(3);
    const fromDir = posix.dirname(fromRel);
    if (pyMod.startsWith('.')) {
      let dots = 0;
      while (pyMod[dots] === '.') dots++;
      let baseDir = fromDir === '.' ? '' : fromDir;
      for (let i = 1; i < dots; i++) {
        baseDir = baseDir.includes('/') ? posix.dirname(baseDir) : '';
      }
      const rest = pyMod.slice(dots).replace(/\./g, '/');
      const prefix = [baseDir, rest].filter(Boolean).join('/');
      for (const cand of [`${prefix}.py`, `${prefix}/__init__.py`]) {
        if (visibleSet.has(cand)) return cand;
      }
      return null;
    }
    const relPath = pyMod.replace(/\./g, '/');
    for (const cand of [`${relPath}.py`, `${relPath}/__init__.py`, `src/${relPath}.py`, `src/${relPath}/__init__.py`]) {
      if (visibleSet.has(cand)) return cand;
    }
    return null;
  }

  const fromDir = posix.dirname(fromRel);
  const joined = posix.normalize(fromDir === '.' ? spec : `${fromDir}/${spec}`);
  if (joined.startsWith('..')) return null;
  const candidates = [
    joined,
    `${joined}.mjs`,
    `${joined}.js`,
    `${joined}.ts`,
    `${joined}.tsx`,
    `${joined}.mts`,
    `${joined}.cjs`,
    `${joined}.cts`,
    `${joined}.jsx`,
    `${joined}/index.mjs`,
    `${joined}/index.js`,
    `${joined}/index.ts`,
    `${joined}/index.tsx`,
  ];
  // TypeScript ESM projects frequently import './foo.js' or './foo.mjs' for './foo.ts' / './foo.mts'
  if (/\.(?:m?js|cjs)$/i.test(joined)) {
    const stem = joined.replace(/\.(?:m?js|cjs)$/i, '');
    candidates.push(`${stem}.ts`, `${stem}.tsx`, `${stem}.mts`, `${stem}.cts`);
  }
  for (const c of candidates) {
    if (visibleSet.has(c)) return c;
  }
  return null;
}

function loadAndRefreshImpactIndex(root) {
  const cacheFile = impactCachePath(root);
  let prevFiles = {};
  if (existsSync(cacheFile)) {
    try {
      const parsed = JSON.parse(readFileSync(cacheFile, 'utf8'));
      if (parsed?.version === IMPACT_INDEX_VERSION && parsed.files && typeof parsed.files === 'object') {
        prevFiles = parsed.files;
      }
    } catch {
      prevFiles = {};
    }
  }

  const lsStageRaw = gitExec(['ls-files', '-s', '-z'], root);
  const indexBlobs = new Map();
  let visibleFiles = [];
  const diskBuffers = new Map();

  if (lsStageRaw !== null) {
    for (const rec of lsStageRaw.split('\0').filter(Boolean)) {
      const tab = rec.indexOf('\t');
      if (tab === -1) continue;
      const meta = rec.slice(0, tab).trim().split(/\s+/);
      const rel = rec.slice(tab + 1);
      if (meta[1] && rel) indexBlobs.set(rel, meta[1]);
    }
    const dirtyRaw = gitExec(['diff-files', '--name-only', '-z'], root) ?? '';
    const dirtySet = new Set(dirtyRaw.split('\0').filter(Boolean));
    const untrackedRaw = gitExec(['ls-files', '--others', '--exclude-standard', '-z'], root) ?? '';
    const allCandidates = [...new Set([...indexBlobs.keys(), ...untrackedRaw.split('\0').filter(Boolean)])];
    visibleFiles = allCandidates
      .filter((rel) => SOURCE_EXT_RE.test(rel) && existsSync(join(root, rel)))
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

    for (const rel of visibleFiles) {
      if (dirtySet.has(rel) || !indexBlobs.has(rel)) {
        try {
          const buf = readFileSync(join(root, rel));
          diskBuffers.set(rel, buf);
          indexBlobs.set(rel, gitBlobShaForBuffer(buf));
        } catch {
          /* unreadable */
        }
      }
    }
  } else {
    visibleFiles = walkCodeFiles(root).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (const rel of visibleFiles) {
      try {
        const buf = readFileSync(join(root, rel));
        diskBuffers.set(rel, buf);
        indexBlobs.set(rel, gitBlobShaForBuffer(buf));
      } catch {
        /* unreadable */
      }
    }
  }

  const nextFiles = {};
  let hits = 0;
  let misses = 0;

  for (const rel of visibleFiles) {
    const blobSha = indexBlobs.get(rel);
    if (!blobSha) continue;
    const cached = prevFiles[rel];
    if (cached && cached.blob_sha === blobSha && Array.isArray(cached.specifiers) && Array.isArray(cached.symbols)) {
      nextFiles[rel] = cached;
      hits++;
      continue;
    }
    let text;
    try {
      const buf = diskBuffers.get(rel) ?? readFileSync(join(root, rel));
      text = buf.toString('utf8');
    } catch {
      continue;
    }
    nextFiles[rel] = {
      blob_sha: blobSha,
      specifiers: extractLocalSpecifiers(rel, text),
      symbols: extractExportedSymbols(rel, text),
    };
    misses++;
  }

  if (misses > 0 || Object.keys(prevFiles).length !== Object.keys(nextFiles).length || !existsSync(cacheFile)) {
    safeWriteFileSync(
      cacheFile,
      JSON.stringify({
        version: IMPACT_INDEX_VERSION,
        updated_at: new Date().toISOString(),
        files: nextFiles,
      })
    );
  }

  return {
    visibleFiles,
    files: nextFiles,
    cache: {
      hits,
      misses,
      total_files: visibleFiles.length,
      cache_file: cacheFile,
    },
  };
}

export function computeImpact(projectDir, targetFileOrFiles, { cwd = projectDir } = {}) {
  const root = resolve(projectDir);
  const baseCwd = resolve(cwd || root);
  const rawList = Array.isArray(targetFileOrFiles)
    ? targetFileOrFiles
    : String(targetFileOrFiles ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);

  const missing = [];
  const outside = [];
  const prelimTargets = [];
  const rootDrive = path.parse(root).root.toLowerCase();

  for (const rawTarget of rawList) {
    const abs = resolve(baseCwd, rawTarget);
    let isFile = false;
    try {
      isFile = existsSync(abs) && statSync(abs).isFile();
    } catch {
      isFile = false;
    }
    if (!isFile) {
      missing.push(rawTarget);
      continue;
    }
    if (path.parse(abs).root.toLowerCase() !== rootDrive) {
      outside.push(rawTarget);
      continue;
    }
    const alignedAbs =
      WINDOWS && /^[A-Za-z]:/.test(abs) && /^[A-Za-z]:/.test(root) ? `${root[0]}${abs.slice(1)}` : abs;
    const rel = relative(root, alignedAbs).replace(/\\/g, '/');
    if (!rel || rel === '..' || rel.startsWith('../') || isAbsolute(rel)) {
      outside.push(rawTarget);
      continue;
    }
    prelimTargets.push(rel);
  }

  if (missing.length || outside.length) {
    const code = missing.length ? 'TARGET_NOT_FOUND' : 'TARGET_OUTSIDE_REPO';
    const parts = [];
    if (missing.length) parts.push(`Target file not found: ${missing.join(', ')}`);
    if (outside.length) parts.push(`Target file outside repository root: ${outside.join(', ')}`);
    return {
      ok: false,
      code,
      ...(missing.length ? { missing } : {}),
      ...(outside.length ? { outside } : {}),
      error: parts.join('; '),
    };
  }

  const { visibleFiles, files, cache } = loadAndRefreshImpactIndex(root);
  const visibleSet = new Set(visibleFiles);
  const targets = [
    ...new Set(
      prelimTargets.map((rel) =>
        visibleSet.has(rel)
          ? rel
          : WINDOWS
            ? (visibleFiles.find((v) => v.toLowerCase() === rel.toLowerCase()) ?? rel)
            : rel
      )
    ),
  ];
  const resolvedImportsByFile = new Map();

  for (const rel of visibleFiles) {
    const entry = files[rel];
    if (!entry) continue;
    const resolved = entry.specifiers
      .map((spec) => resolveSpecifierInVisibleSet(rel, spec, visibleSet))
      .filter(Boolean);
    resolvedImportsByFile.set(rel, resolved);
  }

  const unionCallers = new Set();
  const unionTests = new Set();
  const perTarget = [];

  for (const targetRel of targets) {
    const directCallers = [];
    const relatedTests = [];
    for (const rel of visibleFiles) {
      if (rel === targetRel) continue;
      const imports = resolvedImportsByFile.get(rel) || [];
      if (imports.includes(targetRel)) {
        directCallers.push(rel);
        unionCallers.add(rel);
        if (TEST_FILE_RE.test(rel)) {
          relatedTests.push(rel);
          unionTests.add(rel);
        }
      }
    }
    const stem = basename(targetRel, extname(targetRel)).replace(/\.(?:test|spec)$/, '').replace(/^test_/, '');
    for (const rel of visibleFiles) {
      if (TEST_FILE_RE.test(rel) && (basename(rel).startsWith(stem) || basename(rel).includes(stem)) && !relatedTests.includes(rel)) {
        relatedTests.push(rel);
        unionTests.add(rel);
      }
    }
    perTarget.push({
      target: targetRel,
      blob_sha: files[targetRel]?.blob_sha ?? null,
      exported_symbols: files[targetRel]?.symbols ?? [],
      direct_callers: directCallers.sort(),
      related_tests: relatedTests.sort(),
    });
  }

  return {
    ok: true,
    target: targets[0] ?? null,
    targets,
    exported_symbols:
      perTarget.length === 1
        ? perTarget[0].exported_symbols
        : Object.fromEntries(perTarget.map((p) => [p.target, p.exported_symbols])),
    direct_callers: [...unionCallers].sort(),
    related_tests: [...unionTests].sort(),
    ...(perTarget.length > 1 ? { per_target: perTarget } : {}),
    cache,
  };
}

// ---------------------------------------------------------------------------
// 5. Deterministic Pre-Release Readiness Gate (`foundry doctor --release [--online]`)
// ---------------------------------------------------------------------------

const PRIVATE_TRACKED_PATTERNS = [
  { re: /(?:^|\/)ROADMAP\.jsonl$/i, label: 'ROADMAP.jsonl' },
  { re: /(?:^|\/)\.private(?:\/|$)/i, label: '.private/' },
  { re: /(?:^|\/)\.foreman(?:\/|$)/i, label: '.foreman/' },
  { re: /(?:^|\/)\.collet(?:\/|$)/i, label: '.collet/' },
  { re: /(?:^|\/)\.foundry(?:\/|$)/i, label: '.foundry/' },
  { re: /(?:^|\/)docs\/(?:[^/]+\/)*private(?:\/|$)/i, label: 'docs/*/private/' },
  { re: /(?:^|\/)docs\/(?:tasks|decisions)(?:\/|$)/i, label: 'docs/tasks|decisions/' },
  { re: /(?:^|\/)\.claude\/(?:memory\/|settings\.local\.json$)/i, label: '.claude local state' },
];

const ASSET_REF_EXTS = new Set([
  '.md', '.json', '.yaml', '.yml', '.html',
  '.mjs', '.js', '.cjs', '.ts', '.tsx', '.mts', '.cts', '.jsx', '.css',
]);

const INTERPRETER_BINS = new Set([
  'node', 'python', 'python3', 'py', 'bash', 'sh', 'zsh', 'pwsh', 'powershell', 'deno', 'bun', 'npx', 'npm',
]);

const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

function defaultGhExec(args, timeoutMs = 8000) {
  return execFileSync('gh', args, {
    encoding: 'utf8',
    timeout: timeoutMs,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function normUrl(raw) {
  return String(raw ?? '').trim().replace(/\/+$/, '');
}

function parseGithubSlug(remoteUrl) {
  const m = /github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(String(remoteUrl ?? '').trim());
  return m ? `${m[1]}/${m[2]}` : null;
}

function collectDirectHookScripts(node, trackedSet, out) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) collectDirectHookScripts(item, trackedSet, out);
    return;
  }
  if (node.type === 'command' && typeof node.command === 'string') {
    const cmd = node.command.trim();
    const tokMatch = /^(?:"([^"]+)"|'([^']+)'|(\S+))/.exec(cmd);
    const rawFirst = tokMatch ? (tokMatch[1] ?? tokMatch[2] ?? tokMatch[3] ?? '') : '';
    const baseName = posix.basename(rawFirst.replace(/\\/g, '/')).replace(/\.exe$/i, '').toLowerCase();
    if (rawFirst && !INTERPRETER_BINS.has(baseName)) {
      const cleaned = rawFirst
        .replace(/\\/g, '/')
        .replace(/^\$\{(?:CLAUDE_PLUGIN_ROOT|PLUGIN_ROOT)\}\//, '')
        .replace(/^\.\//, '');
      if (trackedSet.has(cleaned)) out.add(cleaned);
    }
  }
  for (const val of Object.values(node)) {
    if (val && typeof val === 'object') collectDirectHookScripts(val, trackedSet, out);
  }
}

export function checkReleaseReadiness(
  projectDir,
  {
    online = false,
    pkgRoot = FOUNDRY_ROOT,
    home = homedir(),
    ghExec = defaultGhExec,
  } = {}
) {
  const root = resolve(projectDir);
  const findings = [];
  const advisories = [];

  const statusRaw = gitExec(['status', '--porcelain', '--untracked-files=normal'], root);
  if (statusRaw === null) {
    return {
      ok: false,
      online: Boolean(online),
      version: null,
      findings: [{ code: 'NOT_GIT_REPO', message: `Directory '${root}' is not a Git working tree.` }],
      advisories,
    };
  }

  // (a) Git hygiene & zero tracked private/local files
  const dirtyLines = statusRaw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (dirtyLines.length > 0) {
    findings.push({
      code: 'DIRTY_WORKTREE',
      count: dirtyLines.length,
      files: dirtyLines.slice(0, 25),
      message: `Git working tree is not clean (${dirtyLines.length} uncommitted or untracked entry/entries).`,
    });
  }

  const lsStageRaw = gitExec(['ls-files', '-s', '-z'], root) ?? '';
  const stagedEntries = [];
  for (const rec of lsStageRaw.split('\0').filter(Boolean)) {
    const tab = rec.indexOf('\t');
    if (tab === -1) continue;
    const [mode, sha] = rec.slice(0, tab).trim().split(/\s+/);
    const rel = rec.slice(tab + 1).replace(/\\/g, '/');
    if (mode && rel) stagedEntries.push({ mode, sha, rel });
  }
  stagedEntries.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  const trackedSet = new Set(stagedEntries.map((e) => e.rel));
  const modeByRel = new Map(stagedEntries.map((e) => [e.rel, e.mode]));

  for (const { rel } of stagedEntries) {
    for (const { re, label } of PRIVATE_TRACKED_PATTERNS) {
      if (re.test(rel)) {
        findings.push({
          code: 'TRACKED_PRIVATE_FILE',
          file: rel,
          pattern: label,
          message: `Tracked file '${rel}' matches forbidden private/local path (${label}).`,
        });
        break;
      }
    }
  }

  // Parse present manifests for (b) bin entries, (c) SemVer parity, and (e) metadata
  const manifestCandidates = [
    'package.json',
    '.claude-plugin/plugin.json',
    '.claude-plugin/marketplace.json',
    '.codex-plugin/plugin.json',
    'plugin.json',
  ];
  const versions = {};
  const descriptions = new Set();
  const homepages = new Set();
  let primaryDescription = null;
  let primaryHomepage = null;
  const directExecPaths = new Set();
  const parsedManifests = {};

  for (const rel of manifestCandidates) {
    const abs = join(root, rel);
    if (!existsSync(abs)) continue;
    let doc;
    try {
      doc = JSON.parse(readFileSync(abs, 'utf8'));
      parsedManifests[rel] = doc;
    } catch {
      findings.push({
        code: 'INVALID_MANIFEST_JSON',
        file: rel,
        message: `Manifest '${rel}' is not valid JSON.`,
      });
      continue;
    }

    if (typeof doc.bin === 'string' && doc.bin.trim()) {
      directExecPaths.add(doc.bin.trim().replace(/\\/g, '/').replace(/^\.\//, ''));
    } else if (doc.bin && typeof doc.bin === 'object') {
      for (const target of Object.values(doc.bin)) {
        if (typeof target === 'string' && target.trim()) {
          directExecPaths.add(target.trim().replace(/\\/g, '/').replace(/^\.\//, ''));
        }
      }
    }

    if (rel === '.claude-plugin/marketplace.json') {
      if (doc.version !== undefined) {
        versions[rel] = typeof doc.version === 'string' ? doc.version : String(doc.version);
      }
      if (doc.metadata?.version !== undefined) {
        const metaKey = doc.version !== undefined ? `${rel}#metadata.version` : rel;
        versions[metaKey] = typeof doc.metadata.version === 'string' ? doc.metadata.version : String(doc.metadata.version);
      }
      if (typeof doc.description === 'string' && doc.description.trim()) {
        descriptions.add(doc.description.trim());
      }
      if (Array.isArray(doc.plugins)) {
        doc.plugins.forEach((p, idx) => {
          const src = p?.source;
          const isSelf =
            doc.plugins.length === 1 ||
            src === './' ||
            src === '.' ||
            (src && typeof src === 'object' && (src.path === './' || src.path === '.'));
          if (!isSelf) return;
          const key =
            doc.version !== undefined || doc.metadata?.version !== undefined || idx > 0
              ? `${rel}#plugins[${idx}]`
              : rel;
          versions[key] = typeof p?.version === 'string' ? p.version : null;
          if (typeof p?.description === 'string' && p.description.trim()) {
            descriptions.add(p.description.trim());
            primaryDescription ??= p.description.trim();
          }
          if (typeof p?.homepage === 'string' && p.homepage.trim()) {
            const h = normUrl(p.homepage);
            homepages.add(h);
            primaryHomepage ??= h;
          }
        });
      }
      continue;
    }

    if (doc.version !== undefined || rel !== 'package.json') {
      versions[rel] = typeof doc.version === 'string' ? doc.version : null;
    }
    for (const d of [doc.description, doc.interface?.shortDescription, doc.interface?.longDescription]) {
      if (typeof d === 'string' && d.trim()) {
        descriptions.add(d.trim());
        if (d === doc.description && (rel === '.claude-plugin/plugin.json' || rel === 'package.json' || !primaryDescription)) {
          if (rel === '.claude-plugin/plugin.json' || !primaryDescription) primaryDescription = d.trim();
        }
      }
    }
    for (const hRaw of [doc.homepage, doc.interface?.websiteURL]) {
      if (typeof hRaw === 'string' && hRaw.trim()) {
        const h = normUrl(hRaw);
        homepages.add(h);
        if (rel === '.claude-plugin/plugin.json' || !primaryHomepage) primaryHomepage = h;
      }
    }
  }

  for (const hookRel of ['hooks.json', 'hooks/hooks.json', 'hooks/codex-hooks.json']) {
    const hp = join(root, hookRel);
    if (!existsSync(hp)) continue;
    try {
      collectDirectHookScripts(JSON.parse(readFileSync(hp, 'utf8')), trackedSet, directExecPaths);
    } catch {
      /* manifest schema validation handles malformed hook json */
    }
  }

  // (b) POSIX executables & .gitattributes eol=lf protection
  const shebangFiles = [];
  for (const { rel, mode } of stagedEntries) {
    const abs = join(root, rel);
    try {
      if (!existsSync(abs) || !statSync(abs).isFile()) continue;
      const buf = readFileSync(abs);
      if (buf.length >= 2 && buf[0] === 0x23 && buf[1] === 0x21) {
        shebangFiles.push({ rel, mode, hasCrlf: buf.includes(0x0d) });
      }
    } catch {
      /* skip unreadable */
    }
  }

  if (shebangFiles.length > 0) {
    const gaPath = join(root, '.gitattributes');
    let unprotectedShebangs = shebangFiles.map((s) => s.rel);
    if (trackedSet.has('.gitattributes') && existsSync(gaPath)) {
      const attrRaw = gitExec(['check-attr', '-z', 'eol', '--', ...unprotectedShebangs], root);
      if (attrRaw !== null) {
        const tokens = attrRaw.split('\0');
        const eolByRel = new Map();
        for (let i = 0; i + 2 < tokens.length; i += 3) {
          if (tokens[i + 1] === 'eol') {
            eolByRel.set(tokens[i].replace(/\\/g, '/'), tokens[i + 2].toLowerCase());
          }
        }
        unprotectedShebangs = shebangFiles.map((s) => s.rel).filter((rel) => eolByRel.get(rel) !== 'lf');
      }
    }
    if (unprotectedShebangs.length > 0) {
      findings.push({
        code: 'MISSING_GITATTRIBUTES_LF',
        file: '.gitattributes',
        unprotected: unprotectedShebangs,
        message: `Repository contains shebang script(s) without a tracked .gitattributes eol=lf rule (${unprotectedShebangs.join(', ')}).`,
      });
    }
    for (const sf of shebangFiles) {
      if (sf.hasCrlf) {
        findings.push({
          code: 'SHEBANG_CRLF',
          file: sf.rel,
          message: `Shebang script '${sf.rel}' contains CRLF line endings.`,
        });
      }
    }
  }

  const requiredExecSet = new Set();
  for (const rel of directExecPaths) {
    if (trackedSet.has(rel)) requiredExecSet.add(rel);
  }
  for (const sf of shebangFiles) {
    const rel = sf.rel;
    const ext = posix.extname(rel).toLowerCase();
    const isBinDir = /^(?:[^/]+\/)*bin\/[^/]+/.test(rel);
    const isGitHook = /(?:^|\/)\.?git-?hooks\/[^/]+$/.test(rel) && !/\.(?:m?js|cjs|ts|mts|cts)$/i.test(rel);
    const isShellOrExtensionless = ext === '' || /^\.(?:sh|bash|zsh)$/i.test(ext);
    if (isBinDir || isGitHook || isShellOrExtensionless) {
      requiredExecSet.add(rel);
    }
  }
  for (const rel of [...requiredExecSet].sort()) {
    const mode = modeByRel.get(rel);
    if (mode && mode !== '100755') {
      findings.push({
        code: 'EXEC_BIT_MISSING',
        file: rel,
        mode,
        message: `Executable '${rel}' has git index mode ${mode} instead of 100755 (run: git update-index --chmod=+x ${rel}).`,
      });
    }
  }

  // (c) SemVer parity across manifests & local/remote tag collision
  const versionValues = Object.values(versions);
  const distinctVersions = [...new Set(versionValues)];
  let resolvedVersion = null;
  if (versionValues.length > 0) {
    if (distinctVersions.length !== 1 || !distinctVersions[0]) {
      findings.push({
        code: 'VERSION_MISMATCH',
        versions,
        message: `Manifest versions are misaligned or missing: ${JSON.stringify(versions)}.`,
      });
    } else if (!SEMVER_RE.test(distinctVersions[0])) {
      findings.push({
        code: 'INVALID_SEMVER',
        version: distinctVersions[0],
        message: `Manifest version '${distinctVersions[0]}' is not valid SemVer.`,
      });
    } else {
      resolvedVersion = distinctVersions[0];
    }
  }

  const headSha = (gitExec(['rev-parse', 'HEAD'], root) || '').trim() || null;
  const originUrl =
    (gitExec(['config', '--get', 'remote.origin.url'], root) || gitExec(['remote', 'get-url', 'origin'], root) || '').trim() ||
    null;
  if (online && !originUrl) {
    findings.push({
      code: 'REMOTE_TAGS_UNREADABLE',
      remote: 'origin',
      message: 'Online release check requires a configured git remote "origin".',
    });
  }

  if (resolvedVersion && headSha) {
    const tagCandidates = [
      ...new Set(resolvedVersion.startsWith('v') ? [resolvedVersion, resolvedVersion.slice(1)] : [`v${resolvedVersion}`, resolvedVersion]),
    ];
    const localTagsRaw = gitExec(['tag', '-l'], root) ?? '';
    const localTags = new Set(localTagsRaw.split(/\r?\n/).map((s) => s.trim()).filter(Boolean));
    for (const tag of tagCandidates) {
      if (!localTags.has(tag)) continue;
      const tagCommit = (
        gitExec(['rev-parse', '--verify', `${tag}^{commit}`], root) ||
        gitExec(['rev-parse', '--verify', tag], root) ||
        ''
      ).trim();
      if (tagCommit && tagCommit !== headSha) {
        findings.push({
          code: 'VERSION_TAG_COLLISION',
          source: 'local',
          tag,
          version: resolvedVersion,
          tag_commit: tagCommit,
          head_commit: headSha,
          message: `Local tag '${tag}' already exists at ${tagCommit.slice(0, 12)} (HEAD is ${headSha.slice(0, 12)}).`,
        });
      }
    }

    if (online && originUrl) {
      const lsRemoteRaw = gitExec(['ls-remote', '--tags', 'origin'], root, 15000);
      if (lsRemoteRaw === null) {
        findings.push({
          code: 'REMOTE_TAGS_UNREADABLE',
          remote: 'origin',
          message: 'Unable to query remote tags with git ls-remote --tags origin.',
        });
      } else {
        const remoteTagCommits = new Map();
        for (const line of lsRemoteRaw.split(/\r?\n/).filter(Boolean)) {
          const m = /^([0-9a-f]{40,64})\s+refs\/tags\/(.+)$/i.exec(line.trim());
          if (!m) continue;
          const [, sha, refName] = m;
          if (refName.endsWith('^{}')) {
            remoteTagCommits.set(refName.slice(0, -3), sha);
          } else if (!remoteTagCommits.has(refName)) {
            remoteTagCommits.set(refName, sha);
          }
        }
        for (const tag of tagCandidates) {
          const remoteCommit = remoteTagCommits.get(tag);
          if (remoteCommit && remoteCommit !== headSha) {
            findings.push({
              code: 'VERSION_TAG_COLLISION',
              source: 'origin',
              tag,
              version: resolvedVersion,
              tag_commit: remoteCommit,
              head_commit: headSha,
              message: `Remote origin tag '${tag}' already exists at ${remoteCommit.slice(0, 12)} (HEAD is ${headSha.slice(0, 12)}).`,
            });
          }
        }
      }
    }
  }

  // (d) Markdown references & unreferenced tracked assets under assets/
  const refsReport = checkMarkdownRefs(root, { trackedOnly: true });
  for (const f of refsReport.findings) findings.push(f);

  const assetFiles = stagedEntries.map((e) => e.rel).filter((rel) => rel.startsWith('assets/'));
  if (assetFiles.length > 0) {
    const corpus = [];
    for (const { rel } of stagedEntries) {
      if (rel.startsWith('assets/')) continue;
      if (!ASSET_REF_EXTS.has(posix.extname(rel).toLowerCase())) continue;
      const abs = join(root, rel);
      try {
        if (existsSync(abs) && statSync(abs).isFile()) {
          corpus.push(readFileSync(abs, 'utf8').replace(/\\/g, '/'));
        }
      } catch {
        /* ignore unreadable */
      }
    }
    const leftBoundary =
      '(?:^|[\\s"\'`(<\\[=,:])(?:(?:\\.\\/|\\/|(?:\.\.\\/)+)|https?:\\/\\/(?:raw\\.githubusercontent\\.com|github\\.com)\\/[^/\\s"\')]+\\/[^/\\s"\')]+\\/(?:(?:blob|raw)\\/[^/\\s"\')]+\\/)?)?';
    for (const assetRel of assetFiles) {
      const encodedRel = assetRel.split('/').map(encodeURIComponent).join('/');
      const variants = [...new Set([assetRel, encodedRel])].map((v) => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
      const refRe = new RegExp(`${leftBoundary}(?:${variants.join('|')})(?=$|[#?\\s"')>\\],;:\`]|\\/>)`);
      if (!corpus.some((text) => refRe.test(text))) {
        findings.push({
          code: 'UNREFERENCED_ASSET',
          file: assetRel,
          message: `Tracked asset '${assetRel}' is not referenced in any tracked package file.`,
        });
      }
    }
  }

  // (e) Release files (LICENSE, README.md, SECURITY.md), reporting contact, and online GitHub PVR / About parity
  for (const reqFile of ['LICENSE', 'README.md', 'SECURITY.md']) {
    const abs = join(root, reqFile);
    let nonEmpty = false;
    try {
      nonEmpty = trackedSet.has(reqFile) && existsSync(abs) && statSync(abs).isFile() && statSync(abs).size > 0;
    } catch {
      nonEmpty = false;
    }
    if (!nonEmpty) {
      findings.push({
        code: 'MISSING_RELEASE_FILE',
        file: reqFile,
        message: `Required release file '${reqFile}' is missing, untracked, or empty.`,
      });
    }
  }

  let hasBackupEmail = false;
  let backupEmails = [];
  let hasGithubPvrLink = false;
  const secPath = join(root, 'SECURITY.md');
  if (existsSync(secPath)) {
    try {
      const secText = readFileSync(secPath, 'utf8');
      backupEmails = [...secText.matchAll(/\b[A-Za-z0-9._%+-]+@([A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/g)]
        .filter((m) => !/^(?:example\.(?:com|org|net)|yourdomain\.com|domain\.com|test\.com)$/i.test(m[1]))
        .map((m) => m[0]);
      hasBackupEmail = backupEmails.length > 0;
      hasGithubPvrLink = /https?:\/\/github\.com\/[^/\s)]+\/[^/\s)]+\/security\/advisories\/new\b/i.test(secText);
      const hasExternalReportingUrl = /https?:\/\/(?!example\.)[^\s)>"]+(?:security|vulnerab|advisories|bugbounty|hackerone|huntr)/i.test(
        secText
      );
      if (!hasBackupEmail && !hasGithubPvrLink && !hasExternalReportingUrl) {
        findings.push({
          code: 'MISSING_SECURITY_CONTACT',
          file: 'SECURITY.md',
          message: 'SECURITY.md lacks a valid contact email or private vulnerability reporting URL.',
        });
      }
    } catch {
      /* handled by MISSING_RELEASE_FILE if unreadable */
    }
  }

  let onlineInfo = null;
  const ghSlug = online && originUrl ? parseGithubSlug(originUrl) : null;
  if (online && ghSlug) {
    onlineInfo = { repo: ghSlug, pvr_enabled: null, remote_description: null, remote_homepage: null };
    try {
      const pvrRaw = ghExec(['api', `repos/${ghSlug}/private-vulnerability-reporting`]);
      const pvrDoc = JSON.parse(String(pvrRaw || '{}'));
      if (typeof pvrDoc?.enabled === 'boolean') {
        onlineInfo.pvr_enabled = pvrDoc.enabled;
        if (pvrDoc.enabled === false && hasGithubPvrLink) {
          if (!hasBackupEmail) {
            findings.push({
              code: 'PVR_DISABLED_NO_EMAIL',
              file: 'SECURITY.md',
              repo: ghSlug,
              message: `SECURITY.md links to /security/advisories/new without a backup email while private-vulnerability-reporting is disabled on ${ghSlug}.`,
            });
          } else {
            advisories.push(
              `github: ${ghSlug} has private-vulnerability-reporting disabled while SECURITY.md links to /security/advisories/new (backup email ${backupEmails[0]} is present).`
            );
          }
        }
      }
    } catch (err) {
      advisories.push(`github: unable to query private-vulnerability-reporting for ${ghSlug} (${String(err?.message || err).split(/\r?\n/)[0]}).`);
    }

    try {
      const repoRaw = ghExec(['api', `repos/${ghSlug}`]);
      const repoDoc = JSON.parse(String(repoRaw || '{}'));
      const remoteDesc = String(repoDoc?.description ?? '').trim();
      const remoteHome = normUrl(repoDoc?.homepage ?? '');
      onlineInfo.remote_description = remoteDesc || null;
      onlineInfo.remote_homepage = remoteHome || null;

      if (descriptions.size > 0 && (!remoteDesc || !descriptions.has(remoteDesc))) {
        findings.push({
          code: 'REMOTE_METADATA_MISMATCH',
          field: 'description',
          repo: ghSlug,
          expected: primaryDescription,
          actual: remoteDesc || null,
          message: `GitHub description on ${ghSlug} (${JSON.stringify(remoteDesc || null)}) contradicts manifest description (${JSON.stringify(primaryDescription)}).`,
        });
      }
      if (homepages.size > 0) {
        const defaultRepoUrl = `https://github.com/${ghSlug}`.toLowerCase();
        const homeMatches =
          (remoteHome && [...homepages].some((h) => h.toLowerCase() === remoteHome.toLowerCase())) ||
          (!remoteHome && [...homepages].every((h) => h.toLowerCase() === defaultRepoUrl));
        if (!homeMatches) {
          findings.push({
            code: 'REMOTE_METADATA_MISMATCH',
            field: 'homepage',
            repo: ghSlug,
            expected: primaryHomepage,
            actual: remoteHome || null,
            message: `GitHub homepage on ${ghSlug} (${JSON.stringify(remoteHome || null)}) contradicts manifest homepage (${JSON.stringify(primaryHomepage)}).`,
          });
        }
      }
    } catch (err) {
      advisories.push(`github: unable to query repository metadata for ${ghSlug} (${String(err?.message || err).split(/\r?\n/)[0]}).`);
    }
  }

  // (f) v1 -> v2 coexistence advisories & strict cache parity when auditing Foundry itself
  const isFoundrySelf =
    canonicalPath(root).toLowerCase() === canonicalPath(pkgRoot).toLowerCase() ||
    (parsedManifests['plugin.json']?.name === 'foundry' &&
      Boolean(parsedManifests['.claude-plugin/plugin.json']) &&
      Boolean(parsedManifests['.codex-plugin/plugin.json']));
  const codexProjectTarget = existsSync(join(root, '.codex-plugin', 'plugin.json')) ? root : null;
  const hostInfo = inspectInstalledHosts(home, isFoundrySelf ? root : pkgRoot, codexProjectTarget);
  for (const adv of hostInfo.advisories) {
    if (!advisories.includes(adv)) advisories.push(adv);
  }

  let foundrySelfInfo = null;
  if (isFoundrySelf) {
    const pkg = checkFoundryPackage(root);
    foundrySelfInfo = {
      package_valid: pkg.valid,
      cache_parity: hostInfo.cache_parity,
    };
    if (!pkg.valid) {
      findings.push({
        code: 'INVALID_FOUNDRY_PACKAGE',
        missing: pkg.missing,
        versions: pkg.versions,
        message: 'Foundry 3-host package layout or version parity is invalid.',
      });
    }
    if (!hostInfo.cache_parity.exact_parity) {
      findings.push({
        code: 'CACHE_PARITY_DRIFT',
        drifted_hosts: hostInfo.cache_parity.drifted_hosts,
        message: `Installed Foundry host cache(s) drifted from repository tree: ${hostInfo.cache_parity.drifted_hosts.join(', ')}.`,
      });
    }
  }

  return {
    ok: findings.length === 0,
    online: Boolean(online),
    version: resolvedVersion,
    versions,
    tracked_files: stagedEntries.length,
    assets_checked: assetFiles.length,
    markdown_scanned: refsReport.scanned,
    ...(onlineInfo ? { github: onlineInfo } : {}),
    ...(foundrySelfInfo ? { foundry: foundrySelfInfo } : {}),
    findings,
    advisories,
  };
}

export function runDoctor(
  projectDir,
  {
    hooks = false,
    refs = false,
    unusedDeps = false,
    sessions = false,
    release = false,
    online = false,
    strictParity = false,
    pkgRoot = FOUNDRY_ROOT,
    home = homedir(),
    ghExec = defaultGhExec,
  } = {}
) {
  const root = resolve(projectDir);
  const runAll = !hooks && !refs && !unusedDeps && !sessions && !release;
  const out = { ok: true };

  if (hooks || runAll) {
    const pkg = checkFoundryPackage(pkgRoot);
    const hostInfo = inspectInstalledHosts(home, pkgRoot, root);
    out.package = pkg;
    out.hosts = hostInfo.hosts;
    out.cache_parity = hostInfo.cache_parity;
    out.advisories = hostInfo.advisories;
    if (!pkg.valid) out.ok = false;
    if (strictParity && !hostInfo.cache_parity.exact_parity) out.ok = false;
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
  if (release) {
    out.release = checkReleaseReadiness(root, { online, pkgRoot, home, ghExec });
    if (!out.release.ok) out.ok = false;
  }
  if (runAll) {
    out.roadmap = checkRoadmapHealth(root);
    if (!out.roadmap.ok) out.ok = false;
  }
  return out;
}
