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
  codedError,
  configureAcceptanceSeal,
  configureRepoSeal,
  evaluateBaselineVerification,
  evaluateTaskVerification,
  formatOpenTaskEntry,
  listRepoSeal,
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
} from '../lib/ledger.mjs';
import { verifyAcceptanceOracleRed } from '../lib/proof.mjs';
import { roadmapHasCorruptLines } from '../lib/roadmap-reader.mjs';

const GLOBAL_FLAGS = {
  repo: 'repository root (default: from --cwd or the current folder)',
  cwd: 'working folder',
  json: 'JSON output (always on)',
  input: 'JSON payload for task add|correct|annotate|update-status|update-deps',
};
const ACCEPTED_ANYWHERE = new Set([...Object.keys(GLOBAL_FLAGS), 'payload', 'help', 'h']);

// One row per command: what --help prints and which flags the CLI accepts.
const COMMAND_HELP = {
  task: { usage: 'task <subcommand> [flags]', about: 'Read and change the ROADMAP.jsonl ledger; task --help lists every subcommand.', flags: {} },
  commit: {
    usage: 'commit -m "<msg>" [--verify "<cmd>"] [--base <ref>] [--files <a,b>] [--mutate] [--in-place] [--strict] [--timeout-ms <ms>] [--changed-behaviour "<why>"] [--no-red "<why>"] [--dry-run]',
    about: 'Ticketless verified commit without ROADMAP.jsonl; runs live code checks, verify[], and red/frozen proofs.',
    flags: {
      message: 'commit message (or -m "<msg>")',
      verify: 'verification command(s) (default: .foundry.json default_verify)',
      base: 'base ref to prove against (default: HEAD)',
      files: 'limit staged and proven files, comma-separated',
      mutate: 'also run diff micro-mutation proof (refuses hollow oracles)',
      'in-place': 'run red, frozen, and mutation proofs atomically at the canonical directory',
      strict: 'require mutation proof, zero waivers, zero overrides, and full edited-test coverage',
      'timeout-ms': 'timeout per verify command',
      'changed-behaviour': '"<why>": tests from base may now fail on purpose',
      'no-red': '"<why>": declare no behaviour change (agent allowed on pure docs/assets only)',
      'dry-run': 'run all checks and proofs and emit receipt preview without committing',
    },
  },
  allow: {
    usage: 'allow <check> --why "<reason>" [--file <rel>] [--task <id>] [--once] [--permanent] | allow --list | allow --revoke <check>',
    about: 'Record, list or revoke a guard override. Human-only except --list.',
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
  'require-receipt': { usage: 'require-receipt [on|off]', about: 'Read the require-receipt switch; on|off is human-only.', flags: {} },
  seal: {
    usage: 'seal [<globs...>] [--accept <test-file>] [--verify "<cmd>"] [--base <ref>] [--timeout-ms <ms>] [--in-place] [--list] [--check] [--clear]',
    about: 'Seal control-plane files, golden-fixture globs, or owner acceptance oracles, or check seal integrity. Human-only except --list and --check.',
    flags: {
      globs: 'fixture or snapshot globs, comma-separated (or positional)',
      accept: 'seal an owner-authored acceptance test after verifying it fails on base_head (KF11)',
      verify: 'with --accept: command(s) to prove the acceptance test fails on base_head',
      base: 'with --accept: base ref to prove against (default: active task base_head or HEAD)',
      'timeout-ms': 'with --accept: timeout per command',
      'in-place': 'with --accept: run the base_head red check atomically in place',
      list: 'list configured fixture globs, acceptance oracles, and active task seal summary',
      check: 'verify sealed control-plane, acceptance-oracle, and fixture hashes now',
      clear: 'clear configured seal state',
    },
  },
  doctor: {
    usage: 'doctor [--hooks] [--strict-parity] [--refs] [--unused-deps] [--sessions] [--release [--online]]',
    about: 'Diagnostics.',
    flags: {
      hooks: 'hook wiring and version parity',
      'strict-parity': 'with --hooks: also the installed copies',
      refs: 'references in docs',
      'unused-deps': 'declared dependencies nothing imports',
      sessions: 'commands repeated across Antigravity sessions',
      release: 'release readiness',
      online: 'with --release: also check the remote',
    },
  },
  verify: {
    usage: 'verify [<id>] [--mutate] [--in-place] [--baseline [--refresh]] | verify --commit <sha> [--verify "<cmd>"] | verify --range <a..b> [--attest-squash]',
    about: 'Live code and scope checks for the active task, a baseline run, a commit receipt check, or a branch range proof.',
    flags: {
      id: 'entry id (default: active task)',
      base: 'compare with this ref (default: base_head)',
      baseline: 'run verify[] on the base ref',
      refresh: 'with --baseline: ignore the cache',
      mutate: 'run diff micro-mutation proof against verify[]',
      'in-place': 'with --baseline or --mutate: run atomically at the canonical directory',
      cmd: 'command(s) instead of verify[]',
      verify: 'same as --cmd',
      commit: 'check the receipt of this commit',
      range: 'check every receipt across <base..head> (or <base...head>)',
      'attest-squash': 'with --range: emit squash-surviving Foundry-Squash-* trailers',
      'timeout-ms': 'timeout per command',
    },
  },
  impact: {
    usage: 'impact <files> | impact --map [files|globs] [--limit <n>]',
    about: 'What depends on the given files.',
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

const BOOLEAN_FLAGS = new Set([
  'json',
  'hooks',
  'refs',
  'unused-deps',
  'sessions',
  'release',
  'online',
  'strict-parity',
  'stats',
  'compact',
  'no-run', // removed flag; still parsed as value-less so it cannot swallow the task id
  'list',
  'clear',
  'revoke',
  'once',
  'permanent',
  'map',
  'baseline',
  'refresh',
  'mutate',
  'in-place',
  'attest-squash',
  'worktree',
  'start',
  'strict',
  'dry-run',
  'help',
  'h',
]);

// Text flags: the next token is the value even when it starts with -- (a note may read "--help").
const VALUE_FLAGS = new Set(['title', 'summary', 'notes', 'note', 'why', 'verify', 'cmd']);
// Repeating these adds to the list; the value stays a string so every consumer reads it as before.
const LIST_JOIN = { touches: ',', add: ',', depends: ',', files: ',', accept: ',', verify: ' && ', cmd: ' && ' };
const isHelpToken = (arg) => arg === '--help' || arg === '-h' || arg === '--h';
// A text flag followed by another flag the CLI knows (--summary --notes) is left bare; --help there is text.
let flagNames;
function isFlagName(token) {
  flagNames ??= new Set([
    ...Object.keys(GLOBAL_FLAGS),
    ...BOOLEAN_FLAGS,
    ...[...Object.values(COMMAND_HELP), ...Object.values(TASK_HELP)].flatMap((row) => Object.keys(row.flags)),
  ]);
  const name = token.slice(2).split('=')[0];
  return name !== 'help' && name !== 'h' && flagNames.has(name);
}

export function parseCliArgs(argv) {
  const flags = { _: [] };
  const set = (key, value) => {
    const join = LIST_JOIN[key];
    flags[key] = join && typeof flags[key] === 'string' && typeof value === 'string' ? `${flags[key]}${join}${value}` : value;
  };
  // --add a b: paths keep coming until the next flag, so b is never read as the task id.
  const takeMorePaths = (key, i) => {
    while (key === 'add' && argv[i + 1] !== undefined && !argv[i + 1].startsWith('-')) set(key, argv[++i]);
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
        set(arg.slice(2, eq), arg.slice(eq + 1));
        i = takeMorePaths(arg.slice(2, eq), i);
        continue;
      }
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (BOOLEAN_FLAGS.has(key)) {
        flags[key] = true;
      } else if (
        next !== undefined &&
        next !== '--' &&
        !(isHelpToken(next) && !VALUE_FLAGS.has(key)) &&
        (!next.startsWith('--') || key === 'commit' || (VALUE_FLAGS.has(key) && !isFlagName(next)))
      ) {
        set(key, argv[++i]);
        i = takeMorePaths(key, i);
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
      if (next !== undefined && next !== '--' && !isHelpToken(next)) {
        set('message', argv[++i]);
      } else {
        flags.message = true;
      }
      continue;
    }
    if (arg.startsWith('-m=')) {
      set('message', arg.slice(3));
      continue;
    }
    flags._.push(arg);
  }

  const rawJson = flags.input ?? flags.payload;
  if (typeof rawJson === 'string') {
    try {
      flags.payload = JSON.parse(rawJson);
    } catch (err) {
      throw new UsageError(`--input is not valid JSON: ${err.message}`);
    }
  }
  return flags;
}

class UsageError extends Error {
  constructor(message) {
    super(message);
    this.code = 'USAGE_ERROR';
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

export function executeCli(argv, defaultCwd = process.cwd()) {
  const flags = parseCliArgs(argv);
  const [cmd, ...rest] = flags._;

  if (!cmd || cmd === 'help') {
    rejectUnknownFlags(flags, cmd ?? '', { flags: GLOBAL_FLAGS });
    let pkgVersion = '2.0.0';
    try {
      pkgVersion = JSON.parse(readFileSync(join(FOUNDRY_ROOT, 'plugin.json'), 'utf8'))?.version || pkgVersion;
    } catch {
      /* fallback */
    }
    return {
      exitCode: 0,
      payload: {
        ok: true,
        name: 'foundry',
        version: pkgVersion,
        commands: ['task', 'commit', 'allow', 'require-receipt', 'seal', 'doctor', 'verify', 'impact', 'run'],
        help: Object.fromEntries(Object.entries(COMMAND_HELP).map(([name, row]) => [name, { ...row, usage: `foundry ${row.usage}` }])),
        global_flags: GLOBAL_FLAGS,
      },
    };
  }

  // A --help taken as the value of a text flag (--notes --help) is that value, not a help request.
  const wantsHelp = flags.help === true || flags.h === true;
  const sub = cmd === 'task' ? rest[0] : undefined;
  const taskRow = sub ? TASK_HELP[TASK_ALIASES[sub] ?? sub] : undefined;
  if (wantsHelp && cmd === 'task') {
    if (!sub) {
      const subcommands = Object.fromEntries(Object.entries(TASK_HELP).map(([name, row]) => [name, row.usage]));
      return helpRow('task', COMMAND_HELP.task, { subcommands, aliases: TASK_ALIASES, more: 'foundry task <subcommand> --help lists its flags' });
    }
    if (!taskRow) throw new UsageError(`Unknown task subcommand '${sub}'. Use ${TASK_SUBCOMMANDS}; task <subcommand> --help lists its flags.`);
    return helpRow(`task ${sub}`, taskRow, TASK_ALIASES[sub] ? { alias_of: TASK_ALIASES[sub] } : {});
  }
  if (wantsHelp && COMMAND_HELP[cmd] && !(cmd === 'run' && rest.length)) return helpRow(cmd, COMMAND_HELP[cmd]);
  if (taskRow) rejectUnknownFlags(flags, `task ${sub}`, taskRow);
  else if (cmd !== 'task' && COMMAND_HELP[cmd]) rejectUnknownFlags(flags, cmd, COMMAND_HELP[cmd]);

  const effectiveCwd = flags.cwd ? resolve(defaultCwd, String(flags.cwd)) : resolve(defaultCwd);
  const root = flags.repo
    ? resolve(defaultCwd, String(flags.repo))
    : resolveProjectRoot({ cwd: effectiveCwd }, 'claude');

  if (cmd === 'task') {
    if (!sub) throw new UsageError(`foundry task requires a subcommand: ${TASK_SUBCOMMANDS}; task --help lists their usage.`);
    const taskFlags = { ...flags, _: rest.slice(1) };
    const started = Date.now();
    const payload = runTaskCommand(sub, taskFlags, root);
    // A factual meter on the answer only: the receipt and its Foundry-Proof hash never carry it.
    if ((TASK_ALIASES[sub] ?? sub) === 'close' && payload && typeof payload === 'object') payload.duration_ms = Date.now() - started;
    return { exitCode: payload.ok === false ? 1 : 0, payload };
  }

  if (cmd === 'commit') {
    if (roadmapHasCorruptLines(root)) {
      return {
        exitCode: 1,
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
        payload: {
          ok: false,
          code: 'TASK_OPEN_USE_CLOSE',
          id: active.id,
          error: `Task ${active.id} is open in ROADMAP.jsonl; use foundry task close --commit instead of foundry commit so task scope and ledger state stay intact.`,
          fix: `Run foundry task close ${active.id} --commit "<msg>" (or foundry task checkpoint --commit "<msg>" for an unverified mid-task commit).`,
        },
      };
    }
    if (flags['no-red'] !== undefined && (flags['no-red'] === true || !String(flags['no-red']).trim())) {
      throw new UsageError('foundry commit --no-red requires a reason: --no-red "<why>"');
    }
    if (flags['changed-behaviour'] !== undefined && (flags['changed-behaviour'] === true || !String(flags['changed-behaviour']).trim())) {
      throw new UsageError('foundry commit --changed-behaviour requires a reason: --changed-behaviour "<why>"');
    }
    const started = Date.now();
    const payload = runAdhocCommit(root, {
      message: typeof flags.message === 'string' ? flags.message : (rest[0] ?? ''),
      verify: typeof flags.verify === 'string' ? flags.verify : null,
      base: typeof flags.base === 'string' && flags.base.trim() ? flags.base.trim() : 'HEAD',
      files: typeof flags.files === 'string' ? flags.files : null,
      mutate: Boolean(flags.mutate),
      inPlace: Boolean(flags['in-place']),
      strict: Boolean(flags.strict),
      timeoutMs: resolveVerifyTimeoutMs(flags['timeout-ms']),
      changedBehaviour: typeof flags['changed-behaviour'] === 'string' ? flags['changed-behaviour'].trim() : '',
      noRed: typeof flags['no-red'] === 'string' ? flags['no-red'].trim() : null,
      dryRun: Boolean(flags['dry-run']),
    });
    payload.duration_ms = Date.now() - started;
    return { exitCode: payload.ok ? 0 : 1, payload };
  }

  if (cmd === 'allow') {
    if (flags.list) {
      return {
        exitCode: 0,
        payload: { ok: true, overrides: readOverrides(root) },
      };
    }
    const check = flags.check ?? rest[0];
    if (flags.revoke) {
      if (!check) {
        throw new UsageError('foundry allow --revoke requires <check> [--file <rel>] [--why "<reason>"]');
      }
      const revoked = revokeOverride({
        check,
        repo: root,
        file: normalizeOverrideFile(flags.file, root, effectiveCwd),
        why: typeof flags.why === 'string' ? flags.why : null,
      });
      return { exitCode: 0, payload: { ok: true, ...revoked } };
    }
    if (!check) {
      throw new UsageError('foundry allow requires <check> --why "<reason>" [--file <rel>] [--task <id>] [--once] [--permanent] (or --list | --revoke)');
    }
    if (!flags.why || typeof flags.why !== 'string') {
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
    return { exitCode: 0, payload: { ok: true, override } };
  }

  if (cmd === 'require-receipt') {
    const want = String(rest[0] ?? '').toLowerCase();
    if (want && want !== 'on' && want !== 'off') throw new UsageError('foundry require-receipt [on|off]');
    return { exitCode: 0, payload: { ok: true, required: want ? setReceiptRequired(root, want === 'on') : receiptRequired(root) } };
  }

  if (cmd === 'seal') {
    if (flags.list) {
      return { exitCode: 0, payload: listRepoSeal(root) };
    }
    if (flags.check) {
      const active = openTask(root);
      const res = verifyRepoSeal(root, { taskId: active?.id ?? null, consumeOverrides: false, directCheck: true });
      return { exitCode: res.ok ? 0 : 1, payload: res };
    }
    if (flags.clear) {
      return { exitCode: 0, payload: configureRepoSeal(root, { clear: true }) };
    }
    if (flags.accept !== undefined) {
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
        return { exitCode: 1, payload: redCheck };
      }
      const sealed = configureAcceptanceSeal(root, {
        files: acceptFiles,
        taskId: active?.id ?? null,
        baseHead: redCheck.base_head,
      });
      return { exitCode: 0, payload: sealed };
    }
    const globs = [
      ...(typeof flags.globs === 'string' ? flags.globs.split(',') : []),
      ...rest.flatMap((r) => String(r).split(',')),
    ]
      .map((s) => s.trim())
      .filter(Boolean);
    const active = openTask(root);
    return { exitCode: 0, payload: configureRepoSeal(root, { globs, taskId: active?.id ?? null }) };
  }

  if (cmd === 'doctor') {
    const payload = runDoctor(root, {
      hooks: Boolean(flags.hooks),
      refs: Boolean(flags.refs),
      unusedDeps: Boolean(flags['unused-deps']),
      sessions: Boolean(flags.sessions),
      release: Boolean(flags.release),
      online: Boolean(flags.online),
      strictParity: Boolean(flags['strict-parity']),
    });
    return { exitCode: payload.ok === false ? 1 : 0, payload };
  }

  if (cmd === 'verify' && flags.commit !== undefined) {
    if (typeof flags.commit !== 'string' || flags.commit.startsWith('-')) {
      throw new UsageError('foundry verify --commit requires a commit: --commit <sha> [--verify "<cmd>"]');
    }
    const started = Date.now();
    const payload = verifyCommit(root, {
      commit: flags.commit,
      commands: flags.verify ?? flags.cmd,
      timeoutMs: resolveVerifyTimeoutMs(flags['timeout-ms']),
    });
    payload.duration_ms = Date.now() - started;
    return { exitCode: payload.ok ? 0 : 1, payload };
  }

  if (cmd === 'verify' && flags.range !== undefined) {
    if (typeof flags.range !== 'string' || !flags.range.includes('..') || flags.range.startsWith('-')) {
      throw new UsageError('foundry verify --range requires a commit range: --range <base..head> [--attest-squash]');
    }
    const started = Date.now();
    const payload = verifyCommitRange(root, {
      range: flags.range,
      commands: flags.verify ?? flags.cmd,
      timeoutMs: resolveVerifyTimeoutMs(flags['timeout-ms']),
      attestSquash: Boolean(flags['attest-squash']),
    });
    payload.duration_ms = Date.now() - started;
    return { exitCode: payload.ok ? 0 : 1, payload };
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
    const code = liveCodeChecks({ root: targetRoot, baseRef, taskId: task?.id ?? null });
    const scope = task ? checkLiveScope({ root: targetRoot, task }) : { fires: false };
    const verification = task ? evaluateTaskVerification(targetRoot, task) : null;
    const baseline = flags.baseline
      ? evaluateBaselineVerification(targetRoot, {
          baseRef,
          commands: flags.cmd ?? flags.verify ? splitVerifySteps(flags.cmd ?? flags.verify) : (task?.verify ?? []),
          timeoutMs,
          refresh: Boolean(flags.refresh),
          inPlace: Boolean(flags['in-place']),
        })
      : null;
    let mutation = null;
    if (flags.mutate) {
      const mutCommands = flags.cmd ?? flags.verify ? splitVerifySteps(flags.cmd ?? flags.verify) : (task?.verify ?? []);
      if (!mutCommands.length) {
        throw new UsageError('foundry verify --mutate requires an active task with verify[] or --verify "<cmd>"');
      }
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
    const baseOrLiveOk = baseline ? baseline.available && baseline.all_passed : code.ok && !scope.fires;
    const ok = baseOrLiveOk && !mutation?.hollow;
    const activeOverrides = collectOverridesForAudit(targetRoot, { taskId: task?.id ?? null, includeConsumed: false });
    return {
      exitCode: ok ? 0 : 1,
      payload: {
        ok,
        ...(mutation?.hollow ? { code: 'HOLLOW_TEST_ORACLE', error: mutation.error } : {}),
        base_ref: baseRef,
        ...(baseline ? { base_head_tree_sha: baseline.base_head_tree_sha, timeout_ms: timeoutMs, baseline } : {}),
        ...(mutation ? { mutation } : {}),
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
  }

  if (cmd === 'impact') {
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
      return { exitCode: payload.ok === false ? 1 : 0, payload };
    }
    if (!targets.length) throw new UsageError('foundry impact requires <files> (or --map [files|globs])');
    const payload = computeImpact(root, targets, { cwd: targetCwd });
    return { exitCode: payload.ok === false ? 1 : 0, payload };
  }

  if (cmd === 'run') {
    if (!rest.length) throw new UsageError('foundry run requires a command: foundry run -- <command>');
    const cmdString =
      rest.length === 1
        ? rest[0]
        : rest.map((arg) => (/\s/.test(arg) && !/^["'].*["']$/.test(arg) ? JSON.stringify(arg) : arg)).join(' ');
    const timeoutMs = flags['timeout-ms'] === undefined ? null : resolveVerifyTimeoutMs(flags['timeout-ms']);
    const { NODE_TEST_CONTEXT: _nested, ...env } = process.env;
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
    if (flags.json) {
      return {
        exitCode,
        payload: { ok: exitCode === 0, exit_code: exitCode, timed_out: timedOut, duration_ms: durationMs, command: cmdString, output: rawOutput },
      };
    }
    return { exitCode, rawOutput, payload: null };
  }

  throw new UsageError(`Unknown command '${cmd}'. Expected task|commit|allow|require-receipt|seal|doctor|verify|impact|run.`);
}

// Each host sets an agent marker in the shells its agent runs, not in the owner's terminal. The harness
// guard reads command text and misses a CLI path held in a variable; this check sees the process.
function humanOnlyWrite(argv) {
  const flags = parseCliArgs(argv);
  const [cmd, sub] = flags._;
  if (cmd === 'allow') return !flags.list;
  if (cmd === 'require-receipt') return sub !== undefined;
  if (cmd === 'seal') return !flags.list && !flags.check;
  return cmd === 'task' && (sub === 'correct' || sub === 'update-status');
}

function main() {
  const argv = process.argv.slice(2);
  // Every answer names the Foundry that gave it, so a stale CLI or another state folder shows at once.
  const write = (obj) => {
    let identity;
    try {
      const flags = parseCliArgs(argv);
      const cwd = flags.cwd ? resolve(String(flags.cwd)) : process.cwd();
      identity = foundryIdentity(flags.repo ? resolve(String(flags.repo)) : resolveProjectRoot({ cwd }, 'claude'));
    } catch {
      identity = foundryIdentity();
    }
    process.stdout.write(`${JSON.stringify({ ...obj, identity })}\n`);
  };
  try {
    const marker = AGENT_MARKERS.find((name) => process.env[name]);
    if (marker && humanOnlyWrite(argv)) {
      write({
        ok: false,
        code: 'HUMAN_ONLY',
        error: `This Foundry command changes what the guards accept, and it is running in the agent's shell (${marker} is set).`,
        fix: `Ask the user to run it in their own terminal with ${FOUNDRY_CLI}.`,
      });
      process.exitCode = 1;
      return;
    }
    const { exitCode, payload, rawOutput } = executeCli(argv);
    if (typeof rawOutput === 'string') {
      if (rawOutput.length > 0) {
        process.stdout.write(rawOutput.endsWith('\n') ? rawOutput : `${rawOutput}\n`);
      }
    } else {
      write(payload);
    }
    process.exitCode = exitCode;
  } catch (err) {
    const isUsage = err?.code === 'USAGE_ERROR' || /^Unknown task subcommand/.test(String(err?.message || ''));
    write({
      ok: false,
      code: isUsage ? 'USAGE_ERROR' : err?.code || 'FOUNDRY_ERROR',
      error: err?.message || String(err),
      ...(err?.details && typeof err.details === 'object' ? err.details : {}),
      ...(err?.command !== undefined ? { command: err.command } : {}),
      ...(err?.exit_code !== undefined ? { exit_code: err.exit_code } : {}),
      ...(err?.timed_out !== undefined ? { timed_out: err.timed_out } : {}),
      ...(err?.stdout !== undefined ? { stdout: err.stdout } : {}),
      ...(err?.stderr !== undefined ? { stderr: err.stderr } : {}),
    });
    process.exitCode = isUsage ? 2 : 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
