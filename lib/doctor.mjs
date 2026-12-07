// Foundry 2.0 Doctor & Diagnostics:
//  - doctor --hooks: 3-host package + installation/trust diagnostics
//  - refs-check: broken Markdown links, anchors, frontmatter related_files, case-exact paths
//  - unused-deps: delegates to dep-gates.mjs auditUnusedDeps
//  - session-evidence / session-repeats: prefers transcript_full.jsonl and detects
//    `Showing lines 1-<end> of <total>` when end < total (Fix #12)
//  - impact: lightweight syntactic reverse-import & nearest-test finder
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
    if (NON_PACKAGED_ENTRIES.has(e.name) || /^ROADMAP\.jsonl\.backup-/.test(e.name)) continue;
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
    const sha = createHash('sha256').update(readFileSync(join(absDir, rel))).digest('hex');
    fileMap.set(rel, sha);
    treeHash.update(`${rel}\0${sha}\n`);
  }
  return {
    exists: true,
    hasGit,
    file_count: relFiles.length,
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
        const item = Array.isArray(val) ? val[0] : val;
        const ver = item?.version ?? null;
        hosts.claude.plugins.push({ id: key, version: ver });
        if (key.startsWith('foundry@') && ver === '2.0.0') {
          hosts.claude.foundry_v2_active = true;
          if (typeof item?.installPath === 'string' && existsSync(item.installPath)) {
            claudeCacheDir = item.installPath;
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
    const cfgPath = join(codexDir, 'config.toml');
    if (existsSync(cfgPath)) {
      try {
        const toml = readFileSync(cfgPath, 'utf8');
        codexTrustMap = parseCodexProjectTrust(toml);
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
            hosts.codex.plugins.push({ marketplace: mp.name, name: pl.name });
            if (pl.name === 'foundry') {
              hosts.codex.foundry_v2_active = true;
              const verCandidate = join(subDir, pl.name, '2.0.0');
              if (existsSync(verCandidate)) {
                codexCacheDir = verCandidate;
              } else if (existsSync(join(subDir, pl.name, 'plugin.json')) || existsSync(join(subDir, pl.name, '.codex-plugin', 'plugin.json'))) {
                codexCacheDir = join(subDir, pl.name);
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

  for (const [hostName, info] of Object.entries(hosts)) {
    if (info.detected && !info.foundry_v2_active) {
      advisories.push(`${hostName}: foundry@2.0.0 is compiled and ready but not yet activated in global ${hostName} plugins.`);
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

export function checkMarkdownRefs(projectDir) {
  const root = resolve(projectDir);
  const files = listVisibleRepoFiles(root, (rel) => /\.md$/i.test(rel), walkMdFiles);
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

export function runDoctor(
  projectDir,
  {
    hooks = false,
    refs = false,
    unusedDeps = false,
    sessions = false,
    strictParity = false,
    pkgRoot = FOUNDRY_ROOT,
    home = homedir(),
  } = {}
) {
  const root = resolve(projectDir);
  const runAll = !hooks && !refs && !unusedDeps && !sessions;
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
  if (runAll) {
    out.roadmap = checkRoadmapHealth(root);
    if (!out.roadmap.ok) out.ok = false;
  }
  return out;
}
