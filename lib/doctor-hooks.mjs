// Multi-Host Hook & Package Doctor (`foundry doctor --hooks`) + SHA-256 Cache Parity
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { canonicalPath, FOUNDRY_ROOT, gitExec, isProcessAlive, resolveLedgerRoot } from './host-adapter.mjs';

const WINDOWS = process.platform === 'win32';

const NON_PACKAGED_ENTRIES = new Set([
  '.git',
  'node_modules',
  '.private',
  '.foundry',
  '.idea',
  '.impeccable',
  'ROADMAP.jsonl',
  'ROADMAP.md',
  '.DS_Store',
  'Thumbs.db',
  'Desktop.ini',
  '.orphaned_at',
  '.in_use',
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

const HOOK_WIRING_FILES = ['hooks.json', 'hooks/hooks.json', 'hooks/codex-hooks.json'];
const HOOK_SCRIPT_RE = /(?:\$\{[A-Za-z_]+\}|\.)\/([^\s"'`]+\.(?:mjs|cjs|js))/g;
const REQUIRED_POST_TOOL_MATCHES = {
  'hooks.json': ['run_command', 'write_file', 'edit_file', 'write_to_file', 'replace_file_content', 'multi_replace_file_content'],
  'hooks/hooks.json': ['Bash', 'PowerShell', 'Read', 'Grep', 'TaskOutput', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'apply_patch'],
  'hooks/codex-hooks.json': ['Bash', 'PowerShell', 'Write', 'Edit', 'apply_patch'],
};

// Every hook a host would run must point at a script the package ships, and every matcher must
// compile; a broken one fails silently inside the host.
function checkHookWiring(pkgRoot) {
  const problems = [];
  let scriptsChecked = 0;
  let matchersChecked = 0;
  const readJson = (rel) => {
    const p = join(pkgRoot, rel);
    if (!existsSync(p)) return undefined;
    try {
      return JSON.parse(readFileSync(p, 'utf8'));
    } catch (err) {
      problems.push({ code: 'INVALID_JSON', file: rel, detail: String(err?.message || err).slice(0, 160) });
      return null;
    }
  };
  const checkCommand = (rel, event, hook) => {
    const text = [hook?.command, ...(Array.isArray(hook?.args) ? hook.args : [])].filter((s) => typeof s === 'string').join(' ');
    let found = 0;
    for (const m of text.matchAll(HOOK_SCRIPT_RE)) {
      found++;
      scriptsChecked++;
      if (!existsSync(join(pkgRoot, m[1]))) problems.push({ code: 'HOOK_SCRIPT_MISSING', file: rel, event, script: m[1] });
    }
    if (found === 0 && hook?.type === 'command') problems.push({ code: 'HOOK_SCRIPT_UNRESOLVED', file: rel, event, command: text.slice(0, 160) });
  };
  for (const rel of HOOK_WIRING_FILES) {
    const doc = readJson(rel);
    if (!doc) continue;
    const events = rel === 'hooks.json' ? doc.foundry : doc.hooks;
    if (!events || typeof events !== 'object') {
      problems.push({ code: 'NO_HOOK_EVENTS', file: rel });
      continue;
    }
    for (const [event, groups] of Object.entries(events)) {
      const postMatchers = [];
      let postWildcard = false;
      for (const group of Array.isArray(groups) ? groups : []) {
        if (typeof group?.matcher === 'string') {
          matchersChecked++;
          try {
            const re = new RegExp(group.matcher);
            if (event === 'PostToolUse') postMatchers.push(re);
          } catch (err) {
            problems.push({ code: 'BAD_MATCHER', file: rel, event, matcher: group.matcher, detail: String(err?.message || err).slice(0, 160) });
          }
        } else if (event === 'PostToolUse') {
          postWildcard = true;
        }
        for (const hook of Array.isArray(group?.hooks) ? group.hooks : [group]) checkCommand(rel, event, hook);
      }
      if (event === 'PostToolUse' && !postWildcard && Array.isArray(REQUIRED_POST_TOOL_MATCHES[rel])) {
        const missingTools = REQUIRED_POST_TOOL_MATCHES[rel].filter((tool) => !postMatchers.some((re) => re.test(tool)));
        if (missingTools.length > 0) {
          problems.push({ code: 'POST_TOOL_TOOL_UNMATCHED', file: rel, event, missing: missingTools });
        }
      }
    }
  }
  const mpRel = '.agents/plugins/marketplace.json';
  const mp = readJson(mpRel);
  if (mp) {
    const entry = Array.isArray(mp.plugins) ? mp.plugins.find((p) => p?.name === 'foundry') : null;
    if (!entry) problems.push({ code: 'NO_FOUNDRY_PLUGIN', file: mpRel });
    else if (typeof entry.source?.path === 'string' && !existsSync(join(pkgRoot, entry.source.path))) {
      problems.push({ code: 'SOURCE_PATH_MISSING', file: mpRel, path: entry.source.path });
    }
  }
  return { ok: problems.length === 0, scripts_checked: scriptsChecked, matchers_checked: matchersChecked, problems };
}

export const SKILL_MAX_BYTES = 2048;
export const SKILL_HEADROOM_WARN_BYTES = 256;

// Top-level `key: value` lines of a YAML frontmatter block. A plain (unquoted,
// non-block) scalar that holds ": " is a mapping inside a scalar, which strict
// YAML parsers reject; indented lines belong to block or folded scalars.
function frontmatterFields(text) {
  const lines = text.split(/\r?\n/);
  if (lines[0] !== '---') return null;
  const end = lines.indexOf('---', 1);
  if (end === -1) return null;
  const fields = {};
  const plainColon = [];
  let inMetadata = false;
  let metadataVersion = null;
  for (const line of lines.slice(1, end)) {
    const m = /^([A-Za-z_][\w-]*):(?:\s+(.*))?$/.exec(line);
    if (m) {
      inMetadata = m[1] === 'metadata' && !(m[2] ?? '').trim();
      const raw = (m[2] ?? '').trim();
      const quoted = /^(["']).*\1$/.exec(raw);
      if (!quoted && !/^[|>]/.test(raw) && /: |:$/.test(raw)) plainColon.push(m[1]);
      fields[m[1]] = quoted ? raw.slice(1, -1) : raw;
      continue;
    }
    if (inMetadata) {
      const vm = /^\s+version:\s*(.+?)\s*$/.exec(line);
      if (vm) {
        const raw = vm[1].trim();
        const quoted = /^(["']).*\1$/.exec(raw);
        metadataVersion = quoted ? raw.slice(1, -1) : raw;
      }
    }
  }
  return { fields, plainColon, metadataVersion };
}

export function checkSkillPackage(pkgRoot = FOUNDRY_ROOT, skillName = 'foundry') {
  const problems = [];
  const file = `skills/${skillName}/SKILL.md`;
  const skillDir = join(pkgRoot, 'skills', skillName);
  const skillPath = join(pkgRoot, file);
  let bytes = null;
  if (!existsSync(skillPath)) {
    if (skillName !== 'foundry' || existsSync(skillDir)) {
      problems.push({ code: 'SKILL_MISSING', file, detail: 'missing SKILL.md' });
    }
  } else {
    const buf = readFileSync(skillPath);
    bytes = buf.byteLength;
    if (bytes >= SKILL_MAX_BYTES) problems.push({ code: 'SKILL_TOO_LARGE', file, detail: `${bytes} bytes, limit < ${SKILL_MAX_BYTES}` });
    const fm = frontmatterFields(buf.toString('utf8'));
    if (!fm) {
      problems.push({ code: 'SKILL_FRONTMATTER_MISSING', file, detail: 'expected a --- delimited block at the top' });
    } else {
      for (const key of ['name', 'description']) {
        if (!fm.fields[key]) problems.push({ code: 'SKILL_FIELD_MISSING', file, detail: key });
      }
      for (const key of fm.plainColon) {
        problems.push({ code: 'SKILL_UNQUOTED_COLON', file, detail: `${key}: plain scalar holds ": "; quote it` });
      }
      if (fm.fields.name && fm.fields.name !== skillName) {
        problems.push({ code: 'SKILL_NAME_MISMATCH', file, detail: `name ${fm.fields.name} != folder ${skillName}` });
      }
      if (fm.metadataVersion) {
        const pj = join(pkgRoot, 'plugin.json');
        if (existsSync(pj)) {
          try {
            const pkgVer = JSON.parse(readFileSync(pj, 'utf8'))?.version;
            if (typeof pkgVer === 'string' && pkgVer && fm.metadataVersion !== pkgVer) {
              problems.push({
                code: 'SKILL_VERSION_MISMATCH',
                file,
                detail: `metadata.version ${fm.metadataVersion} != package ${pkgVer}`,
              });
            }
          } catch {
            /* manifest JSON errors are reported separately */
          }
        }
      }
    }
  }
  // agents/openai.yaml is optional; when shipped it needs its interface block.
  const agentFile = `skills/${skillName}/agents/openai.yaml`;
  const agentPath = join(pkgRoot, agentFile);
  if (existsSync(agentPath)) {
    const yaml = readFileSync(agentPath, 'utf8');
    if (!/^interface:\s*$/m.test(yaml)) problems.push({ code: 'AGENT_INTERFACE_MISSING', file: agentFile, detail: 'interface' });
    else {
      for (const key of ['display_name', 'short_description']) {
        if (!new RegExp(`^\\s+${key}:\\s*\\S`, 'm').test(yaml)) problems.push({ code: 'AGENT_FIELD_MISSING', file: agentFile, detail: key });
      }
    }
  }
  const headroomBytes = bytes === null ? null : SKILL_MAX_BYTES - bytes;
  return {
    ok: problems.length === 0,
    bytes,
    max_bytes: SKILL_MAX_BYTES,
    headroom_bytes: headroomBytes,
    problems,
  };
}

export function checkSkillPackages(pkgRoot = FOUNDRY_ROOT) {
  const skillsDir = join(pkgRoot, 'skills');
  const discovered = new Set(['foundry']);
  if (existsSync(skillsDir)) {
    try {
      for (const entry of readdirSync(skillsDir, { withFileTypes: true })) {
        if (entry.isDirectory() && !entry.name.startsWith('.')) {
          discovered.add(entry.name);
        }
      }
    } catch {
      /* ignore unreadable skills directory */
    }
  }
  const names = [...discovered].sort();
  const packages = {};
  const problems = [];
  for (const name of names) {
    const res = checkSkillPackage(pkgRoot, name);
    packages[name] = res;
    problems.push(...res.problems);
  }
  const headroomValues = Object.values(packages)
    .map((pkg) => pkg.headroom_bytes)
    .filter((n) => typeof n === 'number');
  const minHeadroomBytes = headroomValues.length ? Math.min(...headroomValues) : null;
  const advisories = [];
  for (const name of names) {
    const pkg = packages[name];
    if (pkg.headroom_bytes !== null && pkg.headroom_bytes > 0 && pkg.headroom_bytes < SKILL_HEADROOM_WARN_BYTES) {
      advisories.push(
        `skills/${name}/SKILL.md has low byte headroom (${pkg.bytes}/${SKILL_MAX_BYTES} bytes, ${pkg.headroom_bytes} remaining; keep >= ${SKILL_HEADROOM_WARN_BYTES} bytes spare).`
      );
    }
  }
  return {
    ok: problems.length === 0,
    count: names.length,
    names,
    max_bytes: SKILL_MAX_BYTES,
    min_headroom_bytes: minHeadroomBytes,
    advisories,
    packages,
    problems,
  };
}

export function checkFoundryPackage(pkgRoot = FOUNDRY_ROOT, precomputedPkgTree = null) {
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
    'cli/foundry.mjs',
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
  const versionAligned = uniqueVersions.length === 1 && FOUNDRY_V2_SEMVER_RE.test(String(uniqueVersions[0] || ''));
  const pkgTree = precomputedPkgTree ?? computePackagedTreeDigest(pkgRoot);
  const hookWiring = checkHookWiring(pkgRoot);
  const skills = checkSkillPackages(pkgRoot);
  const primarySkill = skills.packages.foundry ?? checkSkillPackage(pkgRoot, 'foundry');
  const skill = {
    ok: skills.ok,
    bytes: primarySkill.bytes,
    max_bytes: SKILL_MAX_BYTES,
    headroom_bytes: primarySkill.headroom_bytes,
    problems: skills.problems,
  };
  return {
    valid: missing.length === 0 && versionAligned && hookWiring.ok && skills.ok,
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
    hook_wiring: hookWiring,
    skill,
    skills,
  };
}

export function hostSyncCommand(hostName, pkgRoot = FOUNDRY_ROOT) {
  const pkgPosix = resolve(pkgRoot).replace(/\\/g, '/').replace(/(["$`\\])/g, '\\$1');
  if (hostName === 'claude') return 'claude plugin marketplace update foundry && claude plugin install foundry@foundry';
  if (hostName === 'codex') return 'codex plugin marketplace upgrade && codex plugin add foundry@foundry';
  if (hostName === 'antigravity') return `agy plugin install "${pkgPosix}"`;
  return null;
}

function attachCacheParity(hostObj, hostName, cacheDir, pkgTree, advisories, targetVer = null, pkgRoot = FOUNDRY_ROOT) {
  if (!cacheDir || !existsSync(cacheDir)) return;
  let cacheTree;
  try {
    cacheTree = computePackagedTreeDigest(cacheDir);
  } catch (err) {
    if (err?.code === 'EPERM' || err?.code === 'EACCES') {
      hostObj.cache_path = cacheDir;
      hostObj.unreadable = true;
      advisories.push(`${hostName}: cannot read installed cache at ${cacheDir} (${err.code}).`);
      return;
    }
    throw err;
  }
  const diff = comparePackagedTrees(pkgTree, cacheTree);
  hostObj.cache_path = cacheDir;
  hostObj.hasGit = cacheTree.hasGit;
  hostObj.packaged_files = cacheTree.file_count;
  hostObj.tree_sha256 = cacheTree.tree_sha256;
  hostObj.parity = diff.parity;
  hostObj.drifted_files = [...diff.modified, ...diff.missing, ...diff.extra];
  if (!diff.parity) {
    const syncCmd = hostSyncCommand(hostName, pkgRoot);
    if (syncCmd) hostObj.sync_command = syncCmd;
    const verNote =
      targetVer && hostObj.foundry_version && hostObj.foundry_version !== targetVer
        ? ` (installed v${hostObj.foundry_version} vs package v${targetVer})`
        : '';
    advisories.push(
      `${hostName}: installed cache tree_sha256 (${String(cacheTree.tree_sha256).slice(0, 12)}) differs from package (${String(pkgTree.tree_sha256).slice(0, 12)})${verNote}; modified=${diff.modified.length}, missing=${diff.missing.length}, extra=${diff.extra.length}.${syncCmd ? ` Sync: ${syncCmd}` : ''}`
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

const FOUNDRY_V2_SEMVER_RE = /^2\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

// SemVer precedence: numeric core, a release outranks its prereleases, prerelease ids compare
// numerically when both are numbers. A plain string sort put 2.2.0 above 2.10.0.
function compareSemver(a, b) {
  const parse = (v) => {
    const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(String(v || ''));
    return m ? { core: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] ? m[4].split('.') : [] } : null;
  };
  const pa = parse(a);
  const pb = parse(b);
  if (!pa || !pb) return pa ? 1 : pb ? -1 : 0;
  for (let i = 0; i < 3; i++) if (pa.core[i] !== pb.core[i]) return pa.core[i] - pb.core[i];
  if (pa.pre.length === 0 || pb.pre.length === 0) return pb.pre.length - pa.pre.length;
  for (let i = 0; i < Math.max(pa.pre.length, pb.pre.length); i++) {
    const x = pa.pre[i];
    const y = pb.pre[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (x === y) continue;
    const nx = /^\d+$/.test(x);
    const ny = /^\d+$/.test(y);
    if (nx && ny) return Number(x) - Number(y);
    if (nx !== ny) return nx ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

function newestV2Dir(baseDir) {
  const names = readdirSync(baseDir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && FOUNDRY_V2_SEMVER_RE.test(d.name))
    .map((d) => d.name)
    .sort(compareSemver);
  return names.at(-1) ?? null;
}

const HOST_MANIFESTS = {
  claude: ['.claude-plugin/plugin.json', 'plugin.json'],
  codex: ['.codex-plugin/plugin.json', 'plugin.json'],
  antigravity: ['plugin.json'],
};

// The version an installed cache really carries: its own manifest first, then what the host
// recorded, then a SemVer folder name.
function installedFoundryVersion(hostName, cacheDir, recorded = null) {
  for (const rel of HOST_MANIFESTS[hostName] || []) {
    try {
      const ver = JSON.parse(readFileSync(join(cacheDir, rel), 'utf8'))?.version;
      if (typeof ver === 'string' && ver) return ver;
    } catch {
      /* next manifest */
    }
  }
  if (recorded) return recorded;
  const leaf = String(cacheDir || '').replace(/[\\/]+$/, '').split(/[\\/]/).at(-1);
  return FOUNDRY_V2_SEMVER_RE.test(leaf) ? leaf : null;
}

function readTargetVersion(pkgRoot) {
  try {
    const doc = JSON.parse(readFileSync(join(pkgRoot, 'plugin.json'), 'utf8'));
    if (typeof doc?.version === 'string' && FOUNDRY_V2_SEMVER_RE.test(doc.version)) return doc.version;
  } catch {
    /* fallback */
  }
  return '2.0.0';
}

const TEMP_WORKTREE_DIR_RE = /^foundry-(?:basewt|verifywt|mutatewt|stokeswt|stokes-sbx|stokes-wal)-/;
const GIT_TEMP_WORKTREE_PATH_RE = /(?:^|[\\/])foundry-(?:basewt|verifywt|mutatewt|stokeswt)-[^\\/]+/i;
const UNOWNED_GIT_WT_GRACE_MS = 60_000;
const UNOWNED_TEMP_DIR_GRACE_MS = 60 * 60 * 1000;

function readTempWorktreeOwner(dir) {
  try {
    const parsed = JSON.parse(readFileSync(join(dir, '.foundry-owner.json'), 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return {
      pid: typeof parsed.pid === 'number' ? parsed.pid : null,
      repo: typeof parsed.repo === 'string' && parsed.repo.trim() ? parsed.repo.trim() : null,
      gitWorktree: parsed.git_worktree !== false,
    };
  } catch {
    return null;
  }
}

function findTempWorktreeRoot(wtPath) {
  const abs = resolve(String(wtPath || ''));
  const parts = abs.split(/[\\/]+/);
  for (let i = parts.length - 1; i >= 0; i--) {
    if (TEMP_WORKTREE_DIR_RE.test(parts[i])) {
      const rebuilt = parts.slice(0, i + 1).join('/');
      return /^[A-Za-z]:$/.test(rebuilt) ? `${rebuilt}/` : rebuilt;
    }
  }
  return null;
}

function parsePorcelainWorktrees(projectDir) {
  const raw = gitExec(['worktree', 'list', '--porcelain'], projectDir);
  if (raw === null) return [];
  const stanzas = [];
  let current = null;
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      if (current) stanzas.push(current);
      current = null;
      continue;
    }
    if (line.startsWith('worktree ')) {
      if (current) stanzas.push(current);
      current = { path: line.slice('worktree '.length).trim(), detached: false, prunable: false, prunable_reason: null };
      continue;
    }
    if (!current) continue;
    if (line === 'detached') current.detached = true;
    else if (line === 'prunable' || line.startsWith('prunable ')) {
      current.prunable = true;
      const reason = line.slice('prunable'.length).trim();
      if (reason) current.prunable_reason = reason;
    }
  }
  if (current) stanzas.push(current);
  return stanzas;
}

function formatAdvisoryPreview(items, max = 3) {
  if (items.length <= max) return items.join(', ');
  return `${items.slice(0, max).join(', ')} (+${items.length - max} more)`;
}

export function inspectTempWorktrees(
  projectDir = null,
  {
    tempRoot = tmpdir(),
    maxAgeMs = 24 * 60 * 60 * 1000,
    unownedWorktreeGraceMs = UNOWNED_GIT_WT_GRACE_MS,
    unownedDirGraceMs = UNOWNED_TEMP_DIR_GRACE_MS,
    now = Date.now(),
    includeGlobalTemp = Boolean(projectDir),
  } = {}
) {
  const advisories = [];
  const prunableWorktrees = [];
  const staleGitWorktrees = [];
  const staleTempDirs = [];
  const seenGitTempRoots = new Set();

  let absProject = null;
  let ledgerRoot = null;
  let inTempWorktree = false;
  const targetKeys = new Set();

  if (projectDir) {
    absProject = resolve(projectDir);
    try {
      ledgerRoot = resolve(resolveLedgerRoot(absProject));
    } catch {
      ledgerRoot = absProject;
    }
    targetKeys.add(normalizeCodexProjectPath(absProject));
    targetKeys.add(normalizeCodexProjectPath(ledgerRoot));

    inTempWorktree = GIT_TEMP_WORKTREE_PATH_RE.test(absProject);
    if (inTempWorktree) {
      advisories.push(
        `worktree: '${absProject}' is a temporary Foundry proof worktree; run commands from '${ledgerRoot}' instead.`
      );
    }

    const worktrees = parsePorcelainWorktrees(absProject);
    const ledgerKey = normalizeCodexProjectPath(ledgerRoot);
    for (let i = 0; i < worktrees.length; i++) {
      const wt = worktrees[i];
      const wtKey = normalizeCodexProjectPath(wt.path);
      if (i === 0 || (wtKey === ledgerKey && !GIT_TEMP_WORKTREE_PATH_RE.test(wt.path))) continue;
      if (wt.prunable) {
        prunableWorktrees.push({ path: wt.path, reason: wt.prunable_reason || 'missing directory' });
        continue;
      }
      if (!GIT_TEMP_WORKTREE_PATH_RE.test(wt.path)) continue;
      const ownerRoot = findTempWorktreeRoot(wt.path) || wt.path;
      const owner = readTempWorktreeOwner(ownerRoot);
      if (owner && Number.isSafeInteger(owner.pid) && owner.pid > 0 && isProcessAlive(owner.pid)) continue;
      const deadOwner = Boolean(owner && Number.isSafeInteger(owner.pid) && owner.pid > 0);
      let mtimeMs = 0;
      try {
        mtimeMs = statSync(ownerRoot).mtimeMs;
      } catch {
        mtimeMs = 0;
      }
      if (!deadOwner && mtimeMs > 0 && now - mtimeMs < unownedWorktreeGraceMs) continue;
      staleGitWorktrees.push({
        path: wt.path,
        root: ownerRoot,
        reason: deadOwner ? 'dead_owner' : 'unowned_orphan',
        pid: owner?.pid ?? null,
      });
      seenGitTempRoots.add(normalizeCodexProjectPath(ownerRoot));
    }
  }

  if (includeGlobalTemp && tempRoot && existsSync(tempRoot)) {
    const effectiveUnownedMs = Math.min(maxAgeMs, unownedDirGraceMs);
    const cutoff = now - effectiveUnownedMs;
    let entries = [];
    try {
      entries = readdirSync(tempRoot, { withFileTypes: true });
    } catch {
      entries = [];
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || !TEMP_WORKTREE_DIR_RE.test(entry.name)) continue;
      const full = join(tempRoot, entry.name);
      const owner = readTempWorktreeOwner(full);
      if (owner && Number.isSafeInteger(owner.pid) && owner.pid > 0 && isProcessAlive(owner.pid)) continue;
      const deadOwner = Boolean(owner && Number.isSafeInteger(owner.pid) && owner.pid > 0);
      let mtimeMs = now;
      try {
        mtimeMs = statSync(full).mtimeMs;
      } catch {
        continue;
      }
      if (!deadOwner && mtimeMs >= cutoff) continue;
      const repoMatched = Boolean(owner?.repo && targetKeys.has(normalizeCodexProjectPath(owner.repo)));
      staleTempDirs.push({
        name: entry.name,
        path: full,
        reason: deadOwner ? 'dead_owner' : 'expired',
        pid: owner?.pid ?? null,
        repo: owner?.repo ?? null,
        repo_matched: repoMatched,
      });
    }
    staleTempDirs.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  }

  if (prunableWorktrees.length > 0) {
    const preview = formatAdvisoryPreview(prunableWorktrees.map((w) => w.path));
    advisories.push(
      `worktree: ${prunableWorktrees.length} prunable Git worktree(s) registered in '${absProject}' (${preview}); run: git worktree prune`
    );
  }
  if (staleGitWorktrees.length > 0) {
    const preview = formatAdvisoryPreview(staleGitWorktrees.map((w) => w.path));
    advisories.push(
      `worktree: ${staleGitWorktrees.length} orphaned Foundry temp worktree(s) registered in '${absProject}' (${preview}); unlink dependency junctions, remove the temp folder(s), and run: git worktree prune`
    );
  }
  const unlistedStaleDirs = staleTempDirs.filter((d) => !seenGitTempRoots.has(normalizeCodexProjectPath(d.path)));
  if (unlistedStaleDirs.length > 0) {
    const preview = formatAdvisoryPreview(unlistedStaleDirs.map((d) => basename(d.path)));
    advisories.push(
      `worktree: ${unlistedStaleDirs.length} stale Foundry temp directory/directories in '${resolve(tempRoot)}' (${preview}); unlink any junctions before removing or run a Foundry proof command to sweep expired folders.`
    );
  }

  return {
    in_temp_worktree: inTempWorktree,
    ...(inTempWorktree && ledgerRoot ? { primary_root: ledgerRoot } : {}),
    temp_root: tempRoot ? resolve(tempRoot) : null,
    prunable_worktrees: prunableWorktrees,
    stale_git_worktrees: staleGitWorktrees,
    stale_temp_dirs: staleTempDirs,
    advisories,
  };
}

export function inspectInstalledHosts(
  home = homedir(),
  pkgRoot = FOUNDRY_ROOT,
  projectDir = null,
  precomputedPkgTree = null,
  options = {}
) {
  const targetVer = readTargetVersion(pkgRoot);
  const pkgTree = precomputedPkgTree ?? computePackagedTreeDigest(pkgRoot);
  const hosts = {
    claude: { detected: false, installed_plugins_count: 0, foundry_v2_active: false },
    codex: { detected: false, installed_plugins_count: 0, trusted_projects: 0, foundry_v2_active: false },
    antigravity: { detected: false, installed_plugins_count: 0, foundry_v2_active: false },
  };
  // Other plugins are counted, never listed: only those from Foundry's own marketplace are named.
  const siblingsByHost = { claude: [], codex: [] };
  let claudeRecordedVersion = null;
  const advisories = [];

  // Claude Code
  const claudeFile = join(home, '.claude', 'plugins', 'installed_plugins.json');
  const claudePluginBase = join(home, '.claude', 'plugins', 'cache', 'foundry', 'foundry');
  const defaultClaudeCache = join(claudePluginBase, targetVer);
  let claudeCacheDir = existsSync(defaultClaudeCache) ? defaultClaudeCache : null;
  if (!claudeCacheDir && existsSync(claudePluginBase)) {
    try {
      const newest = newestV2Dir(claudePluginBase);
      if (newest) claudeCacheDir = join(claudePluginBase, newest);
    } catch {
      /* ignore */
    }
  }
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
        const v2Item = key.startsWith('foundry@')
          ? entries.find((x) => x?.version === targetVer) ||
            entries.find((x) => FOUNDRY_V2_SEMVER_RE.test(String(x?.version || '')))
          : null;
        hosts.claude.installed_plugins_count++;
        const [plName, plMarketplace] = key.toLowerCase().split('@');
        if (plMarketplace === 'foundry' && plName !== 'foundry') siblingsByHost.claude.push(plName);
        if (v2Item) {
          hosts.claude.foundry_v2_active = true;
          claudeRecordedVersion = v2Item.version ?? null;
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
  if (hosts.claude.foundry_v2_active && !claudeCacheDir && claudeRecordedVersion) {
    hosts.claude.foundry_version = claudeRecordedVersion;
  }
  if (hosts.claude.foundry_v2_active && claudeCacheDir) {
    hosts.claude.foundry_version = installedFoundryVersion('claude', claudeCacheDir, claudeRecordedVersion);
    attachCacheParity(hosts.claude, 'claude', claudeCacheDir, pkgTree, advisories, targetVer, pkgRoot);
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
            hosts.codex.installed_plugins_count++;
            if (mp.name.toLowerCase() === 'foundry' && pl.name.toLowerCase() !== 'foundry') {
              siblingsByHost.codex.push(pl.name.toLowerCase());
            }
            if (pl.name === 'foundry') {
              hosts.codex.foundry_v2_active = true;
              const verCandidate = join(plRoot, targetVer);
              if (existsSync(verCandidate)) {
                codexCacheDir = verCandidate;
              } else {
                const newest = newestV2Dir(plRoot);
                if (newest) {
                  codexCacheDir = join(plRoot, newest);
                } else if (
                  existsSync(join(plRoot, 'plugin.json')) ||
                  existsSync(join(plRoot, '.codex-plugin', 'plugin.json'))
                ) {
                  codexCacheDir = plRoot;
                }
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
    hosts.codex.foundry_version = installedFoundryVersion('codex', codexCacheDir);
    attachCacheParity(hosts.codex, 'codex', codexCacheDir, pkgTree, advisories, targetVer, pkgRoot);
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
        hosts.antigravity.installed_plugins_count++;
        if (name === 'foundry' && FOUNDRY_V2_SEMVER_RE.test(String(ver || ''))) {
          hosts.antigravity.foundry_v2_active = true;
          hosts.antigravity.foundry_version = ver;
          agCacheDir = join(agPluginsDir, d.name);
        }
      }
    } catch {
      /* ignore */
    }
  }
  if (hosts.antigravity.foundry_v2_active && agCacheDir) {
    attachCacheParity(hosts.antigravity, 'antigravity', agCacheDir, pkgTree, advisories, targetVer, pkgRoot);
  }

  // Foundry is the only plugin its marketplace ships, so any other plugin installed from it gets no
  // updates and still runs whatever hooks it carries. Antigravity plugins carry no marketplace, so
  // none is told apart there.
  for (const [hostName, info] of Object.entries(hosts)) {
    if (info.detected && !info.foundry_v2_active) {
      advisories.push(`${hostName}: foundry@${targetVer} is compiled and ready but not yet activated in global ${hostName} plugins.`);
    }
    const siblings = [...new Set(siblingsByHost[hostName] || [])].sort();
    if (info.foundry_v2_active && siblings.length > 0) {
      info.other_foundry_plugins = siblings;
      advisories.push(
        `${hostName}: other plugin(s) from the foundry marketplace installed alongside foundry@${targetVer} (${siblings.join(', ')}); that marketplace now ships only foundry, so they get no updates and any hooks they carry still run. Uninstall the ones you no longer use.`
      );
    }
  }

  const activeHosts = Object.entries(hosts)
    .filter(([, h]) => h.foundry_v2_active && h.cache_path)
    .map(([name]) => name);
  const syncedHosts = activeHosts.filter((name) => hosts[name].parity === true);
  const driftedHosts = activeHosts.filter((name) => hosts[name].parity !== true);
  // The same drift on several hosts is listed once; the others point at the first.
  const firstHostByDrift = new Map();
  for (const name of driftedHosts) {
    const files = hosts[name].drifted_files || [];
    if (files.length === 0) continue;
    const key = JSON.stringify(files);
    if (firstHostByDrift.has(key)) {
      delete hosts[name].drifted_files;
      hosts[name].drifted_files_same_as = firstHostByDrift.get(key);
    } else {
      firstHostByDrift.set(key, name);
    }
  }

  const syncCommands = Object.fromEntries(
    driftedHosts
      .map((name) => [name, hosts[name].sync_command || hostSyncCommand(name, pkgRoot)])
      .filter(([, cmd]) => Boolean(cmd))
  );

  const explicitTempRoot = Boolean(options && typeof options === 'object' && options.tempRoot);
  const wtInfo =
    projectDir || explicitTempRoot
      ? inspectTempWorktrees(projectDir, {
          ...(options && typeof options === 'object' ? options : {}),
          includeGlobalTemp: true,
        })
      : null;
  if (wtInfo?.advisories?.length) {
    advisories.push(...wtInfo.advisories);
  }

  return {
    hosts,
    cache_parity: {
      package_tree_sha256: pkgTree.tree_sha256,
      active_hosts: activeHosts,
      synced_hosts: syncedHosts,
      drifted_hosts: driftedHosts,
      exact_parity: driftedHosts.length === 0,
      sync_commands: syncCommands,
    },
    ...(wtInfo ? { temp_worktrees: wtInfo } : {}),
    advisories,
  };
}

const SHIM_MARKER = 'foundry-shim (managed by foundry doctor --link)';

function isDirOnPath(binDir, env, platform) {
  const isWin = platform === 'win32';
  const rawPath = isWin ? (env?.PATH ?? env?.Path ?? '') : (env?.PATH ?? '');
  const sep = isWin ? ';' : ':';
  const norm = (p) => {
    const cleaned = String(p || '').trim().replace(/^"(.*)"$/, '$1').replace(/\\/g, '/').replace(/\/+$/, '');
    return isWin ? cleaned.toLowerCase() : cleaned;
  };
  const target = norm(binDir);
  if (!target) return false;
  return String(rawPath).split(sep).some((entry) => norm(entry) === target);
}

function isManagedShimOrSafeTarget(shimPath) {
  let st;
  try {
    st = lstatSync(shimPath);
  } catch (err) {
    if (err?.code === 'ENOENT') return { ok: true, existed: false };
    return { ok: false, reason: err?.message || 'cannot stat existing file' };
  }
  if (st.isDirectory()) return { ok: false, reason: 'target path is a directory' };
  if (st.isSymbolicLink()) return { ok: false, reason: 'target is a symlink' };
  try {
    const body = readFileSync(shimPath, 'utf8');
    if (body.includes(SHIM_MARKER)) {
      return { ok: true, existed: true };
    }
  } catch {
    /* unreadable existing binary */
  }
  return { ok: false, reason: 'existing file is not a Foundry-managed shim' };
}

export function installFoundryLinkShim({
  pkgRoot = FOUNDRY_ROOT,
  home = homedir(),
  linkDir = null,
  dryRun = false,
  env = process.env,
  platform = process.platform,
} = {}) {
  const absPkg = resolve(pkgRoot);
  const cliPath = join(absPkg, 'cli', 'foundry.mjs');
  if (!existsSync(cliPath)) {
    return {
      ok: false,
      code: 'CLI_MISSING',
      target_cli: cliPath,
      error: `Foundry CLI entrypoint not found at ${cliPath}.`,
    };
  }
  const binDir = linkDir ? resolve(linkDir) : join(resolve(home), '.local', 'bin');
  const cliPosix = cliPath.replace(/\\/g, '/');
  const cliPosixQuoted = cliPosix.replace(/'/g, `'\\''`);
  const isWin = platform === 'win32';
  const specs = [
    {
      path: join(binDir, 'foundry'),
      content: `#!/usr/bin/env sh\n# ${SHIM_MARKER}\nexec node '${cliPosixQuoted}' "$@"\n`,
      executable: true,
    },
  ];
  if (isWin) {
    const cliWin = cliPath.replace(/\//g, '\\').replace(/"/g, '""');
    specs.unshift({
      path: join(binDir, 'foundry.cmd'),
      content: `@echo off\r\nrem ${SHIM_MARKER}\r\nnode "${cliWin}" %*\r\n`,
      executable: false,
    });
  }

  for (const spec of specs) {
    const check = isManagedShimOrSafeTarget(spec.path);
    if (!check.ok) {
      return {
        ok: false,
        code: 'SHIM_CONFLICT',
        bin_dir: binDir,
        path: spec.path,
        error: `Refusing to overwrite non-Foundry file at ${spec.path} (${check.reason}).`,
        fix: 'Pass --link-dir <dir> to install the Foundry shim in another directory, or remove the conflicting file first.',
      };
    }
  }

  if (!dryRun) {
    mkdirSync(binDir, { recursive: true });
    for (const spec of specs) {
      writeFileSync(spec.path, spec.content, 'utf8');
      if (spec.executable) {
        try {
          chmodSync(spec.path, 0o755);
        } catch {
          /* ignore filesystems without POSIX mode bits */
        }
      }
    }
  }

  const onPath = isDirOnPath(binDir, env, platform);
  const pathHint = onPath
    ? null
    : isWin
      ? `$env:PATH = "${binDir};$env:PATH"`
      : `export PATH="${binDir}:$PATH"`;

  return {
    ok: true,
    dry_run: Boolean(dryRun),
    bin_dir: binDir,
    target_cli: cliPath,
    shims: specs.map((s) => s.path),
    on_path: onPath,
    ...(pathHint ? { path_hint: pathHint } : {}),
    host_sync_commands: {
      claude: hostSyncCommand('claude', absPkg),
      codex: hostSyncCommand('codex', absPkg),
      antigravity: hostSyncCommand('antigravity', absPkg),
    },
  };
}
