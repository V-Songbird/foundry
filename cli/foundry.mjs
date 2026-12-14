#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, join, parse, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { AGENT_MARKERS, checkLiveScope, collectOverridesForAudit, liveCodeChecks, readOverrides, readProjectCheckSettings, receiptRequired, recordOverride, revokeOverride, setReceiptRequired, untouchedPreexisting } from '../lib/code-checks.mjs';
import { compressText } from '../lib/compressor.mjs';
import { computeImpact, computeImpactMap, runDoctor } from '../lib/doctor.mjs';
import { FOUNDRY_CLI, FOUNDRY_ROOT, foundryIdentity, resolveProjectRoot } from '../lib/host-adapter.mjs';
import {
  activeStokesManifestFiles,
  codedError,
  configureAcceptanceSeal,
  configureRepoSeal,
  configureStokesSeal,
  evaluateBaselineVerification,
  evaluateTaskVerification,
  formatOpenTaskEntry,
  listRepoSeal,
  normalizeStokesManifestList,
  openTask,
  parsePositiveIntFlag,
  readEntries,
  resolveLedgerRoot,
  resolveTaskTargetRoot,
  resolveVerifyTimeoutMs,
  runAdhocCommit,
  runDiffMutationProof,
  runTaskCommand,
  spawnShellBounded,
  splitVerifySteps,
  TASK_ALIASES,
  TASK_HELP,
  TASK_SUBCOMMANDS,
  treeState,
  verifyCommit,
  verifyCommitRange,
  verifyRepoSeal,
  verifyStokesManifests,
} from '../lib/ledger.mjs';
import { verifyAcceptanceOracleRed } from '../lib/proof.mjs';
import { formatCliOutput, resolveHeartbeatOptions, resolveOutputFormat, startProgressHeartbeat } from '../lib/receipt-format.mjs';
import { roadmapHasCorruptLines } from '../lib/roadmap-reader.mjs';
import { SIGMA_SEAL_SCHEMA, stripStokesEnv } from '../lib/stokes/sigma.mjs';

const GLOBAL_FLAGS = {
  repo: 'repository root (default: from --cwd or the current folder)',
  cwd: 'working folder',
  json: 'JSON output (shorthand for --format json)',
  format: 'output format: text|md|json (default: text on human TTY, json otherwise)',
  input: 'JSON payload for task add|correct|annotate|update-status|update-deps',
};
const ACCEPTED_ANYWHERE = new Set([...Object.keys(GLOBAL_FLAGS), 'payload', 'help', 'h']);

export const GLOBAL_FLAG_SCHEMA = {
  repo: { type: 'string' },
  cwd: { type: 'string' },
  json: { type: 'boolean' },
  format: { type: 'string' },
  input: { type: 'string' },
  payload: { type: 'string' },
  help: { type: 'boolean' },
  h: { type: 'boolean' },
};

const STOKES_HELP = {
  seal: {
    usage: 'stokes seal [<contract-file>] --out <manifest> [--file <path>] [--contract "<dsl>"] [--no-hmac]',
    about: 'Seal a Stokes verification contract as agent-write-once under all 5 write-once guards.',
    flags: {
      out: 'output manifest path inside the repository (required)',
      file: 'contract file path inside the repository (or positional)',
      contract: 'inline Sigma Compact DSL or JSON contract',
      'no-hmac': 'seal with SHA-256 only instead of per-repo HMAC-SHA256',
    },
  },
  verify: {
    usage: 'stokes verify [<manifest>] [--manifest <path>] [--ablate] [--base <ref>] [--samples <n>] [--timeout-ms <ms>] [--require-hmac]',
    about: 'Verify one or more Stokes contracts or sealed manifests in an isolated CoW sandbox.',
    flags: {
      manifest: 'manifest or contract file path(s), comma-separated (or positional)',
      ablate: 'also run checkout-free diff hunk ablation in foundry-stokeswt-*/wt',
      base: 'with --ablate: base ref (default: active task base_head or HEAD)',
      samples: 'max concolic probe samples per law (default: 8)',
      'timeout-ms': 'timeout per target execution',
      'require-hmac': 'require an HMAC-SHA256 sealed manifest',
    },
  },
};
const STOKES_SUBCOMMANDS = Object.keys(STOKES_HELP).join('|');

// Adoption-ordered command table: zero-config proof & diagnostics first, opt-in ledger & locks after.
const COMMAND_HELP = {
  commit: {
    usage: 'commit -m "<msg>" [--verify "<cmd>"] [--base <ref>] [--files <a,b>] [--stokes <m>] [--mutate] [--in-place] [--strict] [--timeout-ms <ms>] [--changed-behaviour "<why>"] [--no-red "<why>"] [--dry-run]',
    about: 'Verified commit in any Git repo (no ROADMAP.jsonl needed); runs code checks, verify[], red/frozen, and Stokes proofs.',
    flags: {
      message: 'commit message (or -m "<msg>")',
      verify: 'verification command(s) (default: .foundry.json default_verify)',
      base: 'base ref to prove against (default: HEAD)',
      files: 'limit staged and proven files, comma-separated',
      stokes: 'sealed Stokes manifest path(s) to verify, comma-separated',
      mutate: 'also run diff micro-mutation proof (refuses hollow oracles)',
      'in-place': 'run red, frozen, and mutation proofs atomically at the canonical directory',
      strict: 'require mutation proof, zero waivers, zero overrides, and full edited-test coverage',
      'timeout-ms': 'timeout per verify command',
      'changed-behaviour': '"<why>": tests from base may now fail on purpose',
      'no-red': '"<why>": declare no behaviour change (agent allowed on pure docs/assets only)',
      'dry-run': 'run all checks and proofs and emit receipt preview without committing',
    },
  },
  verify: {
    usage: 'verify [<id>] [--mutate] [--stokes <m>] [--in-place] [--baseline [--refresh]] | verify --commit <sha> [--verify "<cmd>"] [--stokes <m> | --stokes-ancestor] | verify --range <a..b> [--verify "<cmd>"] [--attest-squash] [--stokes <m> | --stokes-ancestor]',
    about: 'Verify a commit receipt, a PR branch range, live code and scope checks, or a baseline run.',
    flags: {
      id: 'entry id (default: active task)',
      base: 'compare with this ref (default: base_head)',
      baseline: 'run verify[] on the base ref',
      refresh: 'with --baseline: ignore the cache',
      mutate: 'run diff micro-mutation proof against verify[]',
      'in-place': 'with --baseline or --mutate: run atomically at the canonical directory',
      cmd: 'command(s) instead of verify[]',
      verify: 'same as --cmd',
      stokes: 'trusted Stokes manifest path(s) to verify, comma-separated',
      'stokes-ancestor': 'with --commit/--range: trust Foundry-Stokes manifests unchanged from trusted ancestor (optional <ref>; default: range base or default branch)',
      commit: 'check the receipt of this commit',
      range: 'check every receipt across <base..head> (or <base...head>)',
      'attest-squash': 'with --range: emit squash-surviving Foundry-Squash-* trailers',
      'timeout-ms': 'timeout per command',
    },
  },
  doctor: {
    usage: 'doctor [--hooks] [--strict-parity] [--refs] [--unused-deps] [--sessions] [--release [--online]] [--link [--link-dir <dir>] [--dry-run]]',
    about: 'Audit 3-host hooks, cache parity, doc refs, unused deps, sessions, release readiness, or install the PATH shim (--link).',
    flags: {
      hooks: 'hook wiring and version parity',
      'strict-parity': 'with --hooks: also the installed copies',
      refs: 'references in docs',
      'unused-deps': 'declared dependencies nothing imports',
      sessions: 'commands repeated across Antigravity sessions',
      release: 'release readiness',
      online: 'with --release: also check the remote',
      link: 'install opt-in foundry PATH shim and report per-host cache sync commands',
      'link-dir': 'with --link: target bin directory for the shim (default: ~/.local/bin)',
      'dry-run': 'with --link: preview shim paths and sync commands without writing files',
    },
  },
  impact: {
    usage: 'impact <files> | impact --map [files|globs] [--limit <n>]',
    about: 'Map direct callers and related tests for the given files.',
    flags: { files: 'files, comma-separated', file: 'same as --files', map: 'blob-SHA map instead', limit: 'with --map: most files' },
  },
  run: {
    usage: 'run [--timeout-ms <ms>] [--json] -- <command>',
    about: 'Run a command and print compressed output; keeps its exit code (124 on timeout).',
    flags: {
      'timeout-ms': 'kill the command and its process tree after this long',
      json: 'one JSON line: ok, exit_code, timed_out, duration_ms, command, output',
    },
  },
  stokes: {
    usage: 'stokes <seal|verify> [flags]',
    about: 'Seal (agent-write-once) or verify physical Stokes differential contracts; stokes --help lists subcommands.',
    flags: {
      ...STOKES_HELP.seal.flags,
      ...STOKES_HELP.verify.flags,
    },
  },
  task: { usage: 'task <subcommand> [flags]', about: 'Opt-in ROADMAP.jsonl task ledger and scope orchestration; task --help lists every subcommand.', flags: {} },
  seal: {
    usage: 'seal [<globs...>] [--accept <test-file>] [--stokes [<contract>] --out <manifest>] [--verify "<cmd>"] [--base <ref>] [--timeout-ms <ms>] [--in-place] [--list] [--check] [--clear]',
    about: 'Seal control-plane files, golden-fixture globs, owner acceptance oracles, or owner-sealed Stokes contracts, or check seal integrity. Human-only except --list and --check.',
    flags: {
      globs: 'fixture or snapshot globs, comma-separated (or positional)',
      accept: 'seal an owner-authored acceptance test after verifying it fails on base_head (KF11)',
      stokes: 'seal a Stokes contract as owner-sealed (human-only; file path or flag with --contract)',
      out: 'with --stokes: output manifest path inside the repository',
      contract: 'with --stokes: inline Sigma Compact DSL or JSON contract',
      verify: 'with --accept: command(s) to prove the acceptance test fails on base_head',
      base: 'with --accept: base ref to prove against (default: active task base_head or HEAD)',
      'timeout-ms': 'with --accept: timeout per command',
      'in-place': 'with --accept: run the base_head red check atomically in place',
      list: 'list configured fixture globs, acceptance oracles, Stokes seals, and active task seal summary',
      check: 'verify sealed control-plane, acceptance-oracle, Stokes-manifest, and fixture hashes now',
      clear: 'clear configured seal state',
    },
  },
  'require-receipt': { usage: 'require-receipt [on|off]', about: 'Read or set the per-repo switch requiring receipted commits; on|off is human-only.', flags: {} },
  allow: {
    usage: 'allow <check> --why "<reason>" [--file <rel>] [--task <id>] [--once] [--permanent] | allow --list | allow --revoke <check>',
    about: 'Record, list, or revoke a guard override. Human-only except --list.',
    flags: {
      why: 'reason (required to record)',
      file: 'limit the override to one file or glob',
      task: 'limit the override to the planned_touches snapshot of this task id (KF9)',
      once: 'consumed by its first use',
      permanent: 'not tied to the active task',
      list: 'list active overrides',
      revoke: 'revoke an override',
      check: 'the check id (or positional)',
    },
  },
};

function helpRow(command, row, extra = {}) {
  return { exitCode: 0, payload: { ok: true, command, usage: `foundry ${row.usage}`, about: row.about, flags: row.flags, ...extra } };
}

function rejectUnknownFlags(flags, command, row) {
  const unknown = Object.keys(flags).filter((k) => k !== '_' && !ACCEPTED_ANYWHERE.has(k) && !Object.hasOwn(row.flags, k));
  if (!unknown.length) return;
  const known = Object.keys(row.flags).map((k) => `--${k}`).join(', ') || 'none';
  const name = command ? `foundry ${command}` : 'foundry';
  throw new UsageError(`Unknown flag ${unknown.map((k) => `--${k}`).join(', ')} for ${name}. Its flags: ${known}; ${name} --help explains them.`);
}

export const COMMAND_SCHEMAS = {
  commit: {
    message: { type: 'text', short: 'm' },
    verify: { type: 'text', join: ' && ' },
    base: { type: 'string' },
    files: { type: 'string', join: ',' },
    stokes: { type: 'string', join: ',' },
    mutate: { type: 'boolean' },
    'in-place': { type: 'boolean' },
    strict: { type: 'boolean' },
    'timeout-ms': { type: 'string' },
    'changed-behaviour': { type: 'string' },
    'no-red': { type: 'string' },
    'dry-run': { type: 'boolean' },
  },
  verify: {
    id: { type: 'string' },
    base: { type: 'string' },
    baseline: { type: 'boolean' },
    refresh: { type: 'boolean' },
    mutate: { type: 'boolean' },
    'in-place': { type: 'boolean' },
    cmd: { type: 'text', join: ' && ' },
    verify: { type: 'text', join: ' && ' },
    stokes: { type: 'string', join: ',' },
    'stokes-ancestor': { type: 'optional-string' },
    commit: { type: 'string' },
    range: { type: 'string' },
    'attest-squash': { type: 'boolean' },
    'timeout-ms': { type: 'string' },
  },
  doctor: {
    hooks: { type: 'boolean' },
    'strict-parity': { type: 'boolean' },
    refs: { type: 'boolean' },
    'unused-deps': { type: 'boolean' },
    sessions: { type: 'boolean' },
    release: { type: 'boolean' },
    online: { type: 'boolean' },
    link: { type: 'boolean' },
    'link-dir': { type: 'string' },
    'dry-run': { type: 'boolean' },
  },
  impact: {
    files: { type: 'string', join: ',' },
    file: { type: 'string', join: ',' },
    map: { type: 'boolean' },
    limit: { type: 'string' },
  },
  run: {
    'timeout-ms': { type: 'string' },
    json: { type: 'boolean' },
  },
  stokes: {
    out: { type: 'string' },
    file: { type: 'string' },
    contract: { type: 'text' },
    'no-hmac': { type: 'boolean' },
    manifest: { type: 'string', join: ',' },
    ablate: { type: 'boolean' },
    base: { type: 'string' },
    samples: { type: 'string' },
    'timeout-ms': { type: 'string' },
    'require-hmac': { type: 'boolean' },
  },
  task: {},
  seal: {
    globs: { type: 'string', join: ',' },
    accept: { type: 'string', join: ',' },
    stokes: { type: 'optional-string' },
    out: { type: 'string' },
    contract: { type: 'text' },
    verify: { type: 'text', join: ' && ' },
    base: { type: 'string' },
    'timeout-ms': { type: 'string' },
    'in-place': { type: 'boolean' },
    list: { type: 'boolean' },
    check: { type: 'boolean' },
    clear: { type: 'boolean' },
  },
  'require-receipt': {},
  allow: {
    why: { type: 'text' },
    file: { type: 'string' },
    task: { type: 'string' },
    once: { type: 'boolean' },
    permanent: { type: 'boolean' },
    list: { type: 'boolean' },
    revoke: { type: 'boolean' },
    check: { type: 'string' },
  },
};

export const TASK_SCHEMAS = {
  add: {
    title: { type: 'text' },
    touches: { type: 'string', join: ',' },
    verify: { type: 'text', join: ' && ' },
    stokes: { type: 'string', join: ',' },
    wave: { type: 'string' },
    depends: { type: 'string', join: ',' },
    priority: { type: 'string' },
    summary: { type: 'text' },
    notes: { type: 'text' },
    'no-red': { type: 'string' },
    start: { type: 'boolean' },
    id: { type: 'string' },
  },
  show: { id: { type: 'string' } },
  list: {
    status: { type: 'string' },
    wave: { type: 'string' },
    ids: { type: 'string', join: ',' },
    summary: { type: 'boolean' },
    stats: { type: 'boolean' },
    limit: { type: 'string' },
    compact: { type: 'boolean' },
  },
  search: {
    query: { type: 'text' },
    file: { type: 'string' },
    status: { type: 'string' },
    limit: { type: 'string' },
    compact: { type: 'boolean' },
  },
  pick: {
    wave: { type: 'string' },
    limit: { type: 'string' },
  },
  'pick-batch': {
    wave: { type: 'string' },
    max: { type: 'string' },
    shared: { type: 'string', join: ',' },
    skip: { type: 'string', join: ',' },
    worktree: { type: 'boolean' },
    'worktree-dir': { type: 'string' },
    ids: { type: 'string', join: ',' },
  },
  start: { id: { type: 'string' } },
  widen: {
    add: { type: 'string', join: ',', multiPositional: true },
    stokes: { type: 'string', join: ',' },
    why: { type: 'text' },
    id: { type: 'string' },
  },
  checkpoint: {
    commit: { type: 'string' },
    id: { type: 'string' },
  },
  close: {
    id: { type: 'string' },
    'timeout-ms': { type: 'string' },
    mutate: { type: 'boolean' },
    stokes: { type: 'string', join: ',' },
    'in-place': { type: 'boolean' },
    commit: { type: 'optional-string' },
    notes: { type: 'text' },
    'changed-behaviour': { type: 'string' },
    'no-red': { type: 'string' },
    'no-run': { type: 'boolean' },
  },
  status: { id: { type: 'string' } },
  'update-status': {
    id: { type: 'string' },
    status: { type: 'string' },
  },
  correct: {
    id: { type: 'string' },
    title: { type: 'text' },
    touches: { type: 'string', join: ',' },
    verify: { type: 'text', join: ' && ' },
    stokes: { type: 'string', join: ',' },
    wave: { type: 'string' },
    priority: { type: 'string' },
    summary: { type: 'text' },
    depends: { type: 'string', join: ',' },
    'no-red': { type: 'string' },
  },
  annotate: {
    id: { type: 'string' },
    notes: { type: 'text' },
    note: { type: 'text' },
  },
  'update-deps': {
    id: { type: 'string' },
    depends: { type: 'string', join: ',' },
  },
  archive: { ids: { type: 'string', join: ',' } },
  check: {},
};

export function getCommandSchema(cmd, sub = null) {
  if (cmd === 'task') {
    const canonical = sub ? (TASK_ALIASES[sub] ?? sub) : null;
    return canonical && Object.hasOwn(TASK_SCHEMAS, canonical) ? TASK_SCHEMAS[canonical] : {};
  }
  return cmd && Object.hasOwn(COMMAND_SCHEMAS, cmd) ? COMMAND_SCHEMAS[cmd] : {};
}

const SPEC_PRIORITY = { boolean: 1, 'optional-string': 2, string: 3, text: 4 };
const FALLBACK_FLAG_SPECS = (() => {
  const merged = {};
  const addAll = (schema) => {
    for (const [k, spec] of Object.entries(schema)) {
      const prev = merged[k];
      if (!prev || (SPEC_PRIORITY[spec.type] || 0) > (SPEC_PRIORITY[prev.type] || 0)) {
        merged[k] = { ...prev, ...spec };
      } else {
        if (spec.join && !prev.join) prev.join = spec.join;
        if (spec.multiPositional && !prev.multiPositional) prev.multiPositional = true;
      }
    }
  };
  addAll(GLOBAL_FLAG_SCHEMA);
  for (const s of Object.values(COMMAND_SCHEMAS)) addAll(s);
  for (const s of Object.values(TASK_SCHEMAS)) addAll(s);
  return merged;
})();

const ALL_FLAG_NAMES = new Set(Object.keys(FALLBACK_FLAG_SPECS));
const isHelpToken = (arg) => arg === '--help' || arg === '-h' || arg === '--h';
function isFlagName(token) {
  if (!token || !token.startsWith('--')) return false;
  const name = token.slice(2).split('=')[0];
  return name !== 'help' && name !== 'h' && ALL_FLAG_NAMES.has(name);
}

// Resolve command (and task subcommand) before parsing flags so per-command schemas govern
// ambiguous flags like `--summary` (boolean on `task list`, text on `task add`) and `--check`
// (boolean on `seal`, string on `allow`).
function resolveCommandPath(argv) {
  let cmd = null;
  let sub = null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') break;
    if (arg === '-h') continue;
    if (arg === '-m') {
      const next = argv[i + 1];
      if (next !== undefined && next !== '--' && !isHelpToken(next)) i++;
      continue;
    }
    if (arg.startsWith('-m=')) continue;
    if (arg.startsWith('--')) {
      if (arg.includes('=')) continue;
      const key = arg.slice(2);
      const spec = GLOBAL_FLAG_SCHEMA[key] ?? FALLBACK_FLAG_SPECS[key];
      if (spec && spec.type !== 'boolean') {
        const next = argv[i + 1];
        if (next !== undefined && next !== '--' && !isHelpToken(next) && !/^--?[A-Za-z]/.test(next) && !next.startsWith('--')) i++;
      }
      continue;
    }
    if (/^-[A-Za-z]/.test(arg)) continue;
    if (!cmd) {
      cmd = arg;
      if (cmd !== 'task' && cmd !== 'stokes') break;
    } else if (!sub) {
      sub = arg;
      break;
    }
  }
  return { cmd, sub };
}

export function parseCliArgs(argv) {
  const { cmd, sub } = resolveCommandPath(argv);
  const cmdSchema = getCommandSchema(cmd, sub);
  const specFor = (key) =>
    (Object.hasOwn(cmdSchema, key) ? cmdSchema[key] : null) ??
    (Object.hasOwn(GLOBAL_FLAG_SCHEMA, key) ? GLOBAL_FLAG_SCHEMA[key] : null) ??
    FALLBACK_FLAG_SPECS[key] ??
    null;

  const flags = { _: [] };
  const set = (key, value, spec) => {
    if (flags[key] === true && spec?.type !== 'boolean' && spec?.type !== 'optional-string') {
      throw new UsageError(`Flag --${key} requires a value.`);
    }
    const join = spec?.join;
    flags[key] = join && typeof flags[key] === 'string' && typeof value === 'string' ? `${flags[key]}${join}${value}` : value;
  };
  const takeMorePaths = (key, spec, i) => {
    while (spec?.multiPositional && argv[i + 1] !== undefined && !argv[i + 1].startsWith('-')) {
      set(key, argv[++i], spec);
    }
    return i;
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') {
      flags._.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq !== -1) {
        const key = arg.slice(2, eq);
        const val = arg.slice(eq + 1);
        const spec = specFor(key);
        if (spec?.type === 'boolean') {
          if (val === 'true' || val === '1') flags[key] = true;
          else if (val === 'false' || val === '0') flags[key] = false;
          else throw new UsageError(`Flag --${key} does not take value ${JSON.stringify(val)}.`);
        } else {
          set(key, val, spec);
          i = takeMorePaths(key, spec, i);
        }
        continue;
      }
      const key = arg.slice(2);
      const spec = specFor(key);
      const next = argv[i + 1];
      if (spec?.type === 'boolean') {
        flags[key] = true;
      } else if (spec?.type === 'text') {
        if (next !== undefined && next !== '--' && (!next.startsWith('--') || !isFlagName(next))) {
          set(key, argv[++i], spec);
          i = takeMorePaths(key, spec, i);
        } else {
          flags[key] = true;
        }
      } else if (spec?.type === 'optional-string') {
        if (next !== undefined && next !== '--' && !isHelpToken(next) && (!next.startsWith('--') || !isFlagName(next))) {
          set(key, argv[++i], spec);
          i = takeMorePaths(key, spec, i);
        } else {
          flags[key] = true;
        }
      } else if (next !== undefined && next !== '--' && !isHelpToken(next) && !next.startsWith('--')) {
        set(key, argv[++i], spec);
        i = takeMorePaths(key, spec, i);
      } else {
        flags[key] = true;
      }
      continue;
    }
    if (arg === '-h') {
      flags.help = true;
      continue;
    }
    if (arg === '-m') {
      const next = argv[i + 1];
      const spec = specFor('message');
      if (next !== undefined && next !== '--' && !isHelpToken(next) && (!next.startsWith('--') || !isFlagName(next))) {
        set('message', argv[++i], spec);
      } else {
        flags.message = true;
      }
      continue;
    }
    if (arg.startsWith('-m=')) {
      set('message', arg.slice(3), specFor('message'));
      continue;
    }
    if (/^-[A-Za-z]/.test(arg)) {
      throw new UsageError(`Unknown flag ${arg.split('=')[0]}. Use --help to list valid flags.`);
    }
    flags._.push(arg);
  }

  if (flags.input === true || flags.payload === true) {
    throw new UsageError('Flag --input requires a JSON payload.');
  }
  const rawJson = flags.input ?? flags.payload;
  if (typeof rawJson === 'string') {
    let parsed;
    try {
      parsed = JSON.parse(rawJson);
    } catch (err) {
      throw new UsageError(`--input is not valid JSON: ${err.message}`);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new UsageError('--input must be a JSON object.');
    }
    flags.payload = parsed;
  }
  return flags;
}

class UsageError extends Error {
  constructor(message) {
    super(message);
    this.code = 'USAGE_ERROR';
  }
}

function requireNonEmptyStringFlag(flags, key, label, hint = `<${key}>`) {
  if (flags[key] !== undefined && (typeof flags[key] !== 'string' || !flags[key].trim())) {
    throw new UsageError(`${label} --${key} requires a value: --${key} ${hint}`);
  }
}

function requireStringFlag(flags, key, label, hint = `<${key}>`) {
  if (flags[key] !== undefined && typeof flags[key] !== 'string') {
    throw new UsageError(`${label} --${key} requires a value: --${key} ${hint}`);
  }
}

function rejectExtraPositionals(args, label, max = 0) {
  if (args.length > max) {
    throw new UsageError(`Unexpected positional argument${args.length - max > 1 ? 's' : ''} for ${label}: ${args.slice(max).join(' ')}`);
  }
}

const VALID_TASK_PRIORITIES = new Set(['critical', 'high', 'medium', 'low']);

function validateTaskInvocation(canonicalSub, flags, taskArgs) {
  requireNonEmptyStringFlag(flags, 'id', `foundry task ${canonicalSub}`, '<id>');
  const hasExplicitId = flags.id !== undefined || flags.payload?.id !== undefined;
  const zeroPositionalSubs = new Set(['list', 'pick', 'pick-batch', 'archive', 'check', 'add']);
  const oneIdPositionalSubs = new Set(['show', 'start', 'status', 'widen', 'checkpoint', 'close', 'correct', 'annotate', 'update-deps']);
  if (zeroPositionalSubs.has(canonicalSub)) {
    rejectExtraPositionals(taskArgs, `foundry task ${canonicalSub}`, 0);
  } else if (oneIdPositionalSubs.has(canonicalSub)) {
    if (hasExplicitId && taskArgs.length > 0) {
      throw new UsageError(`Cannot pass both --id and a positional id to foundry task ${canonicalSub}.`);
    }
    rejectExtraPositionals(taskArgs, `foundry task ${canonicalSub}`, 1);
  } else if (canonicalSub === 'search') {
    if (flags.query !== undefined && taskArgs.length > 0) {
      throw new UsageError('Cannot pass both --query and a positional query to foundry task search.');
    }
    rejectExtraPositionals(taskArgs, 'foundry task search', 1);
  } else if (canonicalSub === 'update-status') {
    const hasExplicitStatus = flags.status !== undefined || flags.payload?.status !== undefined;
    const maxPos = (hasExplicitId ? 0 : 1) + (hasExplicitStatus ? 0 : 1);
    rejectExtraPositionals(taskArgs, 'foundry task update-status', maxPos);
  }

  if (canonicalSub === 'add') {
    requireNonEmptyStringFlag(flags, 'title', 'foundry task add', '"<title>"');
    requireNonEmptyStringFlag(flags, 'touches', 'foundry task add', '<a,b>');
    requireNonEmptyStringFlag(flags, 'verify', 'foundry task add', '"<cmd>"');
    requireNonEmptyStringFlag(flags, 'stokes', 'foundry task add', '<path>[,<path>]');
    requireStringFlag(flags, 'depends', 'foundry task add', '<id1,id2>');
    if (flags.priority !== undefined && (typeof flags.priority !== 'string' || !VALID_TASK_PRIORITIES.has(flags.priority.trim()))) {
      throw new UsageError('foundry task add --priority must be critical|high|medium|low.');
    }
  } else if (canonicalSub === 'list') {
    requireNonEmptyStringFlag(flags, 'status', 'foundry task list', '<s1,s2>');
    requireNonEmptyStringFlag(flags, 'ids', 'foundry task list', '<id1,id2>');
  } else if (canonicalSub === 'search') {
    requireNonEmptyStringFlag(flags, 'query', 'foundry task search', '"<query>"');
    requireNonEmptyStringFlag(flags, 'file', 'foundry task search', '<path>');
    requireNonEmptyStringFlag(flags, 'status', 'foundry task search', '<s1,s2>');
  } else if (canonicalSub === 'pick-batch') {
    requireNonEmptyStringFlag(flags, 'shared', 'foundry task pick-batch', '<a,b>');
    requireNonEmptyStringFlag(flags, 'skip', 'foundry task pick-batch', '<id1,id2>');
    requireNonEmptyStringFlag(flags, 'worktree-dir', 'foundry task pick-batch', '<dir>');
    requireNonEmptyStringFlag(flags, 'ids', 'foundry task pick-batch', '<id1,id2>');
    if (flags['worktree-dir'] !== undefined && !flags.worktree) {
      throw new UsageError('foundry task pick-batch --worktree-dir requires --worktree.');
    }
  } else if (canonicalSub === 'widen') {
    requireNonEmptyStringFlag(flags, 'add', 'foundry task widen', '<a,b>');
    requireNonEmptyStringFlag(flags, 'stokes', 'foundry task widen', '<path>[,<path>]');
    requireNonEmptyStringFlag(flags, 'why', 'foundry task widen', '"<reason>"');
  } else if (canonicalSub === 'checkpoint') {
    requireNonEmptyStringFlag(flags, 'commit', 'foundry task checkpoint', '"<msg>"');
  } else if (canonicalSub === 'close') {
    requireNonEmptyStringFlag(flags, 'stokes', 'foundry task close', '<path>[,<path>]');
    requireNonEmptyStringFlag(flags, 'notes', 'foundry task close', '"<note>"');
  } else if (canonicalSub === 'update-status') {
    requireNonEmptyStringFlag(flags, 'status', 'foundry task update-status', '<status>');
  } else if (canonicalSub === 'correct') {
    requireNonEmptyStringFlag(flags, 'title', 'foundry task correct', '"<title>"');
    requireStringFlag(flags, 'touches', 'foundry task correct', '<a,b>');
    requireStringFlag(flags, 'verify', 'foundry task correct', '"<cmd>"');
    requireStringFlag(flags, 'stokes', 'foundry task correct', '<path>[,<path>]');
    requireNonEmptyStringFlag(flags, 'summary', 'foundry task correct', '"<summary>"');
    if (flags.priority !== undefined && (typeof flags.priority !== 'string' || !VALID_TASK_PRIORITIES.has(flags.priority.trim()))) {
      throw new UsageError('foundry task correct --priority must be critical|high|medium|low.');
    }
  } else if (canonicalSub === 'update-deps') {
    requireStringFlag(flags, 'depends', 'foundry task update-deps', '<id1,id2>');
  } else if (canonicalSub === 'archive') {
    requireNonEmptyStringFlag(flags, 'ids', 'foundry task archive', '<id1,id2>');
  }
}

function normalizeOverrideFile(rawFile, root, effectiveCwd) {
  if (typeof rawFile !== 'string' || !rawFile.trim()) return null;
  const trimmed = rawFile.trim();
  if (/[*?[\]{}]/.test(trimmed)) return trimmed.replace(/\\/g, '/').replace(/^\.\//, '');
  const ledgerRoot = resolveLedgerRoot(root);
  const abs = isAbsolute(trimmed)
    ? resolve(trimmed)
    : existsSync(resolve(effectiveCwd, trimmed))
      ? resolve(effectiveCwd, trimmed)
      : existsSync(resolve(root, trimmed))
        ? resolve(root, trimmed)
        : existsSync(resolve(ledgerRoot, trimmed))
          ? resolve(ledgerRoot, trimmed)
          : resolve(effectiveCwd, trimmed);
  for (const base of [resolve(root), resolve(ledgerRoot)]) {
    if (parse(abs).root.toLowerCase() !== parse(base).root.toLowerCase()) continue;
    const rel = relative(base, abs).replace(/\\/g, '/');
    if (rel && rel !== '.' && rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel)) {
      return rel;
    }
  }
  return trimmed.replace(/\\/g, '/').replace(/^\.\//, '');
}

export function executeCli(argv, defaultCwd = process.cwd(), options = {}) {
  const flags = parseCliArgs(argv);
  const [cmd, ...rest] = flags._;
  const format = resolveOutputFormat({
    flags,
    stdoutIsTTY: Boolean(options.stdoutIsTTY),
    env: options.env ?? process.env,
  });
  const hbOpts = resolveHeartbeatOptions({
    env: options.env ?? process.env,
    enabled: Boolean(options.progress),
  });

  if (!cmd || cmd === 'help') {
    rejectUnknownFlags(flags, cmd ?? '', { flags: GLOBAL_FLAGS });
    if (flags.cwd !== undefined && (typeof flags.cwd !== 'string' || !flags.cwd.trim())) {
      throw new UsageError('Flag --cwd requires a directory path.');
    }
    if (flags.repo !== undefined && (typeof flags.repo !== 'string' || !flags.repo.trim())) {
      throw new UsageError('Flag --repo requires a directory path.');
    }
    if (cmd === 'help' && rest.length > 0) {
      const target = rest[0];
      if (target === 'task') {
        rejectExtraPositionals(rest, 'foundry help task', 2);
        const helpSub = rest[1];
        if (!helpSub) {
          const subcommands = Object.fromEntries(Object.entries(TASK_HELP).map(([name, row]) => [name, row.usage]));
          return { ...helpRow('task', COMMAND_HELP.task, { subcommands, aliases: TASK_ALIASES, more: 'foundry task <subcommand> --help lists its flags' }), format };
        }
        const canonical = TASK_ALIASES[helpSub] ?? helpSub;
        const row = TASK_HELP[canonical];
        if (!row) throw new UsageError(`Unknown task subcommand '${helpSub}'. Use ${TASK_SUBCOMMANDS}; task <subcommand> --help lists its flags.`);
        return { ...helpRow(`task ${helpSub}`, row, TASK_ALIASES[helpSub] ? { alias_of: TASK_ALIASES[helpSub] } : {}), format };
      }
      if (target === 'stokes') {
        rejectExtraPositionals(rest, 'foundry help stokes', 2);
        const helpSub = rest[1];
        if (!helpSub) {
          const subcommands = Object.fromEntries(Object.entries(STOKES_HELP).map(([name, row]) => [name, row.usage]));
          return { ...helpRow('stokes', COMMAND_HELP.stokes, { subcommands, more: 'foundry stokes <subcommand> --help lists its flags' }), format };
        }
        const row = STOKES_HELP[helpSub];
        if (!row) throw new UsageError(`Unknown stokes subcommand '${helpSub}'. Use ${STOKES_SUBCOMMANDS}; stokes <subcommand> --help lists its flags.`);
        return { ...helpRow(`stokes ${helpSub}`, row), format };
      }
      rejectExtraPositionals(rest, `foundry help ${target}`, 1);
      if (!Object.hasOwn(COMMAND_HELP, target)) {
        throw new UsageError(`Unknown command '${target}'. Expected ${Object.keys(COMMAND_HELP).join('|')}.`);
      }
      return { ...helpRow(target, COMMAND_HELP[target]), format };
    }
    let pkgVersion = '2.0.0';
    try {
      pkgVersion = JSON.parse(readFileSync(join(FOUNDRY_ROOT, 'plugin.json'), 'utf8'))?.version || pkgVersion;
    } catch {
      /* fallback */
    }
    return {
      exitCode: 0,
      format,
      payload: {
        ok: true,
        name: 'foundry',
        version: pkgVersion,
        commands: Object.keys(COMMAND_HELP),
        help: Object.fromEntries(Object.entries(COMMAND_HELP).map(([name, row]) => [name, { ...row, usage: `foundry ${row.usage}` }])),
        global_flags: GLOBAL_FLAGS,
      },
    };
  }

  // A --help taken as the value of a text flag (--notes --help) is that value, not a help request.
  const wantsHelp = flags.help === true || flags.h === true;
  const sub = cmd === 'task' || cmd === 'stokes' ? rest[0] : undefined;
  const taskRow = cmd === 'task' && sub ? TASK_HELP[TASK_ALIASES[sub] ?? sub] : undefined;
  const stokesRow = cmd === 'stokes' && sub ? STOKES_HELP[sub] : undefined;
  if (cmd === 'task') {
    if (!sub) {
      rejectUnknownFlags(flags, 'task', { flags: {} });
      if (wantsHelp) {
        const subcommands = Object.fromEntries(Object.entries(TASK_HELP).map(([name, row]) => [name, row.usage]));
        return { ...helpRow('task', COMMAND_HELP.task, { subcommands, aliases: TASK_ALIASES, more: 'foundry task <subcommand> --help lists its flags' }), format };
      }
      throw new UsageError(`foundry task requires a subcommand: ${TASK_SUBCOMMANDS}; task --help lists their usage.`);
    }
    if (!taskRow) throw new UsageError(`Unknown task subcommand '${sub}'. Use ${TASK_SUBCOMMANDS}; task <subcommand> --help lists its flags.`);
    rejectUnknownFlags(flags, `task ${sub}`, taskRow);
    if (wantsHelp) {
      return { ...helpRow(`task ${sub}`, taskRow, TASK_ALIASES[sub] ? { alias_of: TASK_ALIASES[sub] } : {}), format };
    }
  } else if (cmd === 'stokes') {
    if (!sub) {
      rejectUnknownFlags(flags, 'stokes', { flags: {} });
      if (wantsHelp) {
        const subcommands = Object.fromEntries(Object.entries(STOKES_HELP).map(([name, row]) => [name, row.usage]));
        return { ...helpRow('stokes', COMMAND_HELP.stokes, { subcommands, more: 'foundry stokes <subcommand> --help lists its flags' }), format };
      }
      throw new UsageError(`foundry stokes requires a subcommand: ${STOKES_SUBCOMMANDS}; stokes --help lists their usage.`);
    }
    if (!stokesRow) throw new UsageError(`Unknown stokes subcommand '${sub}'. Use ${STOKES_SUBCOMMANDS}; stokes <subcommand> --help lists its flags.`);
    rejectUnknownFlags(flags, `stokes ${sub}`, stokesRow);
    if (wantsHelp) {
      return { ...helpRow(`stokes ${sub}`, stokesRow), format };
    }
  } else if (COMMAND_HELP[cmd]) {
    rejectUnknownFlags(flags, cmd, COMMAND_HELP[cmd]);
    if (wantsHelp && !(cmd === 'run' && rest.length)) return { ...helpRow(cmd, COMMAND_HELP[cmd]), format };
  } else {
    rejectUnknownFlags(flags, '', { flags: GLOBAL_FLAGS });
    throw new UsageError(`Unknown command '${cmd}'. Expected ${Object.keys(COMMAND_HELP).join('|')}.`);
  }

  if (flags.cwd !== undefined && (typeof flags.cwd !== 'string' || !flags.cwd.trim())) {
    throw new UsageError('Flag --cwd requires a directory path.');
  }
  if (flags.repo !== undefined && (typeof flags.repo !== 'string' || !flags.repo.trim())) {
    throw new UsageError('Flag --repo requires a directory path.');
  }
  const effectiveCwd = flags.cwd ? resolve(defaultCwd, String(flags.cwd)) : resolve(defaultCwd);
  const root = flags.repo
    ? resolve(defaultCwd, String(flags.repo))
    : resolveProjectRoot({ cwd: effectiveCwd }, 'claude');

  if (cmd === 'task') {
    const canonicalSub = TASK_ALIASES[sub] ?? sub;
    const taskArgs = rest.slice(1);
    validateTaskInvocation(canonicalSub, flags, taskArgs);
    const taskFlags = { ...flags, _: taskArgs, _env: options.env ?? process.env };
    const isClose = canonicalSub === 'close';
    const closeTarget = isClose ? (flags.id ?? rest[1] ?? openTask(root)?.id ?? '') : '';
    const hb = isClose
      ? startProgressHeartbeat(`task close${closeTarget ? ` ${closeTarget}` : ''}`, { ...hbOpts, useWorker: true })
      : null;
    const started = Date.now();
    let payload;
    try {
      payload = runTaskCommand(sub, taskFlags, root);
      if (hb) hb.done(payload?.ok === false ? (payload.code || 'failed') : 'ok');
    } catch (err) {
      if (hb) hb.done(err?.code || 'error');
      throw err;
    } finally {
      if (hb) hb.stop();
    }
    // A factual meter on the answer only: the receipt and its Foundry-Proof hash never carry it.
    if (isClose && payload && typeof payload === 'object') payload.duration_ms = Date.now() - started;
    return { exitCode: payload.ok === false ? 1 : 0, payload, format, meta: { cmd, sub: canonicalSub } };
  }

  if (cmd === 'commit') {
    if (flags.message === true || (typeof flags.message === 'string' && !flags.message.trim())) {
      throw new UsageError('foundry commit -m/--message requires a commit message: -m "<msg>"');
    }
    rejectExtraPositionals(rest, 'foundry commit', typeof flags.message === 'string' ? 0 : 1);
    if (roadmapHasCorruptLines(root)) {
      return {
        exitCode: 1,
        format,
        payload: {
          ok: false,
          code: 'CORRUPT_ROADMAP_LEDGER',
          error: 'Blocked foundry commit: ROADMAP.jsonl contains unparseable JSON lines that could hide an open task.',
          fix: 'Run foundry task check to locate the corrupt line in ROADMAP.jsonl and ask the owner to repair it before committing.',
        },
      };
    }
    const active = openTask(root);
    if (active) {
      return {
        exitCode: 1,
        format,
        payload: {
          ok: false,
          code: 'TASK_OPEN_USE_CLOSE',
          id: active.id,
          error: `Task ${active.id} is open in ROADMAP.jsonl; use foundry task close --commit instead of foundry commit so task scope and ledger state stay intact.`,
          fix: `Run foundry task close ${active.id} --commit "<msg>" (or foundry task checkpoint --commit "<msg>" for an unverified mid-task commit).`,
        },
      };
    }
    if (flags.verify !== undefined && (typeof flags.verify !== 'string' || !flags.verify.trim())) {
      throw new UsageError('foundry commit --verify requires a command: --verify "<cmd>"');
    }
    if (flags.files !== undefined && (typeof flags.files !== 'string' || !flags.files.trim())) {
      throw new UsageError('foundry commit --files requires one or more paths or globs: --files <a,b>');
    }
    if (flags.base !== undefined && (typeof flags.base !== 'string' || !flags.base.trim())) {
      throw new UsageError('foundry commit --base requires a commit ref: --base <ref>');
    }
    if (flags['no-red'] !== undefined && (flags['no-red'] === true || !String(flags['no-red']).trim())) {
      throw new UsageError('foundry commit --no-red requires a reason: --no-red "<why>"');
    }
    if (flags['changed-behaviour'] !== undefined && (flags['changed-behaviour'] === true || !String(flags['changed-behaviour']).trim())) {
      throw new UsageError('foundry commit --changed-behaviour requires a reason: --changed-behaviour "<why>"');
    }
    if (flags.stokes !== undefined && (typeof flags.stokes !== 'string' || !flags.stokes.trim())) {
      throw new UsageError('foundry commit --stokes requires manifest path(s): --stokes <path>[,<path>]');
    }
    const hb = startProgressHeartbeat(flags['dry-run'] ? 'commit --dry-run' : 'commit', { ...hbOpts, useWorker: true });
    const started = Date.now();
    let payload;
    try {
      payload = runAdhocCommit(root, {
        message: typeof flags.message === 'string' ? flags.message : (rest[0] ?? ''),
        verify: typeof flags.verify === 'string' ? flags.verify : null,
        base: typeof flags.base === 'string' && flags.base.trim() ? flags.base.trim() : 'HEAD',
        files: typeof flags.files === 'string' ? flags.files : null,
        stokes: typeof flags.stokes === 'string' ? flags.stokes : null,
        mutate: Boolean(flags.mutate),
        inPlace: Boolean(flags['in-place']),
        strict: Boolean(flags.strict),
        timeoutMs: resolveVerifyTimeoutMs(flags['timeout-ms']),
        changedBehaviour: typeof flags['changed-behaviour'] === 'string' ? flags['changed-behaviour'].trim() : '',
        noRed: typeof flags['no-red'] === 'string' ? flags['no-red'].trim() : null,
        dryRun: Boolean(flags['dry-run']),
        env: options.env ?? process.env,
      });
      hb.done(payload?.ok ? 'ok' : (payload?.code || 'failed'));
    } catch (err) {
      hb.done(err?.code || 'error');
      throw err;
    } finally {
      hb.stop();
    }
    payload.duration_ms = Date.now() - started;
    return { exitCode: payload.ok ? 0 : 1, payload, format, meta: { cmd } };
  }

  if (cmd === 'allow') {
    requireNonEmptyStringFlag(flags, 'file', 'foundry allow', '<rel>');
    requireNonEmptyStringFlag(flags, 'check', 'foundry allow', '<check>');
    if (flags.why !== undefined) requireNonEmptyStringFlag(flags, 'why', 'foundry allow', '"<reason>"');
    if (flags.list) {
      if (
        flags.revoke ||
        flags.why !== undefined ||
        flags.file !== undefined ||
        flags.task !== undefined ||
        flags.once ||
        flags.permanent ||
        flags.check !== undefined ||
        rest.length > 0
      ) {
        throw new UsageError('Cannot combine foundry allow --list with mutation flags or positional arguments.');
      }
      return {
        exitCode: 0,
        format,
        meta: { cmd },
        payload: { ok: true, overrides: readOverrides(root) },
      };
    }
    rejectExtraPositionals(rest, 'foundry allow', flags.check !== undefined ? 0 : 1);
    const check = flags.check ?? rest[0];
    if (flags.revoke) {
      if (flags.task !== undefined || flags.once || flags.permanent) {
        throw new UsageError('Cannot combine foundry allow --revoke with --task, --once, or --permanent.');
      }
      if (!check) {
        throw new UsageError('foundry allow --revoke requires <check> [--file <rel>] [--why "<reason>"]');
      }
      const revoked = revokeOverride({
        check,
        repo: root,
        file: normalizeOverrideFile(flags.file, root, effectiveCwd),
        why: typeof flags.why === 'string' ? flags.why : null,
      });
      return { exitCode: 0, format, meta: { cmd }, payload: { ok: true, ...revoked } };
    }
    if (!check) {
      throw new UsageError('foundry allow requires <check> --why "<reason>" [--file <rel>] [--task <id>] [--once] [--permanent] (or --list | --revoke)');
    }
    if (!flags.why || typeof flags.why !== 'string' || !flags.why.trim()) {
      throw new UsageError('foundry allow requires --why "<reason>"');
    }
    if (flags.task !== undefined && (flags.task === true || !String(flags.task).trim())) {
      throw new UsageError('foundry allow --task requires a task id: --task <id>');
    }
    if (flags.task && flags.permanent) {
      throw new UsageError('foundry allow cannot combine --task with --permanent');
    }
    let taskId = null;
    let scopeFiles = null;
    if (typeof flags.task === 'string' && flags.task.trim()) {
      const targetId = flags.task.trim();
      const entry = readEntries(resolveLedgerRoot(root)).find((e) => String(e.id) === targetId);
      if (!entry) throw codedError('ENTRY_NOT_FOUND', `Entry ${targetId} not found in ROADMAP.jsonl`, { id: targetId });
      scopeFiles = (entry.planned_touches ?? entry.scope ?? [])
        .map((p) => String(p || '').trim().replace(/\\/g, '/').replace(/^\.\//, ''))
        .filter(Boolean);
      if (!scopeFiles.length) {
        throw new UsageError(`Task ${targetId} has empty planned_touches; cannot create a task-scoped override`);
      }
      taskId = targetId;
    } else {
      const active = openTask(root);
      taskId = flags.permanent ? null : (active?.id ?? null);
    }
    const override = recordOverride({
      check,
      why: flags.why,
      repo: root,
      file: normalizeOverrideFile(flags.file, root, effectiveCwd),
      taskId,
      scopeFiles,
      once: Boolean(flags.once),
      permanent: Boolean(flags.permanent),
    });
    return { exitCode: 0, format, meta: { cmd }, payload: { ok: true, override } };
  }

  if (cmd === 'require-receipt') {
    rejectExtraPositionals(rest, 'foundry require-receipt', 1);
    const want = String(rest[0] ?? '').toLowerCase();
    if (want && want !== 'on' && want !== 'off') throw new UsageError('foundry require-receipt [on|off]');
    return { exitCode: 0, format, meta: { cmd }, payload: { ok: true, required: want ? setReceiptRequired(root, want === 'on') : receiptRequired(root) } };
  }

  if (cmd === 'seal') {
    requireNonEmptyStringFlag(flags, 'globs', 'foundry seal', '<a,b>');
    requireNonEmptyStringFlag(flags, 'out', 'foundry seal', '<manifest-path>');
    requireNonEmptyStringFlag(flags, 'contract', 'foundry seal', '"<dsl>"');
    requireNonEmptyStringFlag(flags, 'verify', 'foundry seal', '"<cmd>"');
    requireNonEmptyStringFlag(flags, 'base', 'foundry seal', '<ref>');
    if (flags['timeout-ms'] !== undefined) resolveVerifyTimeoutMs(flags['timeout-ms']);
    const modeCount = [flags.list, flags.check, flags.clear, flags.stokes !== undefined, flags.accept !== undefined].filter(Boolean).length;
    if (modeCount > 1) {
      throw new UsageError('foundry seal accepts at most one of --list, --check, --clear, --stokes, or --accept.');
    }
    if (flags.list || flags.check || flags.clear) {
      if (
        flags.globs !== undefined ||
        rest.length > 0 ||
        flags.out !== undefined ||
        flags.contract !== undefined ||
        flags.verify !== undefined ||
        flags.base !== undefined ||
        flags['timeout-ms'] !== undefined ||
        flags['in-place']
      ) {
        throw new UsageError('foundry seal --list/--check/--clear cannot be combined with seal write flags or positional globs.');
      }
    }
    if (flags.out !== undefined && flags.stokes === undefined) {
      throw new UsageError('foundry seal --out requires --stokes.');
    }
    if (flags.contract !== undefined && flags.stokes === undefined) {
      throw new UsageError('foundry seal --contract requires --stokes.');
    }
    if ((flags.verify !== undefined || flags.base !== undefined || flags['timeout-ms'] !== undefined || flags['in-place']) && flags.accept === undefined) {
      throw new UsageError('foundry seal --verify/--base/--timeout-ms/--in-place require --accept.');
    }
    if (flags.list) {
      return { exitCode: 0, format, meta: { cmd }, payload: listRepoSeal(root) };
    }
    if (flags.check) {
      const active = openTask(root);
      const res = verifyRepoSeal(root, { taskId: active?.id ?? null, consumeOverrides: false, directCheck: true });
      return { exitCode: res.ok ? 0 : 1, format, meta: { cmd }, payload: res };
    }
    if (flags.clear) {
      return { exitCode: 0, format, meta: { cmd }, payload: configureRepoSeal(root, { clear: true }) };
    }
    if (flags.stokes !== undefined) {
      rejectExtraPositionals(
        rest,
        'foundry seal --stokes',
        typeof flags.stokes === 'string' || flags.contract !== undefined ? 0 : 1
      );
      if (flags.accept !== undefined || flags.clear) {
        throw new UsageError('Cannot combine foundry seal --stokes with --accept or --clear.');
      }
      const active = openTask(root);
      const inlineContract =
        typeof flags.contract === 'string' && flags.contract.trim()
          ? flags.contract
          : flags.payload?.contract ?? flags.payload?.sigma ?? null;
      const rawIn =
        typeof flags.stokes === 'string' && flags.stokes.trim()
          ? flags.stokes.trim()
          : rest[0]
            ? String(rest[0]).trim()
            : null;
      if (inlineContract === null && !rawIn) {
        throw new UsageError('foundry seal --stokes requires <contract-file>, --contract "<dsl>", or --input <json> (with --out <manifest>).');
      }
      let outPath = typeof flags.out === 'string' && flags.out.trim() ? flags.out.trim() : null;
      if (!outPath && rawIn) {
        const absCandidate = isAbsolute(rawIn) ? resolve(rawIn) : resolve(effectiveCwd, rawIn);
        const absIn = existsSync(absCandidate) ? absCandidate : resolve(root, rawIn);
        if (existsSync(absIn)) {
          try {
            const parsed = JSON.parse(readFileSync(absIn, 'utf8'));
            if (parsed && typeof parsed === 'object' && parsed.schema === SIGMA_SEAL_SCHEMA) {
              outPath = normalizeOverrideFile(rawIn, root, effectiveCwd) || rawIn;
            }
          } catch {
            /* not a sealed JSON manifest; require explicit --out */
          }
        }
      }
      if (!outPath) {
        throw new UsageError('foundry seal --stokes requires --out <manifest-path> inside the repository.');
      }
      const normalizedOut = normalizeOverrideFile(outPath, root, effectiveCwd) || outPath;
      const normalizedIn =
        inlineContract === null && rawIn
          ? existsSync(resolve(effectiveCwd, rawIn))
            ? resolve(effectiveCwd, rawIn)
            : rawIn
          : null;
      const sealed = configureStokesSeal(root, {
        contract: inlineContract,
        inputFile: normalizedIn,
        out: normalizedOut,
        provenance: 'owner-sealed',
        taskId: active?.id ?? null,
        env: options.env ?? process.env,
        useHmac: true,
      });
      return { exitCode: 0, format, meta: { cmd, sub: 'stokes' }, payload: sealed };
    }
    if (flags.accept !== undefined) {
      rejectExtraPositionals(rest, 'foundry seal --accept', 0);
      if (flags.accept === true || !String(flags.accept).trim()) {
        throw new UsageError('foundry seal --accept requires <test-file>: --accept <path>');
      }
      const acceptFiles = String(flags.accept)
        .split(',')
        .map((f) => normalizeOverrideFile(f, root, effectiveCwd))
        .filter(Boolean);
      if (!acceptFiles.length) {
        throw new UsageError('foundry seal --accept requires at least one valid test file path inside the repository');
      }
      for (const rel of acceptFiles) {
        if (!existsSync(join(root, rel))) {
          return {
            exitCode: 1,
            format,
            meta: { cmd },
            payload: {
              ok: false,
              code: 'ACCEPTANCE_FILE_MISSING',
              file: rel,
              error: `Acceptance oracle file does not exist: ${rel}`,
            },
          };
        }
      }
      const active = openTask(root);
      const baseRef = typeof flags.base === 'string' && flags.base.trim() ? flags.base.trim() : (active?.base_head || 'HEAD');
      const settings = readProjectCheckSettings(root);
      const steps = splitVerifySteps(
        typeof flags.verify === 'string' ? flags.verify : (active?.verify?.length ? active.verify : (settings?.default_verify ?? []))
      );
      if (!steps.length) {
        throw new UsageError('foundry seal --accept requires an active task with verify[] or --verify "<cmd>"');
      }
      const redCheck = verifyAcceptanceOracleRed(root, {
        files: acceptFiles,
        baseRef,
        commands: steps,
        timeoutMs: resolveVerifyTimeoutMs(flags['timeout-ms']),
        inPlace: Boolean(flags['in-place']),
      });
      if (!redCheck.ok) {
        return { exitCode: 1, format, meta: { cmd }, payload: redCheck };
      }
      const sealed = configureAcceptanceSeal(root, {
        files: acceptFiles,
        taskId: active?.id ?? null,
        baseHead: redCheck.base_head,
      });
      return { exitCode: 0, format, meta: { cmd }, payload: sealed };
    }
    const globs = [
      ...(typeof flags.globs === 'string' ? flags.globs.split(',') : []),
      ...rest.flatMap((r) => String(r).split(',')),
    ]
      .map((s) => s.trim())
      .filter(Boolean);
    const active = openTask(root);
    return { exitCode: 0, format, meta: { cmd }, payload: configureRepoSeal(root, { globs, taskId: active?.id ?? null }) };
  }

  if (cmd === 'stokes') {
    const stokesArgs = rest.slice(1);
    if (sub === 'seal') {
      requireNonEmptyStringFlag(flags, 'file', 'foundry stokes seal', '<path>');
      requireNonEmptyStringFlag(flags, 'contract', 'foundry stokes seal', '"<dsl>"');
      rejectExtraPositionals(stokesArgs, 'foundry stokes seal', flags.file !== undefined || flags.contract !== undefined ? 0 : 1);
      if (flags.out === undefined || typeof flags.out !== 'string' || !flags.out.trim()) {
        throw new UsageError('foundry stokes seal requires --out <manifest-path> inside the repository.');
      }
      const active = openTask(root);
      const inlineContract =
        typeof flags.contract === 'string' && flags.contract.trim()
          ? flags.contract
          : flags.payload?.contract ?? flags.payload?.sigma ?? null;
      const rawIn =
        typeof flags.file === 'string' && flags.file.trim()
          ? flags.file.trim()
          : rest[1]
            ? String(rest[1]).trim()
            : null;
      if (inlineContract === null && !rawIn) {
        throw new UsageError('foundry stokes seal requires <contract-file>, --file <path>, --contract "<dsl>", or --input <json>.');
      }
      const normalizedOut = normalizeOverrideFile(flags.out.trim(), root, effectiveCwd) || flags.out.trim();
      const normalizedIn =
        inlineContract === null && rawIn
          ? existsSync(resolve(effectiveCwd, rawIn))
            ? resolve(effectiveCwd, rawIn)
            : rawIn
          : null;
      const sealed = configureStokesSeal(root, {
        contract: inlineContract,
        inputFile: normalizedIn,
        out: normalizedOut,
        provenance: 'agent-write-once',
        taskId: active?.id ?? null,
        env: options.env ?? process.env,
        useHmac: !flags['no-hmac'],
      });
      return { exitCode: 0, format, meta: { cmd, sub }, payload: sealed };
    }
    if (sub === 'verify') {
      requireNonEmptyStringFlag(flags, 'manifest', 'foundry stokes verify', '<path>[,<path>]');
      requireNonEmptyStringFlag(flags, 'base', 'foundry stokes verify', '<ref>');
      if (flags.manifest !== undefined) rejectExtraPositionals(stokesArgs, 'foundry stokes verify', 0);
      if (flags.manifest === true) {
        throw new UsageError('foundry stokes verify --manifest requires path(s): --manifest <path>[,<path>]');
      }
      const active = openTask(root);
      const explicitManifests = [
        ...(typeof flags.manifest === 'string' ? flags.manifest.split(',') : []),
        ...rest.slice(1).flatMap((r) => String(r).split(',')),
      ]
        .map((s) => s.trim())
        .filter(Boolean);
      const activeSealed = activeStokesManifestFiles(root);
      const manifests = normalizeStokesManifestList(
        explicitManifests.length
          ? explicitManifests.map((m) => normalizeOverrideFile(m, root, effectiveCwd) || m)
          : activeSealed
      );
      if (!manifests.length) {
        return {
          exitCode: 1,
          format,
          meta: { cmd, sub },
          payload: {
            ok: false,
            code: 'STOKES_MANIFEST_MISSING',
            error: 'No Stokes manifest specified and no active sealed Stokes manifests exist in this repository.',
            fix: 'Pass a manifest path (foundry stokes verify <manifest>) or seal one first with foundry stokes seal.',
          },
        };
      }
      if (manifests.some((m) => activeSealed.includes(m))) {
        const sealCheck = verifyRepoSeal(root, { taskId: active?.id ?? null, consumeOverrides: false });
        if (!sealCheck.ok) {
          return { exitCode: 1, format, meta: { cmd, sub }, payload: sealCheck };
        }
      }
      const maxSamples = flags.samples !== undefined ? parsePositiveIntFlag('--samples', flags.samples) : 8;
      const timeoutMs = resolveVerifyTimeoutMs(flags['timeout-ms']);
      const baseRef = typeof flags.base === 'string' && flags.base.trim() ? flags.base.trim() : (active?.base_head || 'HEAD');
      const hb = startProgressHeartbeat(`stokes verify`, { ...hbOpts, useWorker: true });
      const started = Date.now();
      let payload;
      try {
        const res = verifyStokesManifests(root, {
          manifests,
          timeoutMs,
          env: options.env ?? process.env,
          allowRepoKey: true,
          requireSeal: false,
          requireHmac: Boolean(flags['require-hmac']),
          allowExternal: true,
          ablate: Boolean(flags.ablate),
          baseRef,
          maxSamples,
        });
        const single = res.raw_results?.length === 1 ? res.raw_results[0] : null;
        payload = res.ok
          ? {
              ok: true,
              manifests: res.stokes.manifests,
              ...(single?.sigma_id ? { sigma_id: single.sigma_id } : {}),
              ...(single?.sigma_sha256 ? { sigma_sha256: single.sigma_sha256 } : {}),
              proof_state: res.proof_state,
              provenance: res.provenance,
              law_code_digest: res.law_code_digest,
              proof_token: res.proof_token,
              proof_token_digest: res.proof_token_digest,
              laws_passed: res.stokes.laws_passed,
              laws_total: res.stokes.laws_total,
              holonomy_passed: res.stokes.holonomy_passed,
              holonomy_total: res.stokes.holonomy_total,
              ...(single?.ablation ? { ablation: single.ablation } : {}),
              ...(single?.concolic ? { concolic: single.concolic } : {}),
              stokes_results: res.stokes.results,
            }
          : res;
        hb.done(payload?.ok ? 'proven' : (payload?.code || 'failed'));
      } catch (err) {
        hb.done(err?.code || 'error');
        throw err;
      } finally {
        hb.stop();
      }
      payload.duration_ms = Date.now() - started;
      return { exitCode: payload.ok ? 0 : 1, format, meta: { cmd, sub }, payload };
    }
    throw new UsageError(`Unknown stokes subcommand '${sub}'. Use ${STOKES_SUBCOMMANDS}; stokes --help lists their usage.`);
  }

  if (cmd === 'doctor') {
    rejectExtraPositionals(rest, 'foundry doctor', 0);
    if (flags.online && !flags.release) {
      throw new UsageError('foundry doctor --online requires --release.');
    }
    if (flags['strict-parity'] && !flags.hooks) {
      throw new UsageError('foundry doctor --strict-parity requires --hooks.');
    }
    if ((flags['link-dir'] !== undefined || flags['dry-run']) && !flags.link) {
      throw new UsageError('foundry doctor --link-dir and --dry-run require --link.');
    }
    if (flags['link-dir'] !== undefined && (flags['link-dir'] === true || !String(flags['link-dir']).trim())) {
      throw new UsageError('foundry doctor --link-dir requires a directory path: --link-dir <dir>');
    }
    const payload = runDoctor(root, {
      hooks: Boolean(flags.hooks),
      refs: Boolean(flags.refs),
      unusedDeps: Boolean(flags['unused-deps']),
      sessions: Boolean(flags.sessions),
      release: Boolean(flags.release),
      online: Boolean(flags.online),
      strictParity: Boolean(flags['strict-parity']),
      link: Boolean(flags.link),
      linkDir: typeof flags['link-dir'] === 'string' ? resolve(effectiveCwd, flags['link-dir'].trim()) : null,
      dryRun: Boolean(flags['dry-run']),
      ...(options.home ? { home: options.home } : {}),
      env: options.env ?? process.env,
    });
    return { exitCode: payload.ok === false ? 1 : 0, payload, format, meta: { cmd } };
  }

  if (cmd === 'verify') {
    requireNonEmptyStringFlag(flags, 'id', 'foundry verify', '<id>');
    requireNonEmptyStringFlag(flags, 'base', 'foundry verify', '<ref>');
    if (typeof flags['stokes-ancestor'] === 'string' && !flags['stokes-ancestor'].trim()) {
      throw new UsageError('Flag --stokes-ancestor requires a commit ref when given a value.');
    }
    if (flags.refresh && !flags.baseline) {
      throw new UsageError('Flag --refresh requires --baseline.');
    }
    if (flags['in-place'] && !flags.baseline && !flags.mutate) {
      throw new UsageError('Flag --in-place requires --baseline or --mutate.');
    }
    if (flags.commit !== undefined && flags.range !== undefined) {
      throw new UsageError('Cannot combine --commit with --range.');
    }
    if (flags['attest-squash'] && flags.range === undefined) {
      throw new UsageError('Flag --attest-squash requires --range <base..head>.');
    }
    if (flags.verify !== undefined && (typeof flags.verify !== 'string' || !flags.verify.trim())) {
      throw new UsageError('Flag --verify requires a command: --verify "<cmd>"');
    }
    if (flags.cmd !== undefined && (typeof flags.cmd !== 'string' || !flags.cmd.trim())) {
      throw new UsageError('Flag --cmd requires a command: --cmd "<cmd>"');
    }
    if (flags.stokes !== undefined && (typeof flags.stokes !== 'string' || !flags.stokes.trim())) {
      throw new UsageError('Flag --stokes requires manifest path(s): --stokes <path>[,<path>]');
    }
    if (flags['stokes-ancestor'] && flags.commit === undefined && flags.range === undefined) {
      throw new UsageError('Flag --stokes-ancestor requires --commit <sha> or --range <base..head>.');
    }
    if (flags.commit !== undefined || flags.range !== undefined) {
      const mode = flags.commit !== undefined ? 'commit' : 'range';
      rejectExtraPositionals(rest, `foundry verify --${mode}`, 0);
      for (const incompatible of ['baseline', 'refresh', 'mutate', 'in-place', 'id', 'base']) {
        if (flags[incompatible] !== undefined) {
          throw new UsageError(`Cannot combine --${incompatible} with --${mode}.`);
        }
      }
    } else {
      rejectExtraPositionals(rest, 'foundry verify', flags.id !== undefined ? 0 : 1);
    }
  }

  if (cmd === 'verify' && flags.commit !== undefined) {
    if (typeof flags.commit !== 'string' || !flags.commit.trim() || flags.commit.trim().startsWith('-')) {
      throw new UsageError('foundry verify --commit requires a commit: --commit <sha> [--verify "<cmd>"]');
    }
    const hb = startProgressHeartbeat(`verify --commit ${flags.commit.trim().slice(0, 12)}`, { ...hbOpts, useWorker: true });
    const started = Date.now();
    let payload;
    try {
      payload = verifyCommit(root, {
        commit: flags.commit.trim(),
        commands: flags.verify ?? flags.cmd,
        timeoutMs: resolveVerifyTimeoutMs(flags['timeout-ms']),
        stokes: typeof flags.stokes === 'string' ? flags.stokes : null,
        stokesAncestor: flags['stokes-ancestor'] ?? false,
        env: options.env ?? process.env,
      });
      hb.done(payload?.ok ? 'match' : (payload?.code || 'mismatch'));
    } catch (err) {
      hb.done(err?.code || 'error');
      throw err;
    } finally {
      hb.stop();
    }
    payload.duration_ms = Date.now() - started;
    return { exitCode: payload.ok ? 0 : 1, payload, format, meta: { cmd } };
  }

  if (cmd === 'verify' && flags.range !== undefined) {
    if (typeof flags.range !== 'string' || !flags.range.trim() || !flags.range.includes('..') || flags.range.trim().startsWith('-')) {
      throw new UsageError('foundry verify --range requires a commit range: --range <base..head> [--verify "<cmd>"] [--attest-squash]');
    }
    const hb = startProgressHeartbeat(`verify --range ${flags.range.trim()}`, { ...hbOpts, useWorker: true });
    const started = Date.now();
    let payload;
    try {
      payload = verifyCommitRange(root, {
        range: flags.range.trim(),
        commands: flags.verify ?? flags.cmd,
        timeoutMs: resolveVerifyTimeoutMs(flags['timeout-ms']),
        attestSquash: Boolean(flags['attest-squash']),
        stokes: typeof flags.stokes === 'string' ? flags.stokes : null,
        stokesAncestor: flags['stokes-ancestor'] ?? false,
        env: options.env ?? process.env,
      });
      hb.done(payload?.ok ? 'ok' : (payload?.code || 'failed'));
    } catch (err) {
      hb.done(err?.code || 'error');
      throw err;
    } finally {
      hb.stop();
    }
    payload.duration_ms = Date.now() - started;
    return { exitCode: payload.ok ? 0 : 1, payload, format, meta: { cmd } };
  }

  if (cmd === 'verify') {
    const started = Date.now();
    const ledgerRoot = resolveLedgerRoot(root);
    const requestedId = String(flags.id ?? rest[0] ?? '').trim();
    let task;
    if (requestedId) {
      const rawEntry = readEntries(ledgerRoot).find((e) => String(e.id) === requestedId);
      if (!rawEntry) throw codedError('ENTRY_NOT_FOUND', `Entry ${requestedId} not found in ROADMAP.jsonl`, { id: requestedId });
      task = formatOpenTaskEntry(rawEntry);
    } else {
      task = openTask(root);
    }

    let targetRoot = root;
    if (task) {
      try {
        targetRoot = resolveTaskTargetRoot(ledgerRoot, task, root);
      } catch (err) {
        if (err?.code === 'WORKTREE_MISSING') {
          return {
            exitCode: 1,
            format,
            payload: {
              ok: false,
              code: 'WORKTREE_MISSING',
              id: task.id,
              worktree: err.worktree,
              error: err.message,
            },
          };
        }
        throw err;
      }
    }

    const baseRef = String(flags.base || task?.base_head || 'HEAD');
    const timeoutMs = resolveVerifyTimeoutMs(flags['timeout-ms']);
    const hb = startProgressHeartbeat(`verify${task ? ` ${task.id}` : ''}`, {
      ...hbOpts,
      useWorker: Boolean(flags.baseline || flags.mutate),
    });
    let code;
    let scope;
    let verification;
    let baseline = null;
    let mutation = null;
    let stokesLive = null;
    try {
      code = liveCodeChecks({ root: targetRoot, baseRef, taskId: task?.id ?? null });
      scope = task ? checkLiveScope({ root: targetRoot, task }) : { fires: false };
      verification = task ? evaluateTaskVerification(targetRoot, task) : null;
      if (flags.baseline) {
        hb.step(`running baseline on ${baseRef.slice(0, 12)}...`);
        baseline = evaluateBaselineVerification(targetRoot, {
          baseRef,
          commands: flags.cmd ?? flags.verify ? splitVerifySteps(flags.cmd ?? flags.verify) : (task?.verify ?? []),
          timeoutMs,
          refresh: Boolean(flags.refresh),
          inPlace: Boolean(flags['in-place']),
        });
      }
      if (flags.mutate) {
        const mutCommands = flags.cmd ?? flags.verify ? splitVerifySteps(flags.cmd ?? flags.verify) : (task?.verify ?? []);
        if (!mutCommands.length) {
          throw new UsageError('foundry verify --mutate requires an active task with verify[] or --verify "<cmd>"');
        }
        hb.step('running diff mutation proof...');
        const fullState = treeState(targetRoot, baseRef);
        const left = task ? untouchedPreexisting(targetRoot, task) : new Set();
        const changedFiles = left.size ? fullState.changedFiles.filter((rel) => !left.has(rel)) : fullState.changedFiles;
        mutation = runDiffMutationProof(targetRoot, {
          baseRef,
          changedFiles,
          commands: mutCommands,
          timeoutMs,
          noRed: task?.no_red ?? null,
          inPlace: Boolean(flags['in-place']),
        });
      }
      if (typeof flags.stokes === 'string' && flags.stokes.trim()) {
        hb.step('running Stokes physical verification...');
        stokesLive = verifyStokesManifests(targetRoot, {
          manifests: normalizeStokesManifestList(flags.stokes),
          timeoutMs,
          env: options.env ?? process.env,
          allowRepoKey: true,
          requireSeal: true,
        });
      }
      const baseOrLiveOk = baseline ? baseline.available && baseline.all_passed : code.ok && !scope.fires;
      const stokesOk = !stokesLive || Boolean(stokesLive.ok);
      const ok = baseOrLiveOk && !mutation?.hollow && stokesOk;
      hb.done(ok ? 'ok' : (mutation?.hollow ? 'HOLLOW_TEST_ORACLE' : !stokesOk ? (stokesLive.code || 'STOKES_VERIFY_FAILED') : 'failed'));
      const activeOverrides = collectOverridesForAudit(targetRoot, { taskId: task?.id ?? null, includeConsumed: false });
      return {
        exitCode: ok ? 0 : 1,
        format,
        meta: { cmd },
        payload: {
          ok,
          ...(mutation?.hollow ? { code: 'HOLLOW_TEST_ORACLE', error: mutation.error } : {}),
          ...(!mutation?.hollow && !stokesOk ? { code: stokesLive.code || 'STOKES_VERIFY_FAILED', error: stokesLive.error } : {}),
          base_ref: baseRef,
          ...(baseline ? { base_head_tree_sha: baseline.base_head_tree_sha, timeout_ms: timeoutMs, baseline } : {}),
          ...(mutation ? { mutation } : {}),
          ...(stokesLive ? { stokes: stokesLive.stokes ?? stokesLive } : {}),
          code_checks: code,
          scope,
          active_overrides: activeOverrides,
          active_task: task
            ? {
                id: task.id,
                ...(task.worktree ? { worktree: task.worktree } : {}),
                steps: verification.steps,
                all_verified: verification.allVerified,
              }
            : null,
          duration_ms: Date.now() - started,
        },
      };
    } catch (err) {
      hb.done(err?.code || 'error');
      throw err;
    } finally {
      hb.stop();
    }
  }

  if (cmd === 'impact') {
    requireNonEmptyStringFlag(flags, 'files', 'foundry impact', '<a,b>');
    requireNonEmptyStringFlag(flags, 'file', 'foundry impact', '<a,b>');
    if (flags.limit !== undefined && !flags.map) {
      throw new UsageError('foundry impact --limit requires --map.');
    }
    const targets = [
      ...(flags.files ? String(flags.files).split(',') : []),
      ...(flags.file ? String(flags.file).split(',') : []),
      ...rest.flatMap((r) => String(r).split(',')),
    ]
      .map((s) => s.trim())
      .filter(Boolean);
    const targetCwd = flags.repo && !flags.cwd ? root : effectiveCwd;
    const maxFiles = flags.limit !== undefined ? parsePositiveIntFlag('--limit', flags.limit) : undefined;
    if (flags.map) {
      const payload = computeImpactMap(root, targets, {
        cwd: targetCwd,
        ...(maxFiles ? { maxFiles } : {}),
      });
      return { exitCode: payload.ok === false ? 1 : 0, format, meta: { cmd }, payload };
    }
    if (!targets.length) throw new UsageError('foundry impact requires <files> (or --map [files|globs])');
    const payload = computeImpact(root, targets, { cwd: targetCwd });
    return { exitCode: payload.ok === false ? 1 : 0, format, meta: { cmd }, payload };
  }

  if (cmd === 'run') {
    if (!rest.length) throw new UsageError('foundry run requires a command: foundry run -- <command>');
    const cmdString =
      rest.length === 1
        ? rest[0]
        : rest.map((arg) => (/\s/.test(arg) && !/^["'].*["']$/.test(arg) ? JSON.stringify(arg) : arg)).join(' ');
    const timeoutMs = flags['timeout-ms'] === undefined ? null : resolveVerifyTimeoutMs(flags['timeout-ms']);
    const env = stripStokesEnv(options.env ?? process.env);
    delete env.NODE_TEST_CONTEXT;
    const started = Date.now();
    const res =
      timeoutMs === null
        ? spawnSync(cmdString, {
            cwd: effectiveCwd,
            env,
            shell: true,
            encoding: 'utf8',
            windowsHide: true,
            maxBuffer: 16 * 1024 * 1024,
            stdio: ['ignore', 'pipe', 'pipe'],
          })
        : spawnShellBounded(cmdString, effectiveCwd, timeoutMs, env);
    const durationMs = Date.now() - started;
    const timedOut = res.error?.code === 'ETIMEDOUT';
    const exitCode = typeof res.status === 'number' ? res.status : timedOut ? 124 : 1;
    const parts = [];
    if (res.stdout) parts.push(res.stdout.replace(/\r?\n$/, ''));
    if (res.stderr) parts.push(res.stderr.replace(/\r?\n$/, ''));
    if (timedOut) parts.push(`foundry run: timed out after ${timeoutMs} ms; the command and its process tree were killed`);
    else if (!parts.length && res.error) parts.push(res.error.message);
    const combined = parts.join('\n');
    const sessionId =
      process.env.FOUNDRY_SESSION_ID || process.env.CLAUDE_CODE_SESSION_ID || process.env.CODEX_THREAD_ID || 'cli-run';
    const rawOutput = compressText(combined, { command: cmdString, exitCode, sessionId });
    if (flags.json || flags.format !== undefined) {
      return {
        exitCode,
        format,
        meta: { cmd },
        payload: { ok: exitCode === 0, exit_code: exitCode, timed_out: timedOut, duration_ms: durationMs, command: cmdString, output: rawOutput },
      };
    }
    return { exitCode, rawOutput, payload: null, format: 'raw' };
  }

  throw new UsageError(`Unknown command '${cmd}'. Expected ${Object.keys(COMMAND_HELP).join('|')}.`);
}

// Each host sets an agent marker in the shells its agent runs, not in the owner's terminal. The harness
// guard reads command text and misses a CLI path held in a variable; this check sees the process.
const READ_ONLY_HELP_KEYS = new Set(['_', 'help', 'h', 'json', 'format', 'repo', 'cwd']);

function isPureHelpQuery(flags, expectedPositionals) {
  if (flags.help !== true && flags.h !== true) return false;
  if (flags._.length !== expectedPositionals) return false;
  return Object.keys(flags).every((k) => READ_ONLY_HELP_KEYS.has(k));
}

function humanOnlyWrite(argv) {
  const flags = parseCliArgs(argv);
  const [cmd, sub] = flags._;
  if (cmd === 'allow') {
    const pureList =
      flags.list === true &&
      !flags.revoke &&
      flags.why === undefined &&
      flags.file === undefined &&
      flags.task === undefined &&
      !flags.once &&
      !flags.permanent &&
      flags.check === undefined &&
      flags._.length === 1;
    return !pureList && !isPureHelpQuery(flags, 1);
  }
  if (cmd === 'require-receipt') return sub !== undefined;
  if (cmd === 'seal') {
    const pureRead =
      (flags.list === true || flags.check === true) &&
      !(flags.list && flags.check) &&
      !flags.clear &&
      flags.stokes === undefined &&
      flags.accept === undefined &&
      flags.globs === undefined &&
      flags._.length === 1;
    return !pureRead && !isPureHelpQuery(flags, 1);
  }
  if (cmd === 'task' && (sub === 'correct' || sub === 'update-status')) {
    return !isPureHelpQuery(flags, 2);
  }
  return false;
}

function main() {
  const argv = process.argv.slice(2);
  const stdoutIsTTY = Boolean(process.stdout.isTTY);
  const detectFormatSafe = () => {
    try {
      const flags = parseCliArgs(argv);
      return resolveOutputFormat({ flags, stdoutIsTTY, env: process.env });
    } catch {
      return 'json';
    }
  };
  // Every answer names the Foundry that gave it, so a stale CLI or another state folder shows at once.
  const write = (obj, format = 'json', meta = {}) => {
    let identity;
    try {
      const flags = parseCliArgs(argv);
      const cwd = flags.cwd ? resolve(String(flags.cwd)) : process.cwd();
      identity = foundryIdentity(flags.repo ? resolve(String(flags.repo)) : resolveProjectRoot({ cwd }, 'claude'));
    } catch {
      identity = foundryIdentity();
    }
    const full = { ...obj, identity };
    if (format === 'json') {
      process.stdout.write(`${JSON.stringify(full)}\n`);
    } else {
      process.stdout.write(formatCliOutput(full, format, meta));
    }
  };
  try {
    const marker = AGENT_MARKERS.find((name) => process.env[name]);
    if (marker && humanOnlyWrite(argv)) {
      write(
        {
          ok: false,
          code: 'HUMAN_ONLY',
          error: `This Foundry command changes what the guards accept, and it is running in the agent's shell (${marker} is set).`,
          fix: `Ask the user to run it in their own terminal with ${FOUNDRY_CLI}.`,
        },
        detectFormatSafe()
      );
      process.exitCode = 1;
      return;
    }
    const { exitCode, payload, rawOutput, format, meta } = executeCli(argv, process.cwd(), {
      stdoutIsTTY,
      env: process.env,
      progress: true,
    });
    if (typeof rawOutput === 'string') {
      if (rawOutput.length > 0) {
        process.stdout.write(rawOutput.endsWith('\n') ? rawOutput : `${rawOutput}\n`);
      }
    } else {
      write(payload, format ?? detectFormatSafe(), meta);
    }
    process.exitCode = exitCode;
  } catch (err) {
    const isUsage = err?.code === 'USAGE_ERROR' || /^Unknown task subcommand/.test(String(err?.message || ''));
    write(
      {
        ok: false,
        code: isUsage ? 'USAGE_ERROR' : err?.code || 'FOUNDRY_ERROR',
        error: err?.message || String(err),
        ...(err?.details && typeof err.details === 'object' ? err.details : {}),
        ...(err?.command !== undefined ? { command: err.command } : {}),
        ...(err?.exit_code !== undefined ? { exit_code: err.exit_code } : {}),
        ...(err?.timed_out !== undefined ? { timed_out: err.timed_out } : {}),
        ...(err?.stdout !== undefined ? { stdout: err.stdout } : {}),
        ...(err?.stderr !== undefined ? { stderr: err.stderr } : {}),
      },
      detectFormatSafe()
    );
    process.exitCode = isUsage ? 2 : 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
