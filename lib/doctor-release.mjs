// Deterministic Pre-Release Readiness Gate (`foundry doctor --release [--online]`)
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, posix, resolve } from 'node:path';
import { checkFoundryPackage, inspectInstalledHosts } from './doctor-hooks.mjs';
import { checkMarkdownRefs } from './doctor-refs.mjs';
import { canonicalPath, FOUNDRY_ROOT, gitExec } from './host-adapter.mjs';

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

export function defaultGhExec(args, timeoutMs = 8000) {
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
