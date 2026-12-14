import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { blankRegions } from '../lib/code-checks.mjs';
import { sweepStaleProofWorktrees, writeWorktreeOwner } from '../lib/host-adapter.mjs';
import {
  measureStateDefect,
  runHolonomySuite,
  verifyHolonomyLoop,
} from '../lib/stokes/holonomy.mjs';
import { verifyStokesContract } from '../lib/stokes/index.mjs';
import {
  createAblationSandboxPool,
  execInAblationSandbox,
  prepareCleanAblationWorkspace,
  resolveAblationPoolSize,
  runDiffHunkAblation,
  STOKES_WORKTREE_PREFIX,
} from '../lib/stokes/jacobian.mjs';
import { runStokesSync, STOKES_RUNNER_PATH } from '../lib/stokes/runner.mjs';
import { installRuntimeHook } from '../lib/stokes/runtime-hook.mjs';
import {
  computeCodeDigest,
  createCowSandbox,
  snapshotSeedDir,
} from '../lib/stokes/sandbox.mjs';
import {
  canonicalizeJson,
  checkInlineEvalFlags,
  formatSigmaCompact,
  hashSigma,
  hmacSigma,
  parseDomainSpec,
  parseSigmaCompact,
  resolveTargetSources,
  sealSigma,
  STOKES_HMAC_ENV_KEY,
  stripStokesEnv,
  validateSigma,
  verifySigmaSeal,
} from '../lib/stokes/sigma.mjs';

const requireBuiltin = createRequire(import.meta.url);
const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

function makeTempDir(prefix = 'stokes-test-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

function withTempDir(fn, prefix = 'stokes-test-') {
  const dir = makeTempDir(prefix);
  const cleanup = () => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  try {
    const out = fn(dir);
    if (out && typeof out.then === 'function') {
      return out.finally(cleanup);
    }
    cleanup();
    return out;
  } catch (err) {
    cleanup();
    throw err;
  }
}

// ---------------------------------------------------------------------------
// 1. Roadmap Independence & Zero-Dynamic-Import Invariant
// ---------------------------------------------------------------------------

describe('lib/stokes architectural invariants', () => {
  test('all lib/stokes modules are roadmap-independent and contain zero dynamic import()', () => {
    const files = [
      'lib/stokes/sigma.mjs',
      'lib/stokes/sandbox.mjs',
      'lib/stokes/runtime-hook.mjs',
      'lib/stokes/holonomy.mjs',
      'lib/stokes/jacobian.mjs',
      'lib/stokes/runner.mjs',
    ];
    for (const rel of files) {
      const src = readFileSync(join(REPO_ROOT, rel), 'utf8');
      const codeOnly = blankRegions(src, rel, { stripComments: true, stripStrings: true });
      assert.doesNotMatch(codeOnly, /\bimport\s*\(/, `${rel} must not use dynamic import()`);
      assert.doesNotMatch(src, /from\s+['"][^'"]*(?:ledger|roadmap-reader)\.mjs['"]/, `${rel} must stay roadmap-independent`);
    }
  });
});

// ---------------------------------------------------------------------------
// 2. Sigma Compact DSL, Anti-Point-Assertion / Anti-Vacuity, and Sealer
// ---------------------------------------------------------------------------

describe('Sigma Compact DSL, anti-vacuity validator, and canonical SHA-256/HMAC sealer', () => {
  const SAMPLE_DSL = `
# Differential ledger contract
sigma v1 ledger-conservation
desc Verify transfer monotonicity and closed-loop reversibility
target node src/ledger.mjs
cwd .
seed seed
sources src/ledger.mjs
timeout 15000
domain amount: int(1..1000)
domain mode: oneof("fast", "safe")
sensor out: stdout
sensor total: json("state.json", "$.total")
law monotone [monotonic]: run(amount + 1) >= run(amount)
law conserve [conservation]: post.total == pre.total
holonomy roundtrip: deposit -> withdraw == id
holonomy commute [diamond]: add_a -> add_b == add_b -> add_a
holonomy mass: conserve(total) across xfer_ab -> xfer_bc tol=0
`;

  test('Sigma Compact DSL roundtrips with identical canonical SHA-256 across CRLF/LF and key order', () => {
    const parsedLF = parseSigmaCompact(SAMPLE_DSL);
    assert.equal(parsedLF.ok, true);

    const parsedCRLF = parseSigmaCompact(SAMPLE_DSL.replace(/\n/g, '\r\n'));
    assert.equal(parsedCRLF.ok, true);

    const formatted = formatSigmaCompact(parsedLF.sigma);
    const reparsed = parseSigmaCompact(formatted);
    assert.equal(reparsed.ok, true);

    const hash1 = hashSigma(parsedLF.sigma);
    const hash2 = hashSigma(parsedCRLF.sigma);
    const hash3 = hashSigma(reparsed.sigma);
    assert.match(hash1, /^[0-9a-f]{64}$/);
    assert.equal(hash1, hash2);
    assert.equal(hash1, hash3);

    // Permuted JSON object key order yields the exact same canonical hash.
    const permuted = {
      holonomy: [...parsedLF.sigma.holonomy],
      laws: [...parsedLF.sigma.laws],
      sensors: { total: parsedLF.sigma.sensors.total, out: parsedLF.sigma.sensors.out },
      domain: { mode: parsedLF.sigma.domain.mode, amount: parsedLF.sigma.domain.amount },
      target: {
        allow_net: false,
        timeout_ms: 15000,
        env: {},
        seed_dir: 'seed',
        sources: ['src/ledger.mjs'],
        runtime: 'node',
        cwd: '.',
        cmd: ['node', 'src/ledger.mjs'],
      },
      description: parsedLF.sigma.description,
      id: parsedLF.sigma.id,
      version: 1,
    };
    assert.equal(hashSigma(permuted), hash1);
  });

  test('parser fails closed on malformed syntax, NaN bounds, empty branches, and unknown directives', () => {
    const badInputs = [
      ['', 'EMPTY_SIGMA'],
      ['sigma v2 bad\ntarget node a.mjs\n', 'UNSUPPORTED_VERSION'],
      ['sigma v1 bad\nbogus_directive foo\n', 'UNKNOWN_DIRECTIVE'],
      ['sigma v1 bad\ntarget node "unclosed\n', 'UNCLOSED_QUOTE'],
      ['sigma v1 bad\ndomain x: int(NaN..10)\n', 'NON_FINITE_BOUND'],
      ['sigma v1 bad\ndomain x: oneof()\n', 'EMPTY_DOMAIN_ARGS'],
      ['sigma v1 bad\nholonomy h: a ->  == id\n', 'INVALID_HOLONOMY'],
    ];
    for (const [text, expectedCode] of badInputs) {
      const res = parseSigmaCompact(text);
      assert.equal(res.ok, false, `expected failure for ${expectedCode}`);
      assert.equal(res.code, expectedCode);
    }
  });

  test('anti-point-assertion and anti-vacuity validator blocks vacuous, tautological, and single-point contracts', () => {
    // 1. Vacuous contract (no laws, no holonomy)
    const vacuous = validateSigma({
      version: 1,
      id: 'empty-laws',
      target: { cmd: 'node app.mjs' },
      domain: { x: 'int(1..10)' },
      laws: [],
      holonomy: [],
    });
    assert.equal(vacuous.ok, false);
    assert.equal(vacuous.code, 'VACUOUS_CONTRACT');

    // 2. Degenerate single-point domains
    for (const badDomain of ['int(5..5)', 'int(10..2)', 'oneof(only)', 'oneof("a", "a")']) {
      const r = validateSigma({
        version: 1,
        id: 'deg-dom',
        target: { cmd: 'node app.mjs' },
        domain: { x: badDomain },
        laws: [{ id: 'l1', kind: 'monotonic', expr: 'run(x + 1) >= run(x)' }],
      });
      assert.equal(r.ok, false, `expected degenerate domain rejection for ${badDomain}`);
      assert.equal(r.code, 'DEGENERATE_DOMAIN');
    }

    // 3. Forbidden point-assertion law kinds & constant/tautology/weak predicates
    const badLaws = [
      [{ id: 'p1', kind: 'point', expr: 'run(x) == 42' }, 'POINT_ASSERTION_FORBIDDEN'],
      [{ id: 'p2', kind: 'differential', expr: 'run(5) == 10' }, 'POINT_ASSERTION_FORBIDDEN'],
      [{ id: 'p3', kind: 'differential', expr: 'out == 42' }, 'POINT_ASSERTION_FORBIDDEN'],
      [{ id: 't1', kind: 'invariant', expr: 'true' }, 'TAUTOLOGICAL_LAW'],
      [{ id: 't2', kind: 'invariant', expr: 'run(x) === run(x)' }, 'TAUTOLOGICAL_LAW'],
      [{ id: 't3', kind: 'invariant', expr: 'out - out == 0' }, 'TAUTOLOGICAL_LAW'],
      [{ id: 'w1', kind: 'invariant', expr: 'typeof out === "string"' }, 'VACUOUS_LAW'],
      [{ id: 'w2', kind: 'invariant', expr: 'out !== undefined' }, 'VACUOUS_LAW'],
      [{ id: 'w3', kind: 'invariant', expr: 'out.length >= 0' }, 'VACUOUS_LAW'],
      [{ id: 's1', kind: 'monotonic', expr: 'run(x + 1) >= run(x)', skip: true }, 'LAW_DISABLED'],
    ];
    for (const [law, expectedCode] of badLaws) {
      const r = validateSigma({
        version: 1,
        id: 'bad-law-test',
        target: { cmd: 'node app.mjs' },
        domain: { x: 'int(0..10)' },
        sensors: { out: 'stdout' },
        laws: [law],
      });
      assert.equal(r.ok, false, `expected ${expectedCode} for ${law.expr}`);
      assert.equal(r.code, expectedCode);
    }

    // 4. Vacuous & tautological holonomy
    const tautDiamond = validateSigma({
      version: 1,
      id: 'taut-diamond',
      target: { cmd: 'node app.mjs' },
      holonomy: [{ id: 'd1', kind: 'diamond', pathA: ['a', 'b'], pathB: ['a', 'b'] }],
    });
    assert.equal(tautDiamond.ok, false);
    assert.equal(tautDiamond.code, 'TAUTOLOGICAL_HOLONOMY');

    const oneStepLoop = validateSigma({
      version: 1,
      id: 'short-loop',
      target: { cmd: 'node app.mjs' },
      holonomy: [{ id: 'l1', kind: 'loop', steps: ['only_one'] }],
    });
    assert.equal(oneStepLoop.ok, false);
    assert.equal(oneStepLoop.code, 'VACUOUS_HOLONOMY');
  });

  test('blocks inline eval flags, forbidden HMAC env key, missing repo sources, and path escapes', () => {
    const evalCmds = [
      ['node', '-e', 'console.log(1)'],
      ['node', '--eval=1+1'],
      ['node', '-p', 'process.env'],
      ['node', '-pe', '1+1'],
      ['node', '-r', './preload.mjs', '-e', '1'],
      ['node', '--input-type', 'module', '-e', '1'],
      ['node', '--title', 'x', '-e', '1'],
      ['node', '--unknown-opt', 'val', '-e', '1'],
      ['node', '--foo', 'x.json', '-e', '1'],
      ['node', '--import', 'data:text/javascript,console.log(1)', 'app.mjs'],
      ['node', '--import=data:text/javascript,1', 'app.mjs'],
      ['node', '--loader', 'https://evil.test/x.mjs', 'app.mjs'],
      ['node', '-r', '/tmp/evil.cjs', 'app.mjs'],
      ['node', '--env-file', '../secret.env', 'app.mjs'],
      ['nodejs20', '-e', '1'],
      ['tsx', '-e', '1'],
      ['ts-node', '-e', '1'],
      ['node', '-'],
      ['python3', '-c', 'print(1)'],
      ['/usr/bin/python3.12', '-c', 'print(1)'],
      ['pypy3', '-c', 'print(1)'],
      ['python', '-B', '-X', 'dev', '-c', 'print(1)'],
      ['bash', '-c', 'echo hi'],
      ['bash', '--rcfile', './rc.sh', '-c', 'echo hi'],
      ['bash', '--init-file', 'x.sh', '-c', 'echo hi'],
      ['bash5', '-c', 'echo hi'],
      ['cmd', '/cecho hi'],
      ['cmd', '/Ccmd'],
      ['pwsh', '-Command', 'Write-Host 1'],
      ['pwsh', '-com', 'Write-Host 1'],
      ['pwsh', '-ec', 'MQ=='],
      ['pwsh', '-WindowStyle', 'Hidden', '-Command', '1'],
      ['pwsh', '-UnknownFlag', 'Hidden', '-comm', '1'],
      ['perl5.38', '-ne', 'print'],
      ['ruby3.3', '-pe', '1'],
      ['julia', '-e', 'println(1)'],
      ['Rscript', '-e', '1+1'],
      ['osascript', '-e', 'return 1'],
      ['awk', '{print $1}', 'file.txt'],
      ['env', 'FOO=1', 'node', '-e', '1'],
      ['env', '-i', 'node', '-e', '1'],
      ['env', '-u', 'HOME', 'node', '-pe', '1'],
      ['env', '-S', 'node -e 1'],
      ['env', '-iS', 'node -e 1'],
      ['stdbuf', '-o0', 'node', '-e', '1'],
      ['setsid', 'node', '-e', '1'],
      ['busybox', 'sh', '-c', 'echo 1'],
      ['timeout', '10', 'node', '-e', '1'],
      ['nohup', 'python3.12', '-c', '1'],
      ['sudo', '-u', 'nobody', 'bash', '-c', 'echo 1'],
      ['npm', 'exec', '-c', 'echo 1'],
      ['npm', 'exec', '-p', 'pkg', 'node', '-e', '1'],
      ['pnpm', 'dlx', '-c', 'echo 1'],
    ];
    for (const argv of evalCmds) {
      const check = checkInlineEvalFlags(argv);
      assert.equal(check.ok, false, `should reject ${argv.join(' ')}`);
      assert.equal(check.code, 'INLINE_EVAL_FORBIDDEN');
    }

    // Injection env vars in `env` wrapper are blocked with FORBIDDEN_ENV_KEY
    for (const badEnvCmd of [
      ['env', 'NODE_OPTIONS=--require=./x.js', 'node', 'app.mjs'],
      ['env', 'LD_PRELOAD=/tmp/x.so', 'node', 'app.mjs'],
      ['env', 'PYTHONPATH=/tmp', 'python3', 'app.py'],
      ['env', 'DYLD_INSERT_LIBRARIES=/tmp/x.dylib', 'node', 'app.mjs'],
    ]) {
      const check = checkInlineEvalFlags(badEnvCmd);
      assert.equal(check.ok, false, `should reject ${badEnvCmd.join(' ')}`);
      assert.equal(check.code, 'FORBIDDEN_ENV_KEY');
    }

    // Legitimate script flags AFTER the script path or python -m module must NOT trigger false positives
    const allowedCmds = [
      ['node', 'cli.mjs', '-p', '8080'],
      ['node', '--no-warnings', 'cli.mjs', '-p', '8080'],
      ['node', 'app.mjs', '-e', 'prod'],
      ['bash', 'run.sh', '-c', 'config.yml'],
      ['python3', 'tool.py', '-vc'],
      ['python3', '-m', 'pytest', '-c', 'conf.ini'],
    ];
    for (const argv of allowedCmds) {
      const check = checkInlineEvalFlags(argv);
      assert.equal(check.ok, true, `should allow ${argv.join(' ')}: ${check.message || ''}`);
    }

    // Decimal numeric domains parse cleanly; null/empty bounds and unbounded str/list lengths fail closed
    const dec1 = parseDomainSpec('num(0.5..1.5)');
    assert.equal(dec1.ok, true);
    assert.deepEqual(dec1.spec, { kind: 'num', min: 0.5, max: 1.5 });
    const dec2 = parseDomainSpec('delta(num(-0.1..0.1), 0.05)');
    assert.equal(dec2.ok, true);
    assert.deepEqual(dec2.spec, { kind: 'delta', base: { kind: 'num', min: -0.1, max: 0.1 }, step: 0.05 });
    assert.equal(parseDomainSpec('num(1..2..3)').ok, false);
    assert.equal(parseDomainSpec({ kind: 'int', min: null, max: 5 }).ok, false);
    assert.equal(parseDomainSpec({ kind: 'int', min: '', max: 5 }).ok, false);
    assert.equal(parseDomainSpec({ kind: 'str', minLen: 0, maxLen: 1e9 }).code, 'INVALID_DOMAIN_RANGE');
    assert.equal(parseDomainSpec({ kind: 'list', item: 'int(0..10)', minLen: 0, maxLen: 1e9 }).code, 'INVALID_DOMAIN_RANGE');
    let deepDomain = 'int(0..10)';
    for (let d = 0; d < 12; d++) deepDomain = `list(${deepDomain}, 1..2)`;
    assert.equal(parseDomainSpec(deepDomain).code, 'DOMAIN_TOO_DEEP');

    // Sensor object with missing/non-string path fails closed
    const badSensorObj = validateSigma({
      version: 1,
      id: 'bad-sensor',
      target: { cmd: 'node app.mjs' },
      sensors: { f: { kind: 'file', path: ['not-a-string'] } },
      domain: { x: 'int(1..10)' },
      laws: [{ id: 'l1', kind: 'monotonic', expr: 'run(x + 1) >= run(x)' }],
    });
    assert.equal(badSensorObj.ok, false);
    assert.equal(badSensorObj.code, 'INVALID_SENSOR');

    // Benign env vars like RUST_BACKTRACE and GOOGLE_REGION are allowed while DENO_*, OPENSSL_CONF, HTTPS_PROXY are blocked
    const benignEnv = validateSigma({
      version: 1,
      id: 'benign-env',
      target: { cmd: 'node app.mjs', env: { RUST_BACKTRACE: '1', GOOGLE_REGION: 'us' } },
      domain: { x: 'int(1..10)' },
      laws: [{ id: 'l1', kind: 'monotonic', expr: 'run(x + 1) >= run(x)' }],
    });
    assert.equal(benignEnv.ok, true);

    // Invalid holonomy tol=, prototype pollution identifiers, and env directive guards
    const dslGuards = [
      ['sigma v1 t\ntarget node a.mjs\nholonomy h: a -> b == id tol=abc\n', 'INVALID_TOLERANCE'],
      ['sigma v1 t\ntarget node a.mjs\nholonomy h: a -> b == id tol=-1\n', 'INVALID_TOLERANCE'],
      ['sigma v1 t\ntarget node a.mjs\nholonomy h: conserve(x) across a -> b tol=NaN\n', 'INVALID_TOLERANCE'],
      ['sigma v1 t\ntarget node a.mjs\ndomain __proto__: int(0..10)\n', 'INVALID_IDENTIFIER'],
      ['sigma v1 t\ntarget node a.mjs\nsensor constructor: stdout\n', 'INVALID_IDENTIFIER'],
      ['sigma v1 t\ntarget node a.mjs\nholonomy h [diamond]: a -> b == id\n', 'INVALID_HOLONOMY'],
      ['sigma v1 t\ntarget node a.mjs\nholonomy h [bogus]: a -> b == id\n', 'INVALID_HOLONOMY_KIND'],
      ['sigma v1 t\ntarget node a.mjs\nholonomy h [loop]: a -> b == b -> a\n', 'INVALID_HOLONOMY'],
      ['sigma v1 t\ntarget node a.mjs\nenv STOKES_SIGMA_HMAC_KEY=leak\n', 'FORBIDDEN_ENV_KEY'],
      ['sigma v1 t\ntarget node a.mjs\nenv NODE_OPTIONS=--eval=1\n', 'FORBIDDEN_ENV_KEY'],
      ['sigma v1 t\ntarget node a.mjs\nenv NODE_EXTRA_CA_CERTS=/tmp/ca.pem\n', 'FORBIDDEN_ENV_KEY'],
      ['sigma v1 t\ntarget node a.mjs\nenv GIT_SSH_COMMAND=sh\n', 'FORBIDDEN_ENV_KEY'],
      ['sigma v1 t\ntarget node a.mjs\nenv LD_PRELOAD=/tmp/a.so\n', 'FORBIDDEN_ENV_KEY'],
      ['sigma v1 t\ntarget node a.mjs\nenv PYTHONSTARTUP=/tmp/x.py\n', 'FORBIDDEN_ENV_KEY'],
      ['sigma v1 t\ntarget node a.mjs\nenv SHELLOPTS=xtrace\n', 'FORBIDDEN_ENV_KEY'],
      ['sigma v1 t\ntarget node a.mjs\nenv DENO_DIR=/tmp/d\n', 'FORBIDDEN_ENV_KEY'],
      ['sigma v1 t\ntarget node a.mjs\nenv OPENSSL_CONF=/tmp/o.cnf\n', 'FORBIDDEN_ENV_KEY'],
      ['sigma v1 t\ntarget node a.mjs\nenv HTTPS_PROXY=http://127.0.0.1:8080\n', 'FORBIDDEN_ENV_KEY'],
      ['sigma v1 t\ntarget node a.mjs\nenv 1BAD=val\n', 'INVALID_ENV'],
    ];
    for (const [text, code] of dslGuards) {
      const r = parseSigmaCompact(text);
      assert.equal(r.ok, false, `expected ${code} for ${text}`);
      assert.equal(r.code, code);
    }

    // resolveTargetSources fails closed when repoRoot is omitted, blocks cwd symlink escapes, and permits legitimate "..cache" dirs
    const missingRoot = resolveTargetSources({ target: { cmd: ['node', 'app.mjs'] } }, null);
    assert.equal(missingRoot.ok, false);
    assert.equal(missingRoot.code, 'REPO_ROOT_REQUIRED');
    withTempDir((base) => {
      const repo = join(base, 'repo');
      const outside = join(base, 'outside');
      mkdirSync(join(repo, '..cache'), { recursive: true });
      mkdirSync(outside, { recursive: true });
      writeFileSync(join(repo, '..cache', 'app.mjs'), 'console.log(1);\n');
      writeFileSync(join(outside, 'evil.mjs'), 'console.log(2);\n');
      const okDotDotName = resolveTargetSources({ target: { cmd: ['node', '..cache/app.mjs'] } }, repo);
      assert.equal(okDotDotName.ok, true);
      assert.deepEqual(okDotDotName.sources, ['..cache/app.mjs']);

      symlinkSync(outside, join(repo, 'linkdir'), process.platform === 'win32' ? 'junction' : 'dir');
      const cwdEscape = resolveTargetSources({ target: { cwd: 'linkdir', cmd: ['node', 'evil.mjs'] } }, repo);
      assert.equal(cwdEscape.ok, false);
      assert.equal(cwdEscape.code, 'PATH_ESCAPE');

      // Out-of-repo script argument in target.cmd is rejected even if target.sources has a valid repo file
      const absEscape = resolveTargetSources(
        { target: { cmd: ['node', join(outside, 'evil.mjs')], sources: ['..cache/app.mjs'] } },
        repo
      );
      assert.equal(absEscape.ok, false);
      assert.equal(absEscape.code, 'PATH_ESCAPE');

      const relEscape = resolveTargetSources(
        { target: { cmd: ['node', '../outside/evil.mjs'], sources: ['..cache/app.mjs'] } },
        repo
      );
      assert.equal(relEscape.ok, false);
      assert.equal(relEscape.code, 'PATH_ESCAPE');
    });

    // Rejects STOKES_SIGMA_HMAC_KEY in target.env
    const envLeak = validateSigma({
      version: 1,
      id: 'env-leak',
      target: { cmd: 'node app.mjs', env: { [STOKES_HMAC_ENV_KEY]: 'leaked' } },
      domain: { x: 'int(1..10)' },
      laws: [{ id: 'l1', kind: 'monotonic', expr: 'run(x + 1) >= run(x)' }],
    });
    assert.equal(envLeak.ok, false);
    assert.equal(envLeak.code, 'FORBIDDEN_ENV_KEY');

    // Requires >= 1 resolved repo source when repoRoot is supplied
    withTempDir((repo) => {
      const noSrc = validateSigma(
        {
          version: 1,
          id: 'missing-src',
          target: { cmd: 'node missing.mjs' },
          domain: { x: 'int(1..10)' },
          laws: [{ id: 'l1', kind: 'monotonic', expr: 'run(x + 1) >= run(x)' }],
        },
        { repoRoot: repo }
      );
      assert.equal(noSrc.ok, false);
      assert.equal(noSrc.code, 'NO_RESOLVED_SOURCE');

      writeFileSync(join(repo, 'app.mjs'), 'console.log("ok");\n');
      const withSrc = validateSigma(
        {
          version: 1,
          id: 'real-src',
          target: { cmd: 'node app.mjs' },
          domain: { x: 'int(1..10)' },
          laws: [{ id: 'l1', kind: 'monotonic', expr: 'run(x + 1) >= run(x)' }],
        },
        { repoRoot: repo }
      );
      assert.equal(withSrc.ok, true);
      assert.deepEqual(withSrc.resolved_sources, ['app.mjs']);
    });
  });

  test('sealSigma and verifySigmaSeal enforce SHA-256 and HMAC-SHA256 integrity fail-closed', () => {
    withTempDir((repo) => {
      mkdirSync(join(repo, 'src'), { recursive: true });
      mkdirSync(join(repo, 'seed'), { recursive: true });
      writeFileSync(join(repo, 'src', 'ledger.mjs'), 'console.log(0);\n');

      const key = 'super-secret-repo-hmac-key-32bytes';
      const sealed = sealSigma(SAMPLE_DSL, {
        key,
        keyId: 'repo-key-1',
        provenance: 'owner-sealed',
        repoRoot: repo,
        sealedPreCode: 'deadbeef1234',
      });
      assert.equal(sealed.ok, true);
      assert.equal(sealed.alg, 'hmac-sha256');
      assert.equal(sealed.provenance, 'owner-sealed');
      assert.deepEqual(sealed.resolved_sources, ['src/ledger.mjs']);
      assert.equal(sealed.digest, hmacSigma(sealed.manifest.sigma, key));

      // Valid verification
      const okRes = verifySigmaSeal(sealed.manifest, { key, requireHmac: true, repoRoot: repo });
      assert.equal(okRes.ok, true);
      assert.equal(okRes.sigma_sha256, sealed.sigma_sha256);
      assert.equal(okRes.sealed_pre_code, 'deadbeef1234');

      // Wrong key fails closed
      const wrongKey = verifySigmaSeal(sealed.manifest, { key: 'wrong-key', requireHmac: true, repoRoot: repo });
      assert.equal(wrongKey.ok, false);
      assert.equal(wrongKey.code, 'HMAC_MISMATCH');

      // Missing key fails closed
      const noKey = verifySigmaSeal(sealed.manifest, { repoRoot: repo });
      assert.equal(noKey.ok, false);
      assert.equal(noKey.code, 'HMAC_KEY_MISSING');

      // Tampering with law expression fails closed
      const tampered = structuredClone(sealed.manifest);
      tampered.sigma.laws[0].expr = 'run(amount + 2) >= run(amount)';
      const tamperRes = verifySigmaSeal(tampered, { key, repoRoot: repo });
      assert.equal(tamperRes.ok, false);
      assert.equal(tamperRes.code, 'SIGMA_HASH_MISMATCH');

      // Plain SHA-256 seal is accepted when requireHmac=false, rejected when requireHmac=true
      const shaOnly = sealSigma(SAMPLE_DSL, { provenance: 'agent-write-once', repoRoot: repo });
      assert.equal(shaOnly.ok, true);
      assert.equal(shaOnly.alg, 'sha256');
      assert.equal(verifySigmaSeal(shaOnly.manifest, { repoRoot: repo }).ok, true);
      const reqHmac = verifySigmaSeal(shaOnly.manifest, { requireHmac: true, repoRoot: repo });
      assert.equal(reqHmac.ok, false);
      assert.equal(reqHmac.code, 'HMAC_REQUIRED');
    });

    // stripStokesEnv strips key case-insensitively
    const cleaned = stripStokesEnv({ PATH: '/bin', stokes_sigma_hmac_key: 'x', STOKES_SIGMA_HMAC_KEY: 'y', OK: '1' });
    assert.deepEqual(cleaned, { PATH: '/bin', OK: '1' });

    // canonicalizeJson rejects non-finite numbers and cycles
    assert.throws(() => canonicalizeJson({ a: NaN }), { code: 'CANONICAL_NON_FINITE' });
    const cyc = {};
    cyc.self = cyc;
    assert.throws(() => canonicalizeJson(cyc), { code: 'CANONICAL_CYCLE' });
  });
});

// ---------------------------------------------------------------------------
// 3. LF-Normalized codeDigest & WAL-Safe seed_dir Snapshotting
// ---------------------------------------------------------------------------

describe('LF-normalized codeDigest and WAL-safe ephemeral seed_dir snapshotting', () => {
  test('computeCodeDigest produces identical digest for CRLF vs LF text files while preserving binary fidelity', () => {
    withTempDir((base) => {
      const dirLF = join(base, 'repo-lf');
      const dirCRLF = join(base, 'repo-crlf');
      mkdirSync(join(dirLF, 'src'), { recursive: true });
      mkdirSync(join(dirCRLF, 'src'), { recursive: true });

      const text = 'line1\nline2\nline3\n';
      const bin = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x00, 0x01]);
      writeFileSync(join(dirLF, 'src', 'a.mjs'), text, 'utf8');
      writeFileSync(join(dirCRLF, 'src', 'a.mjs'), text.replace(/\n/g, '\r\n'), 'utf8');
      writeFileSync(join(dirLF, 'asset.png'), bin);
      writeFileSync(join(dirCRLF, 'asset.png'), bin);
      // Ignored files must not alter codeDigest
      writeFileSync(join(dirLF, 'ROADMAP.jsonl'), '{"id":"1"}\n');
      mkdirSync(join(dirLF, '.git'), { recursive: true });
      writeFileSync(join(dirLF, '.git', 'HEAD'), 'ref: refs/heads/main\n');

      const dLF = computeCodeDigest(dirLF);
      const dCRLF = computeCodeDigest(dirCRLF);
      assert.equal(dLF.digest, dCRLF.digest);
      assert.equal(dLF.file_count, 2);

      // Binary byte change (\r\n -> \n inside binary) MUST change digest!
      writeFileSync(join(dirCRLF, 'asset.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0a, 0x00, 0x01]));
      const dBinChanged = computeCodeDigest(dirCRLF);
      assert.notEqual(dBinChanged.digest, dLF.digest);
    });
  });

  test('snapshotSeedDir folds live uncommitted SQLite WAL frames safely without mutating source seed_dir', () => {
    withTempDir((base) => {
      const { DatabaseSync } = requireBuiltin('node:sqlite');
      const seedSrc = join(base, 'seed');
      const seedDst = join(base, 'ephemeral-seed');
      mkdirSync(seedSrc, { recursive: true });

      const srcDbPath = join(seedSrc, 'ledger.db');
      const liveDb = new DatabaseSync(srcDbPath);
      try {
        liveDb.exec(
          "PRAGMA journal_mode=WAL; CREATE TABLE accounts(id TEXT PRIMARY KEY, bal INTEGER); INSERT INTO accounts VALUES ('a', 100);"
        );
        // Uncheckpointed WAL transaction while liveDb remains open!
        liveDb.exec("INSERT INTO accounts VALUES ('b', 250);");
        writeFileSync(join(seedSrc, 'meta.json'), '{"version":1}\n', 'utf8');
        assert.equal(existsSync(`${srcDbPath}-wal`), true, 'expected active -wal file while DB is open');

        const snap = snapshotSeedDir(seedSrc, seedDst, { repoRoot: base });
        assert.equal(snap.ok, true);
        assert.deepEqual(snap.sqlite_files, ['ledger.db']);
        assert.equal(existsSync(join(seedDst, 'ledger.db-wal')), false, 'ephemeral copy must not carry stale -wal');
        assert.equal(existsSync(join(seedDst, 'ledger.db-shm')), false, 'ephemeral copy must not carry stale -shm');

        // Verify ephemeral DB contains BOTH committed and WAL rows, and mutations do not touch source!
        const dstDb = new DatabaseSync(join(seedDst, 'ledger.db'));
        try {
          const rows = dstDb.prepare('SELECT id, bal FROM accounts ORDER BY id').all();
          assert.deepEqual(
            rows.map((r) => ({ id: r.id, bal: r.bal })),
            [
              { id: 'a', bal: 100 },
              { id: 'b', bal: 250 },
            ]
          );
          dstDb.exec("UPDATE accounts SET bal = 9999 WHERE id = 'a';");
        } finally {
          dstDb.close();
        }

        // Source DB remains completely untouched!
        const srcRows = liveDb.prepare('SELECT id, bal FROM accounts ORDER BY id').all();
        assert.deepEqual(
          srcRows.map((r) => ({ id: r.id, bal: r.bal })),
          [
            { id: 'a', bal: 100 },
            { id: 'b', bal: 250 },
          ]
        );
      } finally {
        liveDb.close();
      }
    });
  });

  test('snapshotSeedDir rejects symlinks escaping seed_dir boundary', () => {
    withTempDir((base) => {
      const outside = join(base, 'secret.txt');
      const seedSrc = join(base, 'repo', 'seed');
      mkdirSync(seedSrc, { recursive: true });
      writeFileSync(outside, 'top-secret');
      let linked = false;
      try {
        symlinkSync(outside, join(seedSrc, 'escape.txt'));
        linked = true;
      } catch {
        // Windows without Developer Mode may disallow file symlinks; test directory junction escape instead.
        const outsideDir = join(base, 'outside-dir');
        mkdirSync(outsideDir, { recursive: true });
        writeFileSync(join(outsideDir, 's.txt'), 'secret');
        symlinkSync(outsideDir, join(seedSrc, 'escape-dir'), process.platform === 'win32' ? 'junction' : 'dir');
        linked = true;
      }
      assert.equal(linked, true);
      assert.throws(() => snapshotSeedDir(seedSrc, join(base, 'out'), { repoRoot: join(base, 'repo') }), {
        code: 'SYMLINK_ESCAPE',
      });
    });
  });
});

// ---------------------------------------------------------------------------
// 4. Copy-on-Write Polyglot Sandbox & Node Runtime Hook
// ---------------------------------------------------------------------------

describe('Copy-on-Write polyglot sandbox and Node runtime hook', () => {
  test('isolates writes to CoW workspace, blocks host writes & network, scrubs HMAC key, and preserves junction realpaths', async () => {
    await withTempDir(async (repo) => {
      mkdirSync(join(repo, 'node_modules', 'demo-dep'), { recursive: true });
      writeFileSync(
        join(repo, 'node_modules', 'demo-dep', 'package.json'),
        JSON.stringify({ name: 'demo-dep', type: 'module', main: 'index.mjs' })
      );
      writeFileSync(join(repo, 'node_modules', 'demo-dep', 'index.mjs'), 'export const MAGIC = 777;\n');
      writeFileSync(join(repo, 'host-guard.txt'), 'original-host-content\n');

      // Script tries: (1) reading linked junction dep, (2) writing inside sandbox, (3) writing host repo (must fail),
      // (4) outbound fetch (must fail), (5) reading STOKES_SIGMA_HMAC_KEY (must be absent), (6) deterministic PRNG/clock.
      writeFileSync(
        join(repo, 'probe.mjs'),
        `
import fs from 'node:fs';
import { MAGIC } from 'demo-dep';

const hostTarget = process.env.TEST_HOST_TARGET;
fs.writeFileSync('sandbox-artifact.txt', 'written-in-cow-' + MAGIC);

let hostWriteCode = null;
try {
  fs.writeFileSync(hostTarget, 'PWNED');
} catch (err) {
  hostWriteCode = err.code || err.message;
}

let netCode = null;
try {
  await fetch('https://example.com/');
} catch (err) {
  netCode = err.code || err.message;
}

console.log(JSON.stringify({
  magic: MAGIC,
  hostWriteCode,
  netCode,
  hmacPresent: Object.keys(process.env).some((k) => k.toUpperCase() === 'STOKES_SIGMA_HMAC_KEY'),
  rand: [Math.random(), Math.random()],
  now: Date.now(),
}));
`.trimStart()
      );

      const sbx = createCowSandbox({
        repoRoot: repo,
        allowNet: false,
        deterministicSeed: 123456,
        fixedTimeMs: 1700000000000,
      });
      try {
        assert.equal(sbx.junctionRealpaths.length >= 1, true, 'should record node_modules junction realpath');
        const hostGuardPath = join(repo, 'host-guard.txt');
        const run1 = await sbx.exec(['node', 'probe.mjs'], {
          env: {
            TEST_HOST_TARGET: hostGuardPath,
            [STOKES_HMAC_ENV_KEY]: 'must-be-scrubbed',
          },
        });
        assert.equal(run1.ok, true, `probe failed: ${run1.stderr}`);
        const out1 = JSON.parse(run1.stdout.trim());
        assert.equal(out1.magic, 777);
        assert.ok(
          out1.hostWriteCode === 'ERR_ACCESS_DENIED' || out1.hostWriteCode === 'ERR_STOKES_FS_WRITE_BLOCKED',
          `expected host write block, got ${out1.hostWriteCode}`
        );
        assert.equal(out1.netCode, 'ERR_STOKES_NET_BLOCKED');
        assert.equal(out1.hmacPresent, false);
        assert.equal(out1.now, 1700000000000);
        assert.equal(run1.hook_telemetry?.hook_active, true);
        assert.equal(run1.hook_telemetry?.blocked_net.length >= 1, true);

        // Host file untouched; sandbox diff sees only sandbox-artifact.txt
        assert.equal(readFileSync(hostGuardPath, 'utf8'), 'original-host-content\n');
        const diff = sbx.diffWorkspace();
        assert.equal(diff.clean, false);
        assert.deepEqual(diff.added, ['sandbox-artifact.txt']);

        // Reset restores clean CoW workspace and deterministic run2 matches run1 PRNG exactly
        sbx.reset();
        assert.equal(sbx.diffWorkspace().clean, true);
        const run2 = await sbx.exec(['node', 'probe.mjs'], { env: { TEST_HOST_TARGET: hostGuardPath } });
        assert.equal(run2.ok, true);
        const out2 = JSON.parse(run2.stdout.trim());
        assert.deepEqual(out2.rand, out1.rand);
      } finally {
        sbx.dispose();
      }
      // Dispose must NOT delete the host repo's real node_modules!
      assert.equal(existsSync(join(repo, 'node_modules', 'demo-dep', 'index.mjs')), true);
    });
  });

  test('kills runaway child processes cleanly at timeoutMs', async () => {
    await withTempDir(async (repo) => {
      writeFileSync(join(repo, 'hang.mjs'), 'setTimeout(() => console.log("late"), 60000);\n');
      const sbx = createCowSandbox({ repoRoot: repo });
      try {
        const res = await sbx.exec(['node', 'hang.mjs'], { timeoutMs: 350 });
        assert.equal(res.ok, false);
        assert.equal(res.timed_out, true);
        assert.equal(res.exit_code, 124);
      } finally {
        sbx.dispose();
      }
    });
  });

  test('in-process runtime hook install/uninstall blocks unauthorized FS writes and network cleanly', () => {
    withTempDir((allowed) => {
      const outside = join(tmpdir(), `stokes-outside-${Date.now()}.txt`);
      const handle = installRuntimeHook({
        allowNet: false,
        allowedWriteRoots: [allowed],
        deterministicSeed: 99,
        fixedTimeMs: 424242,
      });
      try {
        assert.equal(Date.now(), 424242);
        const r1 = Math.random();
        assert.equal(typeof r1, 'number');
        assert.throws(() => writeFileSync(outside, 'nope'), { code: 'ERR_STOKES_FS_WRITE_BLOCKED' });
        assert.equal(handle.telemetry.blocked_fs.length, 1);
      } finally {
        handle.uninstall();
        rmSync(outside, { force: true });
      }
      assert.notEqual(Date.now(), 424242);
    });
  });
});

// ---------------------------------------------------------------------------
// 5. Closed-Loop Holonomy Checks
// ---------------------------------------------------------------------------

describe('Closed-loop holonomy verification engine', () => {
  function setupLedgerRepo(repo, { leakOnWithdraw = false, noop = false } = {}) {
    writeFileSync(join(repo, 'state.json'), JSON.stringify({ a: 100, b: 50, total: 150, log: [] }, null, 2) + '\n');
    writeFileSync(
      join(repo, 'ledger.mjs'),
      `
import fs from 'node:fs';
const [op, arg1, arg2] = process.argv.slice(2);
const state = JSON.parse(fs.readFileSync('state.json', 'utf8'));
if (${noop}) {
  // Intentional vacuous no-op stub
} else if (op === 'deposit') {
  const n = Number(arg1);
  state.a += n;
  state.total += n;
} else if (op === 'withdraw') {
  const n = Number(arg1) - (${leakOnWithdraw} ? 1 : 0);
  state.a -= n;
  state.total -= n;
} else if (op === 'add_a') {
  const n = Number(arg1);
  state.a += n;
  state.total += n;
} else if (op === 'add_b') {
  const n = Number(arg1);
  state.b += n;
  state.total += n;
} else if (op === 'mul_a') {
  const k = Number(arg1);
  state.a *= k;
  state.total = state.a + state.b;
} else if (op === 'xfer') {
  const n = Number(arg1);
  if (arg2 === 'ab') { state.a -= n; state.b += n; }
  else if (arg2 === 'ba') { state.b -= n; state.a += n; }
  state.total = state.a + state.b;
} else if (op === 'sort_log') {
  state.log = [...new Set([...state.log, 'z', 'a'])].sort();
} else if (op === 'push_log') {
  state.log.push('tick');
}
fs.writeFileSync('state.json', JSON.stringify(state, null, 2) + '\\n');
`.trimStart()
    );
  }

  test('passes closed loop, commuting diamond, idempotence, and conservation in isolated CoW sandboxes', async () => {
    await withTempDir(async (repo) => {
      setupLedgerRepo(repo);
      const baseSbx = createCowSandbox({ repoRoot: repo });
      try {
        const suite = await runHolonomySuite(
          [
            {
              id: 'deposit-withdraw-loop',
              kind: 'loop',
              steps: ['node ledger.mjs deposit 40', 'node ledger.mjs withdraw 40'],
              observe_file: 'state.json',
              check_fs: true,
            },
            {
              id: 'independent-credits-commute',
              kind: 'diamond',
              pathA: ['node ledger.mjs add_a 10', 'node ledger.mjs add_b 25'],
              pathB: ['node ledger.mjs add_b 25', 'node ledger.mjs add_a 10'],
              observe_file: 'state.json',
              check_fs: true,
            },
            {
              id: 'sort-idempotent',
              kind: 'idempotent',
              steps: ['node ledger.mjs sort_log'],
              observe_file: 'state.json',
              check_fs: true,
            },
            {
              id: 'transfer-conserves-total',
              kind: 'conserve',
              observable: 'total',
              steps: ['node ledger.mjs xfer 30 ab', 'node ledger.mjs xfer 10 ba'],
              observe_file: 'state.json',
              require_state_transition: true,
            },
          ],
          { sandbox: baseSbx }
        );

        assert.equal(suite.ok, true, JSON.stringify(suite, null, 2));
        assert.equal(suite.loops_checked, 4);
        assert.equal(suite.passed, 4);
        assert.equal(suite.failed, 0);
        assert.match(suite.holonomy_digest, /^[0-9a-f]{64}$/);
        assert.equal(suite.results[0].intermediate_displaced, true);
        assert.equal(suite.results[0].defect, 0);
        assert.equal(suite.results[3].state_transitioned, true);
        // Host repo state.json never mutated!
        assert.equal(JSON.parse(readFileSync(join(repo, 'state.json'), 'utf8')).a, 100);
      } finally {
        baseSbx.dispose();
      }
    });
  });

  test('catches holonomy leak, vacuous no-op loop, non-commuting diamond, non-idempotent op, and conservation violation', async () => {
    // 1. Leaky closed loop -> HOLONOMY_DEFECT
    await withTempDir(async (repo) => {
      setupLedgerRepo(repo, { leakOnWithdraw: true });
      const sbx = createCowSandbox({ repoRoot: repo });
      try {
        const res = await verifyHolonomyLoop(
          {
            id: 'leaky-loop',
            kind: 'loop',
            steps: ['node ledger.mjs deposit 40', 'node ledger.mjs withdraw 40'],
            observe_file: 'state.json',
          },
          { sandbox: sbx }
        );
        assert.equal(res.ok, false);
        assert.equal(res.code, 'HOLONOMY_DEFECT');
        assert.equal(res.defect, 1);
      } finally {
        sbx.dispose();
      }
    });

    // 2. Vacuous no-op loop -> VACUOUS_NOOP_LOOP
    await withTempDir(async (repo) => {
      setupLedgerRepo(repo, { noop: true });
      const sbx = createCowSandbox({ repoRoot: repo });
      try {
        const res = await verifyHolonomyLoop(
          {
            id: 'noop-loop',
            kind: 'loop',
            steps: ['node ledger.mjs deposit 40', 'node ledger.mjs withdraw 40'],
            observe_file: 'state.json',
          },
          { sandbox: sbx }
        );
        assert.equal(res.ok, false);
        assert.equal(res.code, 'VACUOUS_NOOP_LOOP');
        assert.equal(res.intermediate_displaced, false);
      } finally {
        sbx.dispose();
      }
    });

    // 3. Non-commuting diamond, non-idempotent op, and leaky conservation
    await withTempDir(async (repo) => {
      setupLedgerRepo(repo);
      const sbx = createCowSandbox({ repoRoot: repo });
      try {
        const nonCommute = await verifyHolonomyLoop(
          {
            id: 'non-commute',
            kind: 'diamond',
            pathA: ['node ledger.mjs add_a 10', 'node ledger.mjs mul_a 2'],
            pathB: ['node ledger.mjs mul_a 2', 'node ledger.mjs add_a 10'],
            observe_file: 'state.json',
          },
          { sandbox: sbx }
        );
        assert.equal(nonCommute.ok, false);
        assert.equal(nonCommute.code, 'HOLONOMY_PATH_DIVERGENCE');
        assert.equal(nonCommute.defect, 10);

        const nonIdem = await verifyHolonomyLoop(
          {
            id: 'non-idem',
            kind: 'idempotent',
            steps: ['node ledger.mjs push_log'],
            observe_file: 'state.json',
          },
          { sandbox: sbx }
        );
        assert.equal(nonIdem.ok, false);
        assert.equal(nonIdem.code, 'HOLONOMY_NOT_IDEMPOTENT');

        const badConserve = await verifyHolonomyLoop(
          {
            id: 'bad-conserve',
            kind: 'conserve',
            observable: 'total',
            steps: ['node ledger.mjs add_a 25'],
            observe_file: 'state.json',
          },
          { sandbox: sbx }
        );
        assert.equal(badConserve.ok, false);
        assert.equal(badConserve.code, 'HOLONOMY_CONSERVATION_VIOLATION');
        assert.equal(badConserve.defect, 25);
      } finally {
        sbx.dispose();
      }
    });

    // 4. NaN observables and empty suite fail closed
    const nanDefect = measureStateDefect({ x: 1 }, { x: Number.NaN });
    assert.equal(nanDefect.ok, false);
    assert.equal(nanDefect.code, 'NON_FINITE_OBSERVABLE');

    const emptySuite = await runHolonomySuite([]);
    assert.equal(emptySuite.ok, false);
    assert.equal(emptySuite.code, 'VACUOUS_HOLONOMY_SUITE');
  });
});

// ---------------------------------------------------------------------------
// 6. Hardened Sandbox Boundaries, Env Isolation, and Anti-Vacuity Laws
// ---------------------------------------------------------------------------

describe('Hardened Stokes sandbox boundaries and anti-vacuity law validation', () => {
  test('blocks Node permission-widening/inspector flags, STOKES_* env injection, wrapper bypasses, and file:// args', async () => {
    // 1. Node permission-widening & inspector flags rejected by checkInlineEvalFlags & validateSigma
    for (const argv of [
      ['node', '--allow-fs-write=*', 'app.mjs'],
      ['node', '--allow-fs-read=*', 'app.mjs'],
      ['node', '--allow-child-process', 'app.mjs'],
      ['node', '--allow-worker', 'app.mjs'],
      ['node', '--allow-addons', 'app.mjs'],
      ['node', '--allow-wasi', 'app.mjs'],
      ['node', '--no-permission', 'app.mjs'],
      ['node', '--inspect', 'app.mjs'],
      ['node', '--inspect-brk=9229', 'app.mjs'],
      ['node', '--openssl-config=/tmp/evil.cnf', 'app.mjs'],
    ]) {
      const check = checkInlineEvalFlags(argv);
      assert.equal(check.ok, false, `should block ${argv.join(' ')}`);
      assert.equal(check.code, 'SANDBOX_FLAG_FORBIDDEN');
    }

    // 2. Contract STOKES_* env vars and file:// target.cmd args rejected fail-closed
    for (const dsl of [
      'sigma v1 t\ntarget node a.mjs\nenv STOKES_HOOK_CONFIG={"allowNet":true}\n',
      'sigma v1 t\ntarget node a.mjs\nenv STOKES_RUNTIME_HOOK=0\n',
      'sigma v1 t\ntarget node a.mjs\nenv STOKES_BROWSER_PATH=/bin/sh\n',
    ]) {
      const parsed = parseSigmaCompact(dsl);
      assert.equal(parsed.ok, false);
      assert.equal(parsed.code, 'FORBIDDEN_ENV_KEY');
    }

    withTempDir((repo) => {
      writeFileSync(join(repo, 'app.mjs'), 'console.log(1);\n');
      const fileUrlEscape = resolveTargetSources(
        { target: { cmd: ['node', 'file:///etc/passwd'], sources: ['app.mjs'] } },
        repo
      );
      assert.equal(fileUrlEscape.ok, false);
      assert.equal(fileUrlEscape.code, 'PATH_ESCAPE');
    });

    // 3. Sandbox rejects wrappers (preventing isNode bypass), Node widening flags even with allowInlineEval,
    //    escaping cache junctions, symlink cycles in seed_dir, and isolates hook telemetry from target reads/writes
    await withTempDir(async (base) => {
      const outside = join(base, 'outside');
      const repoBadCache = join(base, 'repo-bad-cache');
      const repoGood = join(base, 'repo-good');
      mkdirSync(outside, { recursive: true });
      mkdirSync(repoBadCache, { recursive: true });
      mkdirSync(repoGood, { recursive: true });
      writeFileSync(join(outside, 'secret.txt'), 'host-secret\n');
      writeFileSync(join(repoBadCache, 'app.mjs'), 'console.log(1);\n');
      symlinkSync(outside, join(repoBadCache, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');

      assert.throws(() => createCowSandbox({ repoRoot: repoBadCache }), { code: 'SYMLINK_ESCAPE' });

      // Symlink cycle inside seed_dir fails closed instead of stack overflow
      const seedCycle = join(base, 'seed-cycle');
      mkdirSync(join(seedCycle, 'sub'), { recursive: true });
      symlinkSync(seedCycle, join(seedCycle, 'sub', 'loop'), process.platform === 'win32' ? 'junction' : 'dir');
      assert.throws(() => snapshotSeedDir(seedCycle, join(base, 'seed-out')), { code: 'SYMLINK_CYCLE' });

      // Target script probes: sandboxRoot read denied, hookLog write denied, NODE_OPTIONS/stokes_hook_config scrubbed
      writeFileSync(
        join(repoGood, 'probe.mjs'),
        `
import fs from 'node:fs';
let rootReadCode = null;
try { fs.readdirSync(process.env.STOKES_SANDBOX_ROOT); } catch (e) { rootReadCode = e.code; }
let hookWriteCode = null;
try {
  const cfg = JSON.parse(process.env.STOKES_HOOK_CONFIG);
  fs.writeFileSync(cfg.hookLogPath, 'tampered');
} catch (e) {
  hookWriteCode = e.code;
}
console.log(JSON.stringify({
  rootReadCode,
  hookWriteCode,
  nodeOpts: process.env.NODE_OPTIONS ?? null,
  allowNet: JSON.parse(process.env.STOKES_HOOK_CONFIG).allowNet,
}));
`.trimStart()
      );

      const sbx = createCowSandbox({ repoRoot: repoGood, allowNet: false });
      try {
        assert.throws(() => sbx.exec(['env', 'FOO=1', 'node', 'probe.mjs']), { code: 'SANDBOX_WRAPPER_FORBIDDEN' });
        assert.throws(() => sbx.exec(['node', '--allow-fs-write=*', 'probe.mjs'], { allowInlineEval: true }), {
          code: 'SANDBOX_FLAG_FORBIDDEN',
        });

        const res = await sbx.exec(['node', 'probe.mjs'], {
          env: {
            NODE_OPTIONS: '--allow-fs-write=*',
            stokes_hook_config: JSON.stringify({ allowNet: true, allowedWriteRoots: [] }),
            STOKES_ALLOW_NET: 'true',
          },
        });
        assert.equal(res.ok, true, res.stderr || res.error);
        const parsed = JSON.parse(res.stdout.trim());
        assert.equal(parsed.rootReadCode, 'ERR_ACCESS_DENIED');
        assert.equal(parsed.hookWriteCode, 'ERR_STOKES_FS_WRITE_BLOCKED');
        assert.equal(parsed.nodeOpts, null);
        assert.equal(parsed.allowNet, false);
        assert.equal(res.hook_telemetry?.hook_active, true);
      } finally {
        sbx.dispose();
      }
    });
  });

  test('blocks tautological disjunctions/implications, parenthesized vacuities, ungrounded domain-only laws, and unsafe CDP sensor specs', () => {
    const badLaws = [
      [{ id: 'p1', kind: 'invariant', expr: '(true)' }, 'TAUTOLOGICAL_LAW'],
      [{ id: 'p2', kind: 'invariant', expr: '((false))' }, 'CONTRADICTORY_LAW'],
      [{ id: 'or1', kind: 'monotonic', expr: 'true || run(x + 1) >= run(x)' }, 'TAUTOLOGICAL_LAW'],
      [{ id: 'or2', kind: 'monotonic', expr: 'run(x + 1) >= run(x) || true' }, 'TAUTOLOGICAL_LAW'],
      [{ id: 'imp1', kind: 'monotonic', expr: 'false => run(x) == 0' }, 'TAUTOLOGICAL_LAW'],
      [{ id: 'imp2', kind: 'monotonic', expr: 'x > 0 => true' }, 'TAUTOLOGICAL_LAW'],
      [{ id: 'imp3', kind: 'monotonic', expr: 'run(x) > 0 => run(x) > 0' }, 'TAUTOLOGICAL_LAW'],
      [{ id: 'and1', kind: 'monotonic', expr: 'false && run(x) > 0' }, 'CONTRADICTORY_LAW'],
      [{ id: 'ref1', kind: 'invariant', expr: 'x == x && run(x) == run(x)' }, 'TAUTOLOGICAL_LAW'],
      [{ id: 'ref2', kind: 'invariant', expr: '(run(x)) == run(x)' }, 'TAUTOLOGICAL_LAW'],
      [{ id: 'ug1', kind: 'invariant', expr: 'x + 1 > x' }, 'UNGROUNDED_LAW'],
      [{ id: 'ug2', kind: 'invariant', expr: 'x <= x + 1' }, 'UNGROUNDED_LAW'],
    ];
    for (const [law, expectedCode] of badLaws) {
      const r = validateSigma({
        version: 1,
        id: 'hardened-laws',
        target: { cmd: 'node app.mjs' },
        domain: { x: 'int(0..10)' },
        sensors: { out: 'stdout' },
        laws: [law],
      });
      assert.equal(r.ok, false, `expected ${expectedCode} for ${law.expr}`);
      assert.equal(r.code, expectedCode, `wrong code for ${law.expr}`);
    }

    // CDP sensor isolation rules inside Sigma contracts
    const badCdpSensors = [
      [{ kind: 'cdp', url: 'about:blank', browser_path: '/bin/sh' }, 'FORBIDDEN_SENSOR_OPTION'],
      [{ kind: 'cdp', url: 'about:blank', ws_url: 'ws://127.0.0.1:9222/devtools/page/1' }, 'FORBIDDEN_SENSOR_OPTION'],
      [{ kind: 'cdp', url: 'about:blank', allow_net: true }, 'FORBIDDEN_SENSOR_OPTION'],
      [{ kind: 'cdp', url: 'file:///etc/passwd' }, 'PATH_ESCAPE'],
      [{ kind: 'cdp', url: 'javascript:alert(1)' }, 'CDP_INVALID_URL'],
      [{ kind: 'cdp', url: 'http://127.evil.com/' }, 'CDP_URL_BLOCKED'],
    ];
    for (const [sensorSpec, expectedCode] of badCdpSensors) {
      const r = validateSigma({
        version: 1,
        id: 'hardened-cdp',
        target: { cmd: 'node app.mjs', allow_net: false },
        domain: { x: 'int(0..10)' },
        sensors: { page: sensorSpec },
        laws: [{ id: 'l1', kind: 'monotonic', expr: 'run(x + 1) >= run(x)' }],
      });
      assert.equal(r.ok, false, `expected ${expectedCode} for ${JSON.stringify(sensorSpec)}`);
      assert.equal(r.code, expectedCode);
    }
  });
});

// ---------------------------------------------------------------------------
// 7. Pooled Stokes Ablation Sandboxes & Runner Dispatch
// ---------------------------------------------------------------------------

describe('Pooled Stokes ablation sandboxes and runner dispatch', () => {
  function setupPooledAblationRepo(repo) {
    execFileSync('git', ['init', '-q'], { cwd: repo });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
    execFileSync('git', ['config', 'user.name', 'Stokes Pool Test'], { cwd: repo });

    mkdirSync(join(repo, 'node_modules', 'mul-lib'), { recursive: true });
    writeFileSync(
      join(repo, 'node_modules', 'mul-lib', 'package.json'),
      JSON.stringify({ name: 'mul-lib', type: 'module', main: 'index.mjs' })
    );
    writeFileSync(join(repo, 'node_modules', 'mul-lib', 'index.mjs'), 'export const FACTOR = 3;\n');
    writeFileSync(join(repo, '.gitignore'), 'node_modules/\nROADMAP.jsonl\n');

    writeFileSync(
      join(repo, 'calc.mjs'),
      [
        "import { FACTOR } from 'mul-lib';",
        'export function f1(x) {',
        '  return 0;',
        '}',
        '',
        'export function f2(x) {',
        '  return 0;',
        '}',
        '',
        'export function f3(x) {',
        '  return 0;',
        '}',
        '',
        'export function deadHelper() {',
        '  return 1;',
        '}',
        '',
        'export function evaluateAll(x) {',
        '  return f1(x) + f2(x) + f3(x) + FACTOR;',
        '}',
        '',
      ].join('\n')
    );
    writeFileSync(
      join(repo, 'check.mjs'),
      [
        "import fs from 'node:fs';",
        "import { evaluateAll } from './calc.mjs';",
        "if (fs.existsSync('leaked-sideeffect.txt')) process.exit(2);",
        "fs.writeFileSync('leaked-sideeffect.txt', 'dirty');",
        'if (evaluateAll(2) !== 15) process.exit(1);',
        '',
      ].join('\n')
    );
    execFileSync('git', ['add', '.'], { cwd: repo });
    execFileSync('git', ['commit', '-q', '-m', 'seed'], { cwd: repo });

    // Edit 4 separate hunks (3 active functions + 1 dead helper)
    writeFileSync(
      join(repo, 'calc.mjs'),
      [
        "import { FACTOR } from 'mul-lib';",
        'export function f1(x) {',
        '  return x * 2;',
        '}',
        '',
        'export function f2(x) {',
        '  return x * 2;',
        '}',
        '',
        'export function f3(x) {',
        '  return x * 2;',
        '}',
        '',
        'export function deadHelper() {',
        '  return 99;',
        '}',
        '',
        'export function evaluateAll(x) {',
        '  return f1(x) + f2(x) + f3(x) + FACTOR;',
        '}',
        '',
      ].join('\n')
    );
  }

  test('pools ablation workspaces and CowSandboxes concurrently with full write isolation, deterministic order, and clean teardown', async () => {
    await withTempDir(async (repo) => {
      setupPooledAblationRepo(repo);

      // Pool size helper honors explicit poolSize, FOUNDRY_PROOF_JOBS=1, and <4 core floor
      assert.equal(resolveAblationPoolSize(4, { cores: 8, override: '' }), 4);
      assert.equal(resolveAblationPoolSize(4, { cores: 8, override: '1' }), 1);
      assert.equal(resolveAblationPoolSize(4, { cores: 2, override: '' }), 1);
      assert.equal(resolveAblationPoolSize(6, { poolSize: 5, cores: 2, override: '1' }), 5);

      const tmpWtBefore = new Set(readdirSync(tmpdir()).filter((n) => n.startsWith(STOKES_WORKTREE_PREFIX)));
      const tmpSbxBefore = new Set(readdirSync(tmpdir()).filter((n) => n.startsWith('foundry-stokes-sbx-')));

      let active = 0;
      let maxConcurrent = 0;
      const seenPoolDirs = new Set();

      const pooled = await runDiffHunkAblation(repo, {
        baseRef: 'HEAD',
        poolSize: 2,
        evaluate: async ({ wtDir, junctionRealpaths, mode, hunk, exec }) => {
          seenPoolDirs.add(wtDir);
          if (mode === 'ablation') {
            active++;
            if (active > maxConcurrent) maxConcurrent = active;
          }
          try {
            // Delay hunk 0 longer than hunk 1..3 so workers finish out of order while output stays deterministic
            if (mode === 'ablation' && hunk.id.includes('hunk-0')) {
              await new Promise((r) => setTimeout(r, 80));
            }
            const r1 = await exec(['node', 'check.mjs']);
            const r2 = await execInAblationSandbox(wtDir, junctionRealpaths, ['node', 'check.mjs']);
            return {
              ok: r1.ok && r2.ok,
              timed_out: r1.timed_out || r2.timed_out,
              error: r1.error || r2.error || r1.stderr || r2.stderr || null,
            };
          } finally {
            if (mode === 'ablation') active--;
          }
        },
      });

      assert.equal(pooled.ok, true, JSON.stringify(pooled, null, 2));
      assert.equal(pooled.result, 'proven');
      assert.equal(pooled.pool_size, 2);
      assert.equal(pooled.evaluated, 4);
      assert.equal(pooled.sensitive, 3);
      assert.equal(pooled.insensitive, 1);
      assert.equal(seenPoolDirs.size, 2, 'must pool exactly 2 foundry-stokeswt-*/wt workspaces');
      assert.equal(maxConcurrent, 2, 'must evaluate hunks concurrently across both pooled slots');
      assert.ok(pooled.sandbox_reuses >= 6, `expected CowSandbox pooling/reuse, got ${pooled.sandbox_reuses}`);
      assert.ok(pooled.sandbox_creates <= 2, `expected <= 2 CowSandbox creates across 10 execs, got ${pooled.sandbox_creates}`);
      for (const d of seenPoolDirs) {
        assert.equal(basename(d), 'wt');
        assert.ok(d.includes(STOKES_WORKTREE_PREFIX));
      }
      assert.deepEqual(
        pooled.hunks.map((h) => h.outcome),
        ['sensitive', 'sensitive', 'sensitive', 'insensitive']
      );

      // Sequential fallback (`poolSize: 1`) preserves identical verdict with maxConcurrent === 1
      let seqActive = 0;
      let seqMax = 0;
      const seq = await runDiffHunkAblation(repo, {
        baseRef: 'HEAD',
        poolSize: 1,
        evaluate: async ({ mode, exec }) => {
          if (mode === 'ablation') {
            seqActive++;
            if (seqActive > seqMax) seqMax = seqActive;
          }
          try {
            const r = await exec(['node', 'check.mjs']);
            return { ok: r.ok, timed_out: r.timed_out };
          } finally {
            if (mode === 'ablation') seqActive--;
          }
        },
      });
      assert.equal(seq.ok, true);
      assert.equal(seq.pool_size, 1);
      assert.equal(seqMax, 1);
      assert.deepEqual(seq.hunks, pooled.hunks);

      // Control failure short-circuits before warming extra pool slots
      const poolManual = createAblationSandboxPool(repo, { size: 3 });
      try {
        assert.equal(poolManual.slots.length, 1, 'pool starts with only slot 0 before warm()');
        poolManual.warm(3);
        assert.equal(poolManual.slots.length, 3);
      } finally {
        poolManual.dispose();
      }

      // Zero leaked foundry-stokeswt-* or foundry-stokes-sbx-* temp directories
      const tmpWtAfter = readdirSync(tmpdir()).filter((n) => n.startsWith(STOKES_WORKTREE_PREFIX) && !tmpWtBefore.has(n));
      const tmpSbxAfter = readdirSync(tmpdir()).filter((n) => n.startsWith('foundry-stokes-sbx-') && !tmpSbxBefore.has(n));
      assert.deepEqual(tmpWtAfter, []);
      assert.deepEqual(tmpSbxAfter, []);
    });
  });

  test('runStokesSync ablate action dispatches declarative cmd across pooled sandboxes and cleans up on timeout', () => {
    withTempDir((repo) => {
      setupPooledAblationRepo(repo);
      const tmpWtBefore = new Set(readdirSync(tmpdir()).filter((n) => n.startsWith(STOKES_WORKTREE_PREFIX)));

      const res = runStokesSync({
        action: 'ablate',
        repoRoot: repo,
        options: {
          baseRef: 'HEAD',
          cmd: ['node', 'check.mjs'],
          poolSize: 2,
        },
      });
      assert.equal(res.ok, true, JSON.stringify(res));
      assert.equal(res.result, 'proven');
      assert.equal(res.pool_size, 2);
      assert.equal(res.sensitive, 3);
      assert.equal(res.insensitive, 1);
      assert.ok(res.sandbox_reuses >= 2);

      // Missing contract & cmd fails closed with ABLATION_EVALUATOR_MISSING
      const missingEval = runStokesSync({ action: 'ablate', repoRoot: repo });
      assert.equal(missingEval.ok, false);
      assert.equal(missingEval.code, 'ABLATION_EVALUATOR_MISSING');

      // Runner timeout during ablation cleans up pooled workspaces via exit cleanup
      writeFileSync(join(repo, 'hang.mjs'), 'setTimeout(() => console.log("never"), 30000);\n');
      const timedOut = runStokesSync(
        {
          action: 'ablate',
          repoRoot: repo,
          timeoutMs: 1000,
          options: {
            baseRef: 'HEAD',
            cmd: ['node', 'hang.mjs'],
            poolSize: 2,
          },
        },
        { timeoutMs: 1000 }
      );
      assert.equal(timedOut.ok, false);
      assert.ok(
        timedOut.code === 'STOKES_RUNNER_TIMEOUT' || timedOut.code === 'ABLATION_CONTROL_FAILED',
        JSON.stringify(timedOut)
      );

      const tmpWtAfter = readdirSync(tmpdir()).filter((n) => n.startsWith(STOKES_WORKTREE_PREFIX) && !tmpWtBefore.has(n));
      assert.deepEqual(tmpWtAfter, []);
    });
  });

  test('scopes computeCodeDigest, CowSandbox, and ablation workspaces to non-ignored Git files while preserving untracked non-ignored files', () => {
    withTempDir((repo) => {
      execFileSync('git', ['init', '-q'], { cwd: repo });
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
      execFileSync('git', ['config', 'user.name', 'Stokes Scope Test'], { cwd: repo });

      writeFileSync(join(repo, '.gitignore'), 'ignored-dir/\n*.secret\n');
      writeFileSync(join(repo, 'app.mjs'), 'export const v = 1;\n');
      execFileSync('git', ['add', '.gitignore', 'app.mjs'], { cwd: repo });
      execFileSync('git', ['commit', '-q', '-m', 'seed'], { cwd: repo });

      // Untracked non-ignored source file stays visible; gitignored secrets & artifacts are excluded.
      writeFileSync(join(repo, 'helper.mjs'), 'export const h = 2;\n');
      mkdirSync(join(repo, 'ignored-dir'), { recursive: true });
      writeFileSync(join(repo, 'ignored-dir', 'big.txt'), 'ignored-payload\n');
      writeFileSync(join(repo, 'local.secret'), 'top-secret\n');

      const digest = computeCodeDigest(repo);
      assert.deepEqual(
        digest.files.map((f) => f.path),
        ['.gitignore', 'app.mjs', 'helper.mjs']
      );

      const sbx = createCowSandbox({ repoRoot: repo });
      try {
        assert.equal(existsSync(join(sbx.workDir, 'app.mjs')), true);
        assert.equal(existsSync(join(sbx.workDir, 'helper.mjs')), true);
        assert.equal(existsSync(join(sbx.workDir, 'ignored-dir', 'big.txt')), false);
        assert.equal(existsSync(join(sbx.workDir, 'local.secret')), false);
      } finally {
        sbx.dispose();
      }

      const ws = prepareCleanAblationWorkspace(repo);
      try {
        assert.equal(existsSync(join(ws.wtDir, 'app.mjs')), true);
        assert.equal(existsSync(join(ws.wtDir, 'helper.mjs')), true);
        assert.equal(existsSync(join(ws.wtDir, 'ignored-dir', 'big.txt')), false);
        assert.equal(existsSync(join(ws.wtDir, 'local.secret')), false);
      } finally {
        ws.dispose();
      }
    });
  });

  test('wires ablation pool delta-restore into verifyStokesContract, restores shadowed baselines and seed_dir, and cleans timed-out runner sandboxes', async () => {
    await withTempDir(async (repo) => {
      execFileSync('git', ['init', '-q'], { cwd: repo });
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
      execFileSync('git', ['config', 'user.name', 'Stokes Wire Test'], { cwd: repo });
      writeFileSync(join(repo, '.gitignore'), 'seed/\n');
      mkdirSync(join(repo, 'seed'), { recursive: true });
      writeFileSync(join(repo, 'seed', 'factor.txt'), '2\n');
      writeFileSync(
        join(repo, 'calc.mjs'),
        [
          "import fs from 'node:fs';",
          "import path from 'node:path';",
          'export function a(x) {',
          '  return 0;',
          '}',
          '',
          'export function deadHelper() {',
          '  return 1;',
          '}',
          '',
          'if (process.argv[2] !== undefined) {',
          "  const seedPath = path.join(process.env.STOKES_SEED_DIR, 'factor.txt');",
          "  const k = Number(fs.readFileSync(seedPath, 'utf8').trim());",
          "  if (k !== 2) throw new Error('dirty seed: ' + k);",
          "  if (fs.existsSync('scratch-dir')) throw new Error('dirty scratch-dir');",
          "  fs.writeFileSync(seedPath, '999\\n');",
          "  fs.mkdirSync('scratch-dir', { recursive: true });",
          '  const n = Number(process.argv[2]);',
          '  console.log(a(n) + k);',
          '}',
          '',
        ].join('\n')
      );
      execFileSync('git', ['add', 'calc.mjs', '.gitignore'], { cwd: repo });
      execFileSync('git', ['commit', '-q', '-m', 'seed'], { cwd: repo });

      writeFileSync(
        join(repo, 'calc.mjs'),
        [
          "import fs from 'node:fs';",
          "import path from 'node:path';",
          'export function a(x) {',
          '  return x * 2;',
          '}',
          '',
          'export function deadHelper() {',
          '  return 99;',
          '}',
          '',
          'if (process.argv[2] !== undefined) {',
          "  const seedPath = path.join(process.env.STOKES_SEED_DIR, 'factor.txt');",
          "  const k = Number(fs.readFileSync(seedPath, 'utf8').trim());",
          "  if (k !== 2) throw new Error('dirty seed: ' + k);",
          "  if (fs.existsSync('scratch-dir')) throw new Error('dirty scratch-dir');",
          "  fs.writeFileSync(seedPath, '999\\n');",
          "  fs.mkdirSync('scratch-dir', { recursive: true });",
          '  const n = Number(process.argv[2]);',
          '  console.log(a(n) + k);',
          '}',
          '',
        ].join('\n')
      );

      const tmpSbxBefore = new Set(readdirSync(tmpdir()).filter((n) => n.startsWith('foundry-stokes-sbx-')));
      const tmpWtBefore = new Set(readdirSync(tmpdir()).filter((n) => n.startsWith(STOKES_WORKTREE_PREFIX)));

      const verified = await verifyStokesContract(
        {
          id: 'calc.wired.pool',
          target: { cmd: ['node', 'calc.mjs'], sources: ['calc.mjs'], seed_dir: 'seed' },
          domain: { x: 'int(1..10)' },
          laws: [{ id: 'mono', kind: 'monotonic', expr: 'run(x + 1) > run(x)' }],
        },
        { repoRoot: repo, ablate: true, baseRef: 'HEAD', maxSamples: 3 }
      );
      assert.equal(verified.ok, true, JSON.stringify(verified, null, 2));
      assert.equal(verified.ablation.result, 'proven');
      assert.ok(
        verified.ablation.sandbox_creates >= 1 && verified.ablation.sandbox_creates <= verified.ablation.pool_size,
        `expected pooled CowSandbox creation, got ${JSON.stringify(verified.ablation)}`
      );
      assert.ok(
        verified.ablation.sandbox_reuses >= 4,
        `expected executeLawsAndHolonomy to reuse pooled sandboxes via deltaRestore, got ${JSON.stringify(verified.ablation)}`
      );
      assert.equal(readFileSync(join(repo, 'seed', 'factor.txt'), 'utf8'), '2\n');

      // Direct pool delta-restore: overwriting an ablated file back to baseline content still restores active hunk!
      const pool = createAblationSandboxPool(repo, { size: 1 });
      try {
        const slot = pool.slots[0];
        const control = slot.checkoutSandbox();
        control.release();

        slot.applyHunk({ file: 'calc.mjs', ablatedText: 'export const marker = "ABLATED";\n' });
        const c1 = slot.checkoutSandbox();
        writeFileSync(join(c1.sbx.workDir, 'calc.mjs'), readFileSync(join(repo, 'calc.mjs'), 'utf8'));
        mkdirSync(join(c1.sbx.workDir, 'empty-leak'), { recursive: true });
        c1.release();

        const c2 = slot.checkoutSandbox();
        try {
          assert.equal(readFileSync(join(c2.sbx.workDir, 'calc.mjs'), 'utf8'), 'export const marker = "ABLATED";\n');
          assert.equal(existsSync(join(c2.sbx.workDir, 'empty-leak')), false);
        } finally {
          c2.release();
          slot.restoreHunk();
        }
      } finally {
        pool.dispose();
      }

      // Runner timeout during non-ablation verify cleans up foundry-stokes-sbx-* dirs and child processes
      writeFileSync(join(repo, 'hang.mjs'), 'setTimeout(() => console.log(1), 30000);\n');
      withTempDir((isolatedTmp) => {
        const hungVerify = runStokesSync(
          {
            action: 'verify',
            repoRoot: repo,
            timeoutMs: 600,
            runnerTimeoutMs: 600,
            contract: {
              id: 'hang.verify',
              target: { cmd: ['node', 'hang.mjs'], sources: ['hang.mjs'] },
              domain: { x: 'int(1..2)' },
              laws: [{ id: 'mono', kind: 'monotonic', expr: 'run(x + 1) >= run(x)' }],
            },
          },
          { timeoutMs: 600, env: { ...process.env, TMPDIR: isolatedTmp, TEMP: isolatedTmp, TMP: isolatedTmp } }
        );
        assert.equal(hungVerify.ok, false);
        assert.ok(existsSync(STOKES_RUNNER_PATH));

        const tmpSbxAfter = readdirSync(isolatedTmp).filter((n) => n.startsWith('foundry-stokes-sbx-'));
        const tmpWtAfter = readdirSync(isolatedTmp).filter((n) => n.startsWith(STOKES_WORKTREE_PREFIX));
        assert.deepEqual(tmpSbxAfter, []);
        assert.deepEqual(tmpWtAfter, []);
      });
    });

    // Dead-PID foundry-stokes-sbx-* with work/node_modules junction is swept safely without touching target
    withTempDir((fakeTmp) => {
      const deadSbx = join(fakeTmp, 'foundry-stokes-sbx-dead1');
      const realTarget = join(fakeTmp, 'real-nm');
      mkdirSync(join(deadSbx, 'work'), { recursive: true });
      mkdirSync(realTarget, { recursive: true });
      writeFileSync(join(realTarget, 'keep.txt'), 'safe\n');
      symlinkSync(realTarget, join(deadSbx, 'work', 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
      writeWorktreeOwner(deadSbx, null, { gitWorktree: false });
      const owner = JSON.parse(readFileSync(join(deadSbx, '.foundry-owner.json'), 'utf8'));
      owner.pid = 99999999;
      writeFileSync(join(deadSbx, '.foundry-owner.json'), JSON.stringify(owner));
      assert.equal(sweepStaleProofWorktrees(24 * 60 * 60 * 1000, fakeTmp), 1);
      assert.equal(existsSync(deadSbx), false);
      assert.equal(readFileSync(join(realTarget, 'keep.txt'), 'utf8'), 'safe\n');
    });
  });
});
