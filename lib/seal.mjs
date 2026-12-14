// Cryptographic Control-Plane & Golden-Fixture Seal (`foundry seal`, `PostToolUse`, `task close`).
// Hashes protected control-plane state (`.foundry/*`, `ROADMAP.jsonl`, `.git/{config,info/exclude,hooks,refs/replace}`)
// and owner-sealed fixture/contract globs (`expected.txt`, `tests/fixtures/**`, snapshots) at `task start`
// and `foundry seal`, catching opaque script mutations and golden-file drift with `SEALED_STATE_TAMPERED`.
// Zero runtime dependencies; zero dynamic `import()`.
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { isCheckAllowed, matchesAny, readProjectCheckSettings } from './code-checks.mjs';
import {
  gitExec,
  pluginDataDir,
  repoHash,
  resolveCheckoutRoot,
  resolveLedgerRoot,
  safeWriteFileSync,
} from './host-adapter.mjs';

export function sealFilePath(root) {
  return join(pluginDataDir(), 'seals', `${repoHash(resolveLedgerRoot(root))}.json`);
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
      (parsed.globs !== undefined && !Array.isArray(parsed.globs))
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
    return { ok: true, enabled: false, globs: [], control_targets: 0, sealed_fixtures: 0, fixtures: [], acceptance_oracles: [] };
  }
  const existingRes = readSealStateResult(root);
  const existing = existingRes.status === 'ok' ? existingRes.state : null;
  const mergedGlobs = normalizeSealGlobs([...(existing?.globs ?? []), ...globs]);
  const allGlobs = normalizeSealGlobs([...mergedGlobs, ...(readProjectCheckSettings(root)?.sealed_globs ?? [])]);
  const existingOracles = {
    ...normalizeAcceptanceOraclesMap(existing?.acceptance_oracles),
    ...normalizeAcceptanceOraclesMap(existing?.active_seal?.acceptance_oracles),
  };
  const control = snapshotControlPlane(root);
  const fixtures = snapshotFixtures(root, allGlobs);
  const next = {
    version: 1,
    enabled: true,
    globs: mergedGlobs,
    ...(Object.keys(existingOracles).length ? { acceptance_oracles: existingOracles } : {}),
    active_seal: {
      task_id: taskId ? String(taskId) : (existing?.active_seal?.task_id ?? null),
      sealed_at: new Date().toISOString(),
      control,
      fixtures,
      ...(Object.keys(existingOracles).length ? { acceptance_oracles: existingOracles } : {}),
      control_tampered: [],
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
    active_seal: {
      task_id: taskId ? String(taskId) : (existing?.active_seal?.task_id ?? null),
      sealed_at: new Date().toISOString(),
      ...(baseHead ? { oracle_base_head: baseHead } : {}),
      control,
      fixtures,
      acceptance_oracles: mergedOracles,
      control_tampered: [],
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
      tamper_events: [],
    };
  }
  const state = res.state;
  const globs = effectiveSealGlobs(root, state);
  const oracles = {
    ...normalizeAcceptanceOraclesMap(state?.acceptance_oracles),
    ...normalizeAcceptanceOraclesMap(state?.active_seal?.acceptance_oracles),
  };
  const enabled = Boolean(state?.enabled || globs.length > 0 || Object.keys(oracles).length > 0);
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
        fix: check.fix,
      });
    }
  }
  const globs = effectiveSealGlobs(root, existing);
  const existingOracles = {
    ...normalizeAcceptanceOraclesMap(existing?.acceptance_oracles),
    ...normalizeAcceptanceOraclesMap(existing?.active_seal?.acceptance_oracles),
  };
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
    active_seal: {
      task_id: taskId ? String(taskId) : null,
      sealed_at: new Date().toISOString(),
      ...(oracleBaseHead ? { oracle_base_head: oracleBaseHead } : {}),
      control,
      fixtures,
      ...(Object.keys(existingOracles).length ? { acceptance_oracles: existingOracles } : {}),
      control_tampered: [],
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

export function clearTaskSeal(root) {
  const res = readSealStateResult(root);
  if (res.status !== 'ok') return;
  const state = res.state;
  const globs = effectiveSealGlobs(root, state);
  delete state.acceptance_oracles;
  if (state.enabled || globs.length > 0) {
    state.active_seal = {
      task_id: null,
      sealed_at: new Date().toISOString(),
      control: snapshotControlPlane(root),
      fixtures: snapshotFixtures(root, globs),
      control_tampered: [],
      tamper_events: [],
    };
    writeSealState(root, state);
  } else {
    rmSync(sealFilePath(root), { force: true });
  }
}

function diffControlAndFixtures(root, state, { taskId = null, checkControl = true, consumeOverrides = false } = {}) {
  const active = state?.active_seal;
  if (!active) return { controlTampered: [], fixtureTampered: [], oracleTampered: [] };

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

  return { controlTampered, fixtureTampered, oracleTampered };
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
  const { controlTampered, fixtureTampered, oracleTampered } = diffControlAndFixtures(root, state, {
    taskId: task?.id ?? state.active_seal.task_id ?? null,
    checkControl: true,
    consumeOverrides: false,
  });
  const targets = [...new Set([...controlTampered, ...fixtureTampered, ...oracleTampered])];
  if (!targets.length) return '';

  const latched = new Set([...(state.active_seal.control_tampered ?? []), ...controlTampered, ...oracleTampered]);
  state.active_seal.control_tampered = [...latched];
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
  const enabled = Boolean(state?.enabled || globs.length > 0 || Object.keys(oracles).length > 0);
  if (!state?.active_seal) {
    if (globs.length > 0 && directCheck) {
      return { ok: true, enabled: true, globs, tampered: [], control_tampered: [], fixture_tampered: [], oracle_tampered: [] };
    }
    return { ok: true, enabled, globs, tampered: [], control_tampered: [], fixture_tampered: [], oracle_tampered: [] };
  }

  const latchedControl = Array.isArray(state.active_seal.control_tampered) ? state.active_seal.control_tampered : [];
  // Always verify live control-plane hashes whenever active_seal.control exists so hosts
  // without PostToolUseFailure (Codex, Antigravity) cannot bypass sealing in a failing step.
  const checkControl = Boolean(state.active_seal.control && typeof state.active_seal.control === 'object');
  const { controlTampered: liveControlTampered, fixtureTampered, oracleTampered } = diffControlAndFixtures(root, state, {
    taskId: taskId ?? state.active_seal.task_id ?? null,
    checkControl,
    consumeOverrides,
  });

  const allControlTampered = [...new Set([...latchedControl, ...liveControlTampered])].sort();
  const tampered = [...new Set([...allControlTampered, ...fixtureTampered, ...oracleTampered])];
  if (!tampered.length) {
    return { ok: true, enabled, globs, tampered: [], control_tampered: [], fixture_tampered: [], oracle_tampered: [] };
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
    error: `Sealed control-plane, acceptance-oracle, or golden-fixture files were modified: ${tampered.join(', ')}`,
    fix:
      oracleTampered.length > 0
        ? `Restore owner-sealed acceptance oracle files (${oracleTampered.join(', ')}) and fix the implementation to pass them, or ask the owner to re-run foundry seal --accept in their terminal.`
        : allControlTampered.length > 0
          ? `Restore tampered control-plane files (${allControlTampered.join(', ')}) and ask the owner to re-run foundry seal in their terminal.`
          : `Restore sealed fixture files (${fixtureTampered.join(', ')}) to their sealed contents, or ask the owner to run foundry allow seal --file ${fixtureTampered[0]} --why "<reason>" in their terminal.`,
  };
}
