// Foundry 2.0 Doctor & Diagnostics facade — re-exports domain modules and runs `foundry doctor`.
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { auditUnusedDeps } from './dep-gates.mjs';
import { checkFoundryPackage, computePackagedTreeDigest, inspectInstalledHosts } from './doctor-hooks.mjs';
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
  inspectInstalledHosts,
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
    pkgRoot = FOUNDRY_ROOT,
    home = homedir(),
    ghExec = defaultGhExec,
  } = {}
) {
  const root = resolve(projectDir);
  const runAll = !hooks && !refs && !unusedDeps && !sessions && !release;
  const out = { ok: true };

  if (hooks || runAll) {
    const pkgTree = computePackagedTreeDigest(pkgRoot);
    const pkg = checkFoundryPackage(pkgRoot, pkgTree);
    const hostInfo = inspectInstalledHosts(home, pkgRoot, root, pkgTree);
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
