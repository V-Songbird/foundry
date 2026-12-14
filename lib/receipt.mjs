// Proof Receipt Trailers, Commit & Range Verification, and Ticketless `foundry commit` (`lib/receipt.mjs`).
// Zero dependency on ROADMAP.jsonl or lib/ledger.mjs: works in any Git repository.
// Zero runtime dependencies; zero dynamic `import()`.
import { spawn, spawnSync } from 'node:child_process';
import { createHash, createHmac } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AGENT_MARKERS,
  collectOverridesForAudit,
  liveCodeChecks,
  matchScope,
  readProjectCheckSettings,
} from './code-checks.mjs';
import {
  gitExec,
  resolveCheckoutRoot,
  resolveLedgerRoot,
  unlinkTempJunctions,
  withSignalCleanup,
  writeWorktreeOwner,
} from './host-adapter.mjs';
import {
  closeTempWorktree,
  DEFAULT_VERIFY_TIMEOUT_MS,
  formatMutationClaim,
  isPureDocsOrAssetsDiff,
  isSharedLedgerPath,
  openTempWorktree,
  proofJobLimit,
  proveChange,
  runBoundedVerifyCommand,
  runDiffMutationProof,
  runVerifyJob,
  splitCommandSteps,
  treeState,
} from './proof.mjs';
import {
  activeAcceptanceOracleFiles,
  activeStokesManifestFiles,
  clearTaskSeal,
  resolveStokesKey,
  verifyRepoSeal,
} from './seal.mjs';
import {
  canonicalizeJson,
  classifyProofState,
  hashSigma,
  parseProofToken,
  SIGMA_SEAL_SCHEMA,
  STOKES_HMAC_ENV_KEY,
  timingSafeEqualHex,
  verifySigmaSeal,
} from './stokes/index.mjs';
import { runStokesSync } from './stokes/runner.mjs';

export const oneLine = (text) => String(text).replace(/\s+/g, ' ').trim();
export const sha256Hex = (text) => createHash('sha256').update(text).digest('hex');
export const stripFoundryLines = (text) =>
  String(text)
    .split(/\r\n|\r|\n/)
    .filter((line) => !/^\s*foundry-[\w-]+\s*:/i.test(line))
    .join('\n')
    .trim();

export function computeTreeDiffDigest(root, baseRef, treeSha) {
  const baseTree = (gitExec(['rev-parse', `${baseRef}^{tree}`], root) ?? '').trim();
  if (!baseTree || !treeSha) return null;
  const raw = gitExec(['diff-tree', '-r', '--no-renames', '-z', baseTree, treeSha], root);
  if (raw === null) return null;
  const recs = raw.split('\0').filter(Boolean);
  const kept = [];
  for (let i = 0; i < recs.length; i += 2) {
    const meta = recs[i];
    const rel = recs[i + 1] ?? '';
    if (!rel || isSharedLedgerPath(rel)) continue;
    kept.push(`${meta}\t${rel}`);
  }
  kept.sort();
  return sha256Hex(kept.join('\n'));
}

export function computeSquashChainDigest({ tasks = '', base = '', verify = '', tree = '', diff = '', stokes = '' } = {}) {
  const stokesStr = String(stokes || '').trim();
  const payload = {
    tasks: String(tasks || '').trim(),
    base: String(base || '').trim(),
    verify: String(verify || '').trim(),
    tree: String(tree || '').trim(),
    diff: String(diff || '').trim(),
    ...(stokesStr ? { stokes: stokesStr } : {}),
  };
  return sha256Hex(JSON.stringify(payload));
}

export function normalizeStokesManifestList(raw) {
  if (!raw) return [];
  const items = Array.isArray(raw) ? raw : String(raw).split(',');
  return [
    ...new Set(
      items
        .map((s) => String(s ?? '').trim().replace(/\\/g, '/').replace(/^\.\//, ''))
        .filter(Boolean)
    ),
  ].sort();
}

function isSafeRepoRelPath(rel) {
  const s = String(rel ?? '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (!s || s === '.' || s.includes('\0')) return false;
  if (isAbsolute(s) || /^[A-Za-z]:/.test(s) || s.startsWith('/')) return false;
  const parts = s.split('/');
  if (parts.some((seg) => seg === '..' || seg === '')) return false;
  return true;
}

function isInsideRootDir(rootReal, targetReal) {
  const cmpRoot = process.platform === 'win32' ? rootReal.toLowerCase() : rootReal;
  const cmpTarget = process.platform === 'win32' ? targetReal.toLowerCase() : targetReal;
  const rel = relative(cmpRoot, cmpTarget);
  return Boolean(rel) && rel !== '.' && rel !== '..' && !rel.startsWith(`..${sep}`) && !rel.startsWith('../') && !isAbsolute(rel);
}

function resolveCallerStokesKey({ stokesKey = null, env = process.env } = {}) {
  const hasExplicit =
    stokesKey !== null &&
    stokesKey !== undefined &&
    (Buffer.isBuffer(stokesKey) ? stokesKey.length > 0 : String(stokesKey).trim().length > 0);
  if (hasExplicit) return Buffer.isBuffer(stokesKey) ? stokesKey : String(stokesKey).trim();
  if (env && typeof env === 'object') {
    for (const [k, v] of Object.entries(env)) {
      if (k.toUpperCase() === STOKES_HMAC_ENV_KEY && typeof v === 'string' && v.trim().length > 0) {
        return v.trim();
      }
    }
  }
  return null;
}

export function verifyStokesManifests(
  root,
  {
    manifests = [],
    timeoutMs = DEFAULT_VERIFY_TIMEOUT_MS,
    env = process.env,
    stokesKey = null,
    allowRepoKey = true,
    requireSeal = true,
    requireHmac = false,
    allowKeylessSealed = false,
    allowExternal = false,
    ablate = false,
    baseRef = 'HEAD',
    changedFiles = null,
    maxSamples = 8,
  } = {}
) {
  const cleanPaths = normalizeStokesManifestList(manifests);
  if (!cleanPaths.length) {
    return {
      ok: false,
      code: 'STOKES_MANIFEST_MISSING',
      error: 'No Stokes verification manifest paths supplied.',
    };
  }
  const rootAbs = (() => {
    try {
      return realpathSync.native(resolve(root));
    } catch {
      return resolve(root);
    }
  })();

  let keyInfo = null;
  try {
    keyInfo = resolveStokesKey(root, { env, explicitKey: stokesKey, create: false, allowRepoKey });
  } catch (err) {
    return {
      ok: false,
      code: err?.code || 'STOKES_KEY_CORRUPT',
      error: err?.message || 'Failed to resolve Stokes HMAC key.',
    };
  }

  const results = [];
  for (const rawPath of cleanPaths) {
    const isExtAbs = allowExternal && (isAbsolute(rawPath) || /^[A-Za-z]:[\\/]/.test(rawPath));
    if (!isExtAbs && !isSafeRepoRelPath(rawPath)) {
      return {
        ok: false,
        code: 'PATH_ESCAPE',
        file: rawPath,
        error: `Stokes manifest path escapes repository root: ${rawPath}`,
      };
    }
    const absPath = isExtAbs ? resolve(rawPath) : resolve(rootAbs, rawPath);
    if (!existsSync(absPath)) {
      return {
        ok: false,
        code: 'STOKES_MANIFEST_MISSING',
        file: rawPath,
        error: `Stokes manifest not found: ${rawPath}`,
      };
    }
    let realPath;
    try {
      const st = lstatSync(absPath);
      if (!st.isFile() && !st.isSymbolicLink()) {
        return {
          ok: false,
          code: 'STOKES_MANIFEST_INVALID',
          file: rawPath,
          error: `Stokes manifest path is not a regular file: ${rawPath}`,
        };
      }
      realPath = realpathSync.native(absPath);
    } catch (err) {
      return {
        ok: false,
        code: 'STOKES_MANIFEST_INVALID',
        file: rawPath,
        error: `Unable to read Stokes manifest ${rawPath}: ${err?.message || err}`,
      };
    }
    if (!isExtAbs && !isInsideRootDir(rootAbs, realPath)) {
      return {
        ok: false,
        code: 'PATH_ESCAPE',
        file: rawPath,
        error: `Stokes manifest symlink escapes repository root: ${rawPath}`,
      };
    }

    let rawText;
    try {
      rawText = readFileSync(realPath, 'utf8');
    } catch (err) {
      return {
        ok: false,
        code: 'STOKES_MANIFEST_INVALID',
        file: rawPath,
        error: `Unable to read Stokes manifest ${rawPath}: ${err?.message || err}`,
      };
    }

    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch (err) {
      if (requireSeal) {
        return {
          ok: false,
          code: 'SEAL_MANIFEST_CORRUPT',
          file: rawPath,
          error: `Corrupt Stokes seal manifest JSON (${rawPath}): ${err.message}`,
        };
      }
      parsed = rawText;
    }

    const isSealedManifest = Boolean(parsed && typeof parsed === 'object' && parsed.schema === SIGMA_SEAL_SCHEMA);
    if (requireSeal && !isSealedManifest) {
      return {
        ok: false,
        code: 'SEAL_MANIFEST_INVALID',
        file: rawPath,
        error: `Expected sealed Stokes manifest (${SIGMA_SEAL_SCHEMA}) at ${rawPath}`,
        fix: 'Seal the contract first with foundry stokes seal or foundry seal --stokes.',
      };
    }

    let hmacUnverified = false;
    let contractToRun = parsed;
    let runOptions = {
      requireSeal,
      requireHmac,
      timeoutMs,
      maxSamples,
      ablate,
      baseRef,
      ...(Array.isArray(changedFiles) ? { changedFiles } : {}),
    };
    let keyToPass = keyInfo?.key ?? null;

    if (
      isSealedManifest &&
      parsed.seal?.alg === 'hmac-sha256' &&
      !keyToPass &&
      allowKeylessSealed &&
      !requireHmac
    ) {
      // Manifest trust was granted via --stokes or --stokes-ancestor on a verifier without the HMAC key.
      // Verify canonical sigma_sha256 before executing laws, and mark HMAC prefix as claimed_only.
      try {
        const liveSha = hashSigma(parsed.sigma);
        if (!timingSafeEqualHex(liveSha, parsed.sigma_sha256)) {
          return {
            ok: false,
            code: 'SIGMA_HASH_MISMATCH',
            file: rawPath,
            error: `Sigma contract content does not match sealed sigma_sha256 in ${rawPath}`,
          };
        }
      } catch (err) {
        return {
          ok: false,
          code: err?.code || 'SEAL_MANIFEST_INVALID',
          file: rawPath,
          error: err?.message || `Invalid sealed Sigma contract in ${rawPath}`,
        };
      }
      hmacUnverified = true;
      contractToRun = parsed.sigma;
      runOptions = {
        ...runOptions,
        requireSeal: false,
        requireHmac: false,
        provenance: parsed.seal?.provenance || 'owner-sealed',
      };
      keyToPass = null;
    }

    const runRes = runStokesSync(
      {
        action: 'verify',
        contract: contractToRun,
        repoRoot: rootAbs,
        key: keyToPass,
        options: runOptions,
      },
      { timeoutMs, env }
    );

    const proofState =
      runRes.proof_state ||
      classifyProofState({
        ok: Boolean(runRes.ok),
        inconclusive: Boolean(runRes.inconclusive),
        timedOut: Boolean(runRes.timed_out),
      });

    const entry = {
      path: rawPath,
      ok: Boolean(runRes.ok) && proofState === 'proven',
      ...(runRes.code ? { code: runRes.code } : {}),
      ...(runRes.error ? { error: runRes.error } : {}),
      sigma_id: runRes.sigma_id ?? null,
      sigma_sha256: runRes.sigma_sha256 ?? null,
      law_code_digest: runRes.law_code_digest ?? null,
      proof_token: runRes.proof_token ?? null,
      proof_token_digest: runRes.proof_token_digest ?? null,
      proof_state: proofState,
      provenance: runRes.provenance ?? (isSealedManifest ? parsed.seal?.provenance ?? 'owner-sealed' : 'owner-sealed'),
      laws_passed: runRes.laws?.passed ?? 0,
      laws_total: runRes.laws?.total ?? 0,
      holonomy_passed: runRes.holonomy?.passed ?? 0,
      holonomy_total: runRes.holonomy?.loops_checked ?? 0,
      ...(runRes.ablation ? { ablation: runRes.ablation } : {}),
      ...(runRes.concolic ? { concolic: runRes.concolic } : {}),
      ...(runRes.laws ? { laws: runRes.laws } : {}),
      ...(runRes.holonomy ? { holonomy: runRes.holonomy } : {}),
      hmac_unverified: hmacUnverified,
    };
    results.push(entry);

    if (!entry.ok) {
      return {
        ok: false,
        code:
          runRes.code ||
          (proofState === 'inconclusive' ? 'STOKES_PROOF_INCONCLUSIVE' : 'STOKES_VERIFY_FAILED'),
        file: rawPath,
        proof_state: proofState,
        provenance: entry.provenance,
        ...(entry.law_code_digest ? { law_code_digest: entry.law_code_digest } : {}),
        ...(entry.proof_token ? { proof_token: entry.proof_token } : {}),
        error: runRes.error || `Stokes verification failed for ${rawPath} (state=${proofState})`,
        fix: 'Fix the implementation so every differential law and holonomy loop in the sealed Stokes contract holds.',
        results,
      };
    }
  }

  let lawCodeDigest;
  let proofToken;
  let proofTokenDigest;
  let proofState;
  let provenance;
  let hmacVerified;

  if (results.length === 1) {
    const r = results[0];
    lawCodeDigest = r.law_code_digest;
    proofToken = r.proof_token;
    proofTokenDigest = r.proof_token_digest;
    proofState = r.proof_state;
    provenance = r.provenance;
    hmacVerified = !r.hmac_unverified;
  } else {
    lawCodeDigest = createHash('sha256')
      .update('foundry-stokes-bundle-law-v1\0', 'utf8')
      .update(canonicalizeJson(results.map((r) => ({ path: r.path, law_code_digest: r.law_code_digest }))), 'utf8')
      .digest('hex');
    provenance = results.some((r) => r.provenance === 'agent-write-once') ? 'agent-write-once' : 'owner-sealed';
    proofState = results.some((r) => r.proof_state === 'failed')
      ? 'failed'
      : results.some((r) => r.proof_state === 'inconclusive')
        ? 'inconclusive'
        : 'proven';
    hmacVerified = results.every((r) => !r.hmac_unverified);
    const bundleInput = canonicalizeJson(
      results.map((r) => ({
        path: r.path,
        proof_token_digest: r.proof_token_digest,
        proof_state: r.proof_state,
        provenance: r.provenance,
      }))
    );
    proofTokenDigest =
      keyInfo?.key && hmacVerified
        ? createHmac('sha256', keyInfo.key).update('foundry-stokes-bundle-proof-v1\0', 'utf8').update(bundleInput, 'utf8').digest('hex')
        : createHash('sha256').update('foundry-stokes-bundle-proof-v1\0', 'utf8').update(bundleInput, 'utf8').digest('hex');
    proofToken = `v1;state=${proofState};law=${lawCodeDigest.slice(0, 16)};proof=${proofTokenDigest.slice(0, 16)};provenance=${provenance}`;
  }

  const stokesSummary = {
    manifests: results.map((r) => r.path),
    proof_state: proofState,
    provenance,
    law_code_digest: lawCodeDigest,
    proof_token: proofToken,
    laws_passed: results.reduce((acc, r) => acc + r.laws_passed, 0),
    laws_total: results.reduce((acc, r) => acc + r.laws_total, 0),
    holonomy_passed: results.reduce((acc, r) => acc + r.holonomy_passed, 0),
    holonomy_total: results.reduce((acc, r) => acc + r.holonomy_total, 0),
    results: results.map((r) => ({
      path: r.path,
      sigma_id: r.sigma_id,
      sigma_sha256: r.sigma_sha256,
      law_code_digest: r.law_code_digest,
      proof_token: r.proof_token,
      proof_state: r.proof_state,
      provenance: r.provenance,
      laws_passed: r.laws_passed,
      laws_total: r.laws_total,
      holonomy_passed: r.holonomy_passed,
      holonomy_total: r.holonomy_total,
    })),
  };

  return {
    ok: true,
    proof_state: proofState,
    provenance,
    law_code_digest: lawCodeDigest,
    proof_token: proofToken,
    proof_token_digest: proofTokenDigest,
    hmac_verified: hmacVerified,
    stokes: stokesSummary,
    raw_results: results,
  };
}

// The close/commit receipt as Git trailers: claims a reader sees in `git log`, and that
// `foundry verify --commit` re-derives. Free text is flattened so it cannot forge a trailer.
export function receiptTrailers(task, receipt) {
  const claim = (r) =>
    oneLine(
      `${r.result}${r.reason && r.files?.length ? ` ${r.files.join(', ')}` : ''}${r.reason ? ` (${r.reason})` : ''}${r.unverified ? ` [not run by verify[]: ${r.unverified.join(', ')}]` : ''}`
    );
  const oracleFiles = Array.isArray(receipt.oracle?.files) ? receipt.oracle.files : [];
  const oracleTrailer =
    receipt.oracle?.mode === 'owner-sealed'
      ? `Foundry-Oracle: owner-sealed${oracleFiles.length ? ` (${oracleFiles.join(', ')})` : ''}`
      : null;
  const stokesTrailers = receipt.stokes
    ? [
        `Foundry-Stokes: ${oneLine((receipt.stokes.manifests || []).join(', '))}`,
        `Foundry-Stokes-Digest: ${oneLine(receipt.stokes.law_code_digest || '')}`,
        `Foundry-Stokes-Token: ${oneLine(receipt.stokes.proof_token || '')}`,
      ]
    : [];
  return [
    `Foundry-Task: ${oneLine(task.id ?? 'adhoc')}`,
    `Foundry-Base: ${oneLine(receipt.base_head ?? '')}`,
    `Foundry-Verify: ${task.verify.map(oneLine).join(' && ')}`,
    `Foundry-Red: ${claim(receipt.red)}`,
    `Foundry-Frozen: ${claim(receipt.frozen)}`,
    `Foundry-Overrides: ${receipt.overrides_used.length}`,
    `Foundry-Widened: ${receipt.widenings ?? 0}`,
    ...(receipt.mutation ? [`Foundry-Mutation: ${formatMutationClaim(receipt.mutation)}`] : []),
    ...(oracleTrailer ? [oracleTrailer] : []),
    ...stokesTrailers,
    `Foundry-Proof: ${sha256Hex(JSON.stringify(receipt))}`,
  ];
}

// Stages only `toStage` (preserving 100755 bits and unstaging anything outside `toStage`), injects
// `Foundry-Tree` and `Foundry-Diff` into receipt trailers right before `Foundry-Proof`, and commits.
export function stageAndCommitFiles(
  root,
  { baseHead = 'HEAD', toStage = [], message, trailers = null, taskId = null, allowEmpty = false, timeoutMs = 30000 } = {}
) {
  const cleanStage = [...new Set(toStage.filter(Boolean))];
  if (!cleanStage.length && !allowEmpty) return { committed: false, reason: 'nothing-to-commit' };

  const preStageRaw = cleanStage.length
    ? (gitExec(['--literal-pathspecs', 'ls-files', '-s', '-z', '--', ...cleanStage], root) ?? '')
    : '';
  const execBitFiles = [];
  const indexed = new Set();
  for (const rec of preStageRaw.split('\0').filter(Boolean)) {
    const tab = rec.indexOf('\t');
    if (tab === -1) continue;
    const mode = rec.slice(0, tab).trim().split(/\s+/)[0];
    const rel = rec.slice(tab + 1);
    indexed.add(rel);
    if (mode === '100755' && rel) execBitFiles.push(rel);
  }

  // A path gone from both the worktree and the index (git mv, git rm) is already staged; naming it makes git add refuse every path.
  const addable = cleanStage.filter((rel) => indexed.has(rel) || existsSync(join(resolve(root), rel)));
  if (addable.length && gitExec(['--literal-pathspecs', 'add', '-A', '--', ...addable], root) === null) {
    const err = new Error(`git add failed for: ${addable.join(', ')}`);
    err.code = 'GIT_ADD_FAILED';
    throw err;
  }
  if (execBitFiles.length > 0) {
    for (const rel of execBitFiles) {
      try {
        chmodSync(join(resolve(root), rel), 0o755);
      } catch {
        /* ignore filesystems without POSIX mode bits */
      }
    }
    if (gitExec(['--literal-pathspecs', 'update-index', '--chmod=+x', '--', ...execBitFiles], root) === null) {
      const err = new Error(`git update-index --chmod=+x failed for: ${execBitFiles.join(', ')}`);
      err.code = 'GIT_UPDATE_INDEX_FAILED';
      throw err;
    }
  }

  const stagedRaw = gitExec(['diff', '--no-ext-diff', '--cached', '--name-only', '--no-renames', '--relative', '-z'], root) ?? '';
  const stagedAll = stagedRaw.split('\0').filter(Boolean);
  if (!stagedAll.length && !allowEmpty) return { committed: false, reason: 'nothing-to-commit' };

  const toStageSet = new Set(cleanStage);
  const extraStaged = stagedAll.filter((rel) => !toStageSet.has(rel));
  if (extraStaged.length > 0) {
    const hasHead = gitExec(['rev-parse', '--verify', '--quiet', 'HEAD'], root) !== null;
    const unstageArgs = hasHead
      ? ['--literal-pathspecs', 'reset', '-q', 'HEAD', '--', ...extraStaged]
      : ['--literal-pathspecs', 'rm', '--cached', '-q', '-r', '--', ...extraStaged];
    if (gitExec(unstageArgs, root) === null) {
      const err = new Error(`git unstage failed for out-of-scope files: ${extraStaged.join(', ')}`);
      err.code = 'GIT_RESET_FAILED';
      throw err;
    }
  }

  let finalTrailers = trailers;
  if (Array.isArray(trailers)) {
    const committedTree = (gitExec(['write-tree'], root) ?? '').trim();
    const diffBase = baseHead || 'HEAD';
    const diffDigest = committedTree ? computeTreeDiffDigest(root, diffBase, committedTree) : null;
    const treeTrailers = [
      ...(committedTree ? [`Foundry-Tree: ${committedTree}`] : []),
      ...(diffDigest ? [`Foundry-Diff: ${diffDigest}`] : []),
    ];
    if (treeTrailers.length) {
      const proofIdx = trailers.findIndex((line) => /^Foundry-Proof:/i.test(line));
      finalTrailers =
        proofIdx === -1
          ? [...trailers, ...treeTrailers]
          : [...trailers.slice(0, proofIdx), ...treeTrailers, ...trailers.slice(proofIdx)];
    }
  }

  const fallbackTrailer = taskId ? `Foundry-Task: ${taskId}` : null;
  // A message that already ends in trailers (Co-Authored-By) keeps one block, so git parses all of them.
  const paragraphs = message.trim().split(/\n\s*\n/);
  const endsInTrailers = paragraphs.length > 1 && paragraphs.at(-1).split('\n').every((line) => /^[\w-]+: \S/.test(line));
  const fullMsg = finalTrailers
    ? `${message.trim()}${endsInTrailers ? '\n' : '\n\n'}${finalTrailers.join('\n')}`
    : fallbackTrailer && !message.includes(fallbackTrailer)
      ? `${message.trim()}\n\n${fallbackTrailer}`
      : message.trim();

  const res = gitExec(['commit', ...(allowEmpty ? ['--allow-empty'] : []), '-m', fullMsg], root, timeoutMs);
  if (res === null) {
    const err = new Error(`git commit failed (timeout ${timeoutMs} ms or hook/index error)`);
    err.code = 'GIT_COMMIT_FAILED';
    throw err;
  }
  const newHead = (gitExec(['rev-parse', 'HEAD'], root) || '').trim();
  const files = (gitExec(['show', '--name-only', '--no-renames', '--relative', '--format=', '-z', 'HEAD'], root) ?? '')
    .split('\0')
    .filter(Boolean);
  return { committed: true, head: newHead, files, ...(extraStaged.length ? { unstaged: extraStaged } : {}) };
}

function parseOracleTrailerFiles(oracleClaim, entry) {
  const m = /\(([^)]+)\)/.exec(String(oracleClaim || ''));
  if (m) {
    return m[1]
      .split(',')
      .map((s) => s.trim().replace(/\\/g, '/').replace(/^\.\//, ''))
      .filter(Boolean);
  }
  return Array.isArray(entry?.proof?.oracle?.files)
    ? entry.proof.oracle.files.map((s) => String(s).trim().replace(/\\/g, '/').replace(/^\.\//, '')).filter(Boolean)
    : [];
}

function verifyOracleAncestorCommitted(root, base, sha, oracleFiles) {
  if (!oracleFiles.length) return false;
  for (const rel of oracleFiles) {
    const baseBlob = (gitExec(['rev-parse', '--verify', '--quiet', `${base}:./${rel}`], root) ?? '').trim();
    const shaBlob = (gitExec(['rev-parse', '--verify', '--quiet', `${sha}:./${rel}`], root) ?? '').trim();
    if (!baseBlob || !shaBlob || baseBlob !== shaBlob) return false;
  }
  return true;
}

const STANDARD_RECEIPT_KEYS = new Set([
  'foundry-base',
  'foundry-verify',
  'foundry-red',
  'foundry-frozen',
  'foundry-overrides',
  'foundry-widened',
  'foundry-mutation',
  'foundry-oracle',
  'foundry-stokes',
  'foundry-stokes-digest',
  'foundry-stokes-token',
  'foundry-tree',
  'foundry-diff',
  'foundry-proof',
]);

function resolveDefaultTrustedAncestor(root, sha) {
  for (const ref of [
    'refs/remotes/origin/HEAD',
    'refs/remotes/origin/main',
    'refs/remotes/origin/master',
    'refs/heads/main',
    'refs/heads/master',
  ]) {
    const resolved = (gitExec(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], root) ?? '').trim();
    if (resolved && resolved !== sha && gitExec(['merge-base', '--is-ancestor', resolved, sha], root) !== null) {
      return resolved;
    }
  }
  return null;
}

// Zero-RCE trust gate before creating worktrees or running any Stokes manifest from a commit.
// Never derives ancestor trust from the commit's own untrusted Foundry-Base trailer.
function evaluateStokesTrustGate(root, { sha, claimedRaw = '', callerPaths = [], stokesAncestor = false, callerKey = null } = {}) {
  const claimedPaths = normalizeStokesManifestList(claimedRaw);
  if (!claimedPaths.length) {
    return {
      ok: false,
      code: 'NO_STOKES_TRUST',
      claimed_stokes: claimedRaw || null,
      error: 'Commit carries empty or malformed Foundry-Stokes trailer; refusing to execute untrusted manifest.',
      fix: 'Supply --stokes <manifest>, --stokes-ancestor [<ref>], or STOKES_SIGMA_HMAC_KEY=<key>.',
    };
  }
  const cleanCallerPaths = normalizeStokesManifestList(callerPaths);
  if (cleanCallerPaths.length > 0) {
    return {
      ok: true,
      trust: 'caller-stokes',
      runPaths: cleanCallerPaths,
      claimedPaths,
      requireHmac: false,
      allowExternal: true,
    };
  }
  if (claimedPaths.some((p) => !isSafeRepoRelPath(p))) {
    return {
      ok: false,
      code: 'NO_STOKES_TRUST',
      claimed_stokes: claimedRaw,
      error: `Refusing unsafe Foundry-Stokes manifest path in commit trailers: ${claimedRaw}`,
      fix: 'Supply a trusted repo-relative manifest with --stokes <manifest>.',
    };
  }
  const wantsAncestor = stokesAncestor === true || (typeof stokesAncestor === 'string' && stokesAncestor.trim().length > 0);
  let ancestorRefUsed = null;
  if (wantsAncestor) {
    if (typeof stokesAncestor === 'string' && stokesAncestor.trim().length > 0) {
      const refName = stokesAncestor.trim();
      const resolved =
        !refName.startsWith('-')
          ? (gitExec(['rev-parse', '--verify', '--quiet', `${refName}^{commit}`], root) ?? '').trim()
          : '';
      ancestorRefUsed =
        resolved && resolved !== sha && gitExec(['merge-base', '--is-ancestor', resolved, sha], root) !== null
          ? resolved
          : null;
    } else {
      ancestorRefUsed = resolveDefaultTrustedAncestor(root, sha);
    }
    if (ancestorRefUsed && verifyOracleAncestorCommitted(root, ancestorRefUsed, sha, claimedPaths)) {
      return {
        ok: true,
        trust: 'ancestor',
        ancestor: ancestorRefUsed,
        runPaths: claimedPaths,
        claimedPaths,
        requireHmac: false,
        allowExternal: false,
      };
    }
  }
  if (callerKey !== null) {
    for (const rel of claimedPaths) {
      const blob = gitExec(['show', `${sha}:./${rel}`], root);
      if (blob === null) {
        return {
          ok: false,
          code: 'NO_STOKES_TRUST',
          claimed_stokes: claimedRaw,
          error: `Claimed Stokes manifest "${rel}" is missing in commit ${sha.slice(0, 12)}; refusing untrusted execution.`,
          fix: 'Verify the manifest is committed and sealed with the caller STOKES_SIGMA_HMAC_KEY.',
        };
      }
      const verified = verifySigmaSeal(blob, {
        key: callerKey,
        requireHmac: true,
        repoRoot: null,
        requireSources: false,
      });
      if (!verified.ok) {
        return {
          ok: false,
          code: 'NO_STOKES_TRUST',
          claimed_stokes: claimedRaw,
          hmac_code: verified.code,
          error: `Claimed Stokes manifest "${rel}" failed caller STOKES_SIGMA_HMAC_KEY verification (${verified.code}); refusing untrusted execution.`,
          fix: 'Ensure the manifest is HMAC-sealed with the caller STOKES_SIGMA_HMAC_KEY, or explicitly pass --stokes <manifest>.',
        };
      }
    }
    return {
      ok: true,
      trust: 'caller-hmac',
      runPaths: claimedPaths,
      claimedPaths,
      requireHmac: true,
      allowExternal: false,
    };
  }
  const detail = wantsAncestor
    ? ancestorRefUsed
      ? `Manifest(s) named in Foundry-Stokes (${claimedPaths.join(', ')}) were not unchanged from trusted ancestor ${ancestorRefUsed.slice(0, 12)}; refusing untrusted execution.`
      : `No trusted strict ancestor ref was resolved for --stokes-ancestor (never trusts commit Foundry-Base); refusing untrusted execution.`
    : 'Commit carries Foundry-Stokes-* trailers, which are never executed without explicit trust. Supply --stokes <manifest>, --stokes-ancestor [<ref>], or STOKES_SIGMA_HMAC_KEY.';
  return {
    ok: false,
    code: 'NO_STOKES_TRUST',
    claimed_stokes: claimedRaw,
    error: detail,
    fix: 'Re-run with --stokes <manifest>, --stokes-ancestor <trusted-ref> (when unchanged from ancestor), or STOKES_SIGMA_HMAC_KEY=<key>.',
  };
}

function hasStandardReceiptClaims(claims) {
  for (const key of claims.keys()) {
    if (STANDARD_RECEIPT_KEYS.has(key)) return true;
  }
  return false;
}

function hasSquashReceiptClaims(claims) {
  for (const key of claims.keys()) {
    if (key.startsWith('foundry-squash-')) return true;
  }
  return false;
}

const VALID_RED_VERDICTS = new Set(['proven', 'proven-red-base']);
const VALID_FROZEN_VERDICTS = new Set(['unchanged', 'held', 'changed']);

function resolveLocalKeyForTrusted(root, { trust, callerKey, env }) {
  if (callerKey !== null) return { ok: true, key: callerKey };
  if (trust === 'caller-hmac') return { ok: true, key: null };
  try {
    return { ok: true, key: resolveStokesKey(root, { env, create: false, allowRepoKey: true })?.key ?? null };
  } catch (err) {
    if (err?.code === 'STOKES_KEY_CORRUPT') {
      return {
        ok: false,
        code: 'STOKES_KEY_CORRUPT',
        error: err?.message || 'Local Stokes HMAC key is corrupt.',
      };
    }
    return { ok: true, key: null };
  }
}

const RECEIPT_PATH = fileURLToPath(import.meta.url);
const WINDOWS = process.platform === 'win32';

function withVerifyWorktree(root, sha, { pruneWorktrees = true } = {}, fn) {
  const tmpParent = mkdtempSync(join(tmpdir(), 'foundry-verifywt-'));
  writeWorktreeOwner(tmpParent, root);
  const wt = join(tmpParent, 'wt');
  const cleanup = () => {
    try {
      closeTempWorktree(root, wt);
    } catch {
      /* always clean up temp dir and prune worktree metadata */
    }
    unlinkTempJunctions(tmpParent);
    try {
      rmSync(tmpParent, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch {
      /* best-effort temp cleanup */
    }
    if (pruneWorktrees) {
      gitExec(['worktree', 'prune'], root, 10000);
    }
  };
  return withSignalCleanup(cleanup, () => {
    openTempWorktree(root, wt, sha);
    return fn(wt);
  });
}

function hasNonEmptyWaiverParen(claim, prefixRe, { immediate = false } = {}) {
  const m = prefixRe.exec(claim);
  if (!m) return false;
  const open = claim.indexOf('(', m[0].length);
  if (open === -1 || (immediate && open !== m[0].length) || claim.slice(m[0].length, open).includes(')')) {
    return false;
  }
  let depth = 0;
  let close = -1;
  for (let i = open; i < claim.length; i++) {
    if (claim[i] === '(') depth += 1;
    else if (claim[i] === ')') {
      depth -= 1;
      if (depth === 0) {
        close = i;
        break;
      }
    }
  }
  if (close === -1) return false;
  const inside = claim.slice(open + 1, close).replace(/[()]/g, '').trim();
  if (!inside) return false;
  const trailing = claim.slice(close + 1).trim();
  return !trailing || /^\[not run by verify\[\]:/.test(trailing);
}

// Re-derives the proof a commit claims in its Foundry-* trailers, in a temporary worktree at
// that commit. The commands come from the caller or an optional `lookupTask` callback; text
// from the commit message is compared, never run.
export function verifyCommit(
  root,
  {
    commit,
    commands = [],
    timeoutMs = DEFAULT_VERIFY_TIMEOUT_MS,
    lookupTask = null,
    stokes = null,
    stokesAncestor = false,
    stokesKey = null,
    env = process.env,
    stokesAllowUnstoked = false,
    _pruneWorktrees = true,
    _timeoutTracker = null,
  } = {}
) {
  const commitRef = String(commit ?? '').trim();
  if (!commitRef || commitRef.startsWith('-')) {
    const err = new Error(`foundry verify --commit: ${commit} is not a commit in this repository`);
    err.code = 'USAGE_ERROR';
    throw err;
  }
  const sha = (gitExec(['rev-parse', '--verify', '--quiet', `${commitRef}^{commit}`], root) ?? '').trim();
  if (!sha) {
    const err = new Error(`foundry verify --commit: ${commit} is not a commit in this repository`);
    err.code = 'USAGE_ERROR';
    throw err;
  }
  const claims = new Map();
  const mismatches = [];
  for (const line of (gitExec(['show', '-s', '--format=%(trailers:only,unfold)', sha], root) ?? '').split('\n')) {
    const found = /^(foundry-[a-z-]+):\s*(.*)$/i.exec(line.trim());
    if (!found) continue;
    const key = found[1].toLowerCase();
    if (claims.has(key)) mismatches.push(`duplicate-${key}`);
    claims.set(key, found[2]);
  }

  const callerStokesPaths = normalizeStokesManifestList(stokes);
  const callerKey = resolveCallerStokesKey({ stokesKey, env });

  const hasStandard = hasStandardReceiptClaims(claims);
  const hasSquash = hasSquashReceiptClaims(claims);
  if (hasStandard && hasSquash) {
    return {
      ok: false,
      code: 'NO_RECEIPT',
      commit: sha,
      error: 'Conflicting standard Foundry-* and Foundry-Squash-* trailers on the same commit.',
    };
  }

  const isSquash = !hasStandard && hasSquash;
  if (isSquash) {
    const squashBase = claims.get('foundry-squash-base') ?? '';
    const claimedChain = claims.get('foundry-squash-chain') ?? '';
    const hasSquashStokesClaim = claims.has('foundry-squash-stokes');
    const claimedSquashStokes = (claims.get('foundry-squash-stokes') ?? '').trim();
    if (
      !squashBase ||
      !claims.has('foundry-squash-tree') ||
      !claims.has('foundry-squash-diff') ||
      !claims.has('foundry-squash-chain')
    ) {
      return { ok: false, code: 'NO_RECEIPT', commit: sha, error: 'Incomplete Foundry-Squash-* trailers on commit.' };
    }
    if (hasSquashStokesClaim && !claimedSquashStokes) {
      return {
        ok: false,
        code: 'NO_RECEIPT',
        commit: sha,
        squash: true,
        error: 'Empty Foundry-Squash-Stokes trailer on squash commit.',
      };
    }
    if (
      !/^[0-9a-f]{40}$/.test(squashBase) ||
      squashBase === sha ||
      gitExec(['merge-base', '--is-ancestor', squashBase, sha], root) === null
    ) {
      return { ok: false, code: 'BAD_BASE', commit: sha, error: 'Foundry-Squash-Base is not a strict ancestor commit of this commit.' };
    }
    const givenSteps = splitCommandSteps(typeof commands === 'string' || Array.isArray(commands) ? commands : []);
    if (!givenSteps.length) {
      return {
        ok: false,
        code: 'NO_COMMANDS',
        commit: sha,
        error: 'Give the commands to run with --verify "<cmd>". Text in a commit message is never run.',
        claimed_verify: claims.get('foundry-squash-verify') ?? null,
      };
    }
    let squashTrustGate = null;
    if (claimedSquashStokes) {
      squashTrustGate = evaluateStokesTrustGate(root, {
        base: squashBase,
        sha,
        claimedRaw: claimedSquashStokes,
        callerPaths: callerStokesPaths,
        stokesAncestor,
        callerKey,
      });
      if (!squashTrustGate.ok) {
        return { ...squashTrustGate, commit: sha, squash: true };
      }
    }
    if (claims.has('foundry-squash-verify') && givenSteps.map(oneLine).join(' && ') !== claims.get('foundry-squash-verify')) {
      mismatches.push('verify-commands');
    }
    const actualTree = (gitExec(['rev-parse', `${sha}^{tree}`], root) ?? '').trim();
    const actualDiff = actualTree ? computeTreeDiffDigest(root, squashBase, actualTree) : null;
    const expectedChain =
      actualTree && actualDiff
        ? computeSquashChainDigest({
            tasks: claims.get('foundry-squash-tasks') ?? '',
            base: squashBase,
            verify: claims.get('foundry-squash-verify') ?? '',
            tree: actualTree,
            diff: actualDiff,
            stokes: claimedSquashStokes,
          })
        : null;
    const checked = {
      tree: Boolean(actualTree) && claims.get('foundry-squash-tree') === actualTree,
      diff: Boolean(actualDiff) && claims.get('foundry-squash-diff') === actualDiff,
      chain: Boolean(expectedChain) && /^[0-9a-f]{64}$/.test(claimedChain) && claimedChain === expectedChain,
    };
    const squashClaimedOnly = {};
    if (!checked.tree) mismatches.push('tree');
    if (!checked.diff) mismatches.push('diff');
    if (!checked.chain) mismatches.push('chain');

    let earlySquashResult = null;
    withVerifyWorktree(root, sha, { pruneWorktrees: _pruneWorktrees }, (wt) => {
      const verifyStatus = runVerifyJob(givenSteps, wt, timeoutMs);
      const verifyOk = verifyStatus === true;
      if (verifyStatus === null && _timeoutTracker) _timeoutTracker.timedOut = true;
      checked.verify = { ok: verifyOk };
      if (!verifyOk) mismatches.push('verify');
      if (squashTrustGate) {
        const manifestsMatch = JSON.stringify(squashTrustGate.runPaths) === JSON.stringify(squashTrustGate.claimedPaths);
        const effKeyRes = resolveLocalKeyForTrusted(root, { trust: squashTrustGate.trust, callerKey, env });
        if (!effKeyRes.ok) {
          earlySquashResult = { ok: false, code: effKeyRes.code, commit: sha, squash: true, error: effKeyRes.error };
          return;
        }
        const stokesRes = verifyStokesManifests(wt, {
          manifests: squashTrustGate.runPaths,
          timeoutMs,
          env,
          stokesKey: effKeyRes.key,
          allowRepoKey: false,
          requireSeal: true,
          requireHmac: squashTrustGate.requireHmac,
          allowKeylessSealed: squashTrustGate.trust !== 'caller-hmac',
          allowExternal: squashTrustGate.allowExternal,
        });
        if ((stokesRes.timed_out || stokesRes.code === 'STOKES_RUNNER_TIMEOUT') && _timeoutTracker) {
          _timeoutTracker.timedOut = true;
        }
        const runOk = Boolean(stokesRes.ok) && stokesRes.proof_state === 'proven';
        if (!manifestsMatch) mismatches.push('stokes-manifests');
        if (!runOk) mismatches.push('stokes');
        if (runOk && !stokesRes.hmac_verified) {
          squashClaimedOnly.stokes_hmac = stokesRes.proof_token;
        }
        checked.stokes = {
          ok: Boolean(manifestsMatch && runOk),
          trust: squashTrustGate.trust,
          manifests: squashTrustGate.runPaths,
          ...(manifestsMatch ? {} : { claimed_manifests: squashTrustGate.claimedPaths }),
          proof_state: stokesRes.proof_state || 'failed',
          provenance: stokesRes.provenance || null,
          law_code_digest: stokesRes.law_code_digest || null,
          proof_token: stokesRes.proof_token || null,
          token_verified: Boolean(stokesRes.hmac_verified && runOk),
          ...(stokesRes.code ? { code: stokesRes.code } : {}),
          ...(stokesRes.error ? { error: stokesRes.error } : {}),
        };
      } else if (callerStokesPaths.length > 0 && !stokesAllowUnstoked) {
        checked.stokes = {
          ok: false,
          claimed: null,
          expected: callerStokesPaths,
          error: 'Squash commit carries no Foundry-Squash-Stokes trailer matching --stokes.',
        };
        mismatches.push('stokes');
      }
    });
    if (earlySquashResult) return earlySquashResult;

    return {
      ok: mismatches.length === 0,
      match: mismatches.length === 0,
      squash: true,
      commit: sha,
      base: squashBase,
      tasks: claims.get('foundry-squash-tasks') ?? '',
      commands_from: 'caller',
      checked,
      claimed_only: squashClaimedOnly,
      mismatches,
    };
  }

  const base = claims.get('foundry-base') ?? '';
  const claimedVerify = (claims.get('foundry-verify') ?? '').trim();
  if (!base || !claimedVerify || !claims.has('foundry-red') || !claims.has('foundry-frozen')) {
    return {
      ok: false,
      code: 'NO_RECEIPT',
      commit: sha,
      error: hasStandard
        ? 'Incomplete Foundry-* receipt trailers on commit; Foundry-Base, Foundry-Verify, Foundry-Red, and Foundry-Frozen are required.'
        : 'This commit carries no Foundry receipt trailers; only task close --commit or foundry commit writes them.',
    };
  }
  const hasAnyStokesClaim =
    claims.has('foundry-stokes') || claims.has('foundry-stokes-digest') || claims.has('foundry-stokes-token');
  const claimedStokesRaw = (claims.get('foundry-stokes') ?? '').trim();
  const claimedStokesDigest = (claims.get('foundry-stokes-digest') ?? '').trim().toLowerCase();
  const claimedStokesToken = (claims.get('foundry-stokes-token') ?? '').trim();
  if (hasAnyStokesClaim && (!claimedStokesRaw || !claimedStokesDigest || !claimedStokesToken)) {
    return {
      ok: false,
      code: 'NO_RECEIPT',
      commit: sha,
      error: 'Incomplete Foundry-Stokes-* receipt trailers on commit; Foundry-Stokes, Foundry-Stokes-Digest, and Foundry-Stokes-Token are all required.',
    };
  }
  const hasTreeClaimEarly = claims.has('foundry-tree');
  const hasDiffClaimEarly = claims.has('foundry-diff');
  if (hasTreeClaimEarly !== hasDiffClaimEarly) {
    return {
      ok: false,
      code: 'NO_RECEIPT',
      commit: sha,
      error: 'Incomplete Foundry-Tree / Foundry-Diff receipt trailers on commit; both must be present when either is claimed.',
    };
  }
  if (!/^[0-9a-f]{40}$/.test(base) || base === sha || gitExec(['merge-base', '--is-ancestor', base, sha], root) === null) {
    return { ok: false, code: 'BAD_BASE', commit: sha, error: 'Foundry-Base is not a strict ancestor commit of this commit.' };
  }
  const taskId = claims.get('foundry-task') ?? '';
  const ledgerRoot = resolveLedgerRoot(root);
  const entry =
    typeof lookupTask === 'function' && /^[\w.-]+$/.test(taskId) && taskId !== 'adhoc'
      ? lookupTask(ledgerRoot, taskId)
      : null;
  const given = splitCommandSteps(typeof commands === 'string' || Array.isArray(commands) ? commands : []);
  const steps = given.length ? given : splitCommandSteps(entry?.verify ?? entry?.accept ?? []);
  if (!steps.length) {
    return {
      ok: false,
      code: 'NO_COMMANDS',
      commit: sha,
      error: 'Give the commands to run with --verify "<cmd>". Text in a commit message is never run.',
      claimed_verify: claims.get('foundry-verify') ?? null,
    };
  }

  let stokesTrustGate = null;
  if (hasAnyStokesClaim) {
    stokesTrustGate = evaluateStokesTrustGate(root, {
      base,
      sha,
      claimedRaw: claimedStokesRaw,
      callerPaths: callerStokesPaths,
      stokesAncestor,
      callerKey,
    });
    if (!stokesTrustGate.ok) {
      return { ...stokesTrustGate, commit: sha };
    }
  }
  if (steps.map(oneLine).join(' && ') !== claims.get('foundry-verify')) mismatches.push('verify-commands');

  const word = (key) => /^[\w-]*/.exec(claims.get(key) ?? '')[0];
  const checked = {};
  const claimedOnly = { overrides: claims.get('foundry-overrides') ?? null, widened: claims.get('foundry-widened') ?? null };
  const oracleClaim = claims.has('foundry-oracle') ? claims.get('foundry-oracle') : null;
  const oracleFiles = oracleClaim ? parseOracleTrailerFiles(oracleClaim, entry) : [];
  const oracleAncestorVerified =
    oracleClaim !== null && word('foundry-oracle') === 'owner-sealed' && verifyOracleAncestorCommitted(root, base, sha, oracleFiles);
  const ledgerOracleFiles =
    entry?.proof?.oracle?.mode === 'owner-sealed' && Array.isArray(entry.proof.oracle.files)
      ? entry.proof.oracle.files.map((s) => String(s).trim().replace(/\\/g, '/').replace(/^\.\//, '')).filter(Boolean)
      : [];
  // Never trust commit-message Foundry-Oracle claims to activate `hasNewOracle` unless ancestor-verified or backed by local ledger.
  const trustedOracleFiles = oracleAncestorVerified ? oracleFiles : ledgerOracleFiles;

  let proofTreeMatches = null;
  let earlyStandardResult = null;
  withVerifyWorktree(root, sha, { pruneWorktrees: _pruneWorktrees }, (wt) => {
    const changed = (gitExec(['diff', '--no-ext-diff', '--name-only', '--no-renames', '-z', base, sha], root) ?? '').split('\0').filter(Boolean);
    if (entry?.proof) {
      const committedFiles = changed.filter((rel) => !isSharedLedgerPath(rel)).sort();
      const leftOut = new Set(Array.isArray(entry.proof.preexisting_left_out) ? entry.proof.preexisting_left_out : []);
      const expectedFiles = (Array.isArray(entry.proof.changed_files) ? entry.proof.changed_files : [])
        .filter((rel) => !isSharedLedgerPath(rel) && !leftOut.has(rel))
        .sort();
      const filesMatch = JSON.stringify(committedFiles) === JSON.stringify(expectedFiles);
      if (!filesMatch) {
        proofTreeMatches = false;
      } else if (leftOut.size === 0 && typeof entry.proof.tree_digest === 'string' && entry.proof.head) {
        const indexModes = new Map();
        if (committedFiles.length > 0) {
          const stageRaw = gitExec(['ls-files', '-s', '-z', '--', ...committedFiles], wt) ?? '';
          for (const rec of stageRaw.split('\0').filter(Boolean)) {
            const tab = rec.indexOf('\t');
            if (tab === -1) continue;
            const mode = rec.slice(0, tab).trim().split(/\s+/)[0];
            const rel = rec.slice(tab + 1);
            if (mode && rel) indexModes.set(rel, mode);
          }
        }
        const header = `BASE:${entry.proof.base_head}\nHEAD:${entry.proof.head}\n`;
        const hashWt = createHash('sha256').update(header);
        const hashLf = createHash('sha256').update(header);
        for (const rel of committedFiles) {
          const full = join(wt, rel);
          try {
            if (existsSync(full) && lstatSync(full).isFile()) {
              const buf = readFileSync(full);
              const modeSuffix = indexModes.get(rel) === '100755' ? ':100755' : '';
              const wtSha = createHash('sha256').update(buf).digest('hex');
              hashWt.update(`F:${rel}${modeSuffix}:${wtSha}\n`);
              const lfBuf =
                !buf.includes(0) && buf.includes(13)
                  ? Buffer.from(buf.toString('latin1').replace(/\r\n/g, '\n'), 'latin1')
                  : buf;
              const lfSha = createHash('sha256').update(lfBuf).digest('hex');
              hashLf.update(`F:${rel}${modeSuffix}:${lfSha}\n`);
            } else {
              hashWt.update(`D:${rel}\n`);
              hashLf.update(`D:${rel}\n`);
            }
          } catch {
            hashWt.update(`U:${rel}\n`);
            hashLf.update(`U:${rel}\n`);
          }
        }
        const wtDigest = hashWt.digest('hex').slice(0, 16);
        const lfDigest = hashLf.digest('hex').slice(0, 16);
        proofTreeMatches = wtDigest === entry.proof.tree_digest || lfDigest === entry.proof.tree_digest;
      } else {
        proofTreeMatches = true;
      }
    }
    const rawRedClaim = (claims.get('foundry-red') ?? '').trim();
    const declared =
      word('foundry-red') === 'none-declared' &&
      hasNonEmptyWaiverParen(rawRedClaim, /^none-declared\s+/, { immediate: true });
    const rawFrozenClaim = (claims.get('foundry-frozen') ?? '').trim();
    const frozenChangedDeclared =
      word('foundry-frozen') === 'changed' && hasNonEmptyWaiverParen(rawFrozenClaim, /^changed(?:\s|$)/);
    const proof = proveChange(
      wt,
      { verify: steps, base_head: base },
      { noRed: declared ? 'claimed' : null, why: frozenChangedDeclared ? 'claimed' : '', oracleFiles: trustedOracleFiles },
      changed,
      timeoutMs,
      { verify: null }
    );
    if (
      (proof.red?.result === 'timed-out' || proof.frozen?.timed_out || proof.ran?.verify === null) &&
      _timeoutTracker
    ) {
      _timeoutTracker.timedOut = true;
    }
    checked.verify = { ok: Boolean(proof.ran.verify) };
    if (!checked.verify.ok) mismatches.push('verify');
    if (declared) {
      claimedOnly.red = claims.get('foundry-red');
    } else {
      checked.red = { claimed: word('foundry-red'), actual: proof.red.result };
      if (checked.red.claimed !== checked.red.actual || !VALID_RED_VERDICTS.has(proof.red.result)) {
        mismatches.push('red');
      }
    }
    checked.frozen = { claimed: word('foundry-frozen'), actual: proof.frozen.result };
    if (
      checked.frozen.claimed !== checked.frozen.actual ||
      !VALID_FROZEN_VERDICTS.has(proof.frozen.result) ||
      proof.frozen.timed_out
    ) {
      mismatches.push('frozen');
    }
    if (claims.has('foundry-mutation')) {
      const mutProof = runDiffMutationProof(wt, {
        baseRef: base,
        changedFiles: changed,
        commands: steps,
        timeoutMs,
        noRed: declared ? 'claimed' : null,
      });
      if (mutProof.inconclusive && mutProof.result === 'timed-out' && _timeoutTracker) {
        _timeoutTracker.timedOut = true;
      }
      checked.mutation = { claimed: claims.get('foundry-mutation'), actual: formatMutationClaim(mutProof) };
      if (
        checked.mutation.claimed !== checked.mutation.actual ||
        mutProof.inconclusive ||
        (mutProof.hollow && !declared)
      ) {
        mismatches.push('mutation');
      }
    }
    if (stokesTrustGate) {
      const manifestsMatch = JSON.stringify(stokesTrustGate.runPaths) === JSON.stringify(stokesTrustGate.claimedPaths);
      const effKeyRes = resolveLocalKeyForTrusted(root, { trust: stokesTrustGate.trust, callerKey, env });
      if (!effKeyRes.ok) {
        earlyStandardResult = { ok: false, code: effKeyRes.code, commit: sha, error: effKeyRes.error };
        return;
      }
      const stokesRes = verifyStokesManifests(wt, {
        manifests: stokesTrustGate.runPaths,
        timeoutMs,
        env,
        stokesKey: effKeyRes.key,
        allowRepoKey: false,
        requireSeal: true,
        requireHmac: stokesTrustGate.requireHmac,
        allowKeylessSealed: stokesTrustGate.trust !== 'caller-hmac',
        allowExternal: stokesTrustGate.allowExternal,
      });
      if ((stokesRes.timed_out || stokesRes.code === 'STOKES_RUNNER_TIMEOUT') && _timeoutTracker) {
        _timeoutTracker.timedOut = true;
      }
      const parsedToken = parseProofToken(claimedStokesToken);
      const runOk = Boolean(stokesRes.ok) && stokesRes.proof_state === 'proven';
      const digestMatch =
        Boolean(stokesRes.law_code_digest) &&
        /^[0-9a-f]{64}$/.test(claimedStokesDigest) &&
        stokesRes.law_code_digest === claimedStokesDigest &&
        parsedToken.ok &&
        parsedToken.law_prefix === stokesRes.law_code_digest.slice(0, 16);
      const stateMatch = parsedToken.ok && parsedToken.state === 'proven' && stokesRes.proof_state === 'proven';
      const provenanceMatch = parsedToken.ok && parsedToken.provenance === stokesRes.provenance;
      const tokenExactMatch = stokesRes.hmac_verified
        ? parsedToken.ok && stokesRes.proof_token === claimedStokesToken
        : true;
      if (!manifestsMatch) mismatches.push('stokes-manifests');
      if (!runOk || !stateMatch) mismatches.push('stokes');
      if (runOk && !digestMatch) mismatches.push('stokes-digest');
      if (runOk && !provenanceMatch) mismatches.push('stokes-provenance');
      if (!parsedToken.ok || (runOk && !tokenExactMatch)) mismatches.push('stokes-token');
      if (runOk && !stokesRes.hmac_verified) {
        claimedOnly.stokes_hmac = claimedStokesToken;
      }
      checked.stokes = {
        ok: Boolean(manifestsMatch && runOk && digestMatch && stateMatch && provenanceMatch && tokenExactMatch),
        trust: stokesTrustGate.trust,
        manifests: stokesTrustGate.runPaths,
        ...(manifestsMatch ? {} : { claimed_manifests: stokesTrustGate.claimedPaths }),
        proof_state: stokesRes.proof_state || 'failed',
        claimed_state: parsedToken.ok ? parsedToken.state : null,
        provenance: stokesRes.provenance || null,
        claimed_provenance: parsedToken.ok ? parsedToken.provenance : null,
        law_code_digest: stokesRes.law_code_digest || null,
        claimed_digest: claimedStokesDigest || null,
        proof_token: stokesRes.proof_token || null,
        claimed_token: claimedStokesToken || null,
        token_verified: Boolean(stokesRes.hmac_verified && runOk && stokesRes.proof_token === claimedStokesToken),
        ...(stokesRes.code ? { code: stokesRes.code } : {}),
        ...(stokesRes.error ? { error: stokesRes.error } : {}),
      };
    } else if (callerStokesPaths.length > 0 && !stokesAllowUnstoked) {
      checked.stokes = {
        ok: false,
        claimed: null,
        expected: callerStokesPaths,
        error: 'Commit carries no Foundry-Stokes trailers matching --stokes.',
      };
      mismatches.push('stokes');
    }
  });
  if (earlyStandardResult) return earlyStandardResult;

  // KF11: Foundry-Oracle: owner-sealed can only be verified from Git history when every named
  // acceptance oracle file was committed in an ancestor (`base`) and stayed unchanged in `base..sha`.
  // Otherwise classify it honestly under `claimed_only.oracle`.
  if (oracleClaim !== null) {
    if (oracleAncestorVerified) {
      checked.oracle = { claimed: 'owner-sealed', actual: 'ancestor-committed', files: oracleFiles };
    } else {
      claimedOnly.oracle = oracleClaim;
    }
  }

  const actualTree = (gitExec(['rev-parse', `${sha}^{tree}`], root) ?? '').trim();
  const actualDiff = actualTree ? computeTreeDiffDigest(root, base, actualTree) : null;
  const hasTreeClaim = claims.has('foundry-tree');
  const hasDiffClaim = claims.has('foundry-diff');
  const treeClaimOk = hasTreeClaim ? Boolean(actualTree) && claims.get('foundry-tree') === actualTree : null;
  const diffClaimOk = hasDiffClaim ? Boolean(actualDiff) && claims.get('foundry-diff') === actualDiff : null;

  // The base and the receipt hash can only be checked against a local ledger entry; Foundry-Tree and
  // Foundry-Diff verify commit-tree and diff integrity directly from Git even when ROADMAP.jsonl is absent.
  if (entry?.proof) {
    checked.proof = sha256Hex(JSON.stringify(entry.proof)) === claims.get('foundry-proof');
    checked.base = entry.proof.base_head === base;
    checked.tree = proofTreeMatches !== false && (treeClaimOk === null || treeClaimOk);
    if (!checked.proof) mismatches.push('proof');
    if (!checked.base) mismatches.push('base');
    if (!checked.tree) mismatches.push('tree');
  } else {
    const rawProofClaim = claims.get('foundry-proof') ?? null;
    claimedOnly.proof = rawProofClaim;
    claimedOnly.base = base;
    if (claims.has('foundry-proof') && !/^[0-9a-f]{64}$/.test(String(rawProofClaim ?? '').trim())) {
      checked.proof = false;
      mismatches.push('proof');
    }
    if (treeClaimOk !== null) {
      checked.tree = treeClaimOk;
      if (!checked.tree) mismatches.push('tree');
    }
  }
  if (claims.has('foundry-overrides') && !/^\d+$/.test((claims.get('foundry-overrides') ?? '').trim())) {
    mismatches.push('overrides');
  }
  if (claims.has('foundry-widened') && !/^\d+$/.test((claims.get('foundry-widened') ?? '').trim())) {
    mismatches.push('widened');
  }
  if (diffClaimOk !== null) {
    checked.diff = diffClaimOk;
    if (!checked.diff) mismatches.push('diff');
  }
  return {
    ok: mismatches.length === 0,
    match: mismatches.length === 0,
    commit: sha,
    base,
    task: taskId,
    commands_from: given.length ? 'caller' : 'ledger',
    checked,
    claimed_only: claimedOnly,
    mismatches,
  };
}

function buildWorkerProcessEnv(baseEnv = process.env, innerProofJobs = null) {
  const out = {};
  for (const [k, v] of Object.entries(baseEnv || {})) {
    if (v === undefined || v === null) continue;
    if (k === 'NODE_TEST_CONTEXT' || k.toUpperCase() === STOKES_HMAC_ENV_KEY) continue;
    out[k] = String(v);
  }
  if (innerProofJobs !== null && innerProofJobs !== undefined) {
    out.FOUNDRY_PROOF_JOBS = String(innerProofJobs);
  }
  return out;
}

function serializeCallerEnv(baseEnv = process.env) {
  const out = {};
  for (const [k, v] of Object.entries(baseEnv || {})) {
    if (v === undefined || v === null) continue;
    out[k] = String(v);
  }
  return out;
}

function serializeStokesKey(stokesKey) {
  if (Buffer.isBuffer(stokesKey)) return { kind: 'buffer', base64: stokesKey.toString('base64') };
  if (typeof stokesKey === 'string') return { kind: 'string', value: stokesKey };
  return null;
}

function deserializeStokesKey(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (raw.kind === 'buffer' && typeof raw.base64 === 'string') return Buffer.from(raw.base64, 'base64');
  if (raw.kind === 'string' && typeof raw.value === 'string') return raw.value;
  return null;
}

function runRangeCommitWorkers(
  root,
  receiptedJobs,
  { workerCount, innerProofJobs, commands, timeoutMs, stokes, stokesKey, env }
) {
  const res = spawnSync(process.execPath, [RECEIPT_PATH, '--range-coordinator'], {
    env: buildWorkerProcessEnv(env, innerProofJobs),
    input: JSON.stringify({
      root,
      limit: workerCount,
      innerProofJobs,
      timeoutMs,
      jobs: receiptedJobs.map((j) => ({
        index: j.index,
        commit: j.sha,
        commands,
        timeoutMs,
        taskEntry: j.taskEntry,
        stokes,
        stokesAncestor: j.effectiveRangeStokesAncestor,
        stokesKey: serializeStokesKey(stokesKey),
        env: serializeCallerEnv(env),
        stokesAllowUnstoked: j.stokesAllowUnstoked,
      })),
    }),
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 32 * 1024 * 1024,
  });
  if (res.status !== 0) return null;
  try {
    const parsed = JSON.parse(String(res.stdout || '').trim());
    if (!parsed?.ok || !Array.isArray(parsed.results)) return null;
    const byIndex = new Map();
    for (const item of parsed.results) {
      if (item && Number.isInteger(item.index) && item.result && typeof item.result === 'object') {
        byIndex.set(item.index, item);
      }
    }
    return receiptedJobs.every((j) => byIndex.has(j.index)) ? byIndex : null;
  } catch {
    return null;
  }
}

export function verifyCommitRange(
  root,
  {
    range,
    commands = [],
    timeoutMs = DEFAULT_VERIFY_TIMEOUT_MS,
    attestSquash = false,
    lookupTask = null,
    stokes = null,
    stokesAncestor = false,
    stokesKey = null,
    env = process.env,
  } = {}
) {
  const rawRange = String(range || '').trim();
  const symIdx = rawRange.indexOf('...');
  const dotIdx = symIdx === -1 ? rawRange.indexOf('..') : -1;
  if (symIdx === -1 && dotIdx === -1) {
    const err = new Error('foundry verify --range requires <base..head> or <base...head>');
    err.code = 'USAGE_ERROR';
    throw err;
  }
  const sepLen = symIdx !== -1 ? 3 : 2;
  const sepIdx = symIdx !== -1 ? symIdx : dotIdx;
  const rawLeft = rawRange.slice(0, sepIdx).trim();
  const rawRight = rawRange.slice(sepIdx + sepLen).trim();
  if (rawLeft.includes('..') || rawRight.includes('..') || rawLeft.startsWith('-') || rawRight.startsWith('-')) {
    const err = new Error(`Malformed commit range '${rawRange}'; expected <base..head> or <base...head>.`);
    err.code = 'USAGE_ERROR';
    throw err;
  }
  const leftRef = rawLeft || 'HEAD';
  const rightRef = rawRight || 'HEAD';
  const leftSha = (gitExec(['rev-parse', '--verify', '--quiet', `${leftRef}^{commit}`], root) ?? '').trim();
  const rightSha = (gitExec(['rev-parse', '--verify', '--quiet', `${rightRef}^{commit}`], root) ?? '').trim();
  if (!leftSha || !rightSha) {
    return { ok: false, code: 'INVALID_RANGE', range: rawRange, error: `Cannot resolve commit range '${rawRange}'.` };
  }
  const rangeBase = symIdx !== -1 ? (gitExec(['merge-base', leftSha, rightSha], root) ?? '').trim() : leftSha;
  const rangeHead = rightSha;
  if (!rangeBase) {
    return {
      ok: false,
      code: 'INVALID_RANGE',
      range: rawRange,
      error: `No common merge-base between ${leftRef} and ${rightRef}.`,
    };
  }
  if (gitExec(['merge-base', '--is-ancestor', rangeBase, rangeHead], root) === null) {
    return { ok: false, code: 'INVALID_RANGE', range: rawRange, error: `${leftRef} is not an ancestor of ${rightRef}.` };
  }

  const revListRaw = gitExec(['rev-list', '--reverse', `${rangeBase}..${rangeHead}`], root);
  if (revListRaw === null) {
    return {
      ok: false,
      code: 'INVALID_RANGE',
      range: rawRange,
      base: rangeBase,
      head: rangeHead,
      error: `Unable to enumerate commits in range '${rawRange}'.`,
    };
  }
  const shas = revListRaw
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (!shas.length) {
    return {
      ok: false,
      code: 'EMPTY_RANGE',
      range: rawRange,
      base: rangeBase,
      head: rangeHead,
      commits: [],
      error: 'Commit range contains no commits.',
    };
  }

  const shaSet = new Set(shas);
  const commitReports = new Array(shas.length);
  const coveredShas = new Set();
  const ledgerRoot = resolveLedgerRoot(root);
  const receiptedJobs = [];

  for (let i = 0; i < shas.length; i++) {
    const sha = shas[i];
    const claims = new Map();
    for (const line of (gitExec(['show', '-s', '--format=%(trailers:only,unfold)', sha], root) ?? '').split('\n')) {
      const found = /^(foundry-[a-z-]+):\s*(.*)$/i.exec(line.trim());
      if (found) claims.set(found[1].toLowerCase(), found[2]);
    }
    const hasReceiptClaim = hasStandardReceiptClaims(claims) || hasSquashReceiptClaims(claims);
    if (!hasReceiptClaim) {
      commitReports[i] = {
        commit: sha,
        receipted: false,
        checkpoint: /\(unverified\)/i.test(claims.get('foundry-task') ?? ''),
        ok: null,
        match: null,
      };
      continue;
    }

    // Anchor `--stokes-ancestor` against the caller's trusted rangeBase (or explicit caller ref),
    // never against an attacker-controlled Foundry-Base trailer inside the branch.
    const effectiveRangeStokesAncestor =
      typeof stokesAncestor === 'string' && stokesAncestor.trim().length > 0
        ? stokesAncestor.trim()
        : stokesAncestor === true
          ? rangeBase
          : false;
    const taskId = claims.get('foundry-task') ?? '';
    const taskEntry =
      !hasSquashReceiptClaims(claims) && typeof lookupTask === 'function' && /^[\w.-]+$/.test(taskId) && taskId !== 'adhoc'
        ? lookupTask(ledgerRoot, taskId)
        : null;
    receiptedJobs.push({
      index: i,
      sha,
      claims,
      effectiveRangeStokesAncestor,
      taskEntry,
      stokesAllowUnstoked: sha !== rangeHead,
    });
  }

  const envJobs = env?.FOUNDRY_PROOF_JOBS ?? process.env.FOUNDRY_PROOF_JOBS;
  const cores = availableParallelism();
  const workerCount = proofJobLimit(receiptedJobs.length, cores, envJobs);
  const verifyJobDirect = (job) =>
    verifyCommit(root, {
      commit: job.sha,
      commands,
      timeoutMs,
      lookupTask: job.taskEntry ? () => job.taskEntry : lookupTask,
      stokes,
      stokesAncestor: job.effectiveRangeStokesAncestor,
      stokesKey,
      env,
      stokesAllowUnstoked: job.stokesAllowUnstoked,
    });

  const resolvedByIndex = new Map();
  if (workerCount > 1) {
    const totalLimit = proofJobLimit(Math.max(receiptedJobs.length, cores), cores, envJobs);
    const innerProofJobs = Math.max(1, Math.floor(totalLimit / workerCount));
    let workerResults = null;
    try {
      workerResults = runRangeCommitWorkers(root, receiptedJobs, {
        workerCount,
        innerProofJobs,
        commands,
        timeoutMs,
        stokes,
        stokesKey,
        env,
      });
    } finally {
      gitExec(['worktree', 'prune'], root, 10000);
    }
    if (workerResults) {
      for (const job of receiptedJobs) {
        const entry = workerResults.get(job.index);
        // Contention timeout under concurrent commits retries once alone so contention is not mistaken for a hang.
        const res = entry?.timed_out ? verifyJobDirect(job) : entry.result;
        resolvedByIndex.set(job.index, res);
      }
    }
  }

  for (const job of receiptedJobs) {
    const res = resolvedByIndex.has(job.index) ? resolvedByIndex.get(job.index) : verifyJobDirect(job);
    const { sha, claims } = job;
    const tree = (gitExec(['rev-parse', `${sha}^{tree}`], root) ?? '').trim();
    const recBase = res.base ?? claims.get('foundry-base') ?? claims.get('foundry-squash-base') ?? null;
    if (res.ok && recBase) {
      const spanShas = (gitExec(['rev-list', `${recBase}..${sha}`], root) ?? '')
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      for (const covered of spanShas) {
        if (shaSet.has(covered)) coveredShas.add(covered);
      }
    }
    const claimedStokes = claims.get('foundry-stokes') ?? claims.get('foundry-squash-stokes') ?? null;
    commitReports[job.index] = {
      commit: sha,
      receipted: true,
      ...(res.squash ? { squash: true } : {}),
      ok: Boolean(res.ok),
      match: Boolean(res.match),
      ...(res.code ? { code: res.code } : {}),
      ...(res.error ? { error: res.error } : {}),
      task: res.task ?? res.tasks ?? claims.get('foundry-task') ?? claims.get('foundry-squash-tasks') ?? null,
      base: recBase,
      tree,
      claimed_verify: claims.get('foundry-verify') ?? claims.get('foundry-squash-verify') ?? null,
      ...(claimedStokes ? { claimed_stokes: claimedStokes } : {}),
      proof: claims.get('foundry-proof') ?? claims.get('foundry-squash-chain') ?? null,
      mismatches: res.mismatches ?? [],
    };
  }

  const validByCommit = new Map(commitReports.filter((r) => r.receipted && r.ok && r.base).map((r) => [r.commit, r]));
  const chainReceipts = [];
  let chainReachedBase = false;
  let cursor = rangeHead;
  const visited = new Set();
  while (cursor && !visited.has(cursor)) {
    visited.add(cursor);
    const rec = validByCommit.get(cursor);
    if (!rec) break;
    chainReceipts.unshift(rec);
    if (rec.base === rangeBase || gitExec(['merge-base', '--is-ancestor', rec.base, rangeBase], root) !== null) {
      chainReachedBase = true;
      break;
    }
    if (!shaSet.has(rec.base)) break;
    cursor = rec.base;
  }

  const callerStokesPaths = normalizeStokesManifestList(stokes);
  const uncoveredCommits = shas.filter((s) => !coveredShas.has(s));
  const failedReports = commitReports.filter((r) => r.receipted && !r.ok);
  const failedReceipts = failedReports.map((r) => r.commit);
  const chainStokesPaths = normalizeStokesManifestList(
    chainReceipts.flatMap((r) => normalizeStokesManifestList(r.claimed_stokes))
  );
  const tipReceipt = chainReceipts.at(-1) ?? null;
  const tipStokesPaths = tipReceipt ? normalizeStokesManifestList(tipReceipt.claimed_stokes) : [];
  const tipMissingStokes =
    chainStokesPaths.length > 0 && chainStokesPaths.some((p) => !tipStokesPaths.includes(p));
  const missingCallerStokes =
    callerStokesPaths.length > 0 && chainReceipts.length > 0 && !chainReceipts.some((r) => Boolean(r.claimed_stokes));
  const chainContinuous =
    chainReachedBase &&
    uncoveredCommits.length === 0 &&
    failedReceipts.length === 0 &&
    !missingCallerStokes &&
    !tipMissingStokes;
  const ok = chainContinuous;

  let squashTrailers = undefined;
  if (attestSquash && ok) {
    const headTree = (gitExec(['rev-parse', `${rangeHead}^{tree}`], root) ?? '').trim();
    const squashDiff = headTree ? computeTreeDiffDigest(root, rangeBase, headTree) : null;
    if (!headTree || !squashDiff) {
      return {
        ok: false,
        code: 'INVALID_RANGE',
        range: rawRange,
        base: rangeBase,
        head: rangeHead,
        error: `Unable to compute squash tree/diff digest for '${rawRange}'.`,
      };
    }
    const tasks = [
      ...new Set(
        chainReceipts
          .flatMap((r) => String(r.task || '').split(','))
          .map((t) => t.trim())
          .filter((t) => t && t !== 'none')
      ),
    ];
    const tasksStr = tasks.join(', ') || 'none';
    const seenVerify = new Set();
    const verifySteps = [];
    for (const r of chainReceipts) {
      for (const step of splitCommandSteps(r.claimed_verify || '')) {
        const norm = oneLine(step);
        if (norm && !seenVerify.has(norm)) {
          seenVerify.add(norm);
          verifySteps.push(norm);
        }
      }
    }
    const combinedVerify = verifySteps.join(' && ');
    const stokesPaths = normalizeStokesManifestList(chainReceipts.flatMap((r) => normalizeStokesManifestList(r.claimed_stokes)));
    const combinedStokes = stokesPaths.join(', ');
    const chainDigest = computeSquashChainDigest({
      tasks: tasksStr,
      base: rangeBase,
      verify: combinedVerify,
      tree: headTree,
      diff: squashDiff,
      stokes: combinedStokes,
    });
    squashTrailers = [
      `Foundry-Squash-Tasks: ${tasksStr}`,
      `Foundry-Squash-Base: ${rangeBase}`,
      ...(combinedVerify ? [`Foundry-Squash-Verify: ${combinedVerify}`] : []),
      ...(combinedStokes ? [`Foundry-Squash-Stokes: ${combinedStokes}`] : []),
      `Foundry-Squash-Tree: ${headTree}`,
      `Foundry-Squash-Diff: ${squashDiff}`,
      `Foundry-Squash-Chain: ${chainDigest}`,
    ];
  }

  let failCode;
  let failError;
  if (!ok) {
    if (failedReports.length > 0 && failedReports.every((r) => r.code === 'NO_COMMANDS')) {
      failCode = 'NO_COMMANDS';
      failError = 'Give the commands to run with --verify "<cmd>". Text in a commit message is never run.';
    } else if (failedReports.length > 0 && failedReports.some((r) => r.code === 'NO_STOKES_TRUST')) {
      const firstUntrusted = failedReports.find((r) => r.code === 'NO_STOKES_TRUST');
      failCode = 'NO_STOKES_TRUST';
      failError =
        firstUntrusted?.error ||
        'Commit carries Foundry-Stokes-* trailers, which are never executed without --stokes, --stokes-ancestor, or STOKES_SIGMA_HMAC_KEY.';
    } else if (missingCallerStokes) {
      failCode = 'RECEIPT_MISMATCH';
      failError = `Caller supplied --stokes (${callerStokesPaths.join(', ')}) but no receipted commit in range '${rawRange}' carried verified Foundry-Stokes trailers.`;
    } else if (tipMissingStokes) {
      failCode = 'RECEIPT_MISMATCH';
      const missingOnTip = chainStokesPaths.filter((p) => !tipStokesPaths.includes(p));
      failError = `Range tip ${rangeHead.slice(0, 12)} is missing verified Foundry-Stokes trailers proven earlier in the chain (${missingOnTip.join(', ')}).`;
    } else if (failedReceipts.length > 0) {
      failCode = 'RECEIPT_MISMATCH';
      failError = `${failedReceipts.length} receipted commit(s) failed verification in range '${rawRange}'.`;
    } else {
      failCode = 'INCOMPLETE_PROOF_CHAIN';
      failError = `${uncoveredCommits.length} commit(s) are not covered by a continuous proof chain back to ${rangeBase.slice(0, 12)}.`;
    }
  }

  return {
    ok,
    ...(ok ? {} : { code: failCode, error: failError }),
    range: rawRange,
    base: rangeBase,
    head: rangeHead,
    total_commits: shas.length,
    receipted_commits: commitReports.filter((r) => r.receipted).length,
    chain_continuous: chainContinuous,
    uncovered_commits: uncoveredCommits,
    failed_receipts: failedReceipts,
    commits: commitReports,
    ...(squashTrailers ? { squash_trailers: squashTrailers } : {}),
  };
}

// Ticketless verified commit without ROADMAP.jsonl (`foundry commit -m "<msg>" --verify "<cmd>"`).
export function runAdhocCommit(
  root,
  {
    message = '',
    verify = null,
    base = 'HEAD',
    files = null,
    stokes = null,
    mutate = false,
    inPlace = false,
    strict = false,
    timeoutMs = DEFAULT_VERIFY_TIMEOUT_MS,
    changedBehaviour = '',
    noRed = null,
    dryRun = false,
    isAgent = null,
    env = process.env,
  } = {}
) {
  const checkoutRoot = resolveCheckoutRoot(root);
  const cleanMsg = stripFoundryLines(message);
  if (!cleanMsg) {
    const err = new Error('foundry commit requires -m "<message>" (or --message "<message>")');
    err.code = 'USAGE_ERROR';
    throw err;
  }

  const baseRef = String(base || 'HEAD').trim();
  const baseCommit =
    baseRef && !baseRef.startsWith('-')
      ? (gitExec(['rev-parse', '--verify', '--quiet', `${baseRef}^{commit}`], checkoutRoot) ?? '').trim()
      : '';
  const headCommit = (gitExec(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], checkoutRoot) ?? '').trim();
  if (
    !baseCommit ||
    (headCommit && baseCommit !== headCommit && gitExec(['merge-base', '--is-ancestor', baseCommit, headCommit], checkoutRoot) === null)
  ) {
    return {
      ok: false,
      code: 'BAD_BASE',
      base_ref: baseRef,
      error: !baseCommit
        ? `Base ref '${baseRef}' does not resolve to a commit in this repository.`
        : `Base ref '${baseRef}' (${baseCommit.slice(0, 12)}) is not an ancestor of HEAD.`,
    };
  }

  const settings = readProjectCheckSettings(checkoutRoot);
  const steps = splitCommandSteps(verify ?? settings?.default_verify ?? []);
  if (!steps.length) {
    return {
      ok: false,
      code: 'NO_ACCEPTANCE',
      error: 'foundry commit requires --verify "<cmd>" (or default_verify in .foundry.json).',
      fix: 'Pass --verify "<cmd>" or configure "default_verify" in .foundry.json.',
    };
  }

  const fullState = treeState(checkoutRoot, baseCommit);
  if (!fullState.available) {
    return { ok: false, code: 'GIT_UNAVAILABLE', error: 'Git repository unavailable for foundry commit.' };
  }

  const filePatterns = Array.isArray(files)
    ? files
    : typeof files === 'string'
      ? files
          .split(',')
          .map((s) => s.trim().replace(/\\/g, '/').replace(/^\.\//, ''))
          .filter(Boolean)
      : [];

  const changedFiles = filePatterns.length
    ? fullState.changedFiles.filter((rel) => filePatterns.some((pat) => matchScope(pat, rel)))
    : fullState.changedFiles;

  if (!changedFiles.length) {
    return {
      ok: false,
      code: 'NOTHING_TO_COMMIT',
      base_head: baseCommit,
      error: filePatterns.length
        ? `No changed files matched --files (${filePatterns.join(', ')}).`
        : 'No changed files to commit.',
    };
  }

  const cleanNoRed = typeof noRed === 'string' && noRed.trim() ? noRed.trim() : null;
  const cleanChangedBehaviour = typeof changedBehaviour === 'string' ? changedBehaviour.trim() : '';

  if (strict && cleanNoRed) {
    return {
      ok: false,
      code: 'STRICT_PROOF_REQUIRED',
      error: 'foundry commit --strict does not allow --no-red waivers.',
      fix: 'Add or update a discriminating test and re-run without --no-red.',
    };
  }
  if (strict && cleanChangedBehaviour) {
    return {
      ok: false,
      code: 'STRICT_PROOF_REQUIRED',
      error: 'foundry commit --strict does not allow --changed-behaviour waivers.',
      fix: 'Keep pre-existing tests passing and re-run without --changed-behaviour.',
    };
  }

  const runningAsAgent = typeof isAgent === 'boolean' ? isAgent : AGENT_MARKERS.some((k) => Boolean(env?.[k]));
  if (cleanNoRed && runningAsAgent && !isPureDocsOrAssetsDiff(checkoutRoot, changedFiles)) {
    const execFiles = changedFiles.filter((rel) => !isPureDocsOrAssetsDiff(checkoutRoot, [rel]));
    return {
      ok: false,
      code: 'HUMAN_ONLY_WAIVER',
      executable_files: execFiles,
      error: `Agents cannot use --no-red on executable or behavioral diffs (${execFiles.join(', ')}); agent --no-red is permitted only on pure docs or static assets.`,
      fix: 'Add or update a test that fails without your change, or ask the owner to run foundry commit --no-red in their own terminal.',
    };
  }

  const activeOverridesEarly = strict
    ? collectOverridesForAudit(checkoutRoot, { taskId: null, includeConsumed: false })
    : [];
  const removedChecksEarly = Array.isArray(settings?.removed_checks) ? settings.removed_checks.filter(Boolean) : [];
  if (strict && (activeOverridesEarly.length > 0 || removedChecksEarly.length > 0)) {
    return {
      ok: false,
      code: 'STRICT_PROOF_REQUIRED',
      ...(activeOverridesEarly.length > 0 ? { overrides_used: activeOverridesEarly } : {}),
      ...(removedChecksEarly.length > 0 ? { removed_checks: removedChecksEarly } : {}),
      error:
        activeOverridesEarly.length > 0
          ? 'foundry commit --strict does not allow active guard overrides.'
          : `foundry commit --strict does not allow removed_checks in .foundry.json (${removedChecksEarly.join(', ')}).`,
      fix: 'Revoke active overrides and clear removed_checks before committing with --strict.',
    };
  }

  // 0. Cryptographic control-plane, golden-fixture, and owner-sealed acceptance oracle check
  const preSeal = verifyRepoSeal(checkoutRoot, { taskId: null, consumeOverrides: false });
  if (!preSeal.ok) return { ...preSeal };

  // 1. Live code checks (anti-shortcut, deleted-test, Git integrity)
  const codeRes = liveCodeChecks({ root: checkoutRoot, baseRef: baseCommit, taskId: null });
  const relevantFindings = filePatterns.length
    ? (codeRes.findings ?? []).filter(
        (f) =>
          f.id === 'git-hidden-index' ||
          f.id === 'git-replace-refs' ||
          changedFiles.includes(f.file)
      )
    : (codeRes.findings ?? []);
  if (relevantFindings.length > 0) {
    const msg = relevantFindings.map((f) => `${f.id} (${f.file}:${f.line})`).join('; ');
    return {
      ok: false,
      code: 'CODE_CHECKS_FAILED',
      findings: relevantFindings,
      error: `Live code checks failed: ${msg}`,
      fix: 'Fix each finding at its file:line, or ask the owner to run foundry allow <check> --why "<reason>" in their own terminal.',
    };
  }

  // 2. Run every verify[] step live
  let verifyDurationMs = 0;
  for (const cmd of steps) {
    const run = runBoundedVerifyCommand(cmd, checkoutRoot, timeoutMs);
    verifyDurationMs += run.duration_ms ?? 0;
    if (!run.ok) {
      return {
        ok: false,
        code: 'VERIFY_FAILED',
        command: cmd,
        exit_code: run.exit_code,
        timed_out: run.timed_out,
        timeout_ms: timeoutMs,
        stdout: run.stdout,
        stderr: run.stderr,
        error: `Verification command failed: ${cmd}`,
      };
    }
  }

  // 3. Red + Frozen proofs against baseCommit
  const oracleFiles = activeAcceptanceOracleFiles(checkoutRoot);
  const proofChangedFiles = [
    ...new Set([...changedFiles, ...oracleFiles.filter((rel) => fullState.changedFiles.includes(rel))]),
  ];
  const { red, frozen } = proveChange(
    checkoutRoot,
    { verify: steps, base_head: baseCommit },
    { noRed: cleanNoRed, why: cleanChangedBehaviour, inPlace, oracleFiles },
    proofChangedFiles,
    timeoutMs
  );

  const proofBlockers = [];
  if (red.result === 'not-discriminating') {
    proofBlockers.push({
      code: 'NOT_DISCRIMINATING',
      error: `verify[] also passes on base ${baseCommit.slice(0, 12)}, so it cannot tell this change from no change`,
      overlaid: red.overlaid,
      fix: 'Add or update a test that fails without your change (or pass --no-red "<why>" on pure docs/assets).',
    });
  } else if (red.result === 'timed-out' || red.result === 'base-fails' || red.result === 'unavailable') {
    const detail =
      red.result === 'timed-out'
        ? `red proof timed out after ${timeoutMs} ms against base ${baseCommit.slice(0, 12)}`
        : red.result === 'base-fails'
          ? `base ${baseCommit.slice(0, 12)} also failed verify[] in the proof worktree, so the red proof is inconclusive`
          : `red proof could not run against base ${baseCommit.slice(0, 12)}`;
    proofBlockers.push({
      code: 'RED_PROOF_INCONCLUSIVE',
      red_result: red.result,
      error: detail,
      overlaid: red.overlaid,
      fix:
        red.result === 'timed-out'
          ? 'Increase --timeout-ms so base finishes within the deadline, then retry foundry commit.'
          : 'Retry with foundry commit --in-place if ignored local dependencies are missing from temporary worktrees, or fix the broken baseline.',
    });
  }
  if (frozen.result === 'behaviour-changed') {
    proofBlockers.push({
      code: 'BEHAVIOUR_CHANGED',
      error: frozen.timed_out
        ? `this change edited tests that existed at base ${baseCommit.slice(0, 12)}, and verify[] timed out after ${timeoutMs} ms checking them: ${frozen.files.join(', ')}`
        : frozen.unchecked
          ? `this change edited tests that existed at base ${baseCommit.slice(0, 12)}, and verify[] cannot run in a temporary worktree to check them: ${frozen.files.join(', ')}`
          : `the tests as they were at base ${baseCommit.slice(0, 12)} fail on this change: ${frozen.files.join(', ')}`,
      files: frozen.files,
      fix: 'Restore the edited test expectations, or pass --changed-behaviour "<why>" if the behaviour change is intentional.',
    });
  }
  if (strict && Array.isArray(frozen.unverified) && frozen.unverified.length > 0) {
    proofBlockers.push({
      code: 'STRICT_PROOF_REQUIRED',
      files: frozen.unverified,
      error: `foundry commit --strict requires verify[] to run all edited test files; not run: ${frozen.unverified.join(', ')}`,
      fix: 'Include the edited test files in --verify and retry.',
    });
  }
  if (strict && (frozen.result === 'unavailable' || frozen.timed_out)) {
    proofBlockers.push({
      code: 'STRICT_PROOF_REQUIRED',
      files: frozen.files,
      error: `foundry commit --strict requires a conclusive frozen-test proof (got ${frozen.result}).`,
      fix: 'Retry with --in-place or increase --timeout-ms so pre-existing tests complete.',
    });
  }
  if (proofBlockers.length) {
    const [first, ...also] = proofBlockers;
    return { ok: false, ...first, ...(also.length ? { also } : {}) };
  }

  // 4. Optional (or --strict) diff micro-mutation proof
  let mutation = null;
  if (mutate || strict) {
    mutation = runDiffMutationProof(checkoutRoot, {
      baseRef: baseCommit,
      changedFiles,
      commands: steps,
      timeoutMs,
      baselineDurationMs: verifyDurationMs,
      noRed: cleanNoRed,
      inPlace,
    });
    if ((mutation.hollow || (strict && mutation.evaluated > 0 && mutation.killed === 0)) && !cleanNoRed) {
      return {
        ok: false,
        code: 'HOLLOW_TEST_ORACLE',
        error:
          mutation.error ||
          `verify[] passed on all ${mutation.evaluated} diff micro-mutants (0/${mutation.evaluated} killed), indicating a hollow test oracle.`,
        mutation,
        fix: 'Strengthen tests to assert concrete return values, state transitions, or branch outcomes rather than symbol existence alone.',
      };
    }
    if (strict && mutation.inconclusive && !cleanNoRed) {
      return {
        ok: false,
        code: 'STRICT_PROOF_REQUIRED',
        error: `Diff micro-mutation proof was inconclusive (${mutation.result}); --strict requires a conclusive mutation proof.`,
        mutation,
        fix: 'Retry with --in-place or increase --timeout-ms so the mutation control and mutants complete.',
      };
    }
  }

  // 5. Physical verification against explicit --stokes and all active sealed Stokes manifests (Guard 3)
  const stokesManifests = normalizeStokesManifestList([
    ...normalizeStokesManifestList(stokes),
    ...activeStokesManifestFiles(checkoutRoot),
  ]);
  let stokesProof = null;
  if (stokesManifests.length > 0) {
    const stokesRes = verifyStokesManifests(checkoutRoot, {
      manifests: stokesManifests,
      timeoutMs,
      env,
      allowRepoKey: true,
      requireSeal: true,
    });
    if (!stokesRes.ok) {
      return { ...stokesRes };
    }
    stokesProof = stokesRes.stokes;
  }

  const activeOverrides = collectOverridesForAudit(checkoutRoot, { taskId: null, includeConsumed: false });
  const removedChecks = Array.isArray(settings?.removed_checks) ? settings.removed_checks.filter(Boolean) : [];
  if (strict && (activeOverrides.length > 0 || removedChecks.length > 0)) {
    return {
      ok: false,
      code: 'STRICT_PROOF_REQUIRED',
      ...(activeOverrides.length > 0 ? { overrides_used: activeOverrides } : {}),
      ...(removedChecks.length > 0 ? { removed_checks: removedChecks } : {}),
      error:
        activeOverrides.length > 0
          ? 'foundry commit --strict does not allow active guard overrides.'
          : `foundry commit --strict does not allow removed_checks in .foundry.json (${removedChecks.join(', ')}).`,
      fix: 'Revoke active overrides and clear removed_checks before committing with --strict.',
    };
  }

  if (!dryRun) {
    const finalSeal = verifyRepoSeal(checkoutRoot, { taskId: null, consumeOverrides: true });
    if (!finalSeal.ok) return { ...finalSeal };
  }

  const overridesUsed = collectOverridesForAudit(checkoutRoot, { taskId: null, includeConsumed: !dryRun });
  const toStage = [
    ...new Set([
      ...changedFiles,
      ...oracleFiles.filter((rel) => existsSync(join(checkoutRoot, rel))),
      ...stokesManifests.filter((rel) => existsSync(join(checkoutRoot, rel))),
    ]),
  ];
  const receipt = {
    verified_at: new Date().toISOString(),
    base_head: baseCommit,
    head: fullState.head,
    tree_digest: fullState.digest,
    changed_files: changedFiles,
    widenings: 0,
    overrides_used: overridesUsed,
    steps: steps.map((cmd) => ({ command: cmd, status: 'verified' })),
    red,
    frozen,
    ...(oracleFiles.length ? { oracle: { mode: 'owner-sealed', files: oracleFiles } } : {}),
    ...(stokesProof ? { stokes: stokesProof } : {}),
    ...(inPlace ? { in_place: true } : {}),
    ...(mutation ? { mutation } : {}),
  };
  const trailers = receiptTrailers({ id: 'adhoc', verify: steps }, receipt);

  if (dryRun) {
    return {
      ok: true,
      dry_run: true,
      committed: false,
      base_head: baseCommit,
      files: toStage,
      proof: receipt,
      trailers,
      overrides_used: overridesUsed,
    };
  }

  let commitResult;
  try {
    commitResult = stageAndCommitFiles(checkoutRoot, {
      baseHead: baseCommit,
      toStage,
      message: cleanMsg,
      trailers,
      allowEmpty: false,
    });
  } catch (err) {
    return {
      ok: false,
      code: 'COMMIT_FAILED',
      error: `verify[] passed but git commit failed: ${err.message}`,
      fix: 'Fix the Git error (e.g., leftover .git/index.lock or commit hook failure) and retry foundry commit.',
    };
  }

  if (!commitResult.committed) {
    return {
      ok: false,
      code: 'NOTHING_TO_COMMIT',
      base_head: baseCommit,
      error: 'Nothing staged to commit.',
    };
  }

  if (stokesManifests.length > 0) {
    clearTaskSeal(checkoutRoot, null);
  }

  return {
    ok: true,
    dry_run: false,
    committed: true,
    commit: commitResult,
    proof: receipt,
    overrides_used: overridesUsed,
  };
}

function isReceiptDirectMain() {
  if (!process.argv[1]) return false;
  try {
    return resolve(process.argv[1]) === resolve(RECEIPT_PATH);
  } catch {
    return false;
  }
}

function killWorkerProcessTree(child, { immediate = false } = {}) {
  if (!child?.pid) return;
  if (WINDOWS) {
    spawnSync('taskkill', ['/T', '/F', '/PID', String(child.pid)], { windowsHide: true, stdio: 'ignore', timeout: 5000 });
    return;
  }
  const signalTree = (sig) => {
    try {
      process.kill(-child.pid, sig);
    } catch {
      try {
        child.kill(sig);
      } catch {
        /* already exited */
      }
    }
  };
  signalTree('SIGTERM');
  if (!immediate) {
    setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) signalTree('SIGKILL');
    }, 2000).unref();
  }
}

async function runRangeCoordinatorMain() {
  const input = JSON.parse(readFileSync(0, 'utf8'));
  const activeChildren = new Set();
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(sig, () => {
      for (const child of activeChildren) killWorkerProcessTree(child, { immediate: true });
      process.exit(1);
    });
  }

  const runCommitWorker = (job) =>
    new Promise((done) => {
      const budget = Math.max((Number(job.timeoutMs) || DEFAULT_VERIFY_TIMEOUT_MS) * 6 + 60_000, 60_000);
      let stdout = '';
      let hung = false;
      const child = spawn(process.execPath, [RECEIPT_PATH, '--commit-worker'], {
        env: buildWorkerProcessEnv(process.env, input.innerProofJobs),
        detached: !WINDOWS,
        stdio: ['pipe', 'pipe', 'ignore'],
        windowsHide: true,
      });
      activeChildren.add(child);
      const guard = setTimeout(() => {
        hung = true;
        killWorkerProcessTree(child);
      }, budget);
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        stdout += chunk;
      });
      child.on('error', () => {
        activeChildren.delete(child);
        clearTimeout(guard);
        done({ index: job.index, ok: false, timed_out: false, result: null });
      });
      child.on('close', () => {
        activeChildren.delete(child);
        clearTimeout(guard);
        if (hung) return done({ index: job.index, ok: false, timed_out: true, result: null });
        try {
          const parsed = JSON.parse(stdout);
          done({
            index: job.index,
            ok: Boolean(parsed?.ok),
            timed_out: Boolean(parsed?.timed_out),
            result: parsed?.result ?? null,
          });
        } catch {
          done({ index: job.index, ok: false, timed_out: false, result: null });
        }
      });
      child.stdin.end(JSON.stringify({ ...job, root: input.root }));
    });

  const queue = [...(input.jobs || [])];
  const results = [];
  const worker = async () => {
    for (let job = queue.shift(); job; job = queue.shift()) {
      results.push(await runCommitWorker(job));
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Number(input.limit) || 1) }, worker));
  const allValid = results.length === (input.jobs || []).length && results.every((r) => r.result !== null || r.timed_out);
  process.stdout.write(JSON.stringify({ ok: allValid, results }));
}

function runCommitWorkerMain() {
  const job = JSON.parse(readFileSync(0, 'utf8'));
  const tracker = { timedOut: false };
  const result = verifyCommit(job.root, {
    commit: job.commit,
    commands: job.commands,
    timeoutMs: job.timeoutMs,
    lookupTask: job.taskEntry ? () => job.taskEntry : null,
    stokes: job.stokes,
    stokesAncestor: job.stokesAncestor,
    stokesKey: deserializeStokesKey(job.stokesKey),
    env: job.env || process.env,
    stokesAllowUnstoked: Boolean(job.stokesAllowUnstoked),
    _pruneWorktrees: false,
    _timeoutTracker: tracker,
  });
  process.stdout.write(JSON.stringify({ ok: true, result, timed_out: tracker.timedOut }));
}

if (isReceiptDirectMain()) {
  const mode = process.argv[2];
  if (mode === '--range-coordinator') {
    runRangeCoordinatorMain().catch((err) => {
      process.stderr.write(`${err?.stack || err?.message || String(err)}\n`);
      process.exit(1);
    });
  } else if (mode === '--commit-worker') {
    runCommitWorkerMain();
  }
}
