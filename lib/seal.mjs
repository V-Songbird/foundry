// Cryptographic Control-Plane & Golden-Fixture Seal (`foundry seal`, `PostToolUse`, `task close`).
// Hashes protected control-plane state (`.foundry/*`, `ROADMAP.jsonl`, `.git/{config,info/exclude,hooks,refs/replace}`)
// and owner-sealed fixture/contract globs (`expected.txt`, `tests/fixtures/**`, snapshots) at `task start`
// and `foundry seal`, catching opaque script mutations and golden-file drift with `SEALED_STATE_TAMPERED`.
// Zero runtime dependencies; zero dynamic `import()`.
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { isCheckAllowed, matchesAny, readProjectCheckSettings } from './code-checks.mjs';
import {
  gitExec,
  pluginDataDir,
  repoHash,
  resolveCheckoutRoot,
  resolveLedgerRoot,
  safeWriteFileSync,
} from './host-adapter.mjs';
import { computeCodeDigest } from './stokes/sandbox.mjs';
import { canonicalizeJson, sealSigma, STOKES_HMAC_ENV_KEY, validateSigma } from './stokes/sigma.mjs';

const HEX64_RE = /^[0-9a-f]{64}$/i;
const VALID_STOKES_PROVENANCE = new Set(['owner-sealed', 'agent-write-once']);

export function sealFilePath(root) {
  return join(pluginDataDir(), 'seals', `${repoHash(resolveLedgerRoot(root))}.json`);
}

export function stokesKeysDir() {
  return join(pluginDataDir(), 'stokes-keys');
}

export function stokesKeyFilePath(root) {
  return join(stokesKeysDir(), `${repoHash(resolveLedgerRoot(root))}.key`);
}

export function stokesKeyId(key) {
  return createHash('sha256')
    .update('foundry-stokes-key-id-v1\0', 'utf8')
    .update(Buffer.isBuffer(key) ? key : String(key ?? ''))
    .digest('hex')
    .slice(0, 16);
}

function codedSealError(code, message, details = {}) {
  const err = new Error(message);
  err.code = code;
  if (Object.keys(details).length) err.details = details;
  return err;
}

export function readStokesRepoKey(root) {
  const dir = stokesKeysDir();
  if (existsSync(dir)) {
    let dirStat;
    try {
      dirStat = lstatSync(dir);
    } catch (err) {
      throw codedSealError('STOKES_KEY_CORRUPT', `Unable to stat stokes-keys directory: ${err?.message || dir}`);
    }
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
      throw codedSealError('STOKES_KEY_CORRUPT', `stokes-keys path is not a regular directory: ${dir}`);
    }
  }
  const file = stokesKeyFilePath(root);
  if (!existsSync(file)) return null;
  let st;
  try {
    st = lstatSync(file);
  } catch (err) {
    throw codedSealError('STOKES_KEY_CORRUPT', `Unable to stat Stokes HMAC key file: ${err?.message || file}`);
  }
  if (!st.isFile() || st.isSymbolicLink()) {
    throw codedSealError('STOKES_KEY_CORRUPT', `Stokes HMAC key file is not a regular file: ${file}`);
  }
  const raw = readFileSync(file, 'utf8').trim();
  if (!HEX64_RE.test(raw)) {
    throw codedSealError('STOKES_KEY_CORRUPT', `Stokes HMAC key file is malformed (expected 64 hex chars): ${file}`);
  }
  const key = raw.toLowerCase();
  return { key, key_id: stokesKeyId(key), path: file };
}

export function ensureStokesRepoKey(root) {
  const existing = readStokesRepoKey(root);
  if (existing) return { ...existing, created: false };
  const dir = stokesKeysDir();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (lstatSync(dir).isSymbolicLink()) {
    throw codedSealError('STOKES_KEY_CORRUPT', `Refusing to write Stokes HMAC key into symlink directory: ${dir}`);
  }
  if (process.platform !== 'win32') {
    try {
      chmodSync(dir, 0o700);
    } catch {
      /* best-effort POSIX dir tightening */
    }
  }
  const file = stokesKeyFilePath(root);
  const key = randomBytes(32).toString('hex');
  safeWriteFileSync(file, `${key}\n`);
  return { key, key_id: stokesKeyId(key), path: file, created: true };
}

export function resolveStokesKey(root, { env = process.env, explicitKey = null, create = false, allowRepoKey = true } = {}) {
  const hasExplicit =
    explicitKey !== null &&
    explicitKey !== undefined &&
    (Buffer.isBuffer(explicitKey) ? explicitKey.length > 0 : String(explicitKey).trim().length > 0);
  if (hasExplicit) {
    const key = Buffer.isBuffer(explicitKey) ? explicitKey : String(explicitKey).trim();
    return { key, key_id: stokesKeyId(key), source: 'explicit' };
  }
  if (env && typeof env === 'object') {
    for (const [k, v] of Object.entries(env)) {
      if (k.toUpperCase() === STOKES_HMAC_ENV_KEY && typeof v === 'string' && v.trim().length > 0) {
        const key = v.trim();
        return { key, key_id: stokesKeyId(key), source: 'env' };
      }
    }
  }
  if (allowRepoKey) {
    const repoKey = create ? ensureStokesRepoKey(root) : readStokesRepoKey(root);
    if (repoKey) return { ...repoKey, source: 'repo-key' };
  }
  return null;
}

export function hasRepoSealFile(root) {
  return existsSync(sealFilePath(root));
}

function sealError(message, details = {}) {
  const err = new Error(message);
  err.code = 'SEALED_STATE_TAMPERED';
  if (Object.keys(details).length) err.details = details;
  return err;
}

function isValidStokesSealRecord(rec) {
  if (!rec || typeof rec !== 'object' || Array.isArray(rec)) return false;
  if (typeof rec.file_sha256 !== 'string' || !HEX64_RE.test(rec.file_sha256)) return false;
  if (typeof rec.sigma_id !== 'string' || !rec.sigma_id.trim()) return false;
  if (typeof rec.sigma_sha256 !== 'string' || !HEX64_RE.test(rec.sigma_sha256)) return false;
  if (!VALID_STOKES_PROVENANCE.has(rec.provenance)) return false;
  return true;
}

function hasValidStokesSealsBlock(raw) {
  if (raw === undefined) return true;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  for (const [k, v] of Object.entries(raw)) {
    const norm = String(k || '').replace(/\\/g, '/').replace(/^\.\//, '').trim();
    if (!norm || !isValidStokesSealRecord(v)) return false;
  }
  return true;
}

function readSealStateResult(root) {
  const file = sealFilePath(root);
  if (!existsSync(file)) return { status: 'missing', state: null, file };
  try {
    const st = lstatSync(file);
    if (!st.isFile() || st.isSymbolicLink()) {
      return { status: 'corrupt', state: null, file, reason: 'seal file is not a regular file' };
    }
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      Array.isArray(parsed) ||
      typeof parsed.version !== 'number' ||
      !parsed.active_seal ||
      typeof parsed.active_seal !== 'object' ||
      Array.isArray(parsed.active_seal) ||
      !parsed.active_seal.control ||
      typeof parsed.active_seal.control !== 'object' ||
      Array.isArray(parsed.active_seal.control) ||
      (parsed.globs !== undefined && !Array.isArray(parsed.globs)) ||
      !hasValidStokesSealsBlock(parsed.stokes_seals) ||
      !hasValidStokesSealsBlock(parsed.active_seal.stokes_seals)
    ) {
      return { status: 'corrupt', state: null, file, reason: 'seal state JSON has invalid structure' };
    }
    return { status: 'ok', state: parsed, file };
  } catch (err) {
    return { status: 'corrupt', state: null, file, reason: err?.message || 'unparseable seal JSON' };
  }
}

function corruptSealPayload(root, file, reason = '') {
  const globs = effectiveSealGlobs(root, null);
  return {
    ok: false,
    code: 'SEALED_STATE_TAMPERED',
    corrupt: true,
    enabled: true,
    globs,
    tampered: ['seal-state'],
    control_tampered: ['seal-state'],
    fixture_tampered: [],
    oracle_tampered: [],
    stokes_tampered: [],
    error: `Sealed state file is unreadable or corrupt (${file}${reason ? `: ${reason}` : ''}); failing closed.`,
    fix: 'Ask the owner to inspect the seal file and re-run foundry seal in their terminal.',
  };
}

function writeSealState(root, state) {
  safeWriteFileSync(sealFilePath(root), JSON.stringify(state));
}

function resolveCommonGitDir(checkoutRoot) {
  const dotGit = join(resolve(checkoutRoot), '.git');
  if (!existsSync(dotGit)) return null;
  try {
    const st = statSync(dotGit);
    if (st.isDirectory()) return dotGit;
    if (st.isFile()) {
      const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, 'utf8'));
      if (!m) return null;
      const rawGitDir = m[1].trim();
      const gitDir = isAbsolute(rawGitDir) ? resolve(rawGitDir) : resolve(checkoutRoot, rawGitDir);
      const commonFile = join(gitDir, 'commondir');
      if (existsSync(commonFile)) {
        const relCommon = readFileSync(commonFile, 'utf8').trim();
        if (relCommon) return resolve(gitDir, relCommon);
      }
      return gitDir;
    }
  } catch {
    return null;
  }
  return null;
}

function hashFileOrNull(absPath) {
  try {
    if (!existsSync(absPath)) return null;
    const st = lstatSync(absPath);
    if (!st.isFile() && !st.isSymbolicLink()) return null;
    return createHash('sha256').update(readFileSync(absPath)).digest('hex');
  } catch {
    return null;
  }
}

function walkDirRelFiles(baseDir, relDir = '', out = [], skipSample = false) {
  let entries = [];
  try {
    entries = readdirSync(join(baseDir, relDir), { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (skipSample && entry.name.endsWith('.sample')) continue;
    const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      walkDirRelFiles(baseDir, rel, out, skipSample);
    } else if (entry.isFile() || entry.isSymbolicLink()) {
      out.push(rel);
    }
  }
  return out;
}

function hashDirectoryTree(absDir, { skipSample = false } = {}) {
  if (!absDir || !existsSync(absDir)) return 'absent';
  const relFiles = walkDirRelFiles(absDir, '', [], skipSample).sort();
  if (!relFiles.length) return 'empty';
  const h = createHash('sha256');
  for (const rel of relFiles) {
    const sha = hashFileOrNull(join(absDir, rel)) ?? 'unreadable';
    h.update(`${rel}\0${sha}\n`);
  }
  return h.digest('hex');
}

export function snapshotControlPlane(root) {
  const ledgerRoot = resolve(resolveLedgerRoot(root));
  const checkoutRoot = resolve(resolveCheckoutRoot(root));
  const commonGit = resolveCommonGitDir(checkoutRoot);

  const control = {
    'ROADMAP.jsonl': hashFileOrNull(join(ledgerRoot, 'ROADMAP.jsonl')),
    '.foundry/archive.jsonl': hashFileOrNull(join(ledgerRoot, '.foundry', 'archive.jsonl')),
    '.foundry/off': hashFileOrNull(join(ledgerRoot, '.foundry', 'off')),
    '.foundry.json': hashFileOrNull(join(ledgerRoot, '.foundry.json')),
  };

  if (checkoutRoot.toLowerCase() !== ledgerRoot.toLowerCase()) {
    control['worktree:.foundry/off'] = hashFileOrNull(join(checkoutRoot, '.foundry', 'off'));
    control['worktree:.foundry.json'] = hashFileOrNull(join(checkoutRoot, '.foundry.json'));
  }

  if (commonGit) {
    control['.git/config'] = hashFileOrNull(join(commonGit, 'config'));
    control['.git/info/exclude'] = hashFileOrNull(join(commonGit, 'info', 'exclude'));
    control['.git/hooks'] = hashDirectoryTree(join(commonGit, 'hooks'), { skipSample: true });
    control['.git/refs/replace'] = hashDirectoryTree(join(commonGit, 'refs', 'replace'));
  }

  return control;
}

function normalizeSealGlobs(rawGlobs) {
  const items = Array.isArray(rawGlobs) ? rawGlobs : [rawGlobs];
  return [
    ...new Set(
      items
        .flatMap((g) => String(g ?? '').split(','))
        .map((g) => g.trim().replace(/\\/g, '/').replace(/^\.\//, ''))
        .filter(Boolean)
    ),
  ];
}

function effectiveSealGlobs(root, state) {
  const cfg = readProjectCheckSettings(root);
  const cfgGlobs = Array.isArray(cfg?.sealed_globs) ? cfg.sealed_globs : [];
  const stateGlobs = Array.isArray(state?.globs) ? state.globs : [];
  return normalizeSealGlobs([...stateGlobs, ...cfgGlobs]);
}

function normalizeAcceptanceOraclesMap(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    const norm = String(k || '').replace(/\\/g, '/').replace(/^\.\//, '').trim();
    if (norm && typeof v === 'string' && v.trim()) out[norm] = v.trim();
  }
  return out;
}

export function sealedAcceptanceOracles(root) {
  const res = readSealStateResult(root);
  if (res.status !== 'ok') return {};
  return {
    ...normalizeAcceptanceOraclesMap(res.state?.acceptance_oracles),
    ...normalizeAcceptanceOraclesMap(res.state?.active_seal?.acceptance_oracles),
  };
}

export function activeAcceptanceOracleFiles(root) {
  return Object.keys(sealedAcceptanceOracles(root)).sort();
}

function normalizeStokesSealsMap(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    const norm = String(k || '').replace(/\\/g, '/').replace(/^\.\//, '').trim();
    if (!norm || !isValidStokesSealRecord(v)) continue;
    out[norm] = {
      path: norm,
      file_sha256: v.file_sha256.toLowerCase(),
      sigma_id: v.sigma_id.trim(),
      sigma_sha256: v.sigma_sha256.toLowerCase(),
      ...(typeof v.target_fingerprint === 'string' && HEX64_RE.test(v.target_fingerprint)
        ? { target_fingerprint: v.target_fingerprint.toLowerCase() }
        : {}),
      ...(typeof v.target_key === 'string' && v.target_key.trim() ? { target_key: v.target_key.trim() } : {}),
      ...(typeof v.target_cwd === 'string' && v.target_cwd.trim() ? { target_cwd: v.target_cwd.trim() } : {}),
      ...(typeof v.seal_alg === 'string' && v.seal_alg.trim() ? { seal_alg: v.seal_alg.trim() } : {}),
      ...(typeof v.seal_digest === 'string' && HEX64_RE.test(v.seal_digest)
        ? { seal_digest: v.seal_digest.toLowerCase() }
        : {}),
      ...(typeof v.key_id === 'string' && v.key_id.trim() ? { key_id: v.key_id.trim() } : {}),
      provenance: v.provenance,
      ...(typeof v.sealed_at === 'string' && v.sealed_at.trim() ? { sealed_at: v.sealed_at.trim() } : {}),
      ...(typeof v.sealed_pre_code === 'string' && v.sealed_pre_code.trim()
        ? { sealed_pre_code: v.sealed_pre_code.trim() }
        : {}),
      task_id: v.task_id !== undefined && v.task_id !== null && String(v.task_id).trim() ? String(v.task_id).trim() : null,
      resolved_sources: Array.isArray(v.resolved_sources)
        ? [...new Set(v.resolved_sources.map((s) => String(s || '').replace(/\\/g, '/').replace(/^\.\//, '').trim()).filter(Boolean))].sort()
        : [],
    };
  }
  return out;
}

function collectStokesSeals(state) {
  return {
    ...normalizeStokesSealsMap(state?.stokes_seals),
    ...normalizeStokesSealsMap(state?.active_seal?.stokes_seals),
  };
}

export function sealedStokesManifests(root) {
  const res = readSealStateResult(root);
  if (res.status !== 'ok') return {};
  return collectStokesSeals(res.state);
}

export function activeStokesManifestFiles(root) {
  return Object.keys(sealedStokesManifests(root)).sort();
}

function hasSealedFixturesConfigured(root, state) {
  const activeFixtures = state?.active_seal?.fixtures;
  if (activeFixtures && typeof activeFixtures === 'object' && Object.keys(activeFixtures).length > 0) {
    return true;
  }
  const activeOracles = {
    ...normalizeAcceptanceOraclesMap(state?.acceptance_oracles),
    ...normalizeAcceptanceOraclesMap(state?.active_seal?.acceptance_oracles),
  };
  if (Object.keys(activeOracles).length > 0) return true;
  if (Object.keys(collectStokesSeals(state)).length > 0) return true;
  return effectiveSealGlobs(root, state).length > 0;
}

function snapshotFixtures(root, globs) {
  const checkoutRoot = resolve(resolveCheckoutRoot(root));
  const cleanGlobs = normalizeSealGlobs(globs);
  if (!cleanGlobs.length) return {};

  let candidateFiles = null;
  const lsRaw = gitExec(['ls-files', '--cached', '--others', '--exclude-standard', '-z'], checkoutRoot);
  if (lsRaw !== null) {
    candidateFiles = [...new Set(lsRaw.split('\0').filter(Boolean))];
  } else {
    candidateFiles = walkDirRelFiles(checkoutRoot).filter(
      (rel) => !rel.startsWith('.git/') && !rel.startsWith('node_modules/') && !rel.startsWith('.foundry/')
    );
  }

  const fixtures = {};
  for (const rel of candidateFiles.sort()) {
    const norm = rel.replace(/\\/g, '/').replace(/^\.\//, '');
    if (!matchesAny(norm, cleanGlobs)) continue;
    const sha = hashFileOrNull(join(checkoutRoot, norm));
    if (sha !== null) fixtures[norm] = sha;
  }
  return fixtures;
}

export function configureRepoSeal(root, { globs = [], clear = false, taskId = null } = {}) {
  if (clear) {
    rmSync(sealFilePath(root), { force: true });
    return {
      ok: true,
      enabled: false,
      globs: [],
      control_targets: 0,
      sealed_fixtures: 0,
      fixtures: [],
      acceptance_oracles: [],
      stokes_seals: [],
    };
  }
  const existingRes = readSealStateResult(root);
  const existing = existingRes.status === 'ok' ? existingRes.state : null;
  const mergedGlobs = normalizeSealGlobs([...(existing?.globs ?? []), ...globs]);
  const allGlobs = normalizeSealGlobs([...mergedGlobs, ...(readProjectCheckSettings(root)?.sealed_globs ?? [])]);
  const existingOracles = {
    ...normalizeAcceptanceOraclesMap(existing?.acceptance_oracles),
    ...normalizeAcceptanceOraclesMap(existing?.active_seal?.acceptance_oracles),
  };
  const existingStokes = collectStokesSeals(existing);
  const control = snapshotControlPlane(root);
  const fixtures = snapshotFixtures(root, allGlobs);
  const next = {
    version: 1,
    enabled: true,
    globs: mergedGlobs,
    ...(Object.keys(existingOracles).length ? { acceptance_oracles: existingOracles } : {}),
    ...(Object.keys(existingStokes).length ? { stokes_seals: existingStokes } : {}),
    active_seal: {
      task_id: taskId ? String(taskId) : (existing?.active_seal?.task_id ?? null),
      sealed_at: new Date().toISOString(),
      control,
      fixtures,
      ...(Object.keys(existingOracles).length ? { acceptance_oracles: existingOracles } : {}),
      ...(Object.keys(existingStokes).length ? { stokes_seals: existingStokes } : {}),
      control_tampered: [],
      stokes_tampered: [],
      tamper_events: [],
    },
  };
  writeSealState(root, next);
  return {
    ok: true,
    enabled: true,
    globs: allGlobs,
    control_targets: Object.keys(control).length,
    sealed_fixtures: Object.keys(fixtures).length,
    fixtures: Object.keys(fixtures),
    acceptance_oracles: Object.keys(existingOracles).sort(),
    stokes_seals: Object.keys(existingStokes).sort(),
  };
}

export function configureAcceptanceSeal(root, { files = [], taskId = null, baseHead = null } = {}) {
  const checkoutRoot = resolve(resolveCheckoutRoot(root));
  const cleanFiles = [
    ...new Set(
      (Array.isArray(files) ? files : [files])
        .map((f) => String(f || '').trim().replace(/\\/g, '/').replace(/^\.\//, ''))
        .filter(Boolean)
    ),
  ].sort();
  if (!cleanFiles.length) {
    const err = new Error('foundry seal --accept requires at least one acceptance test file');
    err.code = 'USAGE_ERROR';
    throw err;
  }
  const existingRes = readSealStateResult(root);
  const existing = existingRes.status === 'ok' ? existingRes.state : null;
  const mergedOracles = {
    ...normalizeAcceptanceOraclesMap(existing?.acceptance_oracles),
    ...normalizeAcceptanceOraclesMap(existing?.active_seal?.acceptance_oracles),
  };
  const existingStokes = collectStokesSeals(existing);
  for (const rel of cleanFiles) {
    const sha = hashFileOrNull(join(checkoutRoot, rel));
    if (!sha) {
      const err = new Error(`Acceptance oracle file not found or unreadable: ${rel}`);
      err.code = 'ACCEPTANCE_FILE_MISSING';
      throw err;
    }
    mergedOracles[rel] = sha;
  }
  const mergedGlobs = normalizeSealGlobs(existing?.globs ?? []);
  const allGlobs = normalizeSealGlobs([...mergedGlobs, ...(readProjectCheckSettings(root)?.sealed_globs ?? [])]);
  const control = snapshotControlPlane(root);
  const fixtures = snapshotFixtures(root, allGlobs);
  const next = {
    version: 1,
    enabled: true,
    globs: mergedGlobs,
    acceptance_oracles: mergedOracles,
    ...(Object.keys(existingStokes).length ? { stokes_seals: existingStokes } : {}),
    active_seal: {
      task_id: taskId ? String(taskId) : (existing?.active_seal?.task_id ?? null),
      sealed_at: new Date().toISOString(),
      ...(baseHead ? { oracle_base_head: baseHead } : {}),
      control,
      fixtures,
      acceptance_oracles: mergedOracles,
      ...(Object.keys(existingStokes).length ? { stokes_seals: existingStokes } : {}),
      control_tampered: [],
      stokes_tampered: [],
      tamper_events: [],
    },
  };
  writeSealState(root, next);
  return {
    ok: true,
    enabled: true,
    oracle: 'owner-sealed',
    ...(baseHead ? { base_head: baseHead } : {}),
    globs: allGlobs,
    control_targets: Object.keys(control).length,
    sealed_fixtures: Object.keys(fixtures).length,
    fixtures: Object.keys(fixtures),
    acceptance_oracles: Object.keys(mergedOracles).sort(),
    oracle_hashes: mergedOracles,
    stokes_seals: Object.keys(existingStokes).sort(),
  };
}

function sameRelPath(a, b) {
  const na = String(a || '').replace(/\\/g, '/').replace(/^\.\//, '');
  const nb = String(b || '').replace(/\\/g, '/').replace(/^\.\//, '');
  return process.platform === 'win32' ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

function realOrResolveAncestor(targetAbs) {
  const full = resolve(targetAbs);
  try {
    return realpathSync.native(full);
  } catch {
    const tail = [];
    let cur = full;
    while (dirname(cur) !== cur) {
      tail.unshift(cur.slice(dirname(cur).length).replace(/^[/\\]+/, ''));
      cur = dirname(cur);
      try {
        return join(realpathSync.native(cur), ...tail);
      } catch {
        /* climb to existing ancestor */
      }
    }
    return full;
  }
}

function isInsideRepoRoot(rootReal, targetReal) {
  const rel = relative(rootReal, targetReal);
  if (!rel || rel === '.') return false;
  if (rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith('../') || isAbsolute(rel)) return false;
  return true;
}

function isProtectedStokesOutPath(relOut, existingOracles = {}) {
  const low = relOut.toLowerCase();
  if (
    low === 'roadmap.jsonl' ||
    low === '.foundry' ||
    low.startsWith('.foundry/') ||
    low === '.foundry.json' ||
    low === '.git' ||
    low.startsWith('.git/')
  ) {
    return true;
  }
  return Object.keys(existingOracles).some((o) => sameRelPath(o, relOut));
}

function resolveStokesOutPath(checkoutRoot, rawOut) {
  const trimmed = String(rawOut ?? '').trim();
  if (!trimmed || trimmed.includes('\0')) {
    throw codedSealError('INVALID_STOKES_OUT', 'configureStokesSeal requires a valid --out manifest path inside the repository');
  }
  const rootReal = realOrResolveAncestor(checkoutRoot);
  const absOut = isAbsolute(trimmed) ? resolve(trimmed) : resolve(rootReal, trimmed);
  const realOut = realOrResolveAncestor(absOut);
  if (!isInsideRepoRoot(rootReal, realOut)) {
    throw codedSealError('PATH_ESCAPE', `Stokes manifest --out path escapes repository root: ${rawOut}`);
  }
  const relOut = relative(rootReal, realOut).replace(/\\/g, '/').replace(/^\.\//, '');
  if (!relOut || relOut.startsWith('..')) {
    throw codedSealError('INVALID_STOKES_OUT', `Invalid repository-relative --out path: ${rawOut}`);
  }
  return { absOut: realOut, relOut };
}

function computeTargetFingerprint(sigma) {
  return createHash('sha256').update(canonicalizeJson(sigma.target)).digest('hex');
}

function computeTargetIdentityKey(sigma, resolvedSources) {
  const normSources = [...new Set((resolvedSources || []).map((s) => String(s).replace(/\\/g, '/').replace(/^\.\//, '')).filter(Boolean))].sort();
  return createHash('sha256')
    .update(
      canonicalizeJson({
        cwd: sigma.target.cwd || '.',
        runtime: sigma.target.runtime || 'auto',
        cmd: sigma.target.cmd,
        sources: normSources,
      })
    )
    .digest('hex');
}

function sameResolvedTarget(existingRec, sigma, resolvedSources) {
  const existingSources = Array.isArray(existingRec?.resolved_sources) ? [...existingRec.resolved_sources].sort() : [];
  const nextSources = [...new Set((resolvedSources || []).map((s) => String(s).replace(/\\/g, '/').replace(/^\.\//, '')).filter(Boolean))].sort();
  if (!existingSources.length || existingSources.length !== nextSources.length) return false;
  const existingCwd = existingRec?.target_cwd || '.';
  const nextCwd = sigma?.target?.cwd || '.';
  if (!sameRelPath(existingCwd, nextCwd)) return false;
  return existingSources.every((s, idx) => sameRelPath(s, nextSources[idx]));
}

export function configureStokesSeal(
  root,
  {
    contract = null,
    inputFile = null,
    out = null,
    provenance = 'owner-sealed',
    taskId = null,
    key = null,
    env = process.env,
    useHmac = true,
    sealedPreCode = undefined,
    createdAt = null,
  } = {}
) {
  if (!VALID_STOKES_PROVENANCE.has(provenance)) {
    throw codedSealError(
      'INVALID_PROVENANCE',
      `Invalid Stokes seal provenance "${provenance}" (expected "owner-sealed" or "agent-write-once")`
    );
  }
  const checkoutRoot = resolve(resolveCheckoutRoot(root));
  const { absOut, relOut } = resolveStokesOutPath(checkoutRoot, out);

  // Guard 1: Anti-laundering check against existing seal state before any mutation.
  const existingRes = readSealStateResult(root);
  if (existingRes.status === 'corrupt') {
    const p = corruptSealPayload(root, existingRes.file, existingRes.reason);
    throw sealError(p.error, {
      corrupt: true,
      tampered: p.tampered,
      control_tampered: p.control_tampered,
      fix: p.fix,
    });
  }
  const existing = existingRes.state;
  const existingOracles = {
    ...normalizeAcceptanceOraclesMap(existing?.acceptance_oracles),
    ...normalizeAcceptanceOraclesMap(existing?.active_seal?.acceptance_oracles),
  };
  if (isProtectedStokesOutPath(relOut, existingOracles)) {
    throw codedSealError(
      'INVALID_STOKES_OUT',
      `Refusing to write Stokes manifest over protected harness or acceptance-oracle path: ${relOut}`
    );
  }
  const normalizedTaskId = taskId !== undefined && taskId !== null && String(taskId).trim() ? String(taskId).trim() : null;
  if (existing?.active_seal) {
    const preCheck = verifyRepoSeal(root, {
      taskId: normalizedTaskId ?? existing.active_seal.task_id ?? null,
      consumeOverrides: false,
    });
    if (!preCheck.ok) {
      const ownerReSealingSameManifest =
        provenance === 'owner-sealed' &&
        preCheck.control_tampered.length === 0 &&
        preCheck.fixture_tampered.length === 0 &&
        preCheck.oracle_tampered.length === 0 &&
        preCheck.stokes_tampered.length === 1 &&
        sameRelPath(preCheck.stokes_tampered[0], relOut);
      if (!ownerReSealingSameManifest) {
        throw sealError(preCheck.error, {
          ...(preCheck.corrupt ? { corrupt: true } : {}),
          tampered: preCheck.tampered,
          control_tampered: preCheck.control_tampered,
          fixture_tampered: preCheck.fixture_tampered,
          oracle_tampered: preCheck.oracle_tampered,
          stokes_tampered: preCheck.stokes_tampered,
          fix: preCheck.fix,
        });
      }
    }
  }

  // Resolve contract input (inline DSL/object or contract file inside repo).
  let contractInput = contract;
  if (contractInput === null || contractInput === undefined) {
    if (!inputFile || !String(inputFile).trim()) {
      throw codedSealError('USAGE_ERROR', 'configureStokesSeal requires either contract or inputFile');
    }
    const rawIn = String(inputFile).trim();
    const absIn = isAbsolute(rawIn) ? resolve(rawIn) : resolve(checkoutRoot, rawIn);
    if (!existsSync(absIn)) {
      throw codedSealError('STOKES_CONTRACT_MISSING', `Stokes contract file not found: ${inputFile}`);
    }
    const rawText = readFileSync(absIn, 'utf8');
    contractInput = rawText.trim().startsWith('{') ? JSON.parse(rawText) : rawText;
  }

  // Guard 4: Anti-vacuity, >=1 resolved repo source, no inline eval flags.
  const validated = validateSigma(contractInput, { repoRoot: checkoutRoot, requireSources: true });
  if (!validated.ok) {
    throw codedSealError(validated.code || 'INVALID_SIGMA', validated.errors?.[0]?.message || 'Sigma validation failed', {
      errors: validated.errors,
    });
  }
  const sigma = validated.sigma;
  const resolvedSources = validated.resolved_sources;
  const fp = computeTargetFingerprint(sigma);
  const tKey = computeTargetIdentityKey(sigma, resolvedSources);

  // Guard 2: Write-once immutability on out / sigma.id / target for agent-write-once.
  const existingStokes = collectStokesSeals(existing);
  if (provenance === 'agent-write-once') {
    for (const [existingPath, rec] of Object.entries(existingStokes)) {
      if (sameRelPath(existingPath, relOut)) {
        throw codedSealError(
          'STOKES_WRITE_ONCE_VIOLATION',
          `Stokes manifest path "${relOut}" is already sealed (write-once immutable); ask the owner to re-seal via foundry seal --stokes.`,
          { conflict: 'out', existing_path: existingPath }
        );
      }
      if (rec.sigma_id === sigma.id) {
        throw codedSealError(
          'STOKES_WRITE_ONCE_VIOLATION',
          `Stokes sigma.id "${sigma.id}" is already sealed at "${existingPath}" (write-once immutable); ask the owner to re-seal via foundry seal --stokes.`,
          { conflict: 'sigma.id', existing_path: existingPath, sigma_id: sigma.id }
        );
      }
      if (
        (rec.target_fingerprint && rec.target_fingerprint === fp) ||
        (rec.target_key && rec.target_key === tKey) ||
        sameResolvedTarget(rec, sigma, resolvedSources)
      ) {
        throw codedSealError(
          'STOKES_WRITE_ONCE_VIOLATION',
          `Stokes target for "${existingPath}" is already sealed (write-once immutable); ask the owner to re-seal via foundry seal --stokes.`,
          { conflict: 'target', existing_path: existingPath, sigma_id: rec.sigma_id }
        );
      }
    }
    if (existsSync(absOut)) {
      throw codedSealError(
        'STOKES_WRITE_ONCE_VIOLATION',
        `Refusing agent-write-once overwrite of existing file at "${relOut}"; choose a new --out path or ask the owner to run foundry seal --stokes.`,
        { conflict: 'out', existing_path: relOut }
      );
    }
  }

  // Guard 5: Honest provenance + sealed_pre_code snapshot BEFORE writing manifest.
  const preCode =
    sealedPreCode === null
      ? null
      : typeof sealedPreCode === 'string' && sealedPreCode.trim()
        ? sealedPreCode.trim()
        : computeCodeDigest(checkoutRoot).digest;

  const keyInfo = useHmac ? resolveStokesKey(root, { env, explicitKey: key, create: true, allowRepoKey: true }) : null;
  const sealed = sealSigma(sigma, {
    key: keyInfo?.key ?? null,
    keyId: keyInfo?.key_id ?? null,
    provenance,
    repoRoot: checkoutRoot,
    requireSources: true,
    sealedPreCode: preCode,
    createdAt,
  });
  if (!sealed.ok) {
    throw codedSealError(sealed.code || 'STOKES_SEAL_FAILED', sealed.errors?.[0]?.message || 'Sigma sealing failed', {
      errors: sealed.errors,
    });
  }

  // Write manifest file atomically (refuses symlinks) and hash exact bytes written.
  const manifestBody = `${JSON.stringify(sealed.manifest, null, 2)}\n`;
  safeWriteFileSync(absOut, manifestBody);
  const fileSha256 = hashFileOrNull(absOut);
  if (!fileSha256) {
    throw codedSealError('STOKES_SEAL_WRITE_FAILED', `Failed to hash written Stokes manifest: ${relOut}`);
  }

  const record = {
    path: relOut,
    file_sha256: fileSha256,
    sigma_id: sigma.id,
    sigma_sha256: sealed.sigma_sha256,
    target_fingerprint: fp,
    target_key: tKey,
    target_cwd: sigma.target.cwd || '.',
    seal_alg: sealed.alg,
    seal_digest: sealed.digest,
    ...(keyInfo?.key_id ? { key_id: keyInfo.key_id } : {}),
    provenance,
    sealed_at: sealed.manifest.seal.sealed_at,
    ...(preCode ? { sealed_pre_code: preCode } : {}),
    task_id: normalizedTaskId,
    resolved_sources: resolvedSources,
  };

  // Preserve existing control, fixture, oracle, and other Stokes seal hashes verbatim (anti-laundering).
  const mergedStokes = { ...existingStokes };
  for (const existingKey of Object.keys(mergedStokes)) {
    if (sameRelPath(existingKey, relOut) && existingKey !== relOut) delete mergedStokes[existingKey];
  }
  mergedStokes[relOut] = record;

  const mergedGlobs = normalizeSealGlobs(existing?.globs ?? []);
  const allGlobs = normalizeSealGlobs([...mergedGlobs, ...(readProjectCheckSettings(root)?.sealed_globs ?? [])]);
  const liveControl = snapshotControlPlane(root);
  const control = existing?.active_seal?.control ? { ...liveControl, ...existing.active_seal.control } : liveControl;
  const fixtures = existing?.active_seal?.fixtures
    ? { ...existing.active_seal.fixtures }
    : snapshotFixtures(root, allGlobs);
  const oracleBaseHead = existing?.active_seal?.oracle_base_head ?? null;
  const remainingStokesTampered = Array.isArray(existing?.active_seal?.stokes_tampered)
    ? existing.active_seal.stokes_tampered.filter((p) => !(provenance === 'owner-sealed' && sameRelPath(p, relOut)))
    : [];

  const next = {
    version: 1,
    enabled: Boolean(existing?.enabled),
    globs: mergedGlobs,
    ...(Object.keys(existingOracles).length ? { acceptance_oracles: existingOracles } : {}),
    stokes_seals: mergedStokes,
    active_seal: {
      task_id: existing?.active_seal?.task_id ?? normalizedTaskId,
      sealed_at: existing?.active_seal?.sealed_at ?? record.sealed_at,
      ...(oracleBaseHead ? { oracle_base_head: oracleBaseHead } : {}),
      control,
      fixtures,
      ...(Object.keys(existingOracles).length ? { acceptance_oracles: existingOracles } : {}),
      stokes_seals: mergedStokes,
      control_tampered: Array.isArray(existing?.active_seal?.control_tampered)
        ? [...existing.active_seal.control_tampered]
        : [],
      stokes_tampered: remainingStokesTampered,
      tamper_events: Array.isArray(existing?.active_seal?.tamper_events)
        ? existing.active_seal.tamper_events.slice(-20)
        : [],
    },
  };
  writeSealState(root, next);

  return {
    ok: true,
    enabled: true,
    path: relOut,
    file_sha256: fileSha256,
    sigma_id: record.sigma_id,
    sigma_sha256: record.sigma_sha256,
    alg: sealed.alg,
    digest: sealed.digest,
    ...(keyInfo?.key_id ? { key_id: keyInfo.key_id } : {}),
    key_source: keyInfo?.source ?? null,
    provenance,
    sealed_at: record.sealed_at,
    ...(preCode ? { sealed_pre_code: preCode } : {}),
    task_id: normalizedTaskId,
    resolved_sources: resolvedSources,
    stokes_seals: Object.keys(mergedStokes).sort(),
    manifest: sealed.manifest,
  };
}

export function listRepoSeal(root) {
  const res = readSealStateResult(root);
  if (res.status === 'corrupt') {
    return {
      ...corruptSealPayload(root, res.file, res.reason),
      task_id: null,
      sealed_at: null,
      control_targets: 0,
      sealed_fixtures: 0,
      fixtures: [],
      acceptance_oracles: [],
      stokes_seals: [],
      tamper_events: [],
    };
  }
  const state = res.state;
  const globs = effectiveSealGlobs(root, state);
  const oracles = {
    ...normalizeAcceptanceOraclesMap(state?.acceptance_oracles),
    ...normalizeAcceptanceOraclesMap(state?.active_seal?.acceptance_oracles),
  };
  const stokesSeals = collectStokesSeals(state);
  const enabled = Boolean(
    state?.enabled || globs.length > 0 || Object.keys(oracles).length > 0 || Object.keys(stokesSeals).length > 0
  );
  const active = state?.active_seal ?? null;
  return {
    ok: true,
    enabled,
    globs,
    task_id: active?.task_id ?? null,
    sealed_at: active?.sealed_at ?? null,
    control_targets: active?.control ? Object.keys(active.control).length : 0,
    sealed_fixtures: active?.fixtures ? Object.keys(active.fixtures).length : 0,
    fixtures: active?.fixtures ? Object.keys(active.fixtures) : [],
    acceptance_oracles: Object.keys(oracles).sort(),
    stokes_seals: Object.keys(stokesSeals).sort(),
    ...(Object.keys(stokesSeals).length ? { stokes_manifests: stokesSeals } : {}),
    tamper_events: active?.tamper_events ?? [],
  };
}

export function captureTaskSeal(root, taskId = null) {
  const existingRes = readSealStateResult(root);
  if (existingRes.status === 'corrupt') {
    const p = corruptSealPayload(root, existingRes.file, existingRes.reason);
    throw sealError(p.error, {
      corrupt: true,
      tampered: p.tampered,
      control_tampered: p.control_tampered,
      fix: p.fix,
    });
  }
  const existing = existingRes.state;
  if (existing?.active_seal) {
    const check = verifyRepoSeal(root, {
      taskId: taskId ? String(taskId) : (existing.active_seal.task_id ?? null),
      consumeOverrides: false,
    });
    if (!check.ok) {
      throw sealError(check.error, {
        ...(check.corrupt ? { corrupt: true } : {}),
        tampered: check.tampered,
        control_tampered: check.control_tampered,
        fixture_tampered: check.fixture_tampered,
        oracle_tampered: check.oracle_tampered,
        stokes_tampered: check.stokes_tampered,
        fix: check.fix,
      });
    }
  }
  const globs = effectiveSealGlobs(root, existing);
  const existingOracles = {
    ...normalizeAcceptanceOraclesMap(existing?.acceptance_oracles),
    ...normalizeAcceptanceOraclesMap(existing?.active_seal?.acceptance_oracles),
  };
  const existingStokes = collectStokesSeals(existing);
  const liveControl = snapshotControlPlane(root);
  const control = existing?.active_seal?.control
    ? { ...liveControl, ...existing.active_seal.control }
    : liveControl;
  // Preserve already-sealed fixture hashes verbatim so an active override or task re-start
  // cannot launder modified fixtures into the baseline.
  const fixtures = existing?.active_seal?.fixtures
    ? { ...existing.active_seal.fixtures }
    : snapshotFixtures(root, globs);
  const oracleBaseHead = existing?.active_seal?.oracle_base_head ?? null;
  const next = {
    version: 1,
    enabled: Boolean(existing?.enabled),
    globs: existing?.globs ?? [],
    ...(Object.keys(existingOracles).length ? { acceptance_oracles: existingOracles } : {}),
    ...(Object.keys(existingStokes).length ? { stokes_seals: existingStokes } : {}),
    active_seal: {
      task_id: taskId ? String(taskId) : null,
      sealed_at: new Date().toISOString(),
      ...(oracleBaseHead ? { oracle_base_head: oracleBaseHead } : {}),
      control,
      fixtures,
      ...(Object.keys(existingOracles).length ? { acceptance_oracles: existingOracles } : {}),
      ...(Object.keys(existingStokes).length ? { stokes_seals: existingStokes } : {}),
      control_tampered: [],
      stokes_tampered: [],
      tamper_events: Array.isArray(existing?.active_seal?.tamper_events) ? existing.active_seal.tamper_events.slice(-20) : [],
    },
  };
  writeSealState(root, next);
  return next;
}

export function verifyLedgerSeal(root, { beforeRoadmapSha, beforeArchiveSha, checkArchive = true, latch = true } = {}) {
  const res = readSealStateResult(root);
  if (res.status === 'missing') return { ok: true, missing: true, roadmapSha: null, archiveSha: null };
  if (res.status === 'corrupt') return corruptSealPayload(root, res.file, res.reason);
  const state = res.state;
  const ledgerRoot = resolve(resolveLedgerRoot(root));
  const liveRoadmap = beforeRoadmapSha !== undefined ? beforeRoadmapSha : hashFileOrNull(join(ledgerRoot, 'ROADMAP.jsonl'));
  const liveArchive =
    beforeArchiveSha !== undefined ? beforeArchiveSha : hashFileOrNull(join(ledgerRoot, '.foundry', 'archive.jsonl'));
  const control = state.active_seal.control;
  const latched = Array.isArray(state.active_seal.control_tampered) ? state.active_seal.control_tampered : [];
  const bad = [];

  if (latched.includes('ROADMAP.jsonl') || (Object.hasOwn(control, 'ROADMAP.jsonl') && control['ROADMAP.jsonl'] !== liveRoadmap)) {
    bad.push('ROADMAP.jsonl');
  }
  if (
    checkArchive &&
    (latched.includes('.foundry/archive.jsonl') ||
      (Object.hasOwn(control, '.foundry/archive.jsonl') && control['.foundry/archive.jsonl'] !== liveArchive))
  ) {
    bad.push('.foundry/archive.jsonl');
  }
  if (bad.length > 0) {
    const mergedLatched = [...new Set([...latched, ...bad])].sort();
    if (latch) {
      state.active_seal.control_tampered = mergedLatched;
      state.active_seal.tamper_events = [
        ...(state.active_seal.tamper_events ?? []),
        { targets: bad, command: 'refreshLedgerSeal', at: new Date().toISOString() },
      ].slice(-20);
      writeSealState(root, state);
    }
    return {
      ok: false,
      code: 'SEALED_STATE_TAMPERED',
      enabled: Boolean(state.enabled || effectiveSealGlobs(root, state).length > 0),
      tampered: bad,
      control_tampered: mergedLatched,
      fixture_tampered: [],
      error: `Sealed ledger files were modified outside Foundry before ledger refresh: ${bad.join(', ')}`,
      fix: `Restore tampered control-plane files (${bad.join(', ')}) and ask the owner to re-run foundry seal in their terminal.`,
    };
  }
  return { ok: true, missing: false, roadmapSha: liveRoadmap, archiveSha: liveArchive };
}

export function refreshLedgerSeal(root, { beforeRoadmapSha, beforeArchiveSha, checkArchive = true } = {}) {
  const check = verifyLedgerSeal(root, { beforeRoadmapSha, beforeArchiveSha, checkArchive, latch: true });
  if (!check.ok) {
    throw sealError(check.error, {
      ...(check.corrupt ? { corrupt: true } : {}),
      tampered: check.tampered,
      control_tampered: check.control_tampered,
      fix: check.fix,
    });
  }
  if (check.missing) return { ok: true, refreshed: false };
  const res = readSealStateResult(root);
  if (res.status !== 'ok') return { ok: true, refreshed: false };
  const state = res.state;
  const ledgerRoot = resolve(resolveLedgerRoot(root));
  state.active_seal.control['ROADMAP.jsonl'] = hashFileOrNull(join(ledgerRoot, 'ROADMAP.jsonl'));
  state.active_seal.control['.foundry/archive.jsonl'] = hashFileOrNull(join(ledgerRoot, '.foundry', 'archive.jsonl'));
  writeSealState(root, state);
  return { ok: true, refreshed: true };
}

export function clearTaskSeal(root, taskId = undefined) {
  const res = readSealStateResult(root);
  if (res.status !== 'ok') return;
  const state = res.state;
  const globs = effectiveSealGlobs(root, state);
  const explicitTaskId = taskId !== undefined && taskId !== null && String(taskId).trim() ? String(taskId).trim() : null;
  const activeTaskId =
    state.active_seal?.task_id !== undefined && state.active_seal?.task_id !== null && String(state.active_seal.task_id).trim()
      ? String(state.active_seal.task_id).trim()
      : null;
  const targetTaskId = taskId === undefined ? activeTaskId : explicitTaskId;

  const existingStokes = collectStokesSeals(state);
  const remainingStokes = {};
  const clearedStokesPaths = new Set();
  for (const [rel, rec] of Object.entries(existingStokes)) {
    const recTaskId = rec.task_id;
    const shouldClear =
      targetTaskId !== null
        ? recTaskId !== null && String(recTaskId) === targetTaskId
        : recTaskId === null && rec.provenance === 'agent-write-once';
    if (shouldClear) clearedStokesPaths.add(rel);
    else remainingStokes[rel] = rec;
  }

  // Closing a different task than the currently active seal (e.g. concurrent worktree tasks):
  // prune only the closed task's Stokes seals without touching the other active task's baseline.
  if (explicitTaskId !== null && activeTaskId !== null && activeTaskId !== explicitTaskId) {
    if (Object.keys(remainingStokes).length) {
      state.stokes_seals = remainingStokes;
      state.active_seal.stokes_seals = remainingStokes;
    } else {
      delete state.stokes_seals;
      delete state.active_seal.stokes_seals;
    }
    if (Array.isArray(state.active_seal.stokes_tampered)) {
      state.active_seal.stokes_tampered = state.active_seal.stokes_tampered.filter((p) => !clearedStokesPaths.has(p));
    }
    writeSealState(root, state);
    return;
  }

  const remainingOracles =
    targetTaskId === null && activeTaskId !== null
      ? {
          ...normalizeAcceptanceOraclesMap(state?.acceptance_oracles),
          ...normalizeAcceptanceOraclesMap(state?.active_seal?.acceptance_oracles),
        }
      : {};
  if (Object.keys(remainingOracles).length) state.acceptance_oracles = remainingOracles;
  else delete state.acceptance_oracles;

  if (Object.keys(remainingStokes).length) state.stokes_seals = remainingStokes;
  else delete state.stokes_seals;

  const remainingStokesTampered = Array.isArray(state.active_seal?.stokes_tampered)
    ? state.active_seal.stokes_tampered.filter((p) => !clearedStokesPaths.has(p) && Object.hasOwn(remainingStokes, p))
    : [];

  if (
    state.enabled ||
    globs.length > 0 ||
    Object.keys(remainingStokes).length > 0 ||
    Object.keys(remainingOracles).length > 0
  ) {
    state.active_seal = {
      task_id: targetTaskId === null && activeTaskId !== null ? activeTaskId : null,
      sealed_at: new Date().toISOString(),
      control: snapshotControlPlane(root),
      fixtures: snapshotFixtures(root, globs),
      ...(Object.keys(remainingOracles).length ? { acceptance_oracles: remainingOracles } : {}),
      ...(Object.keys(remainingStokes).length ? { stokes_seals: remainingStokes } : {}),
      control_tampered: [],
      stokes_tampered: remainingStokesTampered,
      tamper_events: [],
    };
    writeSealState(root, state);
  } else {
    rmSync(sealFilePath(root), { force: true });
  }
}

function diffControlAndFixtures(root, state, { taskId = null, checkControl = true, consumeOverrides = false } = {}) {
  const active = state?.active_seal;
  if (!active) return { controlTampered: [], fixtureTampered: [], oracleTampered: [], stokesTampered: [] };

  const controlTampered = [];
  if (checkControl && active.control) {
    const liveControl = snapshotControlPlane(root);
    const allKeys = new Set([...Object.keys(active.control), ...Object.keys(liveControl)]);
    for (const key of [...allKeys].sort()) {
      const fallbackKey = key.startsWith('worktree:') ? key.slice('worktree:'.length) : null;
      const expected = Object.hasOwn(active.control, key)
        ? active.control[key]
        : (fallbackKey && Object.hasOwn(active.control, fallbackKey) ? active.control[fallbackKey] : null);
      const actual = Object.hasOwn(liveControl, key)
        ? liveControl[key]
        : (fallbackKey && Object.hasOwn(liveControl, fallbackKey) ? liveControl[fallbackKey] : null);
      if (expected !== actual) controlTampered.push(key);
    }
  }

  const fixtureTampered = [];
  const globs = effectiveSealGlobs(root, state);
  if (globs.length > 0) {
    const checkoutRoot = resolve(resolveCheckoutRoot(root));
    const expectedFixtures = active.fixtures ?? {};
    const liveFixtures = snapshotFixtures(root, globs);
    const allPaths = new Set([...Object.keys(expectedFixtures), ...Object.keys(liveFixtures)]);
    for (const rel of [...allPaths].sort()) {
      const exp = Object.hasOwn(expectedFixtures, rel) ? expectedFixtures[rel] : null;
      const act = Object.hasOwn(liveFixtures, rel) ? liveFixtures[rel] : null;
      if (exp !== act) {
        if (
          isCheckAllowed('seal', {
            root: checkoutRoot,
            relFile: rel,
            taskId: taskId ?? active.task_id ?? null,
            consume: consumeOverrides,
          })
        ) {
          continue;
        }
        fixtureTampered.push(rel);
      }
    }
  }

  const oracleTampered = [];
  const oracles = {
    ...normalizeAcceptanceOraclesMap(state?.acceptance_oracles),
    ...normalizeAcceptanceOraclesMap(active.acceptance_oracles),
  };
  if (Object.keys(oracles).length > 0) {
    const checkoutRoot = resolve(resolveCheckoutRoot(root));
    for (const rel of Object.keys(oracles).sort()) {
      const exp = oracles[rel];
      const act = hashFileOrNull(join(checkoutRoot, rel));
      if (exp !== act) oracleTampered.push(rel);
    }
  }

  const stokesTampered = [];
  const stokesSeals = collectStokesSeals(state);
  if (Object.keys(stokesSeals).length > 0) {
    const checkoutRoot = resolve(resolveCheckoutRoot(root));
    for (const rel of Object.keys(stokesSeals).sort()) {
      const exp = stokesSeals[rel].file_sha256;
      const act = hashFileOrNull(join(checkoutRoot, rel));
      if (exp !== act) stokesTampered.push(rel);
    }
  }

  return { controlTampered, fixtureTampered, oracleTampered, stokesTampered };
}

export function recordPostToolSealCheck(root, task = null, command = '', { tool = null, onlyWhenFixtures = false } = {}) {
  const res = readSealStateResult(root);
  if (res.status === 'missing') return '';
  const actor = tool ? `${tool} edit` : 'shell command';
  if (res.status === 'corrupt') {
    return `[FOUNDRY SEAL] SEALED_STATE_TAMPERED: seal state file is corrupt or unreadable after ${actor}. Ask the owner to inspect and re-run foundry seal before closing.`;
  }
  const state = res.state;
  if (onlyWhenFixtures && !hasSealedFixturesConfigured(root, state)) return '';
  const { controlTampered, fixtureTampered, oracleTampered, stokesTampered } = diffControlAndFixtures(root, state, {
    taskId: task?.id ?? state.active_seal.task_id ?? null,
    checkControl: true,
    consumeOverrides: false,
  });
  const targets = [...new Set([...controlTampered, ...fixtureTampered, ...oracleTampered, ...stokesTampered])];
  if (!targets.length) return '';

  const latchedControl = new Set([...(state.active_seal.control_tampered ?? []), ...controlTampered, ...oracleTampered]);
  state.active_seal.control_tampered = [...latchedControl];
  const latchedStokes = new Set([...(state.active_seal.stokes_tampered ?? []), ...stokesTampered]);
  if (latchedStokes.size) state.active_seal.stokes_tampered = [...latchedStokes].sort();
  state.active_seal.tamper_events = [
    ...(state.active_seal.tamper_events ?? []),
    { targets, command: String(command || '').slice(0, 160), at: new Date().toISOString() },
  ].slice(-20);
  writeSealState(root, state);

  return `[FOUNDRY SEAL] SEALED_STATE_TAMPERED: unauthorized modification of ${targets.join(', ')} detected after ${actor}. Restore sealed files or ask the owner before closing.`;
}

export function verifyRepoSeal(root, { taskId = null, consumeOverrides = false, directCheck = false } = {}) {
  const res = readSealStateResult(root);
  if (res.status === 'corrupt') {
    return corruptSealPayload(root, res.file, res.reason);
  }
  const state = res.state;
  const globs = effectiveSealGlobs(root, state);
  const oracles = {
    ...normalizeAcceptanceOraclesMap(state?.acceptance_oracles),
    ...normalizeAcceptanceOraclesMap(state?.active_seal?.acceptance_oracles),
  };
  const stokesSeals = collectStokesSeals(state);
  const enabled = Boolean(
    state?.enabled || globs.length > 0 || Object.keys(oracles).length > 0 || Object.keys(stokesSeals).length > 0
  );
  if (!state?.active_seal) {
    if (globs.length > 0 && directCheck) {
      return {
        ok: true,
        enabled: true,
        globs,
        tampered: [],
        control_tampered: [],
        fixture_tampered: [],
        oracle_tampered: [],
        stokes_tampered: [],
      };
    }
    return {
      ok: true,
      enabled,
      globs,
      tampered: [],
      control_tampered: [],
      fixture_tampered: [],
      oracle_tampered: [],
      stokes_tampered: [],
    };
  }

  const latchedControl = Array.isArray(state.active_seal.control_tampered) ? state.active_seal.control_tampered : [];
  const latchedStokes = Array.isArray(state.active_seal.stokes_tampered) ? state.active_seal.stokes_tampered : [];
  // Always verify live control-plane hashes whenever active_seal.control exists so hosts
  // without PostToolUseFailure (Codex, Antigravity) cannot bypass sealing in a failing step.
  const checkControl = Boolean(state.active_seal.control && typeof state.active_seal.control === 'object');
  const {
    controlTampered: liveControlTampered,
    fixtureTampered,
    oracleTampered,
    stokesTampered: liveStokesTampered,
  } = diffControlAndFixtures(root, state, {
    taskId: taskId ?? state.active_seal.task_id ?? null,
    checkControl,
    consumeOverrides,
  });

  const allControlTampered = [...new Set([...latchedControl, ...liveControlTampered])].sort();
  const allStokesTampered = [...new Set([...latchedStokes, ...liveStokesTampered])].sort();
  const tampered = [...new Set([...allControlTampered, ...fixtureTampered, ...oracleTampered, ...allStokesTampered])];
  if (!tampered.length) {
    return {
      ok: true,
      enabled,
      globs,
      tampered: [],
      control_tampered: [],
      fixture_tampered: [],
      oracle_tampered: [],
      stokes_tampered: [],
    };
  }

  return {
    ok: false,
    code: 'SEALED_STATE_TAMPERED',
    enabled,
    globs,
    tampered,
    control_tampered: allControlTampered,
    fixture_tampered: fixtureTampered,
    oracle_tampered: oracleTampered,
    stokes_tampered: allStokesTampered,
    error:
      allStokesTampered.length > 0
        ? `Sealed control-plane, acceptance-oracle, Stokes-manifest, or golden-fixture files were modified: ${tampered.join(', ')}`
        : `Sealed control-plane, acceptance-oracle, or golden-fixture files were modified: ${tampered.join(', ')}`,
    fix:
      allStokesTampered.length > 0
        ? `Restore sealed Stokes manifest files (${allStokesTampered.join(', ')}) and fix the implementation to pass them, or ask the owner to re-seal via foundry seal --stokes in their terminal.`
        : oracleTampered.length > 0
          ? `Restore owner-sealed acceptance oracle files (${oracleTampered.join(', ')}) and fix the implementation to pass them, or ask the owner to re-run foundry seal --accept in their terminal.`
          : allControlTampered.length > 0
            ? `Restore tampered control-plane files (${allControlTampered.join(', ')}) and ask the owner to re-run foundry seal in their terminal.`
            : `Restore sealed fixture files (${fixtureTampered.join(', ')}) to their sealed contents, or ask the owner to run foundry allow seal --file ${fixtureTampered[0]} --why "<reason>" in their terminal.`,
  };
}
