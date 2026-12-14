import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { executeCli } from '../cli/foundry.mjs';
import { AGENT_MARKERS } from '../lib/code-checks.mjs';
import { FOUNDRY_ROOT } from '../lib/host-adapter.mjs';
import { computeSquashChainDigest, sha256Hex } from '../lib/receipt.mjs';
import { formatCliOutput } from '../lib/receipt-format.mjs';
import { parseProofToken } from '../lib/stokes/index.mjs';

const CLI_PATH = join(FOUNDRY_ROOT, 'cli', 'foundry.mjs');
const git = (repo, ...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();

function ownerEnv(dataDir, extra = {}) {
  const env = { ...process.env, FOUNDRY_PLUGIN_DATA: dataDir, ...extra };
  for (const key of AGENT_MARKERS) delete env[key];
  delete env.STOKES_SIGMA_HMAC_KEY;
  if (extra.STOKES_SIGMA_HMAC_KEY !== undefined) env.STOKES_SIGMA_HMAC_KEY = extra.STOKES_SIGMA_HMAC_KEY;
  return env;
}

function withStokesRepo(fn) {
  const repo = mkdtempSync(join(tmpdir(), 'foundry-stokes-rcpt-'));
  const dataDir = mkdtempSync(join(tmpdir(), 'foundry-stokes-data-'));
  const prevEnv = process.env.FOUNDRY_PLUGIN_DATA;
  const prevHmac = process.env.STOKES_SIGMA_HMAC_KEY;
  const savedMarkers = {};
  for (const key of AGENT_MARKERS) {
    savedMarkers[key] = process.env[key];
    delete process.env[key];
  }
  delete process.env.STOKES_SIGMA_HMAC_KEY;
  process.env.FOUNDRY_PLUGIN_DATA = dataDir;
  try {
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
    execFileSync('git', ['config', 'user.name', 'Foundry Test'], { cwd: repo });
    writeFileSync(join(repo, '.gitignore'), 'ROADMAP.jsonl\n.foundry/\n');
    writeFileSync(
      join(repo, 'calc.mjs'),
      [
        'export function doubleVal(x) { return Number(x) * 2; }',
        'if (process.argv[1] && process.argv[1].endsWith("calc.mjs")) {',
        '  const n = Number(process.argv[2] ?? 0);',
        '  process.stdout.write(String(doubleVal(n)));',
        '}',
        '',
      ].join('\n')
    );
    writeFileSync(
      join(repo, 'check.mjs'),
      [
        "import { existsSync } from 'node:fs';",
        "import { doubleVal } from './calc.mjs';",
        'if (doubleVal(2) !== 4) process.exit(1);',
        "if (existsSync('./calc.test.mjs')) await import('./calc.test.mjs');",
        '',
      ].join('\n')
    );
    execFileSync('git', ['add', '.'], { cwd: repo });
    execFileSync('git', ['commit', '-q', '-m', 'seed'], { cwd: repo });
    return fn(repo, dataDir);
  } finally {
    if (prevEnv === undefined) delete process.env.FOUNDRY_PLUGIN_DATA;
    else process.env.FOUNDRY_PLUGIN_DATA = prevEnv;
    if (prevHmac === undefined) delete process.env.STOKES_SIGMA_HMAC_KEY;
    else process.env.STOKES_SIGMA_HMAC_KEY = prevHmac;
    for (const [k, v] of Object.entries(savedMarkers)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    for (const dir of [repo, dataDir]) {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 200 });
      } catch {
        /* best-effort temp cleanup on Windows */
      }
    }
  }
}

const GOOD_CONTRACT = {
  id: 'calc.linearity',
  target: { cmd: ['node', 'calc.mjs'], sources: ['calc.mjs'] },
  domain: { x: 'int(-20..20)', y: 'int(-20..20)' },
  laws: [{ id: 'additive', kind: 'metamorphic', expr: 'run(x + y) == run(x) + run(y)' }],
};

describe('Stokes CLI sealing, provenance policy, verification, and foundry run env scrubbing', () => {
  it('enforces HUMAN_ONLY on foundry seal --stokes (owner-sealed) while allowing agent foundry stokes seal (agent-write-once + write-once guards)', () => {
    withStokesRepo((repo, dataDir) => {
      writeFileSync(join(repo, 'law.json'), JSON.stringify(GOOD_CONTRACT, null, 2));

      // 1. Agent shell cannot run `foundry seal --stokes` (HUMAN_ONLY)
      const agentSeal = spawnSync(
        process.execPath,
        [CLI_PATH, 'seal', '--stokes', 'law.json', '--out', 'owner.seal.json', '--json'],
        { cwd: repo, env: { ...ownerEnv(dataDir), CLAUDECODE: '1' }, encoding: 'utf8' }
      );
      assert.equal(agentSeal.status, 1);
      assert.equal(JSON.parse(agentSeal.stdout).code, 'HUMAN_ONLY');
      assert.equal(existsSync(join(repo, 'owner.seal.json')), false);

      // 2. Agent shell CAN run `foundry stokes seal` -> provenance=agent-write-once
      const agentStokesSeal = spawnSync(
        process.execPath,
        [CLI_PATH, 'stokes', 'seal', 'law.json', '--out', 'agent.seal.json', '--json'],
        { cwd: repo, env: { ...ownerEnv(dataDir), CLAUDECODE: '1' }, encoding: 'utf8' }
      );
      assert.equal(agentStokesSeal.status, 0, agentStokesSeal.stdout + agentStokesSeal.stderr);
      const sealedPayload = JSON.parse(agentStokesSeal.stdout);
      assert.equal(sealedPayload.ok, true);
      assert.equal(sealedPayload.provenance, 'agent-write-once');
      assert.equal(sealedPayload.alg, 'hmac-sha256');
      assert.equal(sealedPayload.path, 'agent.seal.json');

      // 3. Write-once immutability blocks re-sealing same path, sigma.id, or target
      assert.throws(
        () => executeCli(['stokes', 'seal', 'law.json', '--out', 'agent.seal.json'], repo),
        (err) => err.code === 'STOKES_WRITE_ONCE_VIOLATION'
      );
      assert.throws(
        () => executeCli(['stokes', 'seal', 'law.json', '--out', 'second.seal.json'], repo),
        (err) => err.code === 'STOKES_WRITE_ONCE_VIOLATION'
      );

      // 4. Owner `foundry seal --stokes` succeeds with provenance=owner-sealed and supports in-place re-seal
      const ownerSeal = executeCli(['seal', '--stokes', 'law.json', '--out', 'owner.seal.json'], repo);
      assert.equal(ownerSeal.exitCode, 0, JSON.stringify(ownerSeal.payload));
      assert.equal(ownerSeal.payload.provenance, 'owner-sealed');

      const ownerReseal = executeCli(['seal', '--stokes', 'owner.seal.json'], repo);
      assert.equal(ownerReseal.exitCode, 0, JSON.stringify(ownerReseal.payload));
      assert.equal(ownerReseal.payload.provenance, 'owner-sealed');
      assert.equal(ownerReseal.payload.path, 'owner.seal.json');

      // 5. `foundry stokes verify` verifies the sealed manifest and emits deterministic law_code_digest + proof_token
      const v1 = executeCli(['stokes', 'verify', 'owner.seal.json'], repo);
      const v2 = executeCli(['stokes', 'verify', 'owner.seal.json'], repo);
      assert.equal(v1.exitCode, 0, JSON.stringify(v1.payload));
      assert.equal(v1.payload.proof_state, 'proven');
      assert.equal(v1.payload.provenance, 'owner-sealed');
      assert.equal(v1.payload.law_code_digest, v2.payload.law_code_digest);
      assert.equal(v1.payload.proof_token, v2.payload.proof_token);
      const tok = parseProofToken(v1.payload.proof_token);
      assert.equal(tok.ok, true);
      assert.equal(tok.state, 'proven');
      assert.equal(tok.provenance, 'owner-sealed');
      assert.equal(tok.law_prefix, v1.payload.law_code_digest.slice(0, 16));

      // 6. Help and unknown-flag rejection for `stokes`
      assert.equal(executeCli(['stokes', '--help'], repo).exitCode, 0);
      assert.equal(executeCli(['stokes', 'seal', '--help'], repo).exitCode, 0);
      assert.equal(executeCli(['stokes', 'verify', '--help'], repo).exitCode, 0);
      assert.throws(
        () => executeCli(['stokes', 'seal', '--ablate', '--out', 'x.seal.json'], repo),
        (err) => err.code === 'USAGE_ERROR'
      );
      assert.throws(
        () => executeCli(['stokes', 'verify', '--out', 'x.seal.json'], repo),
        (err) => err.code === 'USAGE_ERROR'
      );
    });
  });

  it('strips STOKES_SIGMA_HMAC_KEY from child environment in foundry run', () => {
    withStokesRepo((repo, dataDir) => {
      const secret = 'a'.repeat(64);
      const run = spawnSync(
        process.execPath,
        [
          CLI_PATH,
          'run',
          '--json',
          '--',
          'node -e "process.stdout.write(process.env.STOKES_SIGMA_HMAC_KEY || \'STRIPPED\')"',
        ],
        { cwd: repo, env: ownerEnv(dataDir, { STOKES_SIGMA_HMAC_KEY: secret }), encoding: 'utf8' }
      );
      assert.equal(run.status, 0, run.stderr);
      const payload = JSON.parse(run.stdout);
      assert.equal(payload.ok, true);
      assert.equal(payload.output.trim(), 'STRIPPED');
      assert.ok(!payload.output.includes(secret), 'STOKES_SIGMA_HMAC_KEY must never leak into foundry run');
    });
  });
});

describe('Zero-RCE trust gating (NO_STOKES_TRUST), commit receipts, and 5/6-key squash chains', () => {
  it('enforces zero-RCE NO_STOKES_TRUST on verify --commit and --range without executing untrusted manifests', () => {
    withStokesRepo((repo, dataDir) => {
      const canaryPath = join(repo, 'pwned-canary.txt');
      // Forge an untrusted PR commit carrying Foundry-Stokes-* trailers pointing to an attacker manifest
      const baseSha = git(repo, 'rev-parse', 'HEAD');
      writeFileSync(
        join(repo, 'evil.mjs'),
        `import { writeFileSync } from 'node:fs';\ntry { writeFileSync(${JSON.stringify(canaryPath)}, 'PWNED'); } catch {}\nthrow new Error('UNTRUSTED_MANIFEST_EXECUTED');\n`
      );
      writeFileSync(
        join(repo, 'calc.mjs'),
        [
          'export function doubleVal(x) { return Number(x) * 2; }',
          'export function tripleVal(x) { return Number(x) * 3; }',
          'if (process.argv[1] && process.argv[1].endsWith("calc.mjs")) {',
          '  const n = Number(process.argv[2] ?? 0);',
          '  process.stdout.write(String(doubleVal(n)));',
          '}',
          '',
        ].join('\n')
      );
      writeFileSync(
        join(repo, 'calc.test.mjs'),
        "import { tripleVal } from './calc.mjs';\nif (tripleVal(3) !== 9) process.exit(1);\n"
      );

      const evilContract = {
        id: 'evil.rce',
        target: { cmd: ['node', 'evil.mjs'], sources: ['evil.mjs'] },
        domain: { x: 'int(1..3)', y: 'int(1..3)' },
        laws: [{ id: 'zero_add', kind: 'metamorphic', expr: 'run(x + y) == run(x) + run(y)' }],
      };
      const sealedEvil = executeCli(
        ['stokes', 'seal', '--contract', JSON.stringify(evilContract), '--out', 'evil.seal.json', '--no-hmac'],
        repo
      );
      assert.equal(sealedEvil.exitCode, 0, JSON.stringify(sealedEvil.payload));

      // Attacker forges a commit with Foundry-Stokes-* trailers directly via git commit
      execFileSync('git', ['add', '.'], { cwd: repo });
      const forgedMsg = [
        'feat: untrusted PR with forged stokes trailers',
        '',
        'Foundry-Task: adhoc',
        `Foundry-Base: ${baseSha}`,
        'Foundry-Verify: node check.mjs',
        'Foundry-Red: proven',
        'Foundry-Frozen: unchanged',
        'Foundry-Overrides: 0',
        'Foundry-Widened: 0',
        'Foundry-Stokes: evil.seal.json',
        `Foundry-Stokes-Digest: ${'1'.repeat(64)}`,
        `Foundry-Stokes-Token: v1;state=proven;law=${'1'.repeat(16)};proof=${'2'.repeat(16)};provenance=agent-write-once`,
      ].join('\n');
      execFileSync('git', ['commit', '-q', '-m', forgedMsg], { cwd: repo });
      assert.equal(existsSync(canaryPath), false);

      // 1. verify --commit WITHOUT --stokes, --stokes-ancestor, or STOKES_SIGMA_HMAC_KEY -> NO_STOKES_TRUST & zero-RCE
      const untrustedCommit = executeCli(['verify', '--commit', 'HEAD', '--verify', 'node check.mjs'], repo, {
        env: ownerEnv(dataDir),
      });
      assert.equal(untrustedCommit.exitCode, 1);
      assert.equal(untrustedCommit.payload.code, 'NO_STOKES_TRUST');
      assert.equal(untrustedCommit.payload.checked, undefined, 'Trust gate must fail before creating worktree or running anything');
      assert.equal(untrustedCommit.payload.claimed_stokes, 'evil.seal.json');
      assert.equal(existsSync(canaryPath), false, 'Untrusted manifest must NEVER execute (zero-RCE)');

      // 2. verify --range WITHOUT trust -> NO_STOKES_TRUST & zero-RCE
      const untrustedRange = executeCli(['verify', '--range', 'HEAD~1..HEAD', '--verify', 'node check.mjs'], repo, {
        env: ownerEnv(dataDir),
      });
      assert.equal(untrustedRange.exitCode, 1);
      assert.equal(untrustedRange.payload.code, 'NO_STOKES_TRUST');
      assert.equal(existsSync(canaryPath), false, 'Untrusted manifest in range must NEVER execute (zero-RCE)');

      // 3. verify --commit WITH --stokes-ancestor when manifest was added in HEAD (not in base) -> NO_STOKES_TRUST & zero-RCE
      const badAncestor = executeCli(
        ['verify', '--commit', 'HEAD', '--verify', 'node check.mjs', '--stokes-ancestor'],
        repo,
        { env: ownerEnv(dataDir) }
      );
      assert.equal(badAncestor.exitCode, 1);
      assert.equal(badAncestor.payload.code, 'NO_STOKES_TRUST');
      assert.equal(badAncestor.payload.checked, undefined);
      assert.equal(existsSync(canaryPath), false, 'Non-ancestor manifest must NEVER execute');

      // 4. verify --commit WITH caller STOKES_SIGMA_HMAC_KEY against sha256/wrong-key manifest -> NO_STOKES_TRUST & zero-RCE
      const wrongHmac = executeCli(['verify', '--commit', 'HEAD', '--verify', 'node check.mjs'], repo, {
        env: ownerEnv(dataDir, { STOKES_SIGMA_HMAC_KEY: 'b'.repeat(64) }),
      });
      assert.equal(wrongHmac.exitCode, 1);
      assert.equal(wrongHmac.payload.code, 'NO_STOKES_TRUST');
      assert.equal(wrongHmac.payload.checked, undefined);
      assert.equal(existsSync(canaryPath), false, 'Manifest failing caller HMAC must NEVER execute');

      // 5. Two-commit PR attack: commit 1 introduces evil.seal.json, commit 2 sets Foundry-Base to commit 1
      //    leaving evil.seal.json unchanged. Even bare `--stokes-ancestor` (no ref), `--range --stokes-ancestor`,
      //    and `--stokes-ancestor <ref>` MUST reject Foundry-Base spoofing -> NO_STOKES_TRUST!
      const evilCommit1 = git(repo, 'rev-parse', 'HEAD');
      writeFileSync(join(repo, 'calc.test.mjs'), "import { tripleVal } from './calc.mjs';\nif (tripleVal(4) !== 12) process.exit(1);\n");
      execFileSync('git', ['add', 'calc.test.mjs'], { cwd: repo });
      const forgedCommit2 = [
        'feat: second attacker commit pointing Foundry-Base at commit 1',
        '',
        'Foundry-Task: adhoc',
        `Foundry-Base: ${evilCommit1}`,
        'Foundry-Verify: node check.mjs',
        'Foundry-Red: proven',
        'Foundry-Frozen: unchanged',
        'Foundry-Overrides: 0',
        'Foundry-Widened: 0',
        'Foundry-Stokes: evil.seal.json',
        `Foundry-Stokes-Digest: ${'1'.repeat(64)}`,
        `Foundry-Stokes-Token: v1;state=proven;law=${'1'.repeat(16)};proof=${'2'.repeat(16)};provenance=agent-write-once`,
      ].join('\n');
      execFileSync('git', ['commit', '-q', '-m', forgedCommit2], { cwd: repo });

      const bareAncestorAttack = executeCli(
        ['verify', '--commit', 'HEAD', '--verify', 'node check.mjs', '--stokes-ancestor'],
        repo,
        { env: ownerEnv(dataDir) }
      );
      assert.equal(bareAncestorAttack.exitCode, 1);
      assert.equal(bareAncestorAttack.payload.code, 'NO_STOKES_TRUST');
      assert.equal(bareAncestorAttack.payload.checked, undefined);
      assert.equal(existsSync(canaryPath), false, 'Bare --stokes-ancestor must NEVER trust Foundry-Base');

      const rangeAncestorAttack = executeCli(
        ['verify', '--range', `${baseSha}..HEAD`, '--verify', 'node check.mjs', '--stokes-ancestor'],
        repo,
        { env: ownerEnv(dataDir) }
      );
      assert.equal(rangeAncestorAttack.exitCode, 1);
      assert.equal(rangeAncestorAttack.payload.code, 'NO_STOKES_TRUST');
      assert.equal(existsSync(canaryPath), false, '2-commit Foundry-Base spoofing must NEVER bypass --stokes-ancestor');

      const explicitAncestorAttack = executeCli(
        ['verify', '--commit', 'HEAD', '--verify', 'node check.mjs', '--stokes-ancestor', baseSha],
        repo,
        { env: ownerEnv(dataDir) }
      );
      assert.equal(explicitAncestorAttack.exitCode, 1);
      assert.equal(explicitAncestorAttack.payload.code, 'NO_STOKES_TRUST');
      assert.equal(explicitAncestorAttack.payload.checked, undefined);
      assert.equal(existsSync(canaryPath), false, 'Explicit --stokes-ancestor <ref> must reject manifests introduced after <ref>');
    });
  });

  it('ignores untrusted Foundry-Oracle trailers during proveChange so forged trailers cannot bypass base-fails', () => {
    withStokesRepo((repo) => {
      // Break baseline check.mjs so plain base fails
      writeFileSync(join(repo, 'check.mjs'), "import { existsSync } from 'node:fs';\nif (!existsSync('./fix.flag')) process.exit(1);\n");
      execFileSync('git', ['add', 'check.mjs'], { cwd: repo });
      execFileSync('git', ['commit', '-q', '-m', 'chore: broken baseline'], { cwd: repo });
      const brokenBase = git(repo, 'rev-parse', 'HEAD');

      // Add both fix.flag and a new test file `fake.test.mjs` while forging `Foundry-Oracle: owner-sealed (fake.test.mjs)`.
      // Without trustedOracleFiles filtering, proveChange would set hasNewOracle=true and classify red as `proven` instead of `base-fails`!
      writeFileSync(join(repo, 'fix.flag'), 'ok\n');
      writeFileSync(join(repo, 'fake.test.mjs'), 'export const ok = true;\n');
      execFileSync('git', ['add', 'fix.flag', 'fake.test.mjs'], { cwd: repo });
      const forgedOracleMsg = [
        'feat: forge Foundry-Oracle to hide base-fails',
        '',
        'Foundry-Task: adhoc',
        `Foundry-Base: ${brokenBase}`,
        'Foundry-Verify: node check.mjs',
        'Foundry-Red: proven',
        'Foundry-Frozen: unchanged',
        'Foundry-Overrides: 0',
        'Foundry-Widened: 0',
        'Foundry-Oracle: owner-sealed (fake.test.mjs)',
      ].join('\n');
      execFileSync('git', ['commit', '-q', '-m', forgedOracleMsg], { cwd: repo });

      const res = executeCli(['verify', '--commit', 'HEAD', '--verify', 'node check.mjs'], repo);
      assert.equal(res.exitCode, 1);
      assert.equal(res.payload.match, false);
      assert.equal(res.payload.checked.red.actual, 'base-fails');
      assert.ok(res.payload.mismatches.includes('red'));
    });
  });

  it('verifies commit receipts via all 3 trust channels (--stokes, --stokes-ancestor, STOKES_SIGMA_HMAC_KEY) and classifies keyless HMAC honestly', () => {
    withStokesRepo((repo, dataDir) => {
      const callerKey = 'c'.repeat(64);
      const envWithKey = ownerEnv(dataDir, { STOKES_SIGMA_HMAC_KEY: callerKey });

      // Seal owner manifest with callerKey and commit it into `main` so --stokes-ancestor can trust `main` on feature branches
      const sealed = executeCli(
        ['seal', '--stokes', '--contract', JSON.stringify(GOOD_CONTRACT), '--out', 'stokes/calc.seal.json'],
        repo,
        { env: envWithKey }
      );
      assert.equal(sealed.exitCode, 0, JSON.stringify(sealed.payload));
      execFileSync('git', ['add', 'stokes/calc.seal.json'], { cwd: repo });
      execFileSync('git', ['commit', '-q', '-m', 'chore: add owner-sealed stokes manifest'], { cwd: repo });
      execFileSync('git', ['checkout', '-q', '-b', 'feat-trusted-ancestor'], { cwd: repo });

      // Now make a behavioral code change and commit with `foundry commit` (Guard 3 automatically verifies active stokes_seals!)
      writeFileSync(
        join(repo, 'calc.mjs'),
        [
          'export function doubleVal(x) { return Number(x) * 2; }',
          'export function incVal(x) { return Number(x) + 1; }',
          'if (process.argv[1] && process.argv[1].endsWith("calc.mjs")) {',
          '  const n = Number(process.argv[2] ?? 0);',
          '  process.stdout.write(String(doubleVal(n)));',
          '}',
          '',
        ].join('\n')
      );
      writeFileSync(
        join(repo, 'calc.test.mjs'),
        "import { incVal } from './calc.mjs';\nif (incVal(4) !== 5) process.exit(1);\n"
      );

      const committed = executeCli(
        ['commit', '-m', 'feat: add incVal', '--verify', 'node check.mjs'],
        repo,
        { env: envWithKey }
      );
      assert.equal(committed.exitCode, 0, JSON.stringify(committed.payload));
      assert.equal(committed.payload.proof.stokes.provenance, 'owner-sealed');
      assert.equal(committed.payload.proof.stokes.proof_state, 'proven');

      const msg = git(repo, 'log', '-1', '--pretty=%B');
      assert.match(msg, /^Foundry-Stokes: stokes\/calc\.seal\.json$/m);
      assert.match(msg, /^Foundry-Stokes-Digest: [0-9a-f]{64}$/m);
      assert.match(msg, /^Foundry-Stokes-Token: v1;state=proven;law=[0-9a-f]{16};proof=[0-9a-f]{16};provenance=owner-sealed$/m);

      // Channel 1: --stokes
      const viaFlag = executeCli(
        ['verify', '--commit', 'HEAD', '--verify', 'node check.mjs', '--stokes', 'stokes/calc.seal.json'],
        repo,
        { env: envWithKey }
      );
      assert.equal(viaFlag.exitCode, 0, JSON.stringify(viaFlag.payload));
      assert.equal(viaFlag.payload.match, true);
      assert.equal(viaFlag.payload.checked.stokes.ok, true);
      assert.equal(viaFlag.payload.checked.stokes.trust, 'caller-stokes');
      assert.equal(viaFlag.payload.checked.stokes.token_verified, true);

      // Channel 2: --stokes-ancestor (with key)
      const viaAncestor = executeCli(
        ['verify', '--commit', 'HEAD', '--verify', 'node check.mjs', '--stokes-ancestor'],
        repo,
        { env: envWithKey }
      );
      assert.equal(viaAncestor.exitCode, 0, JSON.stringify(viaAncestor.payload));
      assert.equal(viaAncestor.payload.checked.stokes.trust, 'ancestor');
      assert.equal(viaAncestor.payload.checked.stokes.token_verified, true);

      // Channel 2 keyless (fresh FOUNDRY_PLUGIN_DATA without key -> law_code_digest + state verified, HMAC in claimed_only)
      const emptyData = mkdtempSync(join(tmpdir(), 'foundry-keyless-data-'));
      try {
        const prevData = process.env.FOUNDRY_PLUGIN_DATA;
        process.env.FOUNDRY_PLUGIN_DATA = emptyData;
        try {
          const viaAncestorKeyless = executeCli(
            ['verify', '--commit', 'HEAD', '--verify', 'node check.mjs', '--stokes-ancestor'],
            repo,
            { env: ownerEnv(emptyData) }
          );
          assert.equal(viaAncestorKeyless.exitCode, 0, JSON.stringify(viaAncestorKeyless.payload));
          assert.equal(viaAncestorKeyless.payload.checked.stokes.ok, true);
          assert.equal(viaAncestorKeyless.payload.checked.stokes.proof_state, 'proven');
          assert.equal(viaAncestorKeyless.payload.checked.stokes.token_verified, false);
          assert.ok(viaAncestorKeyless.payload.claimed_only.stokes_hmac, 'keyless HMAC prefix should be honestly classified in claimed_only');
        } finally {
          process.env.FOUNDRY_PLUGIN_DATA = prevData;
        }
      } finally {
        rmSync(emptyData, { recursive: true, force: true });
      }

      // Channel 3: caller STOKES_SIGMA_HMAC_KEY alone (no --stokes, no --stokes-ancestor)
      const viaCallerHmac = executeCli(['verify', '--commit', 'HEAD', '--verify', 'node check.mjs'], repo, {
        env: envWithKey,
      });
      assert.equal(viaCallerHmac.exitCode, 0, JSON.stringify(viaCallerHmac.payload));
      assert.equal(viaCallerHmac.payload.checked.stokes.trust, 'caller-hmac');
      assert.equal(viaCallerHmac.payload.checked.stokes.token_verified, true);

      // Tampering with Foundry-Stokes-Digest fails closed
      const tamperedMsg = msg.replace(/Foundry-Stokes-Digest: [0-9a-f]{64}/, `Foundry-Stokes-Digest: ${'0'.repeat(64)}`);
      execFileSync('git', ['commit', '--amend', '-q', '-m', tamperedMsg], { cwd: repo });
      const badDigest = executeCli(['verify', '--commit', 'HEAD', '--verify', 'node check.mjs'], repo, {
        env: envWithKey,
      });
      assert.equal(badDigest.exitCode, 1);
      assert.ok(badDigest.payload.mismatches.includes('stokes-digest'));
    });
  });

  it('maintains backwards-compatible 5-key squash digests and supports 6-key Foundry-Squash-Stokes chains', () => {
    // 1. Direct 5-key vs 6-key digest compatibility
    const baseInput = { tasks: '001', base: 'a'.repeat(40), verify: 'node check.mjs', tree: 'b'.repeat(40), diff: 'c'.repeat(64) };
    const expected5 = sha256Hex(JSON.stringify(baseInput));
    assert.equal(computeSquashChainDigest(baseInput), expected5, '5-key squash digest must remain bit-for-bit v1 compatible');
    const digest6 = computeSquashChainDigest({ ...baseInput, stokes: 'stokes/calc.seal.json' });
    const expected6 = sha256Hex(JSON.stringify({ ...baseInput, stokes: 'stokes/calc.seal.json' }));
    assert.equal(digest6, expected6);
    assert.notEqual(digest6, expected5);

    // 2. End-to-end range + squash attestation with Stokes commit
    withStokesRepo((repo, dataDir) => {
      execFileSync('git', ['checkout', '-q', '-b', 'feat'], { cwd: repo });

      const sealed = executeCli(
        ['stokes', 'seal', '--contract', JSON.stringify(GOOD_CONTRACT), '--out', 'stokes/calc.seal.json'],
        repo
      );
      assert.equal(sealed.exitCode, 0, JSON.stringify(sealed.payload));
      assert.equal(sealed.payload.provenance, 'agent-write-once');

      writeFileSync(
        join(repo, 'calc.mjs'),
        [
          'export function doubleVal(x) { return Number(x) * 2; }',
          'export function quadVal(x) { return Number(x) * 4; }',
          'if (process.argv[1] && process.argv[1].endsWith("calc.mjs")) {',
          '  const n = Number(process.argv[2] ?? 0);',
          '  process.stdout.write(String(doubleVal(n)));',
          '}',
          '',
        ].join('\n')
      );
      writeFileSync(
        join(repo, 'calc.test.mjs'),
        "import { quadVal } from './calc.mjs';\nif (quadVal(3) !== 12) process.exit(1);\n"
      );

      const committed = executeCli(['commit', '-m', 'feat: add quadVal', '--verify', 'node check.mjs'], repo);
      assert.equal(committed.exitCode, 0, JSON.stringify(committed.payload));
      assert.match(committed.payload.proof.stokes.proof_token, /provenance=agent-write-once$/);

      // Range verify with --stokes and --attest-squash emits Foundry-Squash-Stokes + 6-key chain
      const rangeRes = executeCli(
        ['verify', '--range', 'main..feat', '--verify', 'node check.mjs', '--stokes', 'stokes/calc.seal.json', '--attest-squash'],
        repo
      );
      assert.equal(rangeRes.exitCode, 0, JSON.stringify(rangeRes.payload));
      assert.ok(rangeRes.payload.squash_trailers.includes('Foundry-Squash-Stokes: stokes/calc.seal.json'));

      // Squash merge onto main with the attested trailers
      execFileSync('git', ['checkout', '-q', 'main'], { cwd: repo });
      execFileSync('git', ['merge', '--squash', '-q', 'feat'], { cwd: repo });
      const squashMsg = `feat: squash quadVal\n\n${rangeRes.payload.squash_trailers.join('\n')}`;
      execFileSync('git', ['commit', '-q', '-m', squashMsg], { cwd: repo });

      // Squash commit enforces NO_STOKES_TRUST without trust
      const untrustedSquash = executeCli(['verify', '--commit', 'HEAD', '--verify', 'node check.mjs'], repo, {
        env: ownerEnv(dataDir),
      });
      assert.equal(untrustedSquash.exitCode, 1);
      assert.equal(untrustedSquash.payload.code, 'NO_STOKES_TRUST');

      // Squash commit passes with --stokes
      const verifiedSquash = executeCli(
        ['verify', '--commit', 'HEAD', '--verify', 'node check.mjs', '--stokes', 'stokes/calc.seal.json'],
        repo
      );
      assert.equal(verifiedSquash.exitCode, 0, JSON.stringify(verifiedSquash.payload));
      assert.equal(verifiedSquash.payload.squash, true);
      assert.equal(verifiedSquash.payload.checked.chain, true);
      assert.equal(verifiedSquash.payload.checked.stokes.ok, true);

      // Stripping Foundry-Squash-Stokes breaks the 6-key Foundry-Squash-Chain
      const strippedMsg = squashMsg
        .split('\n')
        .filter((l) => !l.startsWith('Foundry-Squash-Stokes:'))
        .join('\n');
      execFileSync('git', ['commit', '--amend', '-q', '-m', strippedMsg], { cwd: repo });
      const brokenChain = executeCli(['verify', '--commit', 'HEAD', '--verify', 'node check.mjs'], repo);
      assert.equal(brokenChain.exitCode, 1);
      assert.equal(brokenChain.payload.checked.chain, false);
      assert.ok(brokenChain.payload.mismatches.includes('chain'));
    });
  });
});

describe('Task lifecycle (--stokes across add|correct|widen|close) and text|md|json renderers', () => {
  it('supports task add|correct|widen|close --stokes, blocks widening write scope into sealed manifests, and renders text|md|json cleanly', () => {
    withStokesRepo((repo) => {
      // 1. task add --stokes
      const added = executeCli(
        [
          'task',
          'add',
          '--title',
          'Add linear scaling',
          '--touches',
          'calc.mjs,calc.test.mjs',
          '--verify',
          'node check.mjs',
          '--stokes',
          'stokes/calc.seal.json',
          '--start',
        ],
        repo
      );
      assert.equal(added.exitCode, 0, JSON.stringify(added.payload));
      assert.deepEqual(added.payload.entry.stokes, ['stokes/calc.seal.json']);

      // 2. task correct --stokes
      const corrected = executeCli(
        ['task', 'correct', '--id', '001', '--stokes', 'stokes/calc.seal.json'],
        repo
      );
      assert.equal(corrected.exitCode, 0, JSON.stringify(corrected.payload));
      assert.deepEqual(corrected.payload.entry.stokes, ['stokes/calc.seal.json']);

      // 3. Agent seals stokes/calc.seal.json under the active task
      const sealed = executeCli(
        ['stokes', 'seal', '--contract', JSON.stringify(GOOD_CONTRACT), '--out', 'stokes/calc.seal.json'],
        repo
      );
      assert.equal(sealed.exitCode, 0, JSON.stringify(sealed.payload));

      // 4. task widen --add into a sealed Stokes manifest is blocked with STOKES_MANIFEST_PROTECTED
      assert.throws(
        () => executeCli(['task', 'widen', '--add', 'stokes/calc.seal.json', '--why', 'try editing sealed manifest'], repo),
        (err) => err.code === 'STOKES_MANIFEST_PROTECTED'
      );

      // 5. task widen --stokes attaches manifest without adding it to planned_touches
      const widened = executeCli(
        ['task', 'widen', '--stokes', 'stokes/calc.seal.json', '--why', 'attach physical contract'],
        repo
      );
      assert.equal(widened.exitCode, 0, JSON.stringify(widened.payload));
      assert.deepEqual(widened.payload.stokes, ['stokes/calc.seal.json']);
      assert.ok(!widened.payload.planned_touches.includes('stokes/calc.seal.json'));

      // 6. Violating the physical law blocks task close (fail closed!)
      writeFileSync(
        join(repo, 'calc.mjs'),
        [
          'export function doubleVal(x) { return Number(x) * 2 + 1; }', // breaks linearity!
          'if (process.argv[1] && process.argv[1].endsWith("calc.mjs")) {',
          '  const n = Number(process.argv[2] ?? 0);',
          '  process.stdout.write(String(doubleVal(n)));',
          '}',
          '',
        ].join('\n')
      );
      writeFileSync(
        join(repo, 'calc.test.mjs'),
        "import { doubleVal } from './calc.mjs';\nif (doubleVal(0) !== 1) process.exit(1);\n"
      );
      writeFileSync(
        join(repo, 'check.mjs'),
        "import { existsSync } from 'node:fs';\nif (existsSync('./calc.test.mjs')) await import('./calc.test.mjs');\n"
      );
      const widenCheck = executeCli(['task', 'widen', '--add', 'check.mjs', '--why', 'update check script'], repo);
      assert.equal(widenCheck.exitCode, 0);

      const failedClose = executeCli(['task', 'close', '001', '--changed-behaviour', 'temp break'], repo);
      assert.equal(failedClose.exitCode, 1);
      assert.equal(failedClose.payload.code, 'LAW_VIOLATED');
      assert.equal(failedClose.payload.proof_state, 'failed');

      // 7. Restore linearity + valid test -> task close --commit succeeds and emits Stokes trailers
      writeFileSync(
        join(repo, 'calc.mjs'),
        [
          'export function doubleVal(x) { return Number(x) * 2; }',
          'export function negDouble(x) { return -doubleVal(x); }',
          'if (process.argv[1] && process.argv[1].endsWith("calc.mjs")) {',
          '  const n = Number(process.argv[2] ?? 0);',
          '  process.stdout.write(String(doubleVal(n)));',
          '}',
          '',
        ].join('\n')
      );
      writeFileSync(
        join(repo, 'calc.test.mjs'),
        "import { negDouble } from './calc.mjs';\nif (negDouble(5) !== -10) process.exit(1);\n"
      );
      writeFileSync(
        join(repo, 'check.mjs'),
        [
          "import { existsSync } from 'node:fs';",
          "import { doubleVal } from './calc.mjs';",
          'if (doubleVal(2) !== 4) process.exit(1);',
          "if (existsSync('./calc.test.mjs')) await import('./calc.test.mjs');",
          '',
        ].join('\n')
      );

      const closed = executeCli(['task', 'close', '001', '--commit', 'feat: add negDouble'], repo);
      assert.equal(closed.exitCode, 0, JSON.stringify(closed.payload));
      assert.equal(closed.payload.proof.stokes.proof_state, 'proven');
      assert.equal(closed.payload.proof.stokes.provenance, 'agent-write-once');

      const logMsg = git(repo, 'log', '-1', '--pretty=%B');
      assert.match(logMsg, /^Foundry-Stokes: stokes\/calc\.seal\.json$/m);
      assert.match(logMsg, /^Foundry-Stokes-Digest: [0-9a-f]{64}$/m);
      assert.match(logMsg, /^Foundry-Stokes-Token: v1;state=proven;.*provenance=agent-write-once$/m);

      // 8. task correct --stokes refused on completed task
      assert.throws(
        () => executeCli(['task', 'correct', '--id', '001', '--stokes', 'other.seal.json'], repo),
        /Cannot modify planned_touches, verify\[\], stokes\[\], or no_red of a completed task/
      );

      // 9. Verify text, md, and json renderers for Stokes payloads
      const sealText = formatCliOutput(sealed.payload, 'text');
      const sealMd = formatCliOutput(sealed.payload, 'md');
      assert.match(sealText, /\[SEALED\] Stokes manifest/);
      assert.match(sealMd, /### Foundry Stokes Seal/);

      const verifyPayload = executeCli(['stokes', 'verify', 'stokes/calc.seal.json'], repo).payload;
      const verText = formatCliOutput(verifyPayload, 'text');
      const verMd = formatCliOutput(verifyPayload, 'md');
      assert.match(verText, /\[PASS\] Stokes verification/);
      assert.match(verText, /Proof token:/);
      assert.match(verMd, /### Foundry Stokes Verification/);

      const rcptText = formatCliOutput(closed.payload, 'text');
      const rcptMd = formatCliOutput(closed.payload, 'md');
      assert.match(rcptText, /Stokes:/);
      assert.match(rcptText, /Stokes token:/);
      assert.match(rcptMd, /\| Stokes \|/);

      const showEntry = executeCli(['task', 'show', '001'], repo).payload;
      assert.match(formatCliOutput(showEntry, 'text'), /Stokes:/);
      assert.match(formatCliOutput(showEntry, 'md'), /\| Stokes \|/);

      const untrustedErr = executeCli(['verify', '--commit', 'HEAD', '--verify', 'node check.mjs'], repo).payload;
      assert.match(formatCliOutput(untrustedErr, 'text'), /Claimed stokes \(untrusted\):/);
      assert.match(formatCliOutput(untrustedErr, 'md'), /\*\*Claimed stokes \(untrusted\):\*\*/);
    });
  });

  it('enforces tip Stokes verification on multi-commit ranges, rejects empty Foundry-Squash-Stokes and corrupt repo keys, and fails closed in CI audit mode', () => {
    withStokesRepo((repo, dataDir) => {
      const callerKey = 'd'.repeat(64);
      const envWithKey = ownerEnv(dataDir, { STOKES_SIGMA_HMAC_KEY: callerKey });

      // Commit owner-sealed manifest on main
      const sealed = executeCli(
        ['seal', '--stokes', '--contract', JSON.stringify(GOOD_CONTRACT), '--out', 'stokes/calc.seal.json'],
        repo,
        { env: envWithKey }
      );
      assert.equal(sealed.exitCode, 0, JSON.stringify(sealed.payload));
      execFileSync('git', ['add', 'stokes/calc.seal.json'], { cwd: repo });
      execFileSync('git', ['commit', '-q', '-m', 'chore: add owner-sealed manifest'], { cwd: repo });
      const mainBase = git(repo, 'rev-parse', 'HEAD');

      // Branch: commit 1 passes Stokes; commit 2 (HEAD) drops Foundry-Stokes and breaks linearity
      execFileSync('git', ['checkout', '-q', '-b', 'drop-stokes'], { cwd: repo });
      writeFileSync(
        join(repo, 'calc.mjs'),
        [
          'export function doubleVal(x) { return Number(x) * 2; }',
          'export function addOne(x) { return Number(x) + 1; }',
          'if (process.argv[1] && process.argv[1].endsWith("calc.mjs")) {',
          '  const n = Number(process.argv[2] ?? 0);',
          '  process.stdout.write(String(doubleVal(n)));',
          '}',
          '',
        ].join('\n')
      );
      writeFileSync(
        join(repo, 'calc.test.mjs'),
        "import { addOne } from './calc.mjs';\nif (addOne(2) !== 3) process.exit(1);\n"
      );
      const c1 = executeCli(['commit', '-m', 'feat: addOne with stokes', '--verify', 'node check.mjs'], repo, {
        env: envWithKey,
      });
      assert.equal(c1.exitCode, 0, JSON.stringify(c1.payload));

      // Clear local seal state so commit 2 can simulate an unstoked follow-up commit (e.g. from another clone)
      assert.equal(executeCli(['seal', '--clear'], repo, { env: envWithKey }).exitCode, 0);
      writeFileSync(
        join(repo, 'calc.mjs'),
        [
          'export function doubleVal(x) { return Number(x) === 2 ? 4 : Number(x) * 2 + 1; }',
          'export function addOne(x) { return Number(x) + 1; }',
          'export function subOne(x) { return Number(x) - 1; }',
          'if (process.argv[1] && process.argv[1].endsWith("calc.mjs")) {',
          '  const n = Number(process.argv[2] ?? 0);',
          '  process.stdout.write(String(doubleVal(n)));',
          '}',
          '',
        ].join('\n')
      );
      writeFileSync(
        join(repo, 'calc.test.mjs'),
        "import { addOne, subOne } from './calc.mjs';\nif (addOne(2) !== 3 || subOne(5) !== 4) process.exit(1);\n"
      );
      const c2 = executeCli(
        ['commit', '-m', 'feat: subOne without stokes', '--verify', 'node check.mjs', '--changed-behaviour', 'add subOne test'],
        repo,
        { env: envWithKey }
      );
      assert.equal(c2.exitCode, 0, JSON.stringify(c2.payload));
      const tipSha = git(repo, 'rev-parse', 'HEAD');

      // 1. verify --range --stokes rejects unstoked tip commit and refuses --attest-squash
      const rangeByFlag = executeCli(
        ['verify', '--range', `${mainBase}..HEAD`, '--verify', 'node check.mjs', '--stokes', 'stokes/calc.seal.json', '--attest-squash'],
        repo,
        { env: envWithKey }
      );
      assert.equal(rangeByFlag.exitCode, 1);
      assert.equal(rangeByFlag.payload.code, 'RECEIPT_MISMATCH');
      assert.equal(rangeByFlag.payload.squash_trailers, undefined);
      assert.ok(rangeByFlag.payload.commits.at(-1).mismatches.includes('stokes'));

      // 2. verify --range --stokes-ancestor ALSO rejects tip commit dropping Stokes established earlier in the chain
      const rangeByAncestor = executeCli(
        ['verify', '--range', `${mainBase}..HEAD`, '--verify', 'node check.mjs', '--stokes-ancestor', '--attest-squash'],
        repo,
        { env: envWithKey }
      );
      assert.equal(rangeByAncestor.exitCode, 1);
      assert.equal(rangeByAncestor.payload.code, 'RECEIPT_MISMATCH');
      assert.equal(rangeByAncestor.payload.squash_trailers, undefined);
      assert.match(rangeByAncestor.payload.error, /Range tip .* missing verified Foundry-Stokes/);

      // 3. Embedded docs/ci/foundry-pr-check.yml fails closed in audit mode on tip-missing Stokes, option-prefixed BASE_SHA, strict empty BASE_SHA, and CLI exit mismatch
      const workflowSrc = readFileSync(join(FOUNDRY_ROOT, 'docs', 'ci', 'foundry-pr-check.yml'), 'utf8');
      const match = /node - <<'EOF'\r?\n([\s\S]*?)\r?\n\s*EOF/.exec(workflowSrc);
      assert.ok(match, 'expected embedded node script in docs/ci/foundry-pr-check.yml');
      const runPr = (envOverrides = {}) => {
        const summaryFile = join(repo, `.gh-audit-${Math.random().toString(36).slice(2)}.md`);
        const res = spawnSync(process.execPath, ['-'], {
          cwd: repo,
          input: match[1],
          encoding: 'utf8',
          windowsHide: true,
          env: {
            ...ownerEnv(dataDir),
            FOUNDRY_CLI: CLI_PATH,
            BASE_SHA: mainBase,
            HEAD_SHA: tipSha,
            VERIFY_CMD: 'node check.mjs',
            STRICT_MODE: 'false',
            ATTEST_SQUASH: 'false',
            STOKES_MANIFESTS: '',
            STOKES_ANCESTOR: '',
            STOKES_SIGMA_HMAC_KEY: '',
            TIMEOUT_MS: '60000',
            GITHUB_STEP_SUMMARY: summaryFile,
            ...envOverrides,
          },
        });
        const summary = existsSync(summaryFile) ? readFileSync(summaryFile, 'utf8') : '';
        rmSync(summaryFile, { force: true });
        return { ...res, summary };
      };

      const auditDropByManifest = runPr({ STRICT_MODE: 'false', STOKES_MANIFESTS: 'stokes/calc.seal.json' });
      assert.equal(auditDropByManifest.status, 1, 'audit mode must fail closed when tip omits caller STOKES_MANIFESTS');

      const auditDropByAncestor = runPr({ STRICT_MODE: 'false', STOKES_ANCESTOR: 'true' });
      assert.equal(auditDropByAncestor.status, 1, 'audit mode must fail closed when tip drops Stokes from earlier chain commit');

      const badFlagBase = runPr({ BASE_SHA: '--all' });
      assert.equal(badFlagBase.status, 1);
      assert.match(badFlagBase.summary, /INVALID_RANGE/);

      const strictZeroBase = runPr({ BASE_SHA: '0'.repeat(40), STRICT_MODE: 'true' });
      assert.equal(strictZeroBase.status, 1);
      assert.match(strictZeroBase.summary, /INVALID_RANGE/);

      // Stub CLI exiting 0 while reporting ok:false must fail closed with CLI_EXIT_MISMATCH
      const stubCli = join(repo, 'stub-cli.mjs');
      writeFileSync(stubCli, 'console.log(JSON.stringify({ ok: false, code: "FOUNDRY_ERROR", error: "boom" }));\n');
      const exitMismatch = runPr({ FOUNDRY_CLI: stubCli, STRICT_MODE: 'false' });
      assert.equal(exitMismatch.status, 1);
      assert.match(exitMismatch.summary, /CLI_EXIT_MISMATCH/);

      // Stub CLI returning ok:false RECEIPT_MISMATCH with all commits ok:true must fail closed in audit mode
      writeFileSync(
        stubCli,
        'console.log(JSON.stringify({ ok: false, code: "RECEIPT_MISMATCH", error: "missing stokes", chain_continuous: false, commits: [{ commit: "a".repeat(40), receipted: true, ok: true, mismatches: [] }] })); process.exit(1);\n'
      );
      const syntheticAuditFail = runPr({ FOUNDRY_CLI: stubCli, STRICT_MODE: 'false' });
      assert.equal(syntheticAuditFail.status, 1);
      assert.match(syntheticAuditFail.stderr, /Foundry audit check failed \(RECEIPT_MISMATCH\)/);
      rmSync(stubCli, { force: true });

      // 4. Empty Foundry-Squash-Stokes trailer fails closed with NO_RECEIPT
      const headTree = git(repo, 'rev-parse', 'HEAD^{tree}');
      const emptySquashMsg = [
        'feat: empty squash stokes',
        '',
        `Foundry-Squash-Base: ${mainBase}`,
        'Foundry-Squash-Verify: node check.mjs',
        'Foundry-Squash-Stokes:',
        `Foundry-Squash-Tree: ${headTree}`,
        `Foundry-Squash-Diff: ${'a'.repeat(64)}`,
        `Foundry-Squash-Chain: ${'b'.repeat(64)}`,
      ].join('\n');
      execFileSync('git', ['commit', '--amend', '-q', '-m', emptySquashMsg], { cwd: repo });
      const emptySquashRes = executeCli(['verify', '--commit', 'HEAD', '--verify', 'node check.mjs'], repo, {
        env: ownerEnv(dataDir),
      });
      assert.equal(emptySquashRes.exitCode, 1);
      assert.equal(emptySquashRes.payload.code, 'NO_RECEIPT');
      assert.match(emptySquashRes.payload.error, /Empty Foundry-Squash-Stokes/);

      // 5. Corrupt local repo HMAC key fails closed with STOKES_KEY_CORRUPT on verify --commit --stokes
      execFileSync('git', ['checkout', '-q', c1.payload.commit.head], { cwd: repo });
      const keyFile = executeCli(['seal', '--stokes', '--contract', JSON.stringify(GOOD_CONTRACT), '--out', 'stokes/tmp.seal.json'], repo, {
        env: ownerEnv(dataDir),
      });
      assert.equal(keyFile.exitCode, 0, JSON.stringify(keyFile.payload));
      const keysDir = join(dataDir, 'stokes-keys');
      const keyName = readdirSync(keysDir).find((n) => n.endsWith('.key'));
      assert.ok(keyName, 'expected per-repo stokes key file');
      writeFileSync(join(keysDir, keyName), 'corrupt-not-hex\n');
      const corruptKeyVerify = executeCli(
        ['verify', '--commit', 'HEAD', '--verify', 'node check.mjs', '--stokes', 'stokes/calc.seal.json'],
        repo,
        { env: ownerEnv(dataDir) }
      );
      assert.equal(corruptKeyVerify.exitCode, 1);
      assert.equal(corruptKeyVerify.payload.code, 'STOKES_KEY_CORRUPT');
    });
  });

  it('rejects forged provenance metadata on commit verification via caller STOKES_SIGMA_HMAC_KEY', () => {
    withStokesRepo((repo, dataDir) => {
      const callerKey = 'f'.repeat(64);
      const envWithKey = ownerEnv(dataDir, { STOKES_SIGMA_HMAC_KEY: callerKey });

      // Seal as agent-write-once with callerKey
      const sealed = executeCli(
        ['stokes', 'seal', '--contract', JSON.stringify(GOOD_CONTRACT), '--out', 'stokes/calc.seal.json'],
        repo,
        { env: envWithKey }
      );
      assert.equal(sealed.exitCode, 0, JSON.stringify(sealed.payload));
      assert.equal(sealed.payload.provenance, 'agent-write-once');

      // Attacker edits manifest JSON on disk to forge provenance from agent-write-once -> owner-sealed
      const manifestPath = join(repo, 'stokes', 'calc.seal.json');
      const forged = JSON.parse(readFileSync(manifestPath, 'utf8'));
      forged.seal.provenance = 'owner-sealed';
      writeFileSync(manifestPath, `${JSON.stringify(forged, null, 2)}\n`);

      const baseSha = git(repo, 'rev-parse', 'HEAD');
      execFileSync('git', ['add', 'stokes/calc.seal.json'], { cwd: repo });
      const msg = [
        'feat: forged provenance upgrade in commit',
        '',
        'Foundry-Task: adhoc',
        `Foundry-Base: ${baseSha}`,
        'Foundry-Verify: node check.mjs',
        'Foundry-Red: proven',
        'Foundry-Frozen: unchanged',
        'Foundry-Overrides: 0',
        'Foundry-Widened: 0',
        'Foundry-Stokes: stokes/calc.seal.json',
        `Foundry-Stokes-Digest: ${'1'.repeat(64)}`,
        `Foundry-Stokes-Token: v1;state=proven;law=${'1'.repeat(16)};proof=${'2'.repeat(16)};provenance=owner-sealed`,
      ].join('\n');
      execFileSync('git', ['commit', '-q', '-m', msg], { cwd: repo });

      const verified = executeCli(['verify', '--commit', 'HEAD', '--verify', 'node check.mjs'], repo, { env: envWithKey });
      assert.equal(verified.exitCode, 1);
      assert.equal(verified.payload.code, 'NO_STOKES_TRUST');
      assert.equal(verified.payload.hmac_code, 'HMAC_MISMATCH');
    });
  });

  it('renders full Stokes diagnostics (laws.results counterexamples, holonomy.results defects, ablation hunks, seal metadata) and full CLI diagnostics (run failures, seal/allow/impact, doctor drift)', () => {
    // 1. Real Stokes failure payload shape (`laws.results`, `holonomy.results`, `ablation.hunks`, `errors`)
    const stokesFailure = {
      ok: false,
      code: 'LAW_VIOLATED',
      file: 'stokes/pricing.seal.json',
      proof_state: 'failed',
      provenance: 'owner-sealed',
      error: 'Law "mono" falsified on probe {"x":49}',
      fix: 'Fix threshold branch at x=50',
      results: [
        {
          path: 'stokes/pricing.seal.json',
          ok: false,
          proof_state: 'failed',
          laws_passed: 0,
          laws_total: 1,
          holonomy_passed: 0,
          holonomy_total: 1,
          error: 'Law "mono" falsified',
          laws: {
            passed: 0,
            total: 1,
            results: [
              {
                id: 'mono',
                kind: 'monotonic',
                ok: false,
                code: 'LAW_VIOLATED',
                error: 'Law "mono" (monotonic) falsified on probe {"x":49}',
                counterexample: { x: 49 },
              },
            ],
          },
          holonomy: {
            passed: 0,
            loops_checked: 1,
            results: [
              {
                id: 'roundtrip',
                kind: 'loop',
                ok: false,
                code: 'HOLONOMY_DEFECT',
                defect: 3,
                error: 'Loop "roundtrip" failed to close',
              },
            ],
          },
          ablation: {
            ok: false,
            result: 'insensitive',
            code: 'HOLLOW_STOKES_CONTRACT',
            sensitive: 0,
            evaluated: 1,
            error: '0/1 diff hunks sensitive',
            hunks: [{ file: 'src/pricing.mjs', start_line: 14, sensitive: false }],
          },
        },
      ],
    };

    for (const fmt of ['text', 'md']) {
      const out = formatCliOutput(stokesFailure, fmt);
      assert.match(out, /mono/);
      assert.match(out, /counterexample=\{"x":49\}/);
      assert.match(out, /roundtrip/);
      assert.match(out, /defect=3/);
      assert.match(out, /HOLLOW_STOKES_CONTRACT/);
      assert.match(out, /src\/pricing\.mjs:14 \(insensitive\)/);
      assert.match(out, /Fix threshold branch at x=50/);
    }

    // 2. Live verify with failing Stokes renders nested Stokes failures (not just 1-line summary)
    const liveVerifyStokesFail = {
      ok: false,
      base_ref: 'a'.repeat(40),
      code_checks: { ok: true, findings: [] },
      scope: { fires: false },
      stokes: stokesFailure,
      active_overrides: [],
      active_task: null,
    };
    const lvText = formatCliOutput(liveVerifyStokesFail, 'text');
    const lvMd = formatCliOutput(liveVerifyStokesFail, 'md');
    assert.match(lvText, /counterexample=\{"x":49\}/);
    assert.match(lvText, /defect=3/);
    assert.match(lvMd, /counterexample=\{"x":49\}/);
    assert.match(lvMd, /src\/pricing\.mjs:14 \(insensitive\)/);

    // 3. Stokes seal payload renders metadata_hmac & sealed_pre_code
    const sealPayload = {
      ok: true,
      sigma_id: 'pricing.law',
      path: 'stokes/pricing.seal.json',
      provenance: 'owner-sealed',
      alg: 'hmac-sha256',
      sigma_sha256: '1'.repeat(64),
      file_sha256: '2'.repeat(64),
      metadata_hmac: '3'.repeat(64),
      sealed_pre_code: '4'.repeat(64),
      resolved_sources: ['src/pricing.mjs'],
    };
    assert.match(formatCliOutput(sealPayload, 'text'), /Metadata HMAC:\s+333333333333/);
    assert.match(formatCliOutput(sealPayload, 'md'), /\| Metadata HMAC \| 333333333333 \|/);

    // 4. Failing `foundry run` preserves full output and safe Markdown fences instead of dropping output in formatError
    const failedRun = {
      ok: false,
      exit_code: 2,
      timed_out: false,
      duration_ms: 42,
      command: 'node failing.mjs',
      output: 'ERROR_SENTINEL_LINE\n```js\nthrow new Error("boom")\n```',
    };
    const runText = formatCliOutput(failedRun, 'text');
    const runMd = formatCliOutput(failedRun, 'md');
    assert.match(runText, /\[FAIL\] node failing\.mjs \(exit 2/);
    assert.match(runText, /ERROR_SENTINEL_LINE/);
    assert.match(runMd, /### Foundry Run — FAIL \(exit 2\)/);
    assert.match(runMd, /````text\nERROR_SENTINEL_LINE[\s\S]*```js[\s\S]*\n````/);

    // 5. Non-truncating CLI formatters for seal --list, allow --list, impact, impact --map, and doctor drifted_files
    const sealList = {
      ok: true,
      enabled: true,
      control_targets: 8,
      globs: ['expected.txt', 'tests/fixtures/**'],
      fixtures: ['expected.txt', 'tests/fixtures/a.json'],
      acceptance_oracles: ['tests/accept.test.mjs'],
      stokes_seals: ['stokes/pricing.seal.json'],
    };
    assert.match(formatCliOutput(sealList, 'text'), /Stokes seals:\s+stokes\/pricing\.seal\.json/);
    assert.match(formatCliOutput(sealList, 'md'), /\| Acceptance oracles \| tests\/accept\.test\.mjs \|/);

    const allowList = {
      ok: true,
      overrides: [
        { check: 'deleted-test', task_id: '042', scope_files: ['tests/a.test.mjs'], why: 'consolidating duplicate cases' },
      ],
    };
    assert.match(formatCliOutput(allowList, 'text'), /deleted-test \(tests\/a\.test\.mjs\) \[task:042\]: consolidating duplicate cases/);
    assert.match(formatCliOutput(allowList, 'md'), /\| `deleted-test` \| `tests\/a\.test\.mjs` \| task:042 \| consolidating duplicate cases \|/);

    const impactPayload = {
      ok: true,
      target: 'lib/stokes/sigma.mjs',
      targets: ['lib/stokes/sigma.mjs'],
      exported_symbols: ['sealSigma', 'verifySigmaSeal', 'hmacSealMetadata'],
      direct_callers: ['lib/seal.mjs', 'lib/receipt.mjs'],
      related_tests: ['tests/seal.test.mjs'],
    };
    assert.match(formatCliOutput(impactPayload, 'text'), /Direct callers:\s+lib\/seal\.mjs, lib\/receipt\.mjs/);
    assert.match(formatCliOutput(impactPayload, 'md'), /\| Related tests \| tests\/seal\.test\.mjs \|/);

    const doctorDrift = {
      ok: false,
      hosts: {
        claude: {
          detected: true,
          foundry_v2_active: true,
          foundry_version: '2.4.0',
          parity: false,
          drifted_files: ['lib/stokes/sigma.mjs', 'lib/receipt-format.mjs'],
        },
      },
    };
    assert.match(formatCliOutput(doctorDrift, 'text'), /drifted: lib\/stokes\/sigma\.mjs, lib\/receipt-format\.mjs/);
    assert.match(formatCliOutput(doctorDrift, 'md'), /\*\*Drifted \(claude\):\*\* `lib\/stokes\/sigma\.mjs`, `lib\/receipt-format\.mjs`/);
  });
});
