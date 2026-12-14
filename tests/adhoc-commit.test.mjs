import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import { executeCli } from '../cli/foundry.mjs';
import { AGENT_MARKERS, checkPreCommitGate, setReceiptRequired } from '../lib/code-checks.mjs';
import { FOUNDRY_CLI, FOUNDRY_ROOT, runnableFix } from '../lib/host-adapter.mjs';
import { captureInPlaceSnapshots, evaluateBaselineVerification, proveChange, readBaselineCache } from '../lib/proof.mjs';
import { runAdhocCommit, verifyCommit, verifyCommitRange } from '../lib/receipt.mjs';
import { formatCliOutput } from '../lib/receipt-format.mjs';

const CLI_PATH = join(FOUNDRY_ROOT, 'cli', 'foundry.mjs');
const PROOF_URL = pathToFileURL(join(FOUNDRY_ROOT, 'lib', 'proof.mjs')).href;
const RECEIPT_URL = pathToFileURL(join(FOUNDRY_ROOT, 'lib', 'receipt.mjs')).href;

const FORBID_LEDGER_HOOK =
  'data:text/javascript,' +
  encodeURIComponent(
    "import mod from 'node:module';" +
      "if (typeof mod.registerHooks !== 'function') { process.stderr.write('REGISTER_HOOKS_UNAVAILABLE\\n'); process.exit(2); }" +
      'mod.registerHooks({ resolve(spec, ctx, next) {' +
      "  const parent = String(ctx?.parentURL || '');" +
      "  if (spec.includes('ledger.mjs')) { process.stderr.write('FORBIDDEN_IMPORT:' + spec + '\\n'); throw new Error('FORBIDDEN_IMPORT:' + spec); }" +
      "  if (spec.includes('roadmap-reader.mjs') && (parent.endsWith('/proof.mjs') || parent.endsWith('/receipt.mjs'))) { process.stderr.write('FORBIDDEN_DIRECT_ROADMAP:' + spec + '\\n'); throw new Error('FORBIDDEN_DIRECT_ROADMAP:' + spec); }" +
      '  return next(spec, ctx);' +
      '} });'
  );

function ownerEnv(dataDir) {
  const env = { ...process.env, FOUNDRY_PLUGIN_DATA: dataDir };
  for (const key of AGENT_MARKERS) delete env[key];
  return env;
}

function withTicketlessRepo(fn) {
  const repo = mkdtempSync(join(tmpdir(), 'foundry-adhoc-'));
  const dataDir = mkdtempSync(join(tmpdir(), 'foundry-adhoc-data-'));
  const prevEnv = process.env.FOUNDRY_PLUGIN_DATA;
  const savedMarkers = {};
  for (const key of AGENT_MARKERS) {
    savedMarkers[key] = process.env[key];
    delete process.env[key];
  }
  process.env.FOUNDRY_PLUGIN_DATA = dataDir;
  try {
    execFileSync('git', ['init', '-q'], { cwd: repo });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
    execFileSync('git', ['config', 'user.name', 'Foundry Test'], { cwd: repo });
    writeFileSync(join(repo, 'mod.js'), 'export const calc = (x) => x + 1;\n');
    writeFileSync(
      join(repo, 'check.mjs'),
      "import { existsSync } from 'node:fs';\nimport { calc } from './mod.js';\nif (calc(1) !== 2) process.exit(1);\nif (existsSync('./mod.test.mjs')) await import('./mod.test.mjs');\n"
    );
    writeFileSync(join(repo, 'README.md'), '# Demo\n');
    execFileSync('git', ['add', '.'], { cwd: repo });
    execFileSync('git', ['commit', '-q', '-m', 'initial'], { cwd: repo });
    return fn(repo, dataDir);
  } finally {
    if (prevEnv === undefined) delete process.env.FOUNDRY_PLUGIN_DATA;
    else process.env.FOUNDRY_PLUGIN_DATA = prevEnv;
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

const git = (repo, ...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();

describe('lib/proof.mjs and lib/receipt.mjs isolation & ticketless foundry commit', () => {
  it('loads lib/proof.mjs and lib/receipt.mjs with zero dependency on lib/ledger.mjs or direct roadmap-reader.mjs', () => {
    const res = spawnSync(
      process.execPath,
      [
        '--import',
        FORBID_LEDGER_HOOK,
        '-e',
        `const p = await import(${JSON.stringify(PROOF_URL)}); const r = await import(${JSON.stringify(RECEIPT_URL)}); console.log(JSON.stringify({ proof: typeof p.proveChange, receipt: typeof r.runAdhocCommit, verify: typeof r.verifyCommit }));`,
      ],
      { encoding: 'utf8' }
    );
    assert.equal(res.status, 0, res.stderr);
    assert.deepEqual(JSON.parse(res.stdout.trim()), { proof: 'function', receipt: 'function', verify: 'function' });
  });

  it('commits without ROADMAP.jsonl using -m and --verify, writes verifiable trailers, and supports verify --range', () => {
    withTicketlessRepo((repo) => {
      assert.equal(existsSync(join(repo, 'ROADMAP.jsonl')), false);
      const base = git(repo, 'rev-parse', 'HEAD');

      writeFileSync(join(repo, 'mod.js'), 'export const calc = (x) => x + 1;\nexport const mul = (a, b) => a * b;\n');
      writeFileSync(
        join(repo, 'mod.test.mjs'),
        "import { mul } from './mod.js';\nif (mul(3, 4) !== 12) process.exit(1);\n"
      );

      // Dry-run emits preview without committing
      const dry = executeCli(['commit', '-m', 'feat: add mul', '--verify', 'node check.mjs', '--dry-run'], repo);
      assert.equal(dry.exitCode, 0, JSON.stringify(dry.payload));
      assert.equal(dry.payload.dry_run, true);
      assert.equal(dry.payload.committed, false);
      assert.equal(git(repo, 'rev-parse', 'HEAD'), base);
      assert.ok(dry.payload.trailers.includes('Foundry-Task: adhoc'));
      assert.ok(dry.payload.trailers.includes('Foundry-Red: proven'));

      // Real ticketless commit
      const res = executeCli(['commit', '-m', 'feat: add mul', '--verify', 'node check.mjs'], repo);
      assert.equal(res.exitCode, 0, JSON.stringify(res.payload));
      assert.equal(res.payload.committed, true);
      assert.equal(existsSync(join(repo, 'ROADMAP.jsonl')), false, 'foundry commit must not create ROADMAP.jsonl');

      const msg = git(repo, 'log', '-1', '--format=%B');
      assert.match(msg, /^Foundry-Task: adhoc$/m);
      assert.match(msg, new RegExp(`^Foundry-Base: ${base}$`, 'm'));
      assert.match(msg, /^Foundry-Red: proven$/m);
      assert.match(msg, /^Foundry-Tree: [0-9a-f]{40}$/m);
      assert.match(msg, /^Foundry-Diff: [0-9a-f]{64}$/m);

      // Standalone verifyCommit from lib/receipt.mjs (no ledger) matches
      const verified = verifyCommit(repo, { commit: 'HEAD', commands: 'node check.mjs' });
      assert.equal(verified.ok, true, JSON.stringify(verified));
      assert.equal(verified.match, true);
      assert.equal(verified.commands_from, 'caller');
      assert.equal(verified.checked.tree, true);
      assert.equal(verified.checked.diff, true);

      // Standalone verifyCommitRange covers the adhoc commit cleanly
      const range = verifyCommitRange(repo, { range: `${base}..HEAD`, commands: 'node check.mjs', attestSquash: true });
      assert.equal(range.ok, true, JSON.stringify(range));
      assert.equal(range.chain_continuous, true);
      assert.ok(Array.isArray(range.squash_trailers) && range.squash_trailers.some((l) => l.startsWith('Foundry-Squash-Chain:')));
    });
  });

  it('uses .foundry.json default_verify when --verify is omitted, stages only --files, and fails with NO_ACCEPTANCE if neither exists', () => {
    withTicketlessRepo((repo) => {
      writeFileSync(join(repo, 'mod.js'), 'export const calc = (x) => x + 1;\nexport const add2 = (x) => x + 2;\n');
      writeFileSync(join(repo, 'mod.test.mjs'), "import { add2 } from './mod.js';\nif (add2(2) !== 4) process.exit(1);\n");
      writeFileSync(join(repo, 'unrelated.txt'), 'leave me unstaged\n');

      // Missing --verify and no default_verify -> NO_ACCEPTANCE
      const noVerify = executeCli(['commit', '-m', 'feat: add2'], repo);
      assert.equal(noVerify.exitCode, 1);
      assert.equal(noVerify.payload.code, 'NO_ACCEPTANCE');

      // Configure default_verify in .foundry.json
      writeFileSync(join(repo, '.foundry.json'), JSON.stringify({ default_verify: 'node check.mjs' }));
      execFileSync('git', ['add', '.foundry.json'], { cwd: repo });
      execFileSync('git', ['commit', '-q', '-m', 'chore: set default_verify'], { cwd: repo });

      const committed = executeCli(['commit', '-m', 'feat: add2', '--files', 'mod.js,mod.test.mjs'], repo);
      assert.equal(committed.exitCode, 0, JSON.stringify(committed.payload));
      assert.deepEqual(committed.payload.commit.files.sort(), ['mod.js', 'mod.test.mjs']);
      assert.match(git(repo, 'status', '--short'), /\?\? unrelated\.txt/);
    });
  });

  it('blocks foundry commit when a ROADMAP.jsonl task is open (TASK_OPEN_USE_CLOSE) and updates RECEIPT_REQUIRED guidance', () => {
    withTicketlessRepo((repo) => {
      setReceiptRequired(repo, true);
      const receiptGate = checkPreCommitGate({
        call: { tool: 'Bash', cwd: repo, input: { command: 'git commit -m raw' } },
        root: repo,
        task: null,
      });
      assert.equal(receiptGate?.code, 'RECEIPT_REQUIRED');
      assert.match(receiptGate?.fix ?? '', /foundry commit -m/);

      // Open a ROADMAP task -> foundry commit must refuse with TASK_OPEN_USE_CLOSE
      executeCli(['task', 'add', '--title', 'Scoped task', '--touches', 'mod.js,mod.test.mjs', '--verify', 'node check.mjs', '--start'], repo);
      const headBefore = git(repo, 'rev-parse', 'HEAD');
      writeFileSync(join(repo, 'mod.js'), 'export const calc = (x) => x + 1;\nexport const z = 9;\n');
      writeFileSync(join(repo, 'mod.test.mjs'), "import { z } from './mod.js';\nif (z !== 9) process.exit(1);\n");

      const blocked = executeCli(['commit', '-m', 'bypass attempt', '--verify', 'node check.mjs'], repo);
      assert.equal(blocked.exitCode, 1);
      assert.equal(blocked.payload.code, 'TASK_OPEN_USE_CLOSE');
      assert.equal(blocked.payload.id, '001');
      assert.equal(git(repo, 'rev-parse', 'HEAD'), headBefore);
    });
  });

  it('enforces HUMAN_ONLY_WAIVER for agent --no-red on executable diffs while allowing pure docs/assets and owner waivers', () => {
    withTicketlessRepo((repo, dataDir) => {
      const agentEnv = { ...ownerEnv(dataDir), CLAUDECODE: '1' };

      // 1. Agent --no-red on executable code diff -> HUMAN_ONLY_WAIVER
      writeFileSync(join(repo, 'mod.js'), 'export const calc = (x) => x + 1;\n// touched code\n');
      const agentCode = spawnSync(
        process.execPath,
        [CLI_PATH, 'commit', '-m', 'refactor: touch mod', '--verify', 'node check.mjs', '--no-red', 'refactor only'],
        { cwd: repo, env: agentEnv, encoding: 'utf8' }
      );
      assert.equal(agentCode.status, 1);
      const agentCodeJson = JSON.parse(agentCode.stdout);
      assert.equal(agentCodeJson.code, 'HUMAN_ONLY_WAIVER');
      assert.deepEqual(agentCodeJson.executable_files, ['mod.js']);

      // 2. Owner terminal --no-red on executable diff -> allowed
      const ownerCode = spawnSync(
        process.execPath,
        [CLI_PATH, 'commit', '-m', 'refactor: owner touch mod', '--verify', 'node check.mjs', '--no-red', 'owner refactor'],
        { cwd: repo, env: ownerEnv(dataDir), encoding: 'utf8' }
      );
      assert.equal(ownerCode.status, 0, ownerCode.stdout + ownerCode.stderr);
      assert.equal(JSON.parse(ownerCode.stdout).committed, true);

      // 3. Agent --no-red on pure docs + static asset diff -> allowed
      mkdirSync(join(repo, 'assets'), { recursive: true });
      writeFileSync(join(repo, 'README.md'), '# Demo\n\nUpdated docs.\n');
      writeFileSync(join(repo, 'assets', 'icon.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      const agentDocs = spawnSync(
        process.execPath,
        [CLI_PATH, 'commit', '-m', 'docs: update readme and icon', '--verify', 'node check.mjs', '--no-red', 'docs and asset only'],
        { cwd: repo, env: agentEnv, encoding: 'utf8' }
      );
      assert.equal(agentDocs.status, 0, agentDocs.stdout + agentDocs.stderr);
      assert.equal(JSON.parse(agentDocs.stdout).committed, true);
    });
  });

  it('enforces --mutate, --strict, --changed-behaviour, and --in-place cleanly', () => {
    withTicketlessRepo((repo) => {
      // Hollow existence-only test fails --strict / --mutate with HOLLOW_TEST_ORACLE
      writeFileSync(join(repo, 'mod.js'), 'export const calc = (x) => x + 1;\nexport const double = (x) => x + x;\n');
      writeFileSync(join(repo, 'mod.test.mjs'), "import * as m from './mod.js';\nif (typeof m.double !== 'function') process.exit(1);\n");

      const strictWaiver = runAdhocCommit(repo, {
        message: 'feat: waiver',
        verify: 'node check.mjs',
        noRed: 'skip red',
        strict: true,
        isAgent: false,
      });
      assert.equal(strictWaiver.ok, false);
      assert.equal(strictWaiver.code, 'STRICT_PROOF_REQUIRED');

      const hollowStrict = executeCli(['commit', '-m', 'feat: hollow double', '--verify', 'node check.mjs', '--strict'], repo);
      assert.equal(hollowStrict.exitCode, 1);
      assert.equal(hollowStrict.payload.code, 'HOLLOW_TEST_ORACLE');

      // Concrete assertion passes --strict with Foundry-Mutation trailer
      writeFileSync(join(repo, 'mod.test.mjs'), "import { double } from './mod.js';\nif (double(5) !== 10) process.exit(1);\n");
      const strongStrict = executeCli(['commit', '-m', 'feat: strong double', '--verify', 'node check.mjs', '--strict'], repo);
      assert.equal(strongStrict.exitCode, 0, JSON.stringify(strongStrict.payload));
      assert.ok(strongStrict.payload.proof.mutation.killed >= 1);
      assert.match(git(repo, 'log', '-1', '--format=%B'), /^Foundry-Mutation: \d+\/\d+$/m);

      // Intentional behaviour change on existing test needs --changed-behaviour
      writeFileSync(join(repo, 'mod.js'), 'export const calc = (x) => x + 1;\nexport const double = (x) => x * 3;\n');
      writeFileSync(join(repo, 'mod.test.mjs'), "import { double } from './mod.js';\nif (double(5) !== 15) process.exit(1);\n");
      const blockedBehaviour = executeCli(['commit', '-m', 'feat: triple', '--verify', 'node check.mjs'], repo);
      assert.equal(blockedBehaviour.exitCode, 1);
      assert.equal(blockedBehaviour.payload.code, 'BEHAVIOUR_CHANGED');

      const allowedBehaviour = executeCli(
        ['commit', '-m', 'feat: triple', '--verify', 'node check.mjs', '--changed-behaviour', 'triple by design', '--in-place'],
        repo
      );
      assert.equal(allowedBehaviour.exitCode, 0, JSON.stringify(allowedBehaviour.payload));
      assert.equal(allowedBehaviour.payload.proof.frozen.result, 'changed');
      assert.equal(allowedBehaviour.payload.proof.in_place, true);
    });
  });

  it('preserves non-file entries in captureInPlaceSnapshots, skips caching baseline timeouts, and surfaces unavailable reason in proveChange', () => {
    withTicketlessRepo((repo) => {
      const base = git(repo, 'rev-parse', 'HEAD');

      // 1. proveChange reports diagnostic reason when base_head is unavailable
      const unavailable = proveChange(
        repo,
        { verify: ['node check.mjs'], base_head: '0'.repeat(40) },
        {},
        ['mod.js'],
        5000
      );
      assert.equal(unavailable.red.result, 'unavailable');
      assert.match(unavailable.red.reason ?? '', /unavailable/i);

      // 2. evaluateBaselineVerification does not persist timed_out entries into baseline cache
      const slowCmd = 'node -e "setTimeout(() => {}, 5000)"';
      const timedBase = evaluateBaselineVerification(repo, { baseRef: base, commands: [slowCmd], timeoutMs: 1000 });
      assert.equal(timedBase.steps[0].timed_out, true);
      assert.equal(readBaselineCache(repo, timedBase.base_head_tree_sha, slowCmd), null);

      // 3. captureInPlaceSnapshots preserves directories and symlinks on restore without deleting them
      mkdirSync(join(repo, 'subdir'), { recursive: true });
      writeFileSync(join(repo, 'subdir', 'keep.txt'), 'keep\n');
      let symlinkCreated = false;
      const linkPath = join(repo, 'mod-link.js');
      try {
        symlinkSync(join(repo, 'mod.js'), linkPath);
        symlinkCreated = true;
      } catch {
        /* symlinks may require elevated privilege on Windows */
      }
      const { applyOverlay, restore } = captureInPlaceSnapshots(repo, base, ['subdir', ...(symlinkCreated ? ['mod-link.js'] : [])]);
      applyOverlay([]);
      restore();
      assert.equal(readFileSync(join(repo, 'subdir', 'keep.txt'), 'utf8'), 'keep\n');
      if (symlinkCreated) {
        assert.equal(lstatSync(linkPath).isSymbolicLink(), true);
        assert.equal(readlinkSync(linkPath), join(repo, 'mod.js'));
      }
    });
  });

  it('expands foundry commit in runnableFix, enforces CLI help and flag validation contracts, and allows agent pure --help', () => {
    // 1. runnableFix expands `foundry commit` alongside the other top-level commands
    assert.equal(
      runnableFix('Use foundry commit -m "fix" --verify "node --test"'),
      `Use ${FOUNDRY_CLI} commit -m "fix" --verify "node --test"`
    );

    // 2. `foundry help <command>` and `foundry help task <subcommand>` resolve targeted help and fail on unknown names
    const helpCommit = executeCli(['help', 'commit'], tmpdir());
    assert.equal(helpCommit.exitCode, 0);
    assert.equal(helpCommit.payload.command, 'commit');
    assert.ok(helpCommit.payload.flags.strict);

    const helpTaskIndex = executeCli(['help', 'task'], tmpdir());
    assert.equal(helpTaskIndex.exitCode, 0);
    assert.equal(helpTaskIndex.payload.command, 'task');
    assert.ok(helpTaskIndex.payload.subcommands.close);
    assert.equal(helpTaskIndex.payload.aliases.get, 'show');
    assert.match(formatCliOutput(helpTaskIndex.payload, 'text'), /Aliases:.*get -> show/);
    assert.match(formatCliOutput(helpTaskIndex.payload, 'md'), /\*\*Aliases:\*\*.*`get` -> `show`/);

    const helpAlias = executeCli(['help', 'task', 'get'], tmpdir());
    assert.equal(helpAlias.exitCode, 0);
    assert.equal(helpAlias.payload.alias_of, 'show');
    assert.match(formatCliOutput(helpAlias.payload, 'text'), /Alias of: foundry task show/);
    assert.match(formatCliOutput(helpAlias.payload, 'md'), /\*\*Alias of:\*\* `foundry task show`/);

    const helpVerify = executeCli(['verify', '--help'], tmpdir());
    assert.match(helpVerify.payload.usage, /--range <a\.\.b> \[--verify "<cmd>"\] \[--attest-squash\]/);

    assert.throws(() => executeCli(['help', 'bogus'], tmpdir()), (err) => err?.code === 'USAGE_ERROR');
    assert.throws(() => executeCli(['help', 'task', 'bogus'], tmpdir()), (err) => err?.code === 'USAGE_ERROR');

    // 3. Missing flag values and mutually exclusive verify flags fail closed with USAGE_ERROR
    withTicketlessRepo((repo, dataDir) => {
      for (const badArgs of [
        ['commit', '-m', '--verify', 'node check.mjs'],
        ['commit', '-m', 'msg', '--files'],
        ['commit', '-m', 'msg', '--verify'],
        ['commit', '-m', 'msg', '--base'],
        ['task', 'status', '--repo'],
        ['task', 'status', '--cwd'],
        ['task', 'add', '--input'],
        ['verify', '--commit', 'HEAD', '--range', 'HEAD~1..HEAD'],
        ['verify', '--attest-squash'],
        ['verify', '--commit', 'HEAD', '--mutate'],
        ['verify', '--range', 'HEAD~1..HEAD', '--baseline'],
        ['verify', '--commit', '   '],
        ['verify', '--commit', 'HEAD', '--verify'],
      ]) {
        assert.throws(
          () => executeCli(badArgs, repo),
          (err) => err?.code === 'USAGE_ERROR',
          `expected USAGE_ERROR for: ${badArgs.join(' ')}`
        );
      }

      // 4. Formatter preserves claimed_verify on NO_COMMANDS errors and claimed_only on verify --commit
      const errText = formatCliOutput(
        { ok: false, code: 'NO_COMMANDS', error: 'Pass --verify', claimed_verify: 'node check.mjs' },
        'text'
      );
      assert.match(errText, /Claimed verify \(untrusted\): node check\.mjs/);
      const commitMd = formatCliOutput(
        {
          ok: true,
          match: true,
          commit: 'a'.repeat(40),
          base: 'b'.repeat(40),
          task: 'adhoc',
          commands_from: 'caller',
          checked: { tree: true, diff: true },
          claimed_only: { base: 'b'.repeat(40), red: 'none-declared (docs)' },
          mismatches: [],
        },
        'md'
      );
      assert.match(commitMd, /\| Claimed only \(red\) \| none-declared \(docs\) \|/);

      // 5. Agent shell permits read-only pure --help on human-only commands while blocking writes even with --help
      const agentEnv = { ...ownerEnv(dataDir), CLAUDECODE: '1' };
      for (const helpArgs of [
        ['seal', '--help'],
        ['allow', '--help'],
        ['task', 'correct', '--help'],
        ['task', 'update-status', '--help'],
      ]) {
        const res = spawnSync(process.execPath, [CLI_PATH, ...helpArgs, '--repo', repo], {
          env: agentEnv,
          encoding: 'utf8',
          windowsHide: true,
        });
        assert.equal(res.status, 0, `${helpArgs.join(' ')} failed: ${res.stdout}${res.stderr}`);
        assert.equal(JSON.parse(res.stdout.trim()).ok, true);
      }
      const writeWithHelp = spawnSync(
        process.execPath,
        [CLI_PATH, 'allow', 'deleted-test', '--why', 'bypass attempt', '--help', '--repo', repo],
        { env: agentEnv, encoding: 'utf8', windowsHide: true }
      );
      assert.equal(writeWithHelp.status, 1);
      assert.equal(JSON.parse(writeWithHelp.stdout.trim()).code, 'HUMAN_ONLY');
    });
  });

  it('enforces receipt strictness on forged failing verdicts, partial tree/diff trailers, malformed metadata, non-ancestor --base, and strict removed_checks', () => {
    withTicketlessRepo((repo, dataDir) => {
      const base = git(repo, 'rev-parse', 'HEAD');

      // 1. Forged `Foundry-Red: not-discriminating` fails closed even when actual red proof is also not-discriminating
      writeFileSync(join(repo, 'mod.js'), 'export const calc = (x) => x + 1;\nexport const noop = () => 0;\n');
      execFileSync('git', ['add', 'mod.js'], { cwd: repo });
      const forgedNotDiscrim = [
        'feat: forged not-discriminating receipt',
        '',
        'Foundry-Task: adhoc',
        `Foundry-Base: ${base}`,
        'Foundry-Verify: node check.mjs',
        'Foundry-Red: not-discriminating',
        'Foundry-Frozen: unchanged',
        'Foundry-Overrides: 0',
        'Foundry-Widened: 0',
      ].join('\n');
      execFileSync('git', ['commit', '-q', '-m', forgedNotDiscrim], { cwd: repo });
      const notDiscrimRes = verifyCommit(repo, { commit: 'HEAD', commands: 'node check.mjs' });
      assert.equal(notDiscrimRes.ok, false);
      assert.equal(notDiscrimRes.checked.red.actual, 'not-discriminating');
      assert.ok(notDiscrimRes.mismatches.includes('red'));

      // 2. Bare `Foundry-Red: none-declared` (missing reason) does not waive red proof and fails closed
      const bareNoRed = forgedNotDiscrim.replace('Foundry-Red: not-discriminating', 'Foundry-Red: none-declared');
      execFileSync('git', ['commit', '--amend', '-q', '-m', bareNoRed], { cwd: repo });
      const bareNoRedRes = verifyCommit(repo, { commit: 'HEAD', commands: 'node check.mjs' });
      assert.equal(bareNoRedRes.ok, false);
      assert.ok(bareNoRedRes.mismatches.includes('red'));

      // 3. Forged hollow `Foundry-Mutation: 0/N` fails closed even when actual mutation score matches 0/N
      execFileSync('git', ['reset', '-q', '--hard', base], { cwd: repo });
      writeFileSync(join(repo, 'mod.js'), 'export const calc = (x) => x + 1;\nexport const double = (x) => x + x;\n');
      writeFileSync(join(repo, 'mod.test.mjs'), "import * as m from './mod.js';\nif (typeof m.double !== 'function') process.exit(1);\n");
      execFileSync('git', ['add', 'mod.js', 'mod.test.mjs'], { cwd: repo });
      const forgedHollow = [
        'feat: forged hollow mutation',
        '',
        'Foundry-Task: adhoc',
        `Foundry-Base: ${base}`,
        'Foundry-Verify: node check.mjs',
        'Foundry-Red: proven',
        'Foundry-Frozen: unchanged',
        'Foundry-Overrides: 0',
        'Foundry-Widened: 0',
        'Foundry-Mutation: 0/1',
      ].join('\n');
      execFileSync('git', ['commit', '-q', '-m', forgedHollow], { cwd: repo });
      const hollowVerify = verifyCommit(repo, { commit: 'HEAD', commands: 'node check.mjs' });
      assert.equal(hollowVerify.ok, false);
      assert.equal(hollowVerify.checked.mutation.claimed, '0/1');
      assert.equal(hollowVerify.checked.mutation.actual, '0/1');
      assert.ok(hollowVerify.mismatches.includes('mutation'));

      // 4. Partial Foundry-Tree without Foundry-Diff (and vice versa) fails closed with NO_RECEIPT
      const headTree = git(repo, 'rev-parse', 'HEAD^{tree}');
      execFileSync('git', ['commit', '--amend', '-q', '-m', `${forgedHollow}\nFoundry-Tree: ${headTree}`], { cwd: repo });
      const treeOnly = verifyCommit(repo, { commit: 'HEAD', commands: 'node check.mjs' });
      assert.equal(treeOnly.ok, false);
      assert.equal(treeOnly.code, 'NO_RECEIPT');

      execFileSync('git', ['commit', '--amend', '-q', '-m', `${forgedHollow}\nFoundry-Diff: ${'a'.repeat(64)}`], { cwd: repo });
      const diffOnly = verifyCommit(repo, { commit: 'HEAD', commands: 'node check.mjs' });
      assert.equal(diffOnly.ok, false);
      assert.equal(diffOnly.code, 'NO_RECEIPT');

      // 5. Malformed Foundry-Proof / Foundry-Overrides / Foundry-Widened fail closed
      execFileSync('git', ['reset', '-q', '--hard', base], { cwd: repo });
      writeFileSync(join(repo, 'mod.js'), 'export const calc = (x) => x + 1;\nexport const mul = (a, b) => a * b;\n');
      writeFileSync(join(repo, 'mod.test.mjs'), "import { mul } from './mod.js';\nif (mul(2, 3) !== 6) process.exit(1);\n");
      const validCommit = executeCli(['commit', '-m', 'feat: add mul', '--verify', 'node check.mjs'], repo);
      assert.equal(validCommit.exitCode, 0, JSON.stringify(validCommit.payload));
      const goodMsg = git(repo, 'log', '-1', '--format=%B');
      const malformedMeta = goodMsg
        .replace(/^Foundry-Overrides: 0$/m, 'Foundry-Overrides: bogus')
        .replace(/^Foundry-Widened: 0$/m, 'Foundry-Widened: -1')
        .replace(/^Foundry-Proof: [0-9a-f]{64}$/m, 'Foundry-Proof: not-hex');
      execFileSync('git', ['commit', '--amend', '-q', '-m', malformedMeta], { cwd: repo });
      const malformedRes = verifyCommit(repo, { commit: 'HEAD', commands: 'node check.mjs' });
      assert.equal(malformedRes.ok, false);
      assert.ok(malformedRes.mismatches.includes('overrides'));
      assert.ok(malformedRes.mismatches.includes('widened'));
      assert.ok(malformedRes.mismatches.includes('proof'));

      // 6. runAdhocCommit rejects option-prefixed or non-ancestor --base with BAD_BASE
      execFileSync('git', ['checkout', '-q', '-b', 'side', base], { cwd: repo });
      writeFileSync(join(repo, 'side.txt'), 'side\n');
      execFileSync('git', ['add', 'side.txt'], { cwd: repo });
      execFileSync('git', ['commit', '-q', '-m', 'chore: side branch'], { cwd: repo });
      const sideSha = git(repo, 'rev-parse', 'HEAD');
      execFileSync('git', ['checkout', '-q', '-'], { cwd: repo });

      writeFileSync(join(repo, 'mod.js'), 'export const calc = (x) => x + 1;\nexport const mul = (a, b) => a * b;\nexport const sub = (a, b) => a - b;\n');
      writeFileSync(join(repo, 'mod.test.mjs'), "import { mul, sub } from './mod.js';\nif (mul(2, 3) !== 6 || sub(5, 2) !== 3) process.exit(1);\n");

      const optBase = runAdhocCommit(repo, { message: 'feat: bad base opt', verify: 'node check.mjs', base: '--all' });
      assert.equal(optBase.ok, false);
      assert.equal(optBase.code, 'BAD_BASE');

      const nonAncBase = runAdhocCommit(repo, { message: 'feat: side base', verify: 'node check.mjs', base: sideSha });
      assert.equal(nonAncBase.ok, false);
      assert.equal(nonAncBase.code, 'BAD_BASE');

      // 7. runAdhocCommit honors caller env for AGENT_MARKERS and blocks removed_checks under --strict
      const envAgentWaiver = runAdhocCommit(repo, {
        message: 'feat: env agent waiver',
        verify: 'node check.mjs',
        noRed: 'waive',
        env: { ...ownerEnv(dataDir), CLAUDECODE: '1' },
      });
      assert.equal(envAgentWaiver.ok, false);
      assert.equal(envAgentWaiver.code, 'HUMAN_ONLY_WAIVER');

      writeFileSync(join(repo, '.foundry.json'), JSON.stringify({ removed_checks: ['js.skipped-test'] }));
      const strictRemoved = runAdhocCommit(repo, {
        message: 'feat: strict with removed_checks',
        verify: 'node check.mjs',
        files: 'mod.js,mod.test.mjs',
        strict: true,
        isAgent: false,
      });
      assert.equal(strictRemoved.ok, false);
      assert.equal(strictRemoved.code, 'STRICT_PROOF_REQUIRED');
      assert.deepEqual(strictRemoved.removed_checks, ['js.skipped-test']);
    });
  });

  it('rejects --changed-behaviour waivers, zero-kill mutation_min_score: 0 under --strict, malformed waiver trailers, and cross-command message collisions', () => {
    withTicketlessRepo((repo) => {
      const base = git(repo, 'rev-parse', 'HEAD');

      // 1. --strict rejects --changed-behaviour waivers (both CLI and direct runAdhocCommit)
      writeFileSync(join(repo, 'mod.js'), 'export const calc = (x) => x * 3;\n');
      writeFileSync(join(repo, 'mod.test.mjs'), "import { calc } from './mod.js';\nif (calc(2) !== 6) process.exit(1);\n");
      const strictChangedCli = executeCli(
        ['commit', '-m', 'feat: break calc', '--verify', 'node check.mjs', '--changed-behaviour', 'intentional break', '--strict'],
        repo
      );
      assert.equal(strictChangedCli.exitCode, 1);
      assert.equal(strictChangedCli.payload.code, 'STRICT_PROOF_REQUIRED');

      const strictChangedApi = runAdhocCommit(repo, {
        message: 'feat: break calc',
        verify: 'node check.mjs',
        changedBehaviour: 'intentional break',
        strict: true,
        isAgent: false,
      });
      assert.equal(strictChangedApi.ok, false);
      assert.equal(strictChangedApi.code, 'STRICT_PROOF_REQUIRED');

      // Whitespace-only --no-red / --changed-behaviour waivers cannot masquerade as valid reasons
      execFileSync('git', ['reset', '-q', '--hard', base], { cwd: repo });
      execFileSync('git', ['clean', '-q', '-fd'], { cwd: repo });
      writeFileSync(join(repo, 'README.md'), '# Demo\n\nWhitespace waiver check.\n');
      const blankWaiver = runAdhocCommit(repo, {
        message: 'docs: blank waiver',
        verify: 'node check.mjs',
        noRed: '   ',
        strict: false,
        isAgent: false,
      });
      assert.equal(blankWaiver.ok, false);
      assert.equal(blankWaiver.code, 'NOT_DISCRIMINATING');

      // 2. mutation_min_score: 0 in .foundry.json cannot pass --strict when 0 mutants are killed
      execFileSync('git', ['reset', '-q', '--hard', base], { cwd: repo });
      writeFileSync(join(repo, '.foundry.json'), JSON.stringify({ mutation_min_score: 0 }));
      execFileSync('git', ['add', '.foundry.json'], { cwd: repo });
      execFileSync('git', ['commit', '-q', '-m', 'chore: set min score 0'], { cwd: repo });

      writeFileSync(join(repo, 'mod.js'), 'export const calc = (x) => x + 1;\nexport const dbl = (x) => x + x;\n');
      writeFileSync(join(repo, 'mod.test.mjs'), "import * as m from './mod.js';\nif (typeof m.dbl !== 'function') process.exit(1);\n");
      const zeroKillStrict = executeCli(['commit', '-m', 'feat: hollow dbl', '--verify', 'node check.mjs', '--strict'], repo);
      assert.equal(zeroKillStrict.exitCode, 1);
      assert.equal(zeroKillStrict.payload.code, 'HOLLOW_TEST_ORACLE');

      // 3. verifyCommit rejects malformed empty-paren Foundry-Red and reasonless Foundry-Frozen: changed
      execFileSync('git', ['reset', '-q', '--hard', 'HEAD'], { cwd: repo });
      const base2 = git(repo, 'rev-parse', 'HEAD');
      writeFileSync(join(repo, 'mod.js'), 'export const calc = (x) => x + 1;\nexport const mul = (a, b) => a * b;\n');
      writeFileSync(join(repo, 'mod.test.mjs'), "import { mul } from './mod.js';\nif (mul(2, 3) !== 6) process.exit(1);\n");
      execFileSync('git', ['add', 'mod.js', 'mod.test.mjs'], { cwd: repo });
      execFileSync(
        'git',
        [
          'commit',
          '-q',
          '-m',
          [
            'feat: sneaky red',
            '',
            'Foundry-Task: adhoc',
            `Foundry-Base: ${base2}`,
            'Foundry-Verify: node check.mjs',
            'Foundry-Red: none-declared ( ) (x)',
            'Foundry-Frozen: unchanged',
            'Foundry-Overrides: 0',
            'Foundry-Widened: 0',
          ].join('\n'),
        ],
        { cwd: repo }
      );
      const sneakyRed = verifyCommit(repo, { commit: 'HEAD', commands: 'node check.mjs' });
      assert.equal(sneakyRed.ok, false);
      assert.ok(sneakyRed.mismatches.includes('red'));

      execFileSync('git', ['reset', '-q', '--hard', base2], { cwd: repo });
      writeFileSync(join(repo, 'mod.js'), 'export const calc = (x) => x * 2;\n');
      execFileSync('git', ['add', 'mod.js'], { cwd: repo });
      execFileSync(
        'git',
        [
          'commit',
          '-q',
          '-m',
          [
            'feat: bare frozen changed',
            '',
            'Foundry-Task: adhoc',
            `Foundry-Base: ${base2}`,
            'Foundry-Verify: node check.mjs',
            'Foundry-Red: proven-red-base',
            'Foundry-Frozen: changed',
            'Foundry-Overrides: 0',
            'Foundry-Widened: 0',
          ].join('\n'),
        ],
        { cwd: repo }
      );
      const bareFrozen = verifyCommit(repo, { commit: 'HEAD', commands: 'node check.mjs' });
      assert.equal(bareFrozen.ok, false);
      assert.ok(bareFrozen.mismatches.includes('frozen'));

      // 4. Commit message matching another command's flag (--hooks) is accepted as message text
      execFileSync('git', ['reset', '-q', '--hard', base2], { cwd: repo });
      writeFileSync(join(repo, 'mod.js'), 'export const calc = (x) => x + 1;\nexport const mul = (a, b) => a * b;\n');
      writeFileSync(join(repo, 'mod.test.mjs'), "import { mul } from './mod.js';\nif (mul(2, 3) !== 6) process.exit(1);\n");
      const flagLikeMsg = executeCli(['commit', '-m', '--hooks', '--verify', 'node check.mjs'], repo);
      assert.equal(flagLikeMsg.exitCode, 0, JSON.stringify(flagLikeMsg.payload));
      assert.equal(git(repo, 'log', '-1', '--format=%s'), '--hooks');
    });
  });
});
