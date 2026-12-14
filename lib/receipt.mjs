// Proof Receipt Trailers, Commit & Range Verification, and Ticketless `foundry commit` (`lib/receipt.mjs`).
// Zero dependency on ROADMAP.jsonl or lib/ledger.mjs: works in any Git repository.
// Zero runtime dependencies; zero dynamic `import()`.
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  AGENT_MARKERS,
  collectOverridesForAudit,
  liveCodeChecks,
  matchScope,
  readProjectCheckSettings,
} from './code-checks.mjs';
import { gitExec, resolveCheckoutRoot, resolveLedgerRoot } from './host-adapter.mjs';
import {
  closeTempWorktree,
  DEFAULT_VERIFY_TIMEOUT_MS,
  formatMutationClaim,
  isPureDocsOrAssetsDiff,
  isSharedLedgerPath,
  openTempWorktree,
  proveChange,
  runBoundedVerifyCommand,
  runDiffMutationProof,
  runVerifyJob,
  splitCommandSteps,
  treeState,
} from './proof.mjs';
import { activeAcceptanceOracleFiles, verifyRepoSeal } from './seal.mjs';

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

export function computeSquashChainDigest({ tasks = '', base = '', verify = '', tree = '', diff = '' } = {}) {
  return sha256Hex(
    JSON.stringify({
      tasks: String(tasks || '').trim(),
      base: String(base || '').trim(),
      verify: String(verify || '').trim(),
      tree: String(tree || '').trim(),
      diff: String(diff || '').trim(),
    })
  );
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
  return [
    `Foundry-Task: ${task.id ?? 'adhoc'}`,
    `Foundry-Base: ${receipt.base_head}`,
    `Foundry-Verify: ${task.verify.map(oneLine).join(' && ')}`,
    `Foundry-Red: ${claim(receipt.red)}`,
    `Foundry-Frozen: ${claim(receipt.frozen)}`,
    `Foundry-Overrides: ${receipt.overrides_used.length}`,
    `Foundry-Widened: ${receipt.widenings ?? 0}`,
    ...(receipt.mutation ? [`Foundry-Mutation: ${formatMutationClaim(receipt.mutation)}`] : []),
    ...(oracleTrailer ? [oracleTrailer] : []),
    `Foundry-Proof: ${sha256Hex(JSON.stringify(receipt))}`,
  ];
}

// Stages only `toStage` (preserving 100755 bits and unstaging anything outside `toStage`), injects
// `Foundry-Tree` and `Foundry-Diff` into receipt trailers right before `Foundry-Proof`, and commits.
export function stageAndCommitFiles(root, { baseHead = 'HEAD', toStage = [], message, trailers = null, taskId = null, allowEmpty = false } = {}) {
  const cleanStage = [...new Set(toStage.filter(Boolean))];
  if (!cleanStage.length && !allowEmpty) return { committed: false, reason: 'nothing-to-commit' };

  const preStageRaw = cleanStage.length ? (gitExec(['ls-files', '-s', '-z', '--', ...cleanStage], root) ?? '') : '';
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
  if (addable.length && gitExec(['add', '-A', '--', ...addable], root) === null) {
    throw new Error(`git add failed for: ${addable.join(', ')}`);
  }
  if (execBitFiles.length > 0) {
    for (const rel of execBitFiles) {
      try {
        chmodSync(join(resolve(root), rel), 0o755);
      } catch {
        /* ignore filesystems without POSIX mode bits */
      }
    }
    gitExec(['update-index', '--chmod=+x', '--', ...execBitFiles], root);
  }

  const stagedRaw = gitExec(['diff', '--no-ext-diff', '--cached', '--name-only', '--no-renames', '--relative', '-z'], root) ?? '';
  const stagedAll = stagedRaw.split('\0').filter(Boolean);
  if (!stagedAll.length && !allowEmpty) return { committed: false, reason: 'nothing-to-commit' };

  const toStageSet = new Set(cleanStage);
  const extraStaged = stagedAll.filter((rel) => !toStageSet.has(rel));
  if (extraStaged.length > 0) {
    gitExec(['reset', '-q', 'HEAD', '--', ...extraStaged], root);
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

  const res = gitExec(['commit', ...(allowEmpty ? ['--allow-empty'] : []), '-m', fullMsg], root, 30000);
  if (res === null) throw new Error('git commit failed');
  const newHead = (gitExec(['rev-parse', 'HEAD'], root) || '').trim();
  const files = (gitExec(['show', '--name-only', '--no-renames', '--relative', '--format=', '-z', 'HEAD'], root) ?? '')
    .split('\0')
    .filter(Boolean);
  return { committed: true, head: newHead, files };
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
  'foundry-tree',
  'foundry-diff',
  'foundry-proof',
]);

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

// Re-derives the proof a commit claims in its Foundry-* trailers, in a temporary worktree at
// that commit. The commands come from the caller or an optional `lookupTask` callback; text
// from the commit message is compared, never run.
export function verifyCommit(root, { commit, commands = [], timeoutMs = DEFAULT_VERIFY_TIMEOUT_MS, lookupTask = null } = {}) {
  const commitRef = String(commit ?? '').trim();
  if (!commitRef || commitRef.startsWith('-')) {
    throw new Error(`foundry verify --commit: ${commit} is not a commit in this repository`);
  }
  const sha = (gitExec(['rev-parse', '--verify', '--quiet', `${commitRef}^{commit}`], root) ?? '').trim();
  if (!sha) throw new Error(`foundry verify --commit: ${commit} is not a commit in this repository`);
  const claims = new Map();
  const mismatches = [];
  for (const line of (gitExec(['show', '-s', '--format=%(trailers:only,unfold)', sha], root) ?? '').split('\n')) {
    const found = /^(foundry-[a-z-]+):\s*(.*)$/i.exec(line.trim());
    if (!found) continue;
    const key = found[1].toLowerCase();
    if (claims.has(key)) mismatches.push(`duplicate-${key}`);
    claims.set(key, found[2]);
  }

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
    if (
      !squashBase ||
      !claims.has('foundry-squash-tree') ||
      !claims.has('foundry-squash-diff') ||
      !claims.has('foundry-squash-chain')
    ) {
      return { ok: false, code: 'NO_RECEIPT', commit: sha, error: 'Incomplete Foundry-Squash-* trailers on commit.' };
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
          })
        : null;
    const checked = {
      tree: Boolean(actualTree) && claims.get('foundry-squash-tree') === actualTree,
      diff: Boolean(actualDiff) && claims.get('foundry-squash-diff') === actualDiff,
      chain: Boolean(expectedChain) && /^[0-9a-f]{64}$/.test(claimedChain) && claimedChain === expectedChain,
    };
    if (!checked.tree) mismatches.push('tree');
    if (!checked.diff) mismatches.push('diff');
    if (!checked.chain) mismatches.push('chain');

    const tmpParent = mkdtempSync(join(tmpdir(), 'foundry-verifywt-'));
    const wt = join(tmpParent, 'wt');
    try {
      openTempWorktree(root, wt, sha);
      const verifyOk = runVerifyJob(givenSteps, wt, timeoutMs) === true;
      checked.verify = { ok: verifyOk };
      if (!verifyOk) mismatches.push('verify');
    } finally {
      closeTempWorktree(root, wt);
      rmSync(tmpParent, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      gitExec(['worktree', 'prune'], root, 10000);
    }

    return {
      ok: mismatches.length === 0,
      match: mismatches.length === 0,
      squash: true,
      commit: sha,
      base: squashBase,
      tasks: claims.get('foundry-squash-tasks') ?? '',
      commands_from: 'caller',
      checked,
      claimed_only: {},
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
  if (steps.map(oneLine).join(' && ') !== claims.get('foundry-verify')) mismatches.push('verify-commands');

  const word = (key) => /^[\w-]*/.exec(claims.get(key) ?? '')[0];
  const checked = {};
  const claimedOnly = { overrides: claims.get('foundry-overrides') ?? null, widened: claims.get('foundry-widened') ?? null };
  const oracleClaim = claims.has('foundry-oracle') ? claims.get('foundry-oracle') : null;
  const oracleFiles = oracleClaim ? parseOracleTrailerFiles(oracleClaim, entry) : [];

  const tmpParent = mkdtempSync(join(tmpdir(), 'foundry-verifywt-'));
  const wt = join(tmpParent, 'wt');
  let proofTreeMatches = null;
  try {
    openTempWorktree(root, wt, sha);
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
    const declared = word('foundry-red') === 'none-declared';
    const proof = proveChange(
      wt,
      { verify: steps, base_head: base },
      { noRed: declared ? 'claimed' : null, why: 'claimed', oracleFiles },
      changed,
      timeoutMs,
      { verify: null }
    );
    checked.verify = { ok: Boolean(proof.ran.verify) };
    if (!checked.verify.ok) mismatches.push('verify');
    if (declared) {
      claimedOnly.red = claims.get('foundry-red');
    } else {
      checked.red = { claimed: word('foundry-red'), actual: proof.red.result };
      if (
        checked.red.claimed !== checked.red.actual ||
        proof.red.result === 'timed-out' ||
        proof.red.result === 'base-fails' ||
        proof.red.result === 'unavailable'
      ) {
        mismatches.push('red');
      }
    }
    checked.frozen = { claimed: word('foundry-frozen'), actual: proof.frozen.result };
    if (checked.frozen.claimed !== checked.frozen.actual) mismatches.push('frozen');
    if (claims.has('foundry-mutation')) {
      const mutProof = runDiffMutationProof(wt, {
        baseRef: base,
        changedFiles: changed,
        commands: steps,
        timeoutMs,
        noRed: declared ? 'claimed' : null,
      });
      checked.mutation = { claimed: claims.get('foundry-mutation'), actual: formatMutationClaim(mutProof) };
      if (checked.mutation.claimed !== checked.mutation.actual || mutProof.inconclusive) mismatches.push('mutation');
    }
  } finally {
    closeTempWorktree(root, wt);
    rmSync(tmpParent, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    gitExec(['worktree', 'prune'], root, 10000);
  }

  // KF11: Foundry-Oracle: owner-sealed can only be verified from Git history when every named
  // acceptance oracle file was committed in an ancestor (`base`) and stayed unchanged in `base..sha`.
  // Otherwise classify it honestly under `claimed_only.oracle`.
  if (oracleClaim !== null) {
    if (word('foundry-oracle') === 'owner-sealed' && verifyOracleAncestorCommitted(root, base, sha, oracleFiles)) {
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
    claimedOnly.proof = claims.get('foundry-proof') ?? null;
    claimedOnly.base = base;
    if (treeClaimOk !== null) {
      checked.tree = treeClaimOk;
      if (!checked.tree) mismatches.push('tree');
    }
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

export function verifyCommitRange(
  root,
  { range, commands = [], timeoutMs = DEFAULT_VERIFY_TIMEOUT_MS, attestSquash = false, lookupTask = null } = {}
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
  const commitReports = [];
  const coveredShas = new Set();

  for (const sha of shas) {
    const claims = new Map();
    for (const line of (gitExec(['show', '-s', '--format=%(trailers:only,unfold)', sha], root) ?? '').split('\n')) {
      const found = /^(foundry-[a-z-]+):\s*(.*)$/i.exec(line.trim());
      if (found) claims.set(found[1].toLowerCase(), found[2]);
    }
    const hasReceiptClaim = hasStandardReceiptClaims(claims) || hasSquashReceiptClaims(claims);
    if (!hasReceiptClaim) {
      commitReports.push({
        commit: sha,
        receipted: false,
        checkpoint: /\(unverified\)/i.test(claims.get('foundry-task') ?? ''),
        ok: null,
        match: null,
      });
      continue;
    }

    const res = verifyCommit(root, { commit: sha, commands, timeoutMs, lookupTask });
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
    commitReports.push({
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
      proof: claims.get('foundry-proof') ?? claims.get('foundry-squash-chain') ?? null,
      mismatches: res.mismatches ?? [],
    });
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

  const uncoveredCommits = shas.filter((s) => !coveredShas.has(s));
  const failedReports = commitReports.filter((r) => r.receipted && !r.ok);
  const failedReceipts = failedReports.map((r) => r.commit);
  const chainContinuous = chainReachedBase && uncoveredCommits.length === 0 && failedReceipts.length === 0;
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
    const chainDigest = computeSquashChainDigest({
      tasks: tasksStr,
      base: rangeBase,
      verify: combinedVerify,
      tree: headTree,
      diff: squashDiff,
    });
    squashTrailers = [
      `Foundry-Squash-Tasks: ${tasksStr}`,
      `Foundry-Squash-Base: ${rangeBase}`,
      ...(combinedVerify ? [`Foundry-Squash-Verify: ${combinedVerify}`] : []),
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
    mutate = false,
    inPlace = false,
    strict = false,
    timeoutMs = DEFAULT_VERIFY_TIMEOUT_MS,
    changedBehaviour = '',
    noRed = null,
    dryRun = false,
    isAgent = null,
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
  const baseCommit = (gitExec(['rev-parse', '--verify', '--quiet', `${baseRef}^{commit}`], checkoutRoot) ?? '').trim();
  if (!baseCommit) {
    return {
      ok: false,
      code: 'BAD_BASE',
      base_ref: baseRef,
      error: `Base ref '${baseRef}' does not resolve to a commit in this repository.`,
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

  if (strict && noRed) {
    return {
      ok: false,
      code: 'STRICT_PROOF_REQUIRED',
      error: 'foundry commit --strict does not allow --no-red waivers.',
      fix: 'Add or update a discriminating test and re-run without --no-red.',
    };
  }

  const runningAsAgent = typeof isAgent === 'boolean' ? isAgent : AGENT_MARKERS.some((k) => Boolean(process.env[k]));
  if (noRed && runningAsAgent && !isPureDocsOrAssetsDiff(checkoutRoot, changedFiles)) {
    const execFiles = changedFiles.filter((rel) => !isPureDocsOrAssetsDiff(checkoutRoot, [rel]));
    return {
      ok: false,
      code: 'HUMAN_ONLY_WAIVER',
      executable_files: execFiles,
      error: `Agents cannot use --no-red on executable or behavioral diffs (${execFiles.join(', ')}); agent --no-red is permitted only on pure docs or static assets.`,
      fix: 'Add or update a test that fails without your change, or ask the owner to run foundry commit --no-red in their own terminal.',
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
    { noRed, why: changedBehaviour, inPlace, oracleFiles },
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
      noRed,
      inPlace,
    });
    if (mutation.hollow && !noRed) {
      return {
        ok: false,
        code: 'HOLLOW_TEST_ORACLE',
        error: mutation.error,
        mutation,
        fix: 'Strengthen tests to assert concrete return values, state transitions, or branch outcomes rather than symbol existence alone.',
      };
    }
    if (strict && mutation.inconclusive && !noRed) {
      return {
        ok: false,
        code: 'STRICT_PROOF_REQUIRED',
        error: `Diff micro-mutation proof was inconclusive (${mutation.result}); --strict requires a conclusive mutation proof.`,
        mutation,
        fix: 'Retry with --in-place or increase --timeout-ms so the mutation control and mutants complete.',
      };
    }
  }

  const activeOverrides = collectOverridesForAudit(checkoutRoot, { taskId: null, includeConsumed: false });
  if (strict && activeOverrides.length > 0) {
    return {
      ok: false,
      code: 'STRICT_PROOF_REQUIRED',
      overrides_used: activeOverrides,
      error: 'foundry commit --strict does not allow active guard overrides.',
      fix: 'Revoke active overrides or resolve the underlying guard findings before committing with --strict.',
    };
  }

  if (!dryRun) {
    const finalSeal = verifyRepoSeal(checkoutRoot, { taskId: null, consumeOverrides: true });
    if (!finalSeal.ok) return { ...finalSeal };
  }

  const overridesUsed = collectOverridesForAudit(checkoutRoot, { taskId: null, includeConsumed: !dryRun });
  const toStage = [...new Set([...changedFiles, ...oracleFiles.filter((rel) => existsSync(join(checkoutRoot, rel)))])];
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

  return {
    ok: true,
    dry_run: false,
    committed: true,
    commit: commitResult,
    proof: receipt,
    overrides_used: overridesUsed,
  };
}
