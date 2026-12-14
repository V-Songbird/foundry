import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { executeCli } from '../cli/foundry.mjs';
import { AGENT_MARKERS } from '../lib/code-checks.mjs';
import {
  checkFoundryPackage,
  checkSkillPackage,
  checkSkillPackages,
  inspectInstalledHosts,
  inspectTempWorktrees,
  SKILL_HEADROOM_WARN_BYTES,
  SKILL_MAX_BYTES,
} from '../lib/doctor-hooks.mjs';
import { FOUNDRY_ROOT } from '../lib/host-adapter.mjs';
import { parseSigmaCompact } from '../lib/stokes/sigma.mjs';

const CLI_PATH = join(FOUNDRY_ROOT, 'cli', 'foundry.mjs');
const PKG_VERSION = JSON.parse(readFileSync(join(FOUNDRY_ROOT, 'plugin.json'), 'utf8')).version;

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function copyMinimalPackage(dest, includeStokes = false) {
  const baseFiles = [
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
    'skills/foundry/agents/openai.yaml',
  ];
  if (includeStokes) {
    baseFiles.push('skills/stokes/SKILL.md', 'skills/stokes/agents/openai.yaml');
  }
  for (const rel of baseFiles) {
    const out = join(dest, rel);
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, readFileSync(join(FOUNDRY_ROOT, rel)));
  }
}

function withStokesPrRepo(fn) {
  const repo = makeTempDir('foundry-stokes-pr-');
  const dataDir = makeTempDir('foundry-stokes-pr-data-');
  const prevData = process.env.FOUNDRY_PLUGIN_DATA;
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
    mkdirSync(join(repo, 'contracts'), { recursive: true });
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
    if (prevData === undefined) delete process.env.FOUNDRY_PLUGIN_DATA;
    else process.env.FOUNDRY_PLUGIN_DATA = prevData;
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
        /* best-effort cleanup */
      }
    }
  }
}

describe('Companion skills/stokes package and CLI contract parity', () => {
  it('ships skills/stokes/SKILL.md under 2048 bytes with aligned version, parseable Sigma DSL, and only accepted CLI flags', () => {
    const skillPath = join(FOUNDRY_ROOT, 'skills', 'stokes', 'SKILL.md');
    const agentPath = join(FOUNDRY_ROOT, 'skills', 'stokes', 'agents', 'openai.yaml');
    assert.equal(existsSync(skillPath), true, 'skills/stokes/SKILL.md must exist');
    assert.equal(existsSync(agentPath), true, 'skills/stokes/agents/openai.yaml must exist');

    const buf = readFileSync(skillPath);
    assert.ok(buf.byteLength < SKILL_MAX_BYTES, `skills/stokes/SKILL.md must be < ${SKILL_MAX_BYTES} bytes, got ${buf.byteLength}`);
    assert.ok(
      SKILL_MAX_BYTES - buf.byteLength >= SKILL_HEADROOM_WARN_BYTES,
      `skills/stokes/SKILL.md needs >= ${SKILL_HEADROOM_WARN_BYTES} bytes headroom, got ${SKILL_MAX_BYTES - buf.byteLength}`
    );
    const skill = buf.toString('utf8');
    assert.doesNotMatch(skill, /\[(?:SKILL|KERNEL):/, 'public SKILL.md must not expose internal kernel tags');
    assert.match(skill, new RegExp(`version:\\s*"${PKG_VERSION.replace(/\./g, '\\.')}"`));

    // Verify embedded Compact Sigma DSL example parses cleanly with parseSigmaCompact
    const dslMatch = /```text\r?\n([\s\S]*?)\r?\n```/.exec(skill);
    assert.ok(dslMatch, 'skills/stokes/SKILL.md must include a Compact Sigma DSL example');
    const parsedDsl = parseSigmaCompact(dslMatch[1].replace('<id>', 'example.mono'));
    assert.equal(parsedDsl.ok, true, JSON.stringify(parsedDsl.errors));

    // Verify every `foundry ...` command/flag named in skills/stokes/SKILL.md is accepted by the CLI
    const top = executeCli(['--help'], tmpdir()).payload;
    const stokesHelp = executeCli(['stokes', '--help'], tmpdir()).payload;
    const taskHelp = executeCli(['task', '--help'], tmpdir()).payload;
    const globalFlags = new Set(Object.keys(top.global_flags));
    const bad = [];
    for (const m of skill.matchAll(/`foundry ([a-z-]+)(?: ([a-z|-]+))?([^`]*)`/g)) {
      const [, cmd, maybeSub, rest] = m;
      const fullSnippet = `${maybeSub || ''} ${rest || ''}`;
      if (cmd === 'task') {
        const subs = (maybeSub || '').split('|').filter(Boolean);
        for (const sub of subs) {
          assert.ok(Object.hasOwn(taskHelp.subcommands, sub), `unknown task subcommand: ${sub}`);
          const subHelp = executeCli(['task', sub, '--help'], tmpdir()).payload;
          for (const [, flag] of fullSnippet.matchAll(/--([a-z][a-z-]*)/g)) {
            if (!Object.hasOwn(subHelp.flags, flag) && !globalFlags.has(flag)) {
              bad.push(`foundry task ${sub} --${flag}`);
            }
          }
        }
        continue;
      }
      if (cmd === 'stokes') {
        assert.ok(Object.hasOwn(stokesHelp.subcommands, maybeSub), `unknown stokes subcommand: ${maybeSub}`);
        const subHelp = executeCli(['stokes', maybeSub, '--help'], tmpdir()).payload;
        for (const [, flag] of fullSnippet.matchAll(/--([a-z][a-z-]*)/g)) {
          if (!Object.hasOwn(subHelp.flags, flag) && !globalFlags.has(flag)) {
            bad.push(`foundry stokes ${maybeSub} --${flag}`);
          }
        }
        continue;
      }
      const row = top.help[cmd];
      if (!row) {
        bad.push(`unknown command: foundry ${cmd}`);
        continue;
      }
      for (const [, flag] of fullSnippet.matchAll(/--([a-z][a-z-]*)/g)) {
        if (!Object.hasOwn(row.flags, flag) && !globalFlags.has(flag)) {
          bad.push(`foundry ${cmd} --${flag}`);
        }
      }
    }
    assert.deepEqual(bad, [], `unaccepted CLI references in skills/stokes/SKILL.md: ${bad.join(', ')}`);

    // Verify agents/openai.yaml interface & implicit invocation
    const agentYaml = readFileSync(agentPath, 'utf8');
    assert.match(agentYaml, /^interface:\s*$/m);
    assert.match(agentYaml, /^\s+display_name:\s*"Stokes"\s*$/m);
    assert.match(agentYaml, /^\s+short_description:\s*\S/m);
    assert.match(agentYaml, /^\s+default_prompt:\s*"[^"]*\$stokes\b[^"]*"\s*$/m);
    assert.match(agentYaml, /^policy:\s*\r?\n\s+allow_implicit_invocation: true\s*$/m);
  });
});

describe('doctor-hooks multi-skill validation', () => {
  it('validates both foundry and stokes skills in FOUNDRY_ROOT and fails closed on companion skill defects', () => {
    const own = checkFoundryPackage(FOUNDRY_ROOT);
    assert.equal(own.valid, true, JSON.stringify(own));
    assert.equal(own.skill.ok, true, JSON.stringify(own.skill));
    assert.equal(own.skills.ok, true, JSON.stringify(own.skills));
    assert.deepEqual(own.skills.names, ['foundry', 'stokes']);
    assert.equal(own.skills.count, 2);
    assert.equal(own.skills.packages.foundry.ok, true);
    assert.equal(own.skills.packages.stokes.ok, true);
    assert.equal(own.skill.max_bytes, SKILL_MAX_BYTES);
    assert.equal(own.skill.headroom_bytes, SKILL_MAX_BYTES - own.skill.bytes);
    assert.ok(own.skill.headroom_bytes >= SKILL_HEADROOM_WARN_BYTES);
    assert.equal(own.skills.max_bytes, SKILL_MAX_BYTES);
    assert.ok(own.skills.min_headroom_bytes >= SKILL_HEADROOM_WARN_BYTES);
    assert.deepEqual(own.skills.advisories, []);
    assert.ok(own.skills.packages.stokes.headroom_bytes >= SKILL_HEADROOM_WARN_BYTES);

    const pkg = makeTempDir('foundry-multiskill-');
    try {
      // 1. Minimal package with only skills/foundry remains valid (backward compatible)
      copyMinimalPackage(pkg, false);
      const single = checkFoundryPackage(pkg);
      assert.equal(single.valid, true, JSON.stringify(single));
      assert.deepEqual(single.skills.names, ['foundry']);

      // 2. Adding valid skills/stokes passes multi-skill validation
      copyMinimalPackage(pkg, true);
      const dual = checkFoundryPackage(pkg);
      assert.equal(dual.valid, true, JSON.stringify(dual));
      assert.deepEqual(dual.skills.names, ['foundry', 'stokes']);

      // 3. Companion skill version drift fails checkFoundryPackage & checkSkillPackages
      const stokesSkill = join(pkg, 'skills', 'stokes', 'SKILL.md');
      const origSkill = readFileSync(stokesSkill, 'utf8');
      writeFileSync(stokesSkill, origSkill.replace(/version:\s*"[^"]+"/, 'version: "2.0.0"'));
      const drifted = checkFoundryPackage(pkg);
      assert.equal(drifted.valid, false);
      assert.equal(drifted.skill.ok, false);
      assert.equal(drifted.skills.ok, false);
      assert.ok(drifted.skills.problems.some((p) => p.code === 'SKILL_VERSION_MISMATCH' && p.file === 'skills/stokes/SKILL.md'));

      // 4. Companion skill unquoted colon & oversized body fail closed; tight headroom stays valid with advisory
      writeFileSync(stokesSkill, '---\nname: stokes\ndescription: Unquoted: colon\n---\n');
      assert.ok(checkSkillPackage(pkg, 'stokes').problems.some((p) => p.code === 'SKILL_UNQUOTED_COLON'));
      const tightHeader = '---\nname: stokes\ndescription: "ok"\n---\n';
      writeFileSync(stokesSkill, `${tightHeader}${'x'.repeat(1900 - Buffer.byteLength(tightHeader) - 1)}\n`);
      const tightPkg = checkFoundryPackage(pkg);
      assert.equal(tightPkg.valid, true, JSON.stringify(tightPkg));
      assert.equal(tightPkg.skills.packages.stokes.headroom_bytes, SKILL_MAX_BYTES - 1900);
      assert.equal(tightPkg.skills.min_headroom_bytes, SKILL_MAX_BYTES - 1900);
      assert.ok(
        tightPkg.skills.advisories.some((a) => a.includes('skills/stokes/SKILL.md') && a.includes(`${SKILL_MAX_BYTES - 1900} remaining`)),
        JSON.stringify(tightPkg.skills.advisories)
      );
      writeFileSync(stokesSkill, `---\nname: stokes\ndescription: "ok"\n---\n${'x'.repeat(2048)}\n`);
      assert.ok(checkSkillPackage(pkg, 'stokes').problems.some((p) => p.code === 'SKILL_TOO_LARGE'));

      // 5. Companion skill malformed agents/openai.yaml fails closed
      writeFileSync(stokesSkill, origSkill);
      const stokesAgent = join(pkg, 'skills', 'stokes', 'agents', 'openai.yaml');
      const origAgent = readFileSync(stokesAgent, 'utf8');
      writeFileSync(stokesAgent, 'interface:\n  display_name: "Stokes"\n');
      const badAgent = checkFoundryPackage(pkg);
      assert.equal(badAgent.valid, false);
      assert.ok(badAgent.skills.problems.some((p) => p.code === 'AGENT_FIELD_MISSING' && p.file === 'skills/stokes/agents/openai.yaml'));
      writeFileSync(stokesAgent, origAgent);

      // 6. Companion skill directory missing SKILL.md fails closed with SKILL_MISSING
      mkdirSync(join(pkg, 'skills', 'empty-skill'), { recursive: true });
      const missingSkill = checkSkillPackages(pkg);
      assert.equal(missingSkill.ok, false);
      assert.ok(missingSkill.problems.some((p) => p.code === 'SKILL_MISSING' && p.file === 'skills/empty-skill/SKILL.md'));
    } finally {
      rmSync(pkg, { recursive: true, force: true });
    }
  });
});

describe('Receipt spec v1.1, public docs, and PR workflow Stokes verification', () => {
  it('documents receipt spec v1.1 trailers, digests, zero-RCE trust gate, error codes, and black-box public docs', () => {
    const spec = readFileSync(join(FOUNDRY_ROOT, 'docs', 'receipt-spec.md'), 'utf8');
    const readme = readFileSync(join(FOUNDRY_ROOT, 'README.md'), 'utf8');
    const agents = readFileSync(join(FOUNDRY_ROOT, 'AGENTS.md'), 'utf8');

    assert.match(spec, /^# Foundry Proof Receipt Specification \(v1\.1\)/m);
    for (const token of [
      'Foundry-Stokes',
      'Foundry-Stokes-Digest',
      'Foundry-Stokes-Token',
      'Foundry-Squash-Stokes',
      'foundry-stokes-law-code-v1',
      'foundry-stokes-proof-v1',
      'foundry-stokes-bundle-law-v1',
      'foundry-stokes-bundle-proof-v1',
      '--stokes-ancestor',
      'STOKES_SIGMA_HMAC_KEY',
      'NO_STOKES_TRUST',
      'STOKES_VERIFY_FAILED',
      'STOKES_PROOF_INCONCLUSIVE',
      'STOKES_WRITE_ONCE_VIOLATION',
      'SEAL_MANIFEST_INVALID',
      'owner-sealed',
      'agent-write-once',
    ]) {
      assert.ok(spec.includes(token), `docs/receipt-spec.md missing ${token}`);
    }

    for (const token of ['foundry stokes seal', 'foundry stokes verify', 'foundry seal --stokes', 'Foundry-Stokes', 'skills/stokes/SKILL.md']) {
      assert.ok(readme.includes(token), `README.md missing ${token}`);
    }
    const startIdx = readme.indexOf('## Start in 60 seconds');
    const ladderIdx = readme.indexOf('### Adoption ladder');
    const proofIdx = readme.indexOf('## How Foundry proves work');
    const cliIdx = readme.indexOf('## CLI reference');
    assert.ok(startIdx !== -1 && ladderIdx > startIdx && proofIdx > ladderIdx && cliIdx > proofIdx, 'README.md onboarding must precede proof details');
    const cliSection = readme.slice(cliIdx);
    const cliMarkers = ['| `foundry commit', '| `foundry verify', '| `foundry doctor', '| `foundry impact', '| `foundry stokes', '| `foundry task', '| `foundry seal', '| `foundry require-receipt', '| `foundry allow'];
    for (let i = 1; i < cliMarkers.length; i++) {
      const prev = cliSection.indexOf(cliMarkers[i - 1]);
      const curr = cliSection.indexOf(cliMarkers[i]);
      assert.ok(prev !== -1 && curr > prev, `README CLI reference out of adoption order: ${cliMarkers[i - 1]} before ${cliMarkers[i]}`);
    }
    for (const token of ['lib/stokes/*.mjs', 'Foundry-Stokes-*', 'skills/*/SKILL.md', 'v1.1']) {
      assert.ok(agents.includes(token), `AGENTS.md missing ${token}`);
    }

    for (const [name, content] of [
      ['docs/receipt-spec.md', spec],
      ['README.md', readme],
    ]) {
      assert.doesNotMatch(content, /\[(?:SKILL|KERNEL):/, `${name} must not leak internal kernel tags`);
    }
  });

  it('executes docs/ci/foundry-pr-check.yml with optional trusted Stokes inputs, fails closed without trust, and never leaks HMAC keys', () => {
    const workflowSrc = readFileSync(join(FOUNDRY_ROOT, 'docs', 'ci', 'foundry-pr-check.yml'), 'utf8');
    assert.match(workflowSrc, /^\s+stokes_manifests:/m);
    assert.match(workflowSrc, /^\s+stokes_ancestor:/m);
    assert.match(workflowSrc, /^\s+STOKES_SIGMA_HMAC_KEY:/m);

    const match = /node - <<'EOF'\r?\n([\s\S]*?)\r?\n\s*EOF/.exec(workflowSrc);
    assert.ok(match, 'expected embedded node script in docs/ci/foundry-pr-check.yml');
    const script = match[1];

    withStokesPrRepo((repo, dataDir) => {
      const ciSecret = 'ci-test-stokes-hmac-secret-9f8e7d6c';
      const contractObj = {
        id: 'calc.linearity',
        target: { cmd: ['node', 'calc.mjs'], sources: ['calc.mjs'] },
        domain: { x: 'int(-10..10)', y: 'int(-10..10)' },
        laws: [{ id: 'additive', kind: 'metamorphic', expr: 'run(x + y) == run(x) + run(y)' }],
      };
      writeFileSync(join(repo, 'contracts', 'calc.json'), JSON.stringify(contractObj, null, 2));

      // Seal manifest with explicit HMAC key and commit it on main so --stokes-ancestor can also verify it
      const sealed = spawnSync(
        process.execPath,
        [CLI_PATH, 'seal', '--stokes', 'contracts/calc.json', '--out', 'contracts/calc.seal.json', '--json'],
        {
          cwd: repo,
          encoding: 'utf8',
          windowsHide: true,
          env: { ...process.env, FOUNDRY_PLUGIN_DATA: dataDir, STOKES_SIGMA_HMAC_KEY: ciSecret },
        }
      );
      assert.equal(sealed.status, 0, sealed.stdout + sealed.stderr);
      execFileSync('git', ['add', 'contracts/calc.json', 'contracts/calc.seal.json'], { cwd: repo });
      execFileSync('git', ['commit', '-q', '-m', 'chore: add owner-sealed Stokes manifest'], { cwd: repo });

      const mainBase = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
      execFileSync('git', ['checkout', '-q', '-b', 'pr-stokes'], { cwd: repo });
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

      const committed = spawnSync(
        process.execPath,
        [
          CLI_PATH,
          'commit',
          '-m',
          'feat: add tripleVal',
          '--verify',
          'node check.mjs',
          '--stokes',
          'contracts/calc.seal.json',
          '--files',
          'calc.mjs,calc.test.mjs',
          '--json',
        ],
        {
          cwd: repo,
          encoding: 'utf8',
          windowsHide: true,
          env: { ...process.env, FOUNDRY_PLUGIN_DATA: dataDir, STOKES_SIGMA_HMAC_KEY: ciSecret },
        }
      );
      assert.equal(committed.status, 0, committed.stdout + committed.stderr);
      const headSha = JSON.parse(committed.stdout.trim()).commit.head;

      const runPrScript = (envOverrides = {}) => {
        const summaryFile = join(repo, `.gh-stokes-summary-${Math.random().toString(36).slice(2)}.md`);
        const env = {
          ...process.env,
          FOUNDRY_PLUGIN_DATA: dataDir,
          FOUNDRY_CLI: CLI_PATH,
          BASE_SHA: mainBase,
          HEAD_SHA: headSha,
          VERIFY_CMD: 'node check.mjs',
          STRICT_MODE: 'false',
          ATTEST_SQUASH: 'false',
          STOKES_MANIFESTS: '',
          STOKES_ANCESTOR: '',
          STOKES_SIGMA_HMAC_KEY: '',
          TIMEOUT_MS: '60000',
          GITHUB_STEP_SUMMARY: summaryFile,
          ...envOverrides,
        };
        const res = spawnSync(process.execPath, ['-'], {
          cwd: repo,
          input: script,
          encoding: 'utf8',
          windowsHide: true,
          env,
        });
        const summary = (() => {
          try {
            return readFileSync(summaryFile, 'utf8');
          } catch {
            return '';
          }
        })();
        rmSync(summaryFile, { force: true });
        return { ...res, summary };
      };

      // 1. Untrusted Stokes commit fails closed even in audit mode (NO_STOKES_TRUST)
      const untrusted = runPrScript({ STRICT_MODE: 'false' });
      assert.equal(untrusted.status, 1);
      assert.match(untrusted.summary, /NO_STOKES_TRUST/);

      // 2. Trusted via STOKES_MANIFESTS + ATTEST_SQUASH emits Foundry-Squash-Stokes and passes strict mode
      const byManifest = runPrScript({
        STRICT_MODE: 'true',
        ATTEST_SQUASH: 'true',
        STOKES_MANIFESTS: 'contracts/calc.seal.json',
      });
      assert.equal(byManifest.status, 0, byManifest.stdout + byManifest.stderr);
      assert.match(byManifest.summary, /Foundry-Squash-Stokes: contracts\/calc\.seal\.json/);
      assert.match(byManifest.summary, /Foundry-Squash-Chain:/);

      // 3. Trusted via STOKES_ANCESTOR=true passes strict mode
      const byAncestor = runPrScript({
        STRICT_MODE: 'true',
        STOKES_ANCESTOR: 'true',
      });
      assert.equal(byAncestor.status, 0, byAncestor.stdout + byAncestor.stderr);
      assert.match(byAncestor.summary, /Stokes ancestor:\*\* `range-base`/);

      // 4. Trusted via STOKES_SIGMA_HMAC_KEY passes strict mode and never leaks the secret
      const byHmac = runPrScript({
        STRICT_MODE: 'true',
        STOKES_SIGMA_HMAC_KEY: ciSecret,
      });
      assert.equal(byHmac.status, 0, byHmac.stdout + byHmac.stderr);
      assert.match(byHmac.summary, /Stokes HMAC key:\*\* configured/);
      assert.equal(byHmac.stdout.includes(ciSecret), false, 'must not leak HMAC secret to stdout');
      assert.equal(byHmac.stderr.includes(ciSecret), false, 'must not leak HMAC secret to stderr');
      assert.equal(byHmac.summary.includes(ciSecret), false, 'must not leak HMAC secret to job summary');

      // 5. Option-prefixed Stokes inputs fail closed
      const badAnc = runPrScript({ STOKES_ANCESTOR: '--upload-pack=evil' });
      assert.equal(badAnc.status, 1);
      assert.match(badAnc.summary, /INVALID_STOKES_ANCESTOR/);
      const badMan = runPrScript({ STOKES_MANIFESTS: '--bad-flag' });
      assert.equal(badMan.status, 1);
      assert.match(badMan.summary, /INVALID_STOKES_MANIFESTS/);

      // 6. Missing VERIFY_CMD fails closed without falling back to node --test
      const missingVerify = runPrScript({ VERIFY_CMD: '' });
      assert.equal(missingVerify.status, 1);
      assert.match(missingVerify.summary, /MISSING_VERIFY_COMMAND/);

      // 7. Invalid BASE_SHA / strict zero HEAD_SHA fail closed
      const badBase = runPrScript({ BASE_SHA: `${mainBase}..${headSha}` });
      assert.equal(badBase.status, 1);
      assert.match(badBase.summary, /INVALID_RANGE/);
      const strictZeroHead = runPrScript({ HEAD_SHA: '0000000000000000000000000000000000000000', STRICT_MODE: 'true' });
      assert.equal(strictZeroHead.status, 1);
      assert.match(strictZeroHead.summary, /INVALID_RANGE/);
    });
  });

  it('documents full Stokes v1 spec, trigger evals, polyglot SHA-pinned PR CI, and doctor temp-worktree advisories', () => {
    const stokesSpec = readFileSync(join(FOUNDRY_ROOT, 'docs', 'stokes-spec.md'), 'utf8');
    const receiptSpec = readFileSync(join(FOUNDRY_ROOT, 'docs', 'receipt-spec.md'), 'utf8');
    const readme = readFileSync(join(FOUNDRY_ROOT, 'README.md'), 'utf8');
    const stokesSkillPath = join(FOUNDRY_ROOT, 'skills', 'stokes', 'SKILL.md');
    const stokesSkill = readFileSync(stokesSkillPath, 'utf8');
    const workflowSrc = readFileSync(join(FOUNDRY_ROOT, 'docs', 'ci', 'foundry-pr-check.yml'), 'utf8');

    for (const heading of [
      '# Foundry Stokes Physical Verification Specification (v1)',
      '## Design principles',
      '## Sigma Compact DSL and schema',
      '## Bounded physical sensors',
      '## Sandbox confinement and runtime guards',
      '## Concolic probing and diff-hunk ablation',
      '## Cryptographic sealing and write-once custody',
      '## Law-code digests and proof tokens',
      '## Machine-readable error codes',
    ]) {
      assert.ok(stokesSpec.includes(heading), `docs/stokes-spec.md missing heading: ${heading}`);
    }
    for (const sensor of ['stdout', 'stderr', 'exit_code', 'file', 'json', 'regex', 'sqlite', 'png', 'wav', 'cdp', 'http', 'fs']) {
      assert.ok(stokesSpec.includes(`\`${sensor}\``), `docs/stokes-spec.md missing sensor ${sensor}`);
    }
    for (const errCode of [
      'STOKES_WRITE_ONCE_VIOLATION',
      'POINT_ASSERTION_FORBIDDEN',
      'INLINE_EVAL_FORBIDDEN',
      'NO_RESOLVED_SOURCE',
      'SEAL_MANIFEST_INVALID',
      'LAW_VIOLATED',
      'HOLONOMY_DEFECT',
      'REGEX_UNSAFE_PATTERN',
      'HOLLOW_STOKES_CONTRACT',
      'STOKES_VERIFY_FAILED',
      'NO_STOKES_TRUST',
    ]) {
      assert.ok(stokesSpec.includes(errCode), `docs/stokes-spec.md missing error code ${errCode}`);
    }
    assert.doesNotMatch(stokesSpec, /\[(?:SKILL|KERNEL):/);

    // Cross-links and skill budget headroom
    assert.match(readme, /\(docs\/stokes-spec\.md\)/);
    assert.match(readme, /trust_level\s*=\s*"trusted"/);
    assert.match(receiptSpec, /\(stokes-spec\.md\)/);
    assert.match(stokesSkill, /\(\.\.\/\.\.\/docs\/stokes-spec\.md\)/);
    assert.ok(
      Buffer.byteLength(stokesSkill, 'utf8') < SKILL_MAX_BYTES - SKILL_HEADROOM_WARN_BYTES,
      'skills/stokes/SKILL.md must preserve >= 256 bytes headroom'
    );
    const skillCheck = checkSkillPackage(FOUNDRY_ROOT, 'stokes');
    assert.equal(skillCheck.ok, true, JSON.stringify(skillCheck.problems));

    // Trigger evaluation corpus structure and balance
    const triggersRaw = JSON.parse(
      readFileSync(join(FOUNDRY_ROOT, 'skills', 'stokes', 'evals', 'triggers.json'), 'utf8')
    );
    assert.ok(Array.isArray(triggersRaw) && triggersRaw.length >= 20);
    const seenQueries = new Set();
    let positives = 0;
    let negatives = 0;
    for (const entry of triggersRaw) {
      assert.equal(typeof entry.query, 'string');
      assert.ok(entry.query.trim().length > 0);
      assert.equal(typeof entry.should_trigger, 'boolean');
      assert.equal(seenQueries.has(entry.query), false, `duplicate trigger query: ${entry.query}`);
      seenQueries.add(entry.query);
      if (entry.should_trigger) positives++;
      else negatives++;
    }
    assert.ok(positives >= 10 && negatives >= 10, `expected balanced triggers (pos=${positives}, neg=${negatives})`);

    // Polyglot workflow inputs, SHA-pinned actions, isolated CARGO_TARGET_DIR, no silent node --test fallback
    for (const token of [
      'python_version:',
      'go_version:',
      'rust_toolchain:',
      'java_version:',
      'java_distribution:',
      'dotnet_version:',
      'setup_command:',
      'actions/setup-python@',
      'actions/setup-go@',
      'actions/setup-java@',
      'actions/setup-dotnet@',
      'CARGO_TARGET_DIR',
    ]) {
      assert.ok(workflowSrc.includes(token), `docs/ci/foundry-pr-check.yml missing ${token}`);
    }
    assert.doesNotMatch(workflowSrc, /VERIFY_CMD:\s*\$\{\{[^}]*node --test/);
    const match = /node - <<'EOF'\r?\n([\s\S]*?)\r?\n\s*EOF/.exec(workflowSrc);
    assert.ok(match);
    const wfScript = match[1];
    const tmpCiDir = mkdtempSync(join(tmpdir(), 'stokes-ci-audit-'));
    try {
      const fakeCli = join(tmpCiDir, 'fake-cli.mjs');
      const summaryOut = join(tmpCiDir, 'summary.md');
      writeFileSync(
        fakeCli,
        "process.stdout.write(JSON.stringify({ ok: false, code: 'INCOMPLETE_PROOF_CHAIN', chain_continuous: false, receipted_commits: 1, total_commits: 2, failed_receipts: ['deadbeef'], commits: [] }) + '\\n'); process.exit(1);\n"
      );
      const fakeRes = spawnSync(process.execPath, ['-'], {
        cwd: tmpCiDir,
        input: wfScript,
        encoding: 'utf8',
        windowsHide: true,
        env: {
          ...process.env,
          FOUNDRY_CLI: fakeCli,
          BASE_SHA: '1111111111111111111111111111111111111111',
          HEAD_SHA: '2222222222222222222222222222222222222222',
          VERIFY_CMD: 'pytest -q',
          STRICT_MODE: 'false',
          GITHUB_STEP_SUMMARY: summaryOut,
        },
      });
      assert.equal(fakeRes.status, 1, 'audit mode must still fail closed when failed_receipts is non-empty');
      assert.match(fakeRes.stderr, /Foundry audit check failed/);
    } finally {
      rmSync(tmpCiDir, { recursive: true, force: true });
    }

    // Temp worktree detection & doctor advisories
    const sandbox = mkdtempSync(join(tmpdir(), 'stokes-wt-doc-'));
    try {
      const fakeHome = join(sandbox, 'home');
      const fakeTemp = join(sandbox, 'temp');
      const fakeRepo = join(sandbox, 'repo');
      mkdirSync(fakeHome, { recursive: true });
      mkdirSync(fakeTemp, { recursive: true });
      mkdirSync(fakeRepo, { recursive: true });

      execFileSync('git', ['init', '-q'], { cwd: fakeRepo });
      execFileSync('git', ['config', 'user.email', 'ci@example.com'], { cwd: fakeRepo });
      execFileSync('git', ['config', 'user.name', 'CI'], { cwd: fakeRepo });
      writeFileSync(join(fakeRepo, 'a.txt'), 'v1\n');
      execFileSync('git', ['add', 'a.txt'], { cwd: fakeRepo });
      execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: fakeRepo });

      const deadPid = spawnSync(process.execPath, ['-e', 'process.exit(0)']).pid;
      const deadRoot = join(fakeTemp, 'foundry-verifywt-dead1');
      const deadWt = join(deadRoot, 'wt');
      mkdirSync(deadRoot, { recursive: true });
      execFileSync('git', ['worktree', 'add', '--detach', '-q', deadWt, 'HEAD'], { cwd: fakeRepo });
      writeFileSync(join(deadRoot, '.foundry-owner.json'), JSON.stringify({ pid: deadPid, repo: fakeRepo }));

      const prunableRoot = join(fakeTemp, 'foundry-mutatewt-gone1');
      const prunableWt = join(prunableRoot, 'wt');
      mkdirSync(prunableRoot, { recursive: true });
      execFileSync('git', ['worktree', 'add', '--detach', '-q', prunableWt, 'HEAD'], { cwd: fakeRepo });
      rmSync(prunableRoot, { recursive: true, force: true });

      const liveRoot = join(fakeTemp, 'foundry-verifywt-live1');
      mkdirSync(liveRoot, { recursive: true });
      writeFileSync(join(liveRoot, '.foundry-owner.json'), JSON.stringify({ pid: process.pid, repo: fakeRepo }));

      const expiredDir = join(fakeTemp, 'foundry-basewt-old1');
      mkdirSync(expiredDir, { recursive: true });
      const oldDate = new Date(Date.now() - 2 * 60 * 60 * 1000);
      utimesSync(expiredDir, oldDate, oldDate);

      const wt = inspectTempWorktrees(fakeRepo, { tempRoot: fakeTemp });
      assert.equal(wt.in_temp_worktree, false);
      assert.equal(wt.prunable_worktrees.length, 1);
      assert.equal(wt.stale_git_worktrees.length, 1);
      assert.equal(wt.stale_git_worktrees[0].reason, 'dead_owner');
      assert.ok(wt.stale_temp_dirs.some((d) => d.name === 'foundry-basewt-old1' && d.reason === 'expired'));
      assert.equal(wt.stale_temp_dirs.some((d) => d.name === 'foundry-verifywt-live1'), false);
      assert.ok(wt.advisories.some((a) => a.includes('prunable Git worktree')));
      assert.ok(wt.advisories.some((a) => a.includes('orphaned Foundry temp worktree')));
      assert.ok(wt.advisories.some((a) => a.includes('stale Foundry temp')));

      const insideWt = inspectTempWorktrees(deadWt, { tempRoot: fakeTemp });
      assert.equal(insideWt.in_temp_worktree, true);
      assert.equal(basename(insideWt.primary_root), 'repo');
      assert.ok(insideWt.advisories.some((a) => a.includes('temporary Foundry proof worktree')));

      const hosted = inspectInstalledHosts(fakeHome, FOUNDRY_ROOT, fakeRepo, null, { tempRoot: fakeTemp });
      assert.ok(hosted.temp_worktrees);
      assert.ok(hosted.advisories.some((a) => a.startsWith('worktree:')));

      const globalClean = inspectInstalledHosts(fakeHome, FOUNDRY_ROOT);
      assert.equal(globalClean.temp_worktrees, undefined);
      assert.equal(globalClean.advisories.some((a) => a.startsWith('worktree:')), false);
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });
});
