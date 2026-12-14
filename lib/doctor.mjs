// Foundry 2.0 Doctor & Diagnostics facade — re-exports domain modules and runs `foundry doctor`.
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { auditUnusedDeps } from './dep-gates.mjs';
import { checkFoundryPackage, computePackagedTreeDigest, hostSyncCommand, inspectInstalledHosts, installFoundryLinkShim } from './doctor-hooks.mjs';
import { checkMarkdownRefs } from './doctor-refs.mjs';
import { checkReleaseReadiness, defaultGhExec } from './doctor-release.mjs';
import {
  analyzeAntigravityTranscript,
  antigravityHome,
  detectAntigravityReadTruncation,
  discoverAntigravityTranscripts,
  findSessionRepeats,
  resolveAntigravityTranscriptPath,
} from './doctor-sessions.mjs';
import { FOUNDRY_ROOT } from './host-adapter.mjs';
import { buildPlannedTouchesMiniMap, computeImpact, computeImpactMap } from './impact.mjs';
import { checkRoadmapHealth } from './ledger.mjs';

export {
  analyzeAntigravityTranscript,
  antigravityHome,
  buildPlannedTouchesMiniMap,
  checkFoundryPackage,
  checkMarkdownRefs,
  checkReleaseReadiness,
  computeImpact,
  computeImpactMap,
  computePackagedTreeDigest,
  detectAntigravityReadTruncation,
  discoverAntigravityTranscripts,
  findSessionRepeats,
  hostSyncCommand,
  inspectInstalledHosts,
  installFoundryLinkShim,
  resolveAntigravityTranscriptPath,
};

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
    link = false,
    linkDir = null,
    dryRun = false,
    pkgRoot = FOUNDRY_ROOT,
    home = homedir(),
    env = process.env,
    platform = process.platform,
    ghExec = defaultGhExec,
  } = {}
) {
  const root = resolve(projectDir);
  const runAll = !hooks && !refs && !unusedDeps && !sessions && !release && !link;
  const out = { ok: true };
  let hostInfo = null;

  if (hooks || link || runAll) {
    const pkgTree = computePackagedTreeDigest(pkgRoot);
    hostInfo = inspectInstalledHosts(home, pkgRoot, root, pkgTree);
    if (hooks || runAll) {
      const pkg = checkFoundryPackage(pkgRoot, pkgTree);
      out.package = pkg;
      if (!pkg.valid) out.ok = false;
      if (strictParity && !hostInfo.cache_parity.exact_parity) out.ok = false;
    }
    out.hosts = hostInfo.hosts;
    out.cache_parity = hostInfo.cache_parity;
    out.advisories = hostInfo.advisories;
  }
  if (link) {
    const linkRes = installFoundryLinkShim({ pkgRoot, home, linkDir, dryRun, env, platform });
    out.link = {
      ...linkRes,
      drifted_sync_commands: hostInfo.cache_parity.sync_commands,
    };
    if (!linkRes.ok) out.ok = false;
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
