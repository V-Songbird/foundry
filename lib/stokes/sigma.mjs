// Sigma Compact DSL, Anti-Point-Assertion / Anti-Vacuity Validator, and Canonical SHA-256 / HMAC Sealer.
// Roadmap-independent (zero dependency on ROADMAP.jsonl or lib/ledger.mjs); zero external dependencies; zero dynamic import().
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { existsSync, lstatSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

export const SIGMA_SCHEMA_VERSION = 1;
export const SIGMA_SEAL_SCHEMA = 'foundry.stokes.seal.v1';
export const SIGMA_HMAC_DOMAIN = 'foundry-stokes-sigma-v1';
export const SIGMA_SEAL_META_HMAC_DOMAIN = 'foundry-stokes-seal-meta-v1';
export const STOKES_HMAC_ENV_KEY = 'STOKES_SIGMA_HMAC_KEY';

export const MIN_STOKES_TIMEOUT_MS = 1_000;
export const MAX_STOKES_TIMEOUT_MS = 600_000;
export const DEFAULT_STOKES_TIMEOUT_MS = 30_000;
export const MAX_DOMAIN_LEN = 1_000_000;
export const MAX_DOMAIN_SPEC_CHARS = 4096;
export const MAX_DOMAIN_DEPTH = 8;

const VALID_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const VALID_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/;
const VALID_ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const FORBIDDEN_IDENTIFIERS = new Set(['__proto__', 'constructor', 'prototype']);
const FORBIDDEN_ENV_EXACT = new Set([
  STOKES_HMAC_ENV_KEY,
  'PATH',
  'HOME',
  'BASH_ENV',
  'ENV',
  'CDPATH',
  'IFS',
  'SHELLOPTS',
  'PS4',
  'PROMPT_COMMAND',
  'COMSPEC',
  'PATHEXT',
  'GCONV_PATH',
  'OPENSSL_CONF',
  'GOFLAGS',
  'GOROOT',
  'GOPATH',
  'RUSTFLAGS',
  'RUSTC_WRAPPER',
  'RUSTC_WORKSPACE_WRAPPER',
  'JAVA_TOOL_OPTIONS',
  '_JAVA_OPTIONS',
  'JDK_JAVA_OPTIONS',
  'PERL5OPT',
  'PERL5LIB',
  'PERLLIB',
  'RUBYOPT',
  'RUBYLIB',
  'PHPRC',
  'PHP_INI_SCAN_DIR',
  'LUA_INIT',
  'LUA_INIT_5_1',
  'LUA_INIT_5_2',
  'LUA_INIT_5_3',
  'LUA_INIT_5_4',
]);
const FORBIDDEN_ENV_PREFIXES = [
  'LD_',
  'DYLD_',
  'NODE_',
  'PYTHON',
  'GIT_',
  'NPM_CONFIG_',
  'CARGO_',
  'BASH_FUNC_',
  'DENO_',
  'BUN_',
  'JULIA_',
  'XDG_',
  'STOKES_',
];
const isValidIdent = (name) => VALID_IDENT_RE.test(name) && !FORBIDDEN_IDENTIFIERS.has(name);
const isValidEnvKey = (key) => VALID_ENV_KEY_RE.test(key) && !FORBIDDEN_IDENTIFIERS.has(key);
export const isForbiddenEnvKey = (key) => {
  const upper = String(key || '').toUpperCase();
  return (
    FORBIDDEN_ENV_EXACT.has(upper) ||
    upper.endsWith('_PROXY') ||
    FORBIDDEN_ENV_PREFIXES.some((p) => upper.startsWith(p))
  );
};
export function isStrictLoopbackHost(host) {
  const h = String(host || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return false;
  if (h === 'localhost' || h === '::1' || h === '0:0:0:0:0:0:0:1') return true;
  if (/^127\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)$/.test(h)) return true;
  if (/^::ffff:127\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)$/.test(h)) return true;
  if (/^::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}$/.test(h)) return true;
  return false;
}
const VALID_RUNTIMES = new Set(['auto', 'node', 'python', 'go', 'rust', 'shell']);
const VALID_SENSOR_KINDS = new Set([
  'stdout', 'stderr', 'exit_code', 'file', 'json', 'regex', 'sqlite', 'png', 'wav', 'cdp', 'http', 'fs', 'custom',
]);
const VALID_LAW_KINDS = new Set([
  'differential', 'metamorphic', 'conservation', 'monotonic', 'idempotent', 'roundtrip', 'invariant', 'holonomy', 'boundary', 'order',
]);
const FORBIDDEN_LAW_KINDS = new Set([
  'point', 'equals', 'equal', 'literal', 'constant', 'single', 'point_assertion', 'point-assertion',
]);
const VALID_HOLONOMY_KINDS = new Set(['loop', 'diamond', 'idempotent', 'conserve']);
const VALID_PROVENANCE = new Set(['owner-sealed', 'agent-write-once']);

const INLINE_EVAL_SPECS = [
  {
    bins: new Set(['node', 'nodejs', 'bun', 'tsx', 'ts-node']),
    flags: new Set(['-e', '--eval', '-p', '--print']),
    shortEvalRe: /^-[a-zA-Z]*[ep]/,
    longPrefix: ['--eval=', '--print='],
    booleanFlags: new Set([
      '--no-warnings', '--permission', '--test', '--watch', '--expose-gc', '--check', '-c',
      '--enable-source-maps', '--preserve-symlinks', '--preserve-symlinks-main',
      '--no-deprecation', '--throw-deprecation', '--pending-deprecation', '--trace-warnings',
      '--trace-deprecation', '--frozen-intrinsics', '--disallow-code-generation-from-strings',
      '--zero-fill-buffers', '--use-openssl-ca', '--use-bundled-ca', '--no-addons',
    ]),
    valueFlags: new Set([
      '-r', '--require', '--import', '--loader', '--experimental-loader', '-C', '--conditions', '--input-type', '--title',
      '--env-file', '--env-file-if-exists', '--redirect-warnings', '--diagnostic-dir',
      '--cpu-prof-dir', '--cpu-prof-name', '--heap-prof-dir', '--heap-prof-name',
      '--heapsnapshot-signal', '--icu-data-dir',
      '--max-old-space-size', '--max-semi-space-size',
      '--report-dir', '--report-directory', '--report-filename', '--test-name-pattern',
      '--test-reporter', '--test-reporter-destination', '--test-shard', '--tls-cipher-list',
    ]),
    forbiddenFlags: new Set([
      '--allow-fs-read', '--allow-fs-write', '--allow-child-process', '--allow-worker',
      '--allow-addons', '--allow-wasi', '--no-permission',
      '--inspect', '--inspect-brk', '--inspect-wait', '--inspect-port', '--inspect-publish-uid',
      '--openssl-config',
    ]),
    forbiddenPrefixes: [
      '--allow-fs-read=', '--allow-fs-write=',
      '--inspect=', '--inspect-brk=', '--inspect-wait=', '--inspect-port=', '--inspect-publish-uid=',
      '--openssl-config=',
    ],
    preloadFlags: new Set(['-r', '--require', '--import', '--loader', '--experimental-loader', '--env-file', '--env-file-if-exists']),
  },
  {
    bins: new Set(['deno']),
    subcommands: new Set(['eval']),
    flags: new Set(['-e', '--eval']),
    longPrefix: ['--eval='],
    valueFlags: new Set(['--config', '-c', '--import-map', '--env-file', '--lock', '--cert']),
    preloadFlags: new Set(['--import-map', '--env-file']),
  },
  {
    bins: new Set(['npx']),
    flags: new Set(['-c', '--call', '-e', '--eval']),
    longPrefix: ['--call='],
    valueFlags: new Set(['-p', '--package', '--prefix', '--registry', '--userconfig']),
  },
  {
    bins: new Set(['npm']),
    subcommands: new Set(['eval']),
    flags: new Set(['-c', '--call']),
    longPrefix: ['--call='],
    valueFlags: new Set(['--prefix', '-C', '--workspace', '-w']),
  },
  {
    bins: new Set(['python', 'py', 'pypy']),
    flags: new Set(['-c']),
    shortEvalRe: /^-[a-zA-Z]*c/,
    booleanFlags: new Set(['-b', '-B', '-d', '-E', '-i', '-I', '-O', '-OO', '-P', '-q', '-R', '-s', '-S', '-u', '-v', '-x']),
    valueFlags: new Set(['-W', '-X', '--check-hash-based-pycs']),
    stopValueFlags: new Set(['-m']),
  },
  {
    bins: new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish', 'ash']),
    flags: new Set(['-c']),
    shortEvalRe: /^-[a-zA-Z]*c/,
    booleanFlags: new Set(['-e', '-u', '-x', '-v', '-f', '-a', '-h', '-m', '-n', '-l', '--login', '--norc', '--noprofile', '--posix']),
    valueFlags: new Set(['-o', '+o', '--rcfile', '--init-file']),
  },
  {
    bins: new Set(['cmd']),
    flags: new Set(['/c', '/k']),
    shortEvalRe: /^[/-][a-z]*[ck]/i,
    booleanFlags: new Set(['/a', '/u', '/q', '/d', '/s', '/e:on', '/e:off', '/f:on', '/f:off', '/v:on', '/v:off']),
    valueFlags: new Set(),
  },
  {
    bins: new Set(['pwsh', 'powershell']),
    flags: new Set(['-c', '-command', '-enc', '-encodedcommand', '-ec', '-e']),
    shortEvalRe: /^-(?:c(?:o(?:m(?:m(?:a(?:n(?:d)?)?)?)?)?)?|e(?:c|n(?:c(?:o(?:d(?:e(?:d(?:c(?:o(?:m(?:m(?:a(?:n(?:d)?)?)?)?)?)?)?)?)?)?)?)?)?)$/i,
    booleanFlags: new Set(['-noprofile', '-nop', '-noninteractive', '-noni', '-nologo', '-nol', '-sta', '-mta', '-noexit', '-noe']),
    valueFlags: new Set(['-executionpolicy', '-ep', '-inputformat', '-outputformat', '-workingdirectory', '-wd', '-windowstyle', '-w']),
    stopValueFlags: new Set(['-file', '-f']),
  },
  {
    bins: new Set(['ruby', 'perl', 'lua', 'luajit', 'julia', 'rscript', 'groovy', 'osascript']),
    flags: new Set(['-e', '-E', '--eval']),
    shortEvalRe: /^-[a-zA-Z]*[eE]/,
    longPrefix: ['--eval='],
    booleanFlags: new Set(['-w', '-W', '-v', '--vanilla', '--slave', '--quiet']),
    valueFlags: new Set(['-I', '-r', '-l', '-M', '-m', '-C', '--project']),
  },
  {
    bins: new Set(['php']),
    flags: new Set(['-r']),
    shortEvalRe: /^-[a-zA-Z]*r/,
    booleanFlags: new Set(['-n', '-q', '-s']),
    valueFlags: new Set(['-c', '-d', '-z']),
    stopValueFlags: new Set(['-f']),
  },
  {
    bins: new Set(['awk', 'gawk', 'mawk', 'nawk']),
    flags: new Set(['-e', '--source']),
    longPrefix: ['--source='],
    requireFileFlag: new Set(['-f', '--file']),
    valueFlags: new Set(['-F', '-v', '-f', '--file']),
  },
  {
    bins: new Set(['tclsh', 'jshell']),
    flags: new Set(['-c', '-e']),
    shortEvalRe: /^-[a-zA-Z]*[ce]/,
    valueFlags: new Set(),
  },
];

const BUILTIN_LAW_SYMBOLS = new Set([
  'pre', 'post', 'left', 'right', 'before', 'after', 'delta', 'run', 'obs', 'out', 'stdout', 'stderr', 'exit_code', 'fs',
  'Math', 'abs', 'min', 'max', 'len', 'length', 'count', 'sum', 'size', 'keys', 'values', 'norm', 'dist',
  'true', 'false', 'null', 'undefined', 'NaN', 'Infinity', 'typeof', 'Number', 'String', 'Boolean', 'Array', 'Object',
  'and', 'or', 'not', 'in', 'forall', 'exists', 'implies',
]);

// ---------------------------------------------------------------------------
// Utility Helpers
// ---------------------------------------------------------------------------

export function stripStokesEnv(env = process.env) {
  const out = {};
  for (const [k, v] of Object.entries(env || {})) {
    if (k.toUpperCase() === STOKES_HMAC_ENV_KEY) continue;
    out[k] = v;
  }
  return out;
}

export function timingSafeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  if (!/^[0-9a-f]{64}$/i.test(a) || !/^[0-9a-f]{64}$/i.test(b)) return false;
  const bufA = Buffer.from(a.toLowerCase(), 'hex');
  const bufB = Buffer.from(b.toLowerCase(), 'hex');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function normRelPath(p) {
  return String(p ?? '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
}

function isSafeRepoRelPath(rel) {
  const s = normRelPath(rel);
  if (!s) return false;
  if (s === '.') return true;
  if (isAbsolute(s) || /^[A-Za-z]:/.test(s) || s.startsWith('/')) return false;
  const parts = s.split('/');
  if (parts.some((seg) => seg === '..' || seg === '')) return false;
  return true;
}

function isInsideRoot(rootAbs, targetAbs) {
  const rel = relative(rootAbs, targetAbs);
  if (rel === '') return true;
  if (rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith('../') || isAbsolute(rel)) return false;
  return true;
}

function realPathOrResolve(p) {
  const abs = resolve(String(p));
  try {
    return realpathSync.native(abs);
  } catch {
    let cur = abs;
    const tail = [];
    while (dirname(cur) !== cur) {
      const idx = Math.max(cur.lastIndexOf('/'), cur.lastIndexOf('\\'));
      tail.unshift(cur.slice(idx + 1));
      cur = dirname(cur);
      try {
        return resolve(realpathSync.native(cur), ...tail);
      } catch {
        /* climb to deepest existing ancestor */
      }
    }
    return abs;
  }
}

export function tokenizeCommand(cmd) {
  if (Array.isArray(cmd)) {
    const out = cmd.map((t) => String(t ?? ''));
    if (!out.length || out.some((t) => t.length === 0)) {
      return {
        ok: false,
        code: 'INVALID_TARGET_CMD',
        message: 'target.cmd array must contain non-empty string arguments',
        fix_hint: 'Provide a non-empty command string or argv array, e.g. ["node", "src/app.mjs"].',
      };
    }
    return { ok: true, argv: out };
  }
  if (typeof cmd !== 'string' || !cmd.trim()) {
    return {
      ok: false,
      code: 'INVALID_TARGET_CMD',
      message: 'target.cmd must be a non-empty string or string[]',
      fix_hint: 'Specify target <program> <args...> with at least one repo source file.',
    };
  }
  const src = cmd.trim();
  const argv = [];
  let cur = '';
  let quote = null;
  let inToken = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < src.length) {
        const next = src[i + 1];
        if (next === '"' || next === '\\') {
          cur += next;
          i++;
          continue;
        }
      }
      if (ch === quote) {
        quote = null;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      inToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (inToken) {
        argv.push(cur);
        cur = '';
        inToken = false;
      }
      continue;
    }
    cur += ch;
    inToken = true;
  }
  if (quote) {
    return {
      ok: false,
      code: 'UNCLOSED_QUOTE',
      message: `Unclosed ${quote} quote in target.cmd`,
      fix_hint: 'Close all single or double quotes in target.cmd.',
    };
  }
  if (inToken) argv.push(cur);
  if (!argv.length) {
    return {
      ok: false,
      code: 'INVALID_TARGET_CMD',
      message: 'target.cmd tokenized to empty argv',
      fix_hint: 'Provide a valid executable and source file path.',
    };
  }
  return { ok: true, argv };
}

export function normalizeBinaryName(token) {
  const base = String(token || '').replace(/\\/g, '/').split('/').pop() || '';
  const noExt = base.toLowerCase().replace(/\.(exe|cmd|bat|com|mjs|cjs)$/i, '');
  return noExt.replace(/(?<=[a-z])\d+(?:\.\d+)*$/, '');
}

const WRAPPER_SPECS = {
  env: {
    valueFlags: new Set(['-u', '--unset', '-C', '--chdir', '-P', '--default-signal', '--ignore-signal', '--block-signal']),
    allowEnvAssign: true,
    rejectSplitString: true,
  },
  nohup: { valueFlags: new Set() },
  command: { valueFlags: new Set() },
  busybox: { valueFlags: new Set() },
  bunx: { valueFlags: new Set(['-p', '--package']) },
  nice: { valueFlags: new Set(['-n', '--adjustment']) },
  sudo: { valueFlags: new Set(['-u', '-g', '-C', '-h', '-p', '-r', '-t', '-U', '-D', '-R']), allowEnvAssign: true },
  doas: { valueFlags: new Set(['-u', '-C']) },
  timeout: { valueFlags: new Set(['-s', '--signal', '-k', '--kill-after']), positionalPrefixCount: 1 },
  xargs: { valueFlags: new Set(['-I', '-L', '-n', '-P', '-s', '-d', '-E', '-a', '--max-args', '--max-procs', '--delimiter', '--arg-file']) },
  stdbuf: { valueFlags: new Set(['-i', '-o', '-e', '--input', '--output', '--error']) },
  setsid: { valueFlags: new Set() },
  ionice: { valueFlags: new Set(['-c', '-n', '--class', '--classdata']) },
  taskset: { valueFlags: new Set(['-c', '--cpu-list']), positionalPrefixCount: 1 },
  chrt: { valueFlags: new Set(['-p']), positionalPrefixCount: 1 },
  flock: { valueFlags: new Set(['-w', '--timeout', '-E', '--conflict-exit-code']), positionalPrefixCount: 1 },
  time: { valueFlags: new Set(['-f', '--format', '-o', '--output']) },
  exec: { valueFlags: new Set(['-a']) },
  start: { valueFlags: new Set(['/d', '/affinity', '/node']) },
  call: { valueFlags: new Set() },
};

export const WRAPPER_BINARY_NAMES = new Set(Object.keys(WRAPPER_SPECS));

export function checkNodeSandboxFlags(argv) {
  if (!Array.isArray(argv) || !argv.length) return { ok: true };
  const nodeSpec = INLINE_EVAL_SPECS[0];
  const bin = normalizeBinaryName(argv[0]);
  if (!nodeSpec.bins.has(bin)) return { ok: true };
  const rest = argv.slice(1);
  let scanAllFailClosed = false;
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === '--') break;
    if (arg === '-' || !arg.startsWith('-')) {
      if (!scanAllFailClosed) break;
      continue;
    }
    const lower = arg.toLowerCase();
    if (
      nodeSpec.forbiddenFlags.has(lower) ||
      nodeSpec.forbiddenPrefixes.some((p) => lower.startsWith(p))
    ) {
      return {
        ok: false,
        code: 'SANDBOX_FLAG_FORBIDDEN',
        flag: arg,
        message: `Sandbox-widening or inspector flag "${arg}" on "${bin}" is forbidden in Stokes execution`,
        fix_hint: 'Remove --allow-fs-*, --allow-child-process, --allow-worker, --allow-addons, --allow-wasi, --no-permission, --inspect*, and --openssl-config from target.cmd.',
      };
    }
    if (nodeSpec.preloadFlags) {
      const eqIdx = arg.indexOf('=');
      const flagName = eqIdx > 0 ? lower.slice(0, eqIdx) : lower;
      if (nodeSpec.preloadFlags.has(flagName)) {
        const preloadVal = eqIdx > 0 ? arg.slice(eqIdx + 1) : rest[i + 1];
        const pCheck = validatePreloadFlagValue(bin, arg, preloadVal);
        if (!pCheck.ok) return pCheck;
        if (eqIdx === -1) i++;
        continue;
      }
    }
    if (nodeSpec.valueFlags && (nodeSpec.valueFlags.has(arg) || nodeSpec.valueFlags.has(lower))) {
      i++;
      continue;
    }
    if (!arg.includes('=') && !nodeSpec.booleanFlags?.has(lower)) {
      scanAllFailClosed = true;
    }
  }
  return { ok: true };
}

const DANGEROUS_PRELOAD_SCHEME_RE = /^(?:data|http|https|file|node|blob):/i;

function validatePreloadFlagValue(bin, flag, val) {
  const s = String(val ?? '').trim();
  if (!s || DANGEROUS_PRELOAD_SCHEME_RE.test(s) || !isSafeRepoRelPath(s) || s === '.') {
    return {
      ok: false,
      code: 'INLINE_EVAL_FORBIDDEN',
      flag,
      message: `Preload flag "${flag}" on "${bin}" must reference a safe repo-relative file, got "${s}"`,
      fix_hint: 'Point --import/--require/--loader/--env-file to a checked-in repo-relative file (never data:, http:, node:, or external paths).',
    };
  }
  return { ok: true };
}

export function checkInlineEvalFlags(argv) {
  if (!Array.isArray(argv) || !argv.length) {
    return {
      ok: false,
      code: 'INVALID_TARGET_CMD',
      message: 'Empty target argv',
      fix_hint: 'Provide a non-empty target command.',
    };
  }
  // Unwrap leading command launchers (`env`, `timeout`, `nohup`, `nice`, `sudo`, `command`, `xargs`, `busybox`, `bunx`, `npm/pnpm/yarn exec|dlx`).
  let idx = 0;
  while (idx < argv.length) {
    const bin = normalizeBinaryName(argv[idx]);
    if (Object.hasOwn(WRAPPER_SPECS, bin)) {
      const wspec = WRAPPER_SPECS[bin];
      idx++;
      let skippedPos = 0;
      while (idx < argv.length) {
        const tok = argv[idx];
        if (tok === '--') {
          idx++;
          break;
        }
        if (wspec.allowEnvAssign && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
          const eq = tok.indexOf('=');
          const envKey = tok.slice(0, eq);
          if (isForbiddenEnvKey(envKey)) {
            return {
              ok: false,
              code: 'FORBIDDEN_ENV_KEY',
              flag: envKey,
              message: `Environment variable "${envKey}" cannot be set via ${bin} wrapper in Stokes target commands`,
              fix_hint: `Remove ${envKey}=... from the target command.`,
            };
          }
          idx++;
          continue;
        }
        if (
          wspec.rejectSplitString &&
          (/^-[a-zA-Z]*S/.test(tok) || tok === '--split-string' || tok.startsWith('--split-string='))
        ) {
          return {
            ok: false,
            code: 'INLINE_EVAL_FORBIDDEN',
            flag: tok,
            message: `Inline env split-string flag "${tok}" is forbidden in Stokes target commands`,
            fix_hint: 'Invoke the repository script directly without env -S/--split-string.',
          };
        }
        if (wspec.valueFlags.has(tok)) {
          idx += 2;
          continue;
        }
        if (tok.startsWith('-')) {
          idx++;
          continue;
        }
        if (wspec.positionalPrefixCount && skippedPos < wspec.positionalPrefixCount) {
          skippedPos++;
          idx++;
          continue;
        }
        break;
      }
      continue;
    }
    if ((bin === 'npm' || bin === 'pnpm' || bin === 'yarn') && idx + 1 < argv.length) {
      const sub = argv[idx + 1].toLowerCase();
      if (sub === 'exec' || sub === 'dlx') {
        const pkgValueFlags = new Set(['-p', '--package', '--prefix', '-C', '--workspace', '-w', '--registry']);
        idx += 2;
        while (idx < argv.length && argv[idx].startsWith('-')) {
          if (argv[idx] === '--') {
            idx++;
            break;
          }
          if (argv[idx] === '-c' || argv[idx] === '--call' || argv[idx].startsWith('--call=')) {
            return {
              ok: false,
              code: 'INLINE_EVAL_FORBIDDEN',
              flag: argv[idx],
              message: `Inline eval flag "${argv[idx]}" on "${bin} ${sub}" is forbidden in Stokes target commands`,
              fix_hint: 'Execute a checked-in repository source file directly.',
            };
          }
          if (pkgValueFlags.has(argv[idx])) {
            idx += 2;
            continue;
          }
          idx++;
        }
        continue;
      }
    }
    break;
  }
  if (idx >= argv.length) {
    return {
      ok: false,
      code: 'INVALID_TARGET_CMD',
      message: 'target.cmd has no executable after command wrapper',
      fix_hint: 'Specify an executable and repo source file.',
    };
  }
  const bin = normalizeBinaryName(argv[idx]);
  const rest = argv.slice(idx + 1);
  for (const spec of INLINE_EVAL_SPECS) {
    if (!spec.bins.has(bin)) continue;
    if (spec.subcommands && rest.length > 0 && spec.subcommands.has(rest[0].toLowerCase())) {
      return {
        ok: false,
        code: 'INLINE_EVAL_FORBIDDEN',
        flag: rest[0],
        message: `Inline eval subcommand "${bin} ${rest[0]}" is forbidden in Stokes target commands`,
        fix_hint: 'Execute a real source file in the repository instead of inline evaluation.',
      };
    }
    let firstPositional = null;
    let scanAllFailClosed = false;
    let sawRequiredFileFlag = false;
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === '--') {
        if (firstPositional === null) firstPositional = rest[i + 1] ?? null;
        break;
      }
      if (arg === '-') {
        if (firstPositional === null) firstPositional = '-';
        if (!scanAllFailClosed) break;
        continue;
      }
      const lower = arg.toLowerCase();
      const isFlag =
        bin === 'cmd'
          ? arg.startsWith('/') || arg.startsWith('-')
          : arg.startsWith('-') || (spec.valueFlags?.has(arg) && arg.startsWith('+'));
      if (!isFlag) {
        // First positional argument ends interpreter option scanning ONLY if no unrecognized flag was seen earlier.
        // If an unrecognized flag appeared, stay fail-closed and continue scanning remaining tokens for eval flags.
        if (firstPositional === null) firstPositional = arg;
        if (!scanAllFailClosed) break;
        continue;
      }
      if (
        (spec.forbiddenFlags && spec.forbiddenFlags.has(lower)) ||
        (spec.forbiddenPrefixes && spec.forbiddenPrefixes.some((p) => lower.startsWith(p)))
      ) {
        return {
          ok: false,
          code: 'SANDBOX_FLAG_FORBIDDEN',
          flag: arg,
          message: `Sandbox-widening or inspector flag "${arg}" on "${bin}" is forbidden in Stokes target commands`,
          fix_hint: 'Remove --allow-fs-*, --allow-child-process, --allow-worker, --allow-addons, --allow-wasi, --no-permission, --inspect*, and --openssl-config from target.cmd.',
        };
      }
      if (spec.flags.has(lower)) {
        return {
          ok: false,
          code: 'INLINE_EVAL_FORBIDDEN',
          flag: arg,
          message: `Inline eval flag "${arg}" on "${bin}" is forbidden in Stokes target commands`,
          fix_hint: 'Move logic into a repository source file and invoke that file instead.',
        };
      }
      if (spec.longPrefix && spec.longPrefix.some((p) => lower.startsWith(p))) {
        return {
          ok: false,
          code: 'INLINE_EVAL_FORBIDDEN',
          flag: arg,
          message: `Inline eval flag "${arg}" on "${bin}" is forbidden in Stokes target commands`,
          fix_hint: 'Invoke a repository file directly without inline eval flags.',
        };
      }
      if (spec.shortEvalRe && !arg.startsWith('--') && spec.shortEvalRe.test(arg)) {
        return {
          ok: false,
          code: 'INLINE_EVAL_FORBIDDEN',
          flag: arg,
          message: `Inline eval flag "${arg}" on "${bin}" is forbidden in Stokes target commands`,
          fix_hint: 'Invoke a checked-in repository script or module instead of inline evaluation.',
        };
      }
      if (spec.requireFileFlag && (spec.requireFileFlag.has(arg) || spec.requireFileFlag.has(lower))) {
        sawRequiredFileFlag = true;
      }
      if (spec.stopValueFlags && (spec.stopValueFlags.has(arg) || spec.stopValueFlags.has(lower))) {
        // Flags like `python -m <module>` or `pwsh -File <script>` consume the target and end interpreter options.
        if (firstPositional === null) firstPositional = rest[i + 1] ?? null;
        break;
      }
      if (spec.preloadFlags) {
        const eqIdx = arg.indexOf('=');
        const flagName = eqIdx > 0 ? lower.slice(0, eqIdx) : lower;
        if (spec.preloadFlags.has(flagName)) {
          const preloadVal = eqIdx > 0 ? arg.slice(eqIdx + 1) : rest[i + 1];
          const pCheck = validatePreloadFlagValue(bin, arg, preloadVal);
          if (!pCheck.ok) return pCheck;
          if (eqIdx === -1) i++;
          continue;
        }
      }
      if (spec.valueFlags && (spec.valueFlags.has(arg) || spec.valueFlags.has(lower))) {
        i++; // skip the flag's own value argument (e.g. `node -r preload.mjs -e ...`, `bash --rcfile ./rc.sh -c ...`)
        continue;
      }
      // Fail-closed: any unrecognized flag without `=` may take a value argument (even one looking like a file path,
      // e.g. `node --unknown x.json -e CODE` or `pwsh -CustomVal Hidden -Command ...`), so keep scanning to `--`.
      if (!arg.includes('=') && !spec.booleanFlags?.has(lower)) {
        scanAllFailClosed = true;
      }
    }
    if (spec.requireFileFlag && !sawRequiredFileFlag) {
      return {
        ok: false,
        code: 'INLINE_EVAL_FORBIDDEN',
        flag: bin,
        message: `Inline program invocation of "${bin}" without -f/--file is forbidden in Stokes target commands`,
        fix_hint: `Put the ${bin} script in a repository file and pass -f <file>.`,
      };
    }
    if (firstPositional === '-') {
      return {
        ok: false,
        code: 'INLINE_EVAL_FORBIDDEN',
        flag: '-',
        message: `Stdin script execution "${bin} -" is forbidden in Stokes target commands`,
        fix_hint: 'Invoke a concrete source file inside the repository.',
      };
    }
  }
  return { ok: true };
}

export function inferRuntimeFromArgv(argv) {
  if (!Array.isArray(argv) || !argv.length) return 'auto';
  const bin = normalizeBinaryName(argv[0]);
  if (bin === 'node' || bin === 'nodejs' || bin === 'deno' || bin === 'bun') return 'node';
  if (bin === 'python' || bin === 'python3' || bin === 'py') return 'python';
  if (bin === 'go') return 'go';
  if (bin === 'cargo' || bin === 'rustc') return 'rust';
  return 'shell';
}

export function resolveTargetSources(sigma, repoRoot) {
  if (!repoRoot) {
    return {
      ok: false,
      code: 'REPO_ROOT_REQUIRED',
      message: 'resolveTargetSources requires a non-empty repoRoot path',
      fix_hint: 'Pass the repository root directory when resolving target sources.',
    };
  }
  const rootAbs = realPathOrResolve(repoRoot);
  const cwdRel = normRelPath(sigma?.target?.cwd || '.');
  if (!isSafeRepoRelPath(cwdRel)) {
    return {
      ok: false,
      code: 'PATH_ESCAPE',
      message: `target.cwd escapes repository root: ${sigma?.target?.cwd}`,
      fix_hint: 'Set target.cwd to a repo-relative directory (or ".").',
    };
  }
  const cwdAbs = resolve(rootAbs, cwdRel);
  if (!existsSync(cwdAbs)) {
    return {
      ok: false,
      code: 'CWD_NOT_FOUND',
      message: `target.cwd does not exist inside repository: ${cwdRel}`,
      fix_hint: 'Set target.cwd to an existing directory inside the repository (or ".").',
    };
  }
  const realCwd = realPathOrResolve(cwdAbs);
  if (!isInsideRoot(rootAbs, realCwd)) {
    return {
      ok: false,
      code: 'PATH_ESCAPE',
      message: `target.cwd symlink escapes repository root: ${cwdRel}`,
      fix_hint: 'Point target.cwd to a real directory inside the repository.',
    };
  }
  if (!statSync(realCwd).isDirectory()) {
    return {
      ok: false,
      code: 'CWD_NOT_DIRECTORY',
      message: `target.cwd is not a directory: ${cwdRel}`,
      fix_hint: 'Point target.cwd to a directory inside the repository.',
    };
  }
  const candidates = [];
  const explicit = Array.isArray(sigma?.target?.sources) ? sigma.target.sources : [];
  for (const s of explicit) {
    const clean = normRelPath(s);
    if (!isSafeRepoRelPath(clean) || clean === '.') {
      return {
        ok: false,
        code: 'PATH_ESCAPE',
        message: `target.sources entry escapes repository root or is invalid: ${s}`,
        fix_hint: 'List repo-relative source file paths under target.sources.',
      };
    }
    const abs = resolve(rootAbs, clean);
    if (!existsSync(abs)) {
      return {
        ok: false,
        code: 'SOURCE_NOT_FOUND',
        message: `Declared source file does not exist in repo: ${clean}`,
        fix_hint: `Create ${clean} or correct target.sources.`,
      };
    }
    const real = realPathOrResolve(abs);
    if (!isInsideRoot(rootAbs, real)) {
      return {
        ok: false,
        code: 'PATH_ESCAPE',
        message: `Source symlink escapes repository root: ${clean}`,
        fix_hint: 'Point target.sources only to regular files inside the repository.',
      };
    }
    if (!statSync(real).isFile()) {
      return {
        ok: false,
        code: 'SOURCE_NOT_FILE',
        message: `Declared source path is not a regular file: ${clean}`,
        fix_hint: 'Reference concrete source files, not directories.',
      };
    }
    candidates.push(relative(rootAbs, real).replace(/\\/g, '/'));
  }

  // Also inspect argv tokens for repo-local files and reject any script/path argument escaping repoRoot
  const tok = tokenizeCommand(sigma?.target?.cmd);
  if (tok.ok) {
    for (let i = 0; i < tok.argv.length; i++) {
      const arg = tok.argv[i];
      if (!arg || arg.startsWith('-')) continue;
      if (/^file:/i.test(arg)) {
        return {
          ok: false,
          code: 'PATH_ESCAPE',
          message: `target.cmd file:// URL argument is forbidden: ${arg}`,
          fix_hint: 'Reference checked-in repo-relative file paths instead of file:// URLs.',
        };
      }
      if (arg.includes('://')) continue;
      if (isAbsolute(arg) || /^[A-Za-z]:[\\/]/.test(arg)) {
        const real = realPathOrResolve(arg);
        if (isInsideRoot(rootAbs, real)) {
          if (existsSync(real)) {
            try {
              if (statSync(real).isFile()) candidates.push(relative(rootAbs, real).replace(/\\/g, '/'));
            } catch {
              /* ignore */
            }
          }
        } else if (i > 0) {
          return {
            ok: false,
            code: 'PATH_ESCAPE',
            message: `target.cmd argument points outside repository root: ${arg}`,
            fix_hint: 'Reference only scripts and files inside the repository.',
          };
        }
        continue;
      }
      // Reject relative path traversals escaping repoRoot (e.g. `../evil.mjs`)
      if (i > 0 && /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(arg)) {
        const resolvedFromCwd = resolve(realCwd, arg);
        if (!isInsideRoot(rootAbs, resolvedFromCwd)) {
          return {
            ok: false,
            code: 'PATH_ESCAPE',
            message: `target.cmd relative path escapes repository root: ${arg}`,
            fix_hint: 'Keep all target.cmd file paths inside the repository.',
          };
        }
      }
      const tryBases = [realCwd, rootAbs];
      for (const base of tryBases) {
        const abs = resolve(base, arg);
        if (!isInsideRoot(rootAbs, abs) || !existsSync(abs)) continue;
        try {
          const real = realPathOrResolve(abs);
          if (!isInsideRoot(rootAbs, real)) {
            return {
              ok: false,
              code: 'PATH_ESCAPE',
              message: `target.cmd file symlink escapes repository root: ${arg}`,
              fix_hint: 'Do not invoke symlinked files pointing outside the repository.',
            };
          }
          if (statSync(real).isFile()) {
            candidates.push(relative(rootAbs, real).replace(/\\/g, '/'));
            break;
          }
        } catch {
          /* ignore */
        }
      }
    }
  }

  const unique = [...new Set(candidates)].sort();
  if (!unique.length) {
    return {
      ok: false,
      code: 'NO_RESOLVED_SOURCE',
      message: 'Contract must resolve at least one real source file inside the repository',
      fix_hint: 'Reference an existing repo-relative file in target.cmd or target.sources.',
    };
  }
  return { ok: true, sources: unique };
}

// ---------------------------------------------------------------------------
// Domain Parsing & Validation
// ---------------------------------------------------------------------------

function splitTopLevelCommas(str) {
  const parts = [];
  let cur = '';
  let depth = 0;
  let quote = null;
  for (let i = 0; i < str.length; i++) {
    const c = str[i];
    if (quote) {
      cur += c;
      if (c === '\\' && i + 1 < str.length) {
        cur += str[++i];
      } else if (c === quote) {
        quote = null;
      }
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      cur += c;
      continue;
    }
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') depth--;
    if (c === ',' && depth === 0) {
      parts.push(cur.trim());
      cur = '';
    } else {
      cur += c;
    }
  }
  if (quote || depth !== 0) return null;
  if (cur.trim().length > 0 || parts.length > 0) parts.push(cur.trim());
  return parts;
}

function parseScalarLiteral(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return { ok: false, error: 'empty scalar literal' };
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    if (s.length < 2) return { ok: false, error: 'unclosed string' };
    if (s[0] === '"') {
      try {
        return { ok: true, value: JSON.parse(s) };
      } catch {
        return { ok: false, error: `invalid double-quoted string ${s}` };
      }
    }
    return { ok: true, value: s.slice(1, -1).replace(/\\'/g, "'").replace(/\\\\/g, '\\') };
  }
  if (s === 'true') return { ok: true, value: true };
  if (s === 'false') return { ok: true, value: false };
  if (s === 'null') return { ok: true, value: null };
  if (/^[+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(s)) {
    const n = Number(s);
    if (!Number.isFinite(n)) return { ok: false, error: `non-finite number ${s}` };
    return { ok: true, value: Object.is(n, -0) ? 0 : n };
  }
  if (/^(?:NaN|Infinity|-Infinity)$/i.test(s)) {
    return { ok: false, error: `non-finite numeric literal ${s}` };
  }
  return { ok: true, value: s };
}

export function parseDomainSpec(rawSpec, depth = 0) {
  if (depth > MAX_DOMAIN_DEPTH) {
    return {
      ok: false,
      code: 'DOMAIN_TOO_DEEP',
      message: `Domain nesting depth exceeds maximum of ${MAX_DOMAIN_DEPTH}`,
      fix_hint: 'Reduce nesting in list()/delta() domain specifications.',
    };
  }
  if (rawSpec && typeof rawSpec === 'object' && !Array.isArray(rawSpec)) {
    return normalizeDomainObject(rawSpec, depth);
  }
  if (typeof rawSpec !== 'string' || !rawSpec.trim()) {
    return { ok: false, code: 'INVALID_DOMAIN', message: 'Domain spec cannot be empty', fix_hint: 'Use int(0..100), num(0..1), oneof(a,b), str(1..32), or bool.' };
  }
  if (rawSpec.length > MAX_DOMAIN_SPEC_CHARS) {
    return {
      ok: false,
      code: 'INVALID_DOMAIN',
      message: `Domain spec exceeds maximum length (${MAX_DOMAIN_SPEC_CHARS} chars)`,
      fix_hint: 'Keep domain specifications concise.',
    };
  }
  const s = rawSpec.trim();
  if (s === 'bool' || s === 'boolean') {
    return { ok: true, spec: { kind: 'bool' } };
  }
  const m = /^([a-zA-Z_][a-zA-Z0-9_]*)\((.*)\)$/.exec(s);
  if (!m) {
    return {
      ok: false,
      code: 'INVALID_DOMAIN',
      message: `Malformed domain specification: "${s}"`,
      fix_hint: 'Use int(min..max), num(min..max), oneof(v1,v2,...), str(min..max), list(item, min..max), or bool.',
    };
  }
  const fn = m[1].toLowerCase();
  const inner = m[2].trim();
  if (!inner) {
    return {
      ok: false,
      code: 'EMPTY_DOMAIN_ARGS',
      message: `Empty arguments in domain "${s}"`,
      fix_hint: 'Provide non-empty bounds or values inside parentheses.',
    };
  }
  if (fn === 'int' || fn === 'num' || fn === 'float') {
    const rangeParts = inner.split('..');
    const numTokRe = /^(?:[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?|NaN|[+-]?Infinity)$/i;
    if (rangeParts.length !== 2) {
      return {
        ok: false,
        code: 'INVALID_DOMAIN_RANGE',
        message: `Invalid numeric range in "${s}"`,
        fix_hint: `Use ${fn}(min..max) with finite numbers where min < max.`,
      };
    }
    const minStr = rangeParts[0].trim();
    const maxStr = rangeParts[1].trim();
    if (!numTokRe.test(minStr) || !numTokRe.test(maxStr)) {
      return {
        ok: false,
        code: 'INVALID_DOMAIN_RANGE',
        message: `Invalid numeric range in "${s}"`,
        fix_hint: `Use ${fn}(min..max) with finite numbers where min < max.`,
      };
    }
    const min = Number(minStr);
    const max = Number(maxStr);
    if (!Number.isFinite(min) || !Number.isFinite(max)) {
      return {
        ok: false,
        code: 'NON_FINITE_BOUND',
        message: `Domain range "${s}" contains NaN or Infinity`,
        fix_hint: 'Use finite numeric bounds.',
      };
    }
    const kind = fn === 'int' ? 'int' : 'num';
    return normalizeDomainObject({ kind, min, max });
  }
  if (fn === 'oneof' || fn === 'enum') {
    const items = splitTopLevelCommas(inner);
    if (!items || items.some((x) => !x)) {
      return {
        ok: false,
        code: 'INVALID_DOMAIN',
        message: `Malformed oneof() values in "${s}"`,
        fix_hint: 'Pass at least two comma-separated values: oneof(a, b, c).',
      };
    }
    const values = [];
    for (const item of items) {
      const parsed = parseScalarLiteral(item);
      if (!parsed.ok) {
        return { ok: false, code: 'INVALID_DOMAIN', message: `Invalid oneof element "${item}": ${parsed.error}`, fix_hint: 'Use finite literals or strings.' };
      }
      values.push(parsed.value);
    }
    return normalizeDomainObject({ kind: 'oneof', values });
  }
  if (fn === 'str' || fn === 'string') {
    const parts = splitTopLevelCommas(inner);
    if (!parts || !parts[0]) {
      return { ok: false, code: 'INVALID_DOMAIN', message: `Malformed str() domain "${s}"`, fix_hint: 'Use str(minLen..maxLen) or str(minLen..maxLen, ascii).' };
    }
    const rm = /^(\d+)\s*\.\.\s*(\d+)$/.exec(parts[0]);
    if (!rm) {
      return { ok: false, code: 'INVALID_DOMAIN_RANGE', message: `Invalid string length range in "${s}"`, fix_hint: 'Use non-negative integer bounds: str(1..32).' };
    }
    const minLen = Number(rm[1]);
    const maxLen = Number(rm[2]);
    const charset = parts[1] ? parts[1].replace(/^['"]|['"]$/g, '') : 'ascii';
    return normalizeDomainObject({ kind: 'str', minLen, maxLen, charset });
  }
  if (fn === 'list' || fn === 'array') {
    const parts = splitTopLevelCommas(inner);
    if (!parts || parts.length !== 2) {
      return { ok: false, code: 'INVALID_DOMAIN', message: `Malformed list() domain "${s}"`, fix_hint: 'Use list(<itemDomain>, minLen..maxLen).' };
    }
    const itemRes = parseDomainSpec(parts[0], depth + 1);
    if (!itemRes.ok) return itemRes;
    const rm = /^(\d+)\s*\.\.\s*(\d+)$/.exec(parts[1]);
    if (!rm) {
      return { ok: false, code: 'INVALID_DOMAIN_RANGE', message: `Invalid list length range in "${s}"`, fix_hint: 'Use list(int(0..10), 1..8).' };
    }
    return normalizeDomainObject({ kind: 'list', item: itemRes.spec, minLen: Number(rm[1]), maxLen: Number(rm[2]) }, depth);
  }
  if (fn === 'delta') {
    const parts = splitTopLevelCommas(inner);
    if (!parts || parts.length !== 2) {
      return { ok: false, code: 'INVALID_DOMAIN', message: `Malformed delta() domain "${s}"`, fix_hint: 'Use delta(int(0..100), 1) or delta(num(0..10), step=0.5).' };
    }
    const baseRes = parseDomainSpec(parts[0], depth + 1);
    if (!baseRes.ok) return baseRes;
    const stepRaw = parts[1].replace(/^step\s*=\s*/i, '');
    const step = Number(stepRaw);
    return normalizeDomainObject({ kind: 'delta', base: baseRes.spec, step }, depth);
  }
  return {
    ok: false,
    code: 'UNKNOWN_DOMAIN_KIND',
    message: `Unknown domain kind "${fn}"`,
    fix_hint: 'Use int, num, oneof, str, bool, list, or delta.',
  };
}

function parseStrictFiniteNumber(val) {
  if (typeof val === 'number') {
    return Number.isFinite(val) ? { ok: true, value: Object.is(val, -0) ? 0 : val } : { ok: false, nonFinite: true };
  }
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!trimmed) return { ok: false, nonFinite: false };
    const n = Number(trimmed);
    return Number.isFinite(n) ? { ok: true, value: Object.is(n, -0) ? 0 : n } : { ok: false, nonFinite: true };
  }
  return { ok: false, nonFinite: false };
}

function normalizeDomainObject(raw, depth = 0) {
  if (depth > MAX_DOMAIN_DEPTH) {
    return {
      ok: false,
      code: 'DOMAIN_TOO_DEEP',
      message: `Domain nesting depth exceeds maximum of ${MAX_DOMAIN_DEPTH}`,
      fix_hint: 'Reduce nesting in list()/delta() domain specifications.',
    };
  }
  const kind = String(raw?.kind || '').toLowerCase();
  if (kind === 'bool' || kind === 'boolean') {
    return { ok: true, spec: { kind: 'bool' } };
  }
  if (kind === 'int' || kind === 'num' || kind === 'float') {
    const minRes = parseStrictFiniteNumber(raw.min);
    const maxRes = parseStrictFiniteNumber(raw.max);
    if (!minRes.ok || !maxRes.ok) {
      return {
        ok: false,
        code: minRes.nonFinite || maxRes.nonFinite ? 'NON_FINITE_BOUND' : 'INVALID_DOMAIN_RANGE',
        message: `${kind} domain requires finite numeric min and max`,
        fix_hint: 'Set finite numeric min < max (null/empty strings are rejected).',
      };
    }
    const min = minRes.value;
    const max = maxRes.value;
    if (kind === 'int' && (!Number.isInteger(min) || !Number.isInteger(max))) {
      return { ok: false, code: 'INVALID_DOMAIN_RANGE', message: 'int domain requires integer min and max', fix_hint: 'Use integers for int() or switch to num().' };
    }
    if (min >= max) {
      return {
        ok: false,
        code: 'DEGENERATE_DOMAIN',
        message: `${kind} domain min (${min}) must be strictly less than max (${max})`,
        fix_hint: 'Widen the domain so cardinality >= 2 (single-point domains are forbidden).',
      };
    }
    return { ok: true, spec: { kind: kind === 'int' ? 'int' : 'num', min, max } };
  }
  if (kind === 'oneof' || kind === 'enum') {
    if (!Array.isArray(raw.values) || raw.values.length < 2) {
      return {
        ok: false,
        code: 'DEGENERATE_DOMAIN',
        message: 'oneof domain requires at least 2 distinct values',
        fix_hint: 'Provide >= 2 distinct values to avoid single-point assertions.',
      };
    }
    const seen = new Set();
    const dedup = [];
    for (const v of raw.values) {
      if (typeof v === 'number' && !Number.isFinite(v)) {
        return { ok: false, code: 'NON_FINITE_BOUND', message: 'oneof values cannot contain NaN or Infinity', fix_hint: 'Use finite values.' };
      }
      const key = canonicalizeJson(v);
      if (!seen.has(key)) {
        seen.add(key);
        dedup.push(v);
      }
    }
    if (dedup.length < 2) {
      return {
        ok: false,
        code: 'DEGENERATE_DOMAIN',
        message: 'oneof domain collapsed to fewer than 2 distinct values',
        fix_hint: 'Include at least 2 distinct values.',
      };
    }
    return { ok: true, spec: { kind: 'oneof', values: dedup } };
  }
  if (kind === 'str' || kind === 'string') {
    const minRes = raw.minLen === undefined ? { ok: true, value: 0 } : parseStrictFiniteNumber(raw.minLen);
    const maxRes = parseStrictFiniteNumber(raw.maxLen);
    if (
      !minRes.ok ||
      !maxRes.ok ||
      !Number.isInteger(minRes.value) ||
      !Number.isInteger(maxRes.value) ||
      minRes.value < 0 ||
      maxRes.value < 1 ||
      minRes.value > maxRes.value ||
      maxRes.value > MAX_DOMAIN_LEN
    ) {
      return {
        ok: false,
        code: 'INVALID_DOMAIN_RANGE',
        message: `Invalid str domain lengths (${raw.minLen}..${raw.maxLen})`,
        fix_hint: `Set integer 0 <= minLen <= maxLen <= ${MAX_DOMAIN_LEN} with maxLen >= 1.`,
      };
    }
    const charset = String(raw.charset || 'ascii').trim() || 'ascii';
    return { ok: true, spec: { kind: 'str', minLen: minRes.value, maxLen: maxRes.value, charset } };
  }
  if (kind === 'list' || kind === 'array') {
    const itemRes = parseDomainSpec(raw.item, depth + 1);
    if (!itemRes.ok) return itemRes;
    const minRes = raw.minLen === undefined ? { ok: true, value: 0 } : parseStrictFiniteNumber(raw.minLen);
    const maxRes = parseStrictFiniteNumber(raw.maxLen);
    if (
      !minRes.ok ||
      !maxRes.ok ||
      !Number.isInteger(minRes.value) ||
      !Number.isInteger(maxRes.value) ||
      minRes.value < 0 ||
      maxRes.value < 1 ||
      minRes.value > maxRes.value ||
      maxRes.value > MAX_DOMAIN_LEN
    ) {
      return {
        ok: false,
        code: 'INVALID_DOMAIN_RANGE',
        message: `Invalid list domain lengths (${raw.minLen}..${raw.maxLen})`,
        fix_hint: `Set integer 0 <= minLen <= maxLen <= ${MAX_DOMAIN_LEN} with maxLen >= 1.`,
      };
    }
    return { ok: true, spec: { kind: 'list', item: itemRes.spec, minLen: minRes.value, maxLen: maxRes.value } };
  }
  if (kind === 'delta') {
    const baseRes = parseDomainSpec(raw.base, depth + 1);
    if (!baseRes.ok) return baseRes;
    const stepRes = parseStrictFiniteNumber(raw.step);
    if (!stepRes.ok || stepRes.value === 0) {
      return { ok: false, code: 'DEGENERATE_DOMAIN', message: 'delta domain requires a non-zero finite step', fix_hint: 'Set a non-zero finite perturbation step.' };
    }
    return { ok: true, spec: { kind: 'delta', base: baseRes.spec, step: stepRes.value } };
  }
  return {
    ok: false,
    code: 'UNKNOWN_DOMAIN_KIND',
    message: `Unsupported domain kind "${kind}"`,
    fix_hint: 'Use int, num, oneof, str, bool, list, or delta.',
  };
}

function formatDomainSpec(spec) {
  switch (spec.kind) {
    case 'bool':
      return 'bool';
    case 'int':
      return `int(${spec.min}..${spec.max})`;
    case 'num':
      return `num(${spec.min}..${spec.max})`;
    case 'oneof':
      return `oneof(${spec.values.map((v) => (typeof v === 'string' ? JSON.stringify(v) : String(v))).join(', ')})`;
    case 'str':
      return spec.charset && spec.charset !== 'ascii'
        ? `str(${spec.minLen}..${spec.maxLen}, ${spec.charset})`
        : `str(${spec.minLen}..${spec.maxLen})`;
    case 'list':
      return `list(${formatDomainSpec(spec.item)}, ${spec.minLen}..${spec.maxLen})`;
    case 'delta':
      return `delta(${formatDomainSpec(spec.base)}, ${spec.step})`;
    default:
      return JSON.stringify(spec);
  }
}

// ---------------------------------------------------------------------------
// Sensor Parsing & Normalization
// ---------------------------------------------------------------------------

const PATH_REQUIRED_SENSOR_KINDS = new Set(['file', 'json', 'png', 'wav', 'sqlite']);
const VALID_HTTP_METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);

function parseSensorSpec(name, rawSpec) {
  if (rawSpec && typeof rawSpec === 'object' && !Array.isArray(rawSpec)) {
    const kind = String(rawSpec.kind || '').toLowerCase();
    if (!VALID_SENSOR_KINDS.has(kind)) {
      return { ok: false, code: 'UNKNOWN_SENSOR_KIND', message: `Unknown sensor kind "${kind}" on sensor "${name}"`, fix_hint: `Use one of: ${[...VALID_SENSOR_KINDS].join(', ')}.` };
    }
    const clean = { kind };
    for (const [k, v] of Object.entries(rawSpec)) {
      if (k === 'kind' || v === undefined) continue;
      clean[k] = v;
    }
    if (PATH_REQUIRED_SENSOR_KINDS.has(kind)) {
      if (typeof clean.path !== 'string' || !clean.path.trim()) {
        return {
          ok: false,
          code: 'INVALID_SENSOR',
          message: `Sensor "${name}" of kind "${kind}" requires a non-empty string path`,
          fix_hint: 'Provide a repo-relative file path string on sensor.path.',
        };
      }
      if (!isSafeRepoRelPath(clean.path) || normRelPath(clean.path) === '.') {
        return { ok: false, code: 'PATH_ESCAPE', message: `Sensor "${name}" path escapes sandbox: ${clean.path}`, fix_hint: 'Use a relative file path inside the workspace.' };
      }
      clean.path = normRelPath(clean.path);
    } else if (clean.path !== undefined) {
      if (typeof clean.path !== 'string' || !isSafeRepoRelPath(clean.path)) {
        return { ok: false, code: 'PATH_ESCAPE', message: `Sensor "${name}" has invalid or escaping path`, fix_hint: 'Use a relative path string inside the workspace.' };
      }
      clean.path = normRelPath(clean.path);
    }
    if (kind === 'fs' && clean.target !== undefined) {
      if (typeof clean.target !== 'string' || !isSafeRepoRelPath(clean.target)) {
        return { ok: false, code: 'PATH_ESCAPE', message: `Sensor "${name}" fs target escapes sandbox: ${clean.target}`, fix_hint: 'Use a relative path inside the workspace.' };
      }
      clean.target = normRelPath(clean.target);
    }
    if (kind === 'http') {
      for (const forbiddenOpt of ['allow_net', 'allowNet']) {
        if (Object.hasOwn(clean, forbiddenOpt)) {
          return {
            ok: false,
            code: 'FORBIDDEN_SENSOR_OPTION',
            message: `HTTP sensor "${name}" cannot set host-controlled option "${forbiddenOpt}" inside a contract`,
            fix_hint: 'Configure network policy only via target.allow_net or trusted caller options.',
          };
        }
      }
      const rawUrl = clean.url ?? clean.target;
      if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
        return {
          ok: false,
          code: 'INVALID_SENSOR',
          message: `HTTP sensor "${name}" requires a non-empty http:// or https:// url`,
          fix_hint: 'Provide a loopback HTTP URL, e.g. http("http://127.0.0.1:8080/health").',
        };
      }
      const trimmedUrl = rawUrl.trim();
      let parsedUrl;
      try {
        parsedUrl = new URL(trimmedUrl);
      } catch {
        return {
          ok: false,
          code: 'HTTP_INVALID_URL',
          message: `Malformed HTTP URL on sensor "${name}": ${trimmedUrl}`,
          fix_hint: 'Provide a valid loopback http:// or https:// URL.',
        };
      }
      if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
        return {
          ok: false,
          code: 'HTTP_INVALID_URL',
          message: `Unsupported HTTP sensor URL scheme "${parsedUrl.protocol}" on sensor "${name}"`,
          fix_hint: 'Use http:// or https:// on a loopback address.',
        };
      }
      clean.url = trimmedUrl;
      if (clean.method !== undefined) {
        const method = String(clean.method || '').trim().toUpperCase();
        if (!VALID_HTTP_METHODS.has(method)) {
          return {
            ok: false,
            code: 'HTTP_INVALID_METHOD',
            message: `Unsupported HTTP method "${clean.method}" on sensor "${name}"`,
            fix_hint: `Use one of: ${[...VALID_HTTP_METHODS].join(', ')}.`,
          };
        }
        clean.method = method;
      }
      if (clean.headers !== undefined) {
        if (!clean.headers || typeof clean.headers !== 'object' || Array.isArray(clean.headers)) {
          return {
            ok: false,
            code: 'INVALID_SENSOR',
            message: `HTTP sensor "${name}" headers must be an object`,
            fix_hint: 'Provide headers as a key/value object of strings.',
          };
        }
        const normHeaders = {};
        for (const [hk, hv] of Object.entries(clean.headers)) {
          if (!hk || FORBIDDEN_IDENTIFIERS.has(hk) || /[\r\n]/.test(hk)) {
            return {
              ok: false,
              code: 'INVALID_SENSOR',
              message: `HTTP sensor "${name}" has invalid header name "${hk}"`,
              fix_hint: 'Use standard HTTP header names without CR/LF or prototype keys.',
            };
          }
          const sv = String(hv ?? '');
          if (/[\r\n]/.test(sv)) {
            return {
              ok: false,
              code: 'INVALID_SENSOR',
              message: `HTTP sensor "${name}" header "${hk}" contains CR/LF characters`,
              fix_hint: 'Remove newline characters from HTTP header values.',
            };
          }
          normHeaders[hk] = sv;
        }
        clean.headers = normHeaders;
      }
      if (clean.query !== undefined && (typeof clean.query !== 'string' || !clean.query.trim())) {
        return {
          ok: false,
          code: 'INVALID_SENSOR',
          message: `HTTP sensor "${name}" query must be a non-empty string`,
          fix_hint: 'Use a JSON path selector like "$.total" or omit query.',
        };
      }
      for (const numField of ['max_bytes', 'timeout_ms', 'max_redirects']) {
        if (clean[numField] !== undefined) {
          const n = Number(clean[numField]);
          const minVal = numField === 'max_redirects' ? 0 : 1;
          if (!Number.isFinite(n) || n < minVal) {
            return {
              ok: false,
              code: 'INVALID_SENSOR',
              message: `HTTP sensor "${name}" ${numField} must be a finite number >= ${minVal}`,
              fix_hint: `Provide a valid numeric ${numField} value.`,
            };
          }
          clean[numField] = Math.trunc(n);
        }
      }
    }
    if (kind === 'cdp') {
      for (const forbiddenOpt of ['browser_path', 'browserPath', 'ws_url', 'wsUrl', 'allow_net', 'allowNet']) {
        if (Object.hasOwn(clean, forbiddenOpt)) {
          return {
            ok: false,
            code: 'FORBIDDEN_SENSOR_OPTION',
            message: `CDP sensor "${name}" cannot set host-controlled option "${forbiddenOpt}" inside a contract`,
            fix_hint: 'Configure browserPath, wsUrl, or network policy only from the trusted caller/target.',
          };
        }
      }
      const rawUrl = clean.url ?? clean.target;
      if (rawUrl !== undefined) {
        if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
          return { ok: false, code: 'INVALID_SENSOR', message: `CDP sensor "${name}" target/url must be a non-empty string`, fix_hint: 'Pass a repo-relative HTML path, loopback URL, data: URL, or about:blank.' };
        }
        const trimmedUrl = rawUrl.trim();
        if (/^file:/i.test(trimmedUrl)) {
          return {
            ok: false,
            code: 'PATH_ESCAPE',
            message: `CDP sensor "${name}" cannot use raw file:// URLs in contract: ${trimmedUrl}`,
            fix_hint: 'Use a repo-relative file path (or seed:<rel>) instead of file://.',
          };
        }
        if (/^https?:/i.test(trimmedUrl)) {
          try {
            new URL(trimmedUrl);
          } catch {
            return { ok: false, code: 'CDP_INVALID_URL', message: `Malformed CDP URL on sensor "${name}": ${trimmedUrl}`, fix_hint: 'Provide a valid loopback http:// URL.' };
          }
        } else if (!/^(?:data:|about:blank$)/i.test(trimmedUrl)) {
          const colonIdx = trimmedUrl.indexOf(':');
          const prefixBeforeColon = colonIdx > 1 ? trimmedUrl.slice(0, colonIdx) : '';
          if (
            colonIdx > 1 &&
            prefixBeforeColon.toLowerCase() !== 'seed' &&
            !prefixBeforeColon.includes('/') &&
            !prefixBeforeColon.includes('\\')
          ) {
            return {
              ok: false,
              code: 'CDP_INVALID_URL',
              message: `Unsupported CDP URL scheme on sensor "${name}": ${trimmedUrl}`,
              fix_hint: 'Use a loopback HTTP URL, data URL, about:blank, or a repo-relative path.',
            };
          }
          const checkRel = trimmedUrl.startsWith('seed:') ? trimmedUrl.slice('seed:'.length) : trimmedUrl;
          if (!isSafeRepoRelPath(checkRel) || normRelPath(checkRel) === '.') {
            return { ok: false, code: 'PATH_ESCAPE', message: `CDP sensor "${name}" path escapes sandbox: ${trimmedUrl}`, fix_hint: 'Use a safe repo-relative path inside the workspace or seed directory.' };
          }
        }
      }
    }
    return { ok: true, sensor: clean };
  }
  if (typeof rawSpec !== 'string' || !rawSpec.trim()) {
    return { ok: false, code: 'INVALID_SENSOR', message: `Empty sensor spec for "${name}"`, fix_hint: 'Use stdout, stderr, exit_code, file(path), json(path, $.field), regex(source, /pat/), or sqlite(path, "SQL").' };
  }
  const s = rawSpec.trim();
  const m = /^([a-zA-Z_][a-zA-Z0-9_]*)(?:\((.*)\))?$/.exec(s);
  if (!m) {
    return { ok: false, code: 'INVALID_SENSOR', message: `Malformed sensor spec "${s}"`, fix_hint: 'Use kind or kind(arg1, arg2).' };
  }
  const kind = m[1].toLowerCase();
  if (!VALID_SENSOR_KINDS.has(kind)) {
    return { ok: false, code: 'UNKNOWN_SENSOR_KIND', message: `Unknown sensor kind "${kind}"`, fix_hint: `Use one of: ${[...VALID_SENSOR_KINDS].join(', ')}.` };
  }
  const inner = m[2] !== undefined ? m[2].trim() : '';
  if (m[2] !== undefined && !inner) {
    return { ok: false, code: 'EMPTY_SENSOR_ARGS', message: `Empty parentheses in sensor "${s}"`, fix_hint: 'Omit parentheses or pass required sensor arguments.' };
  }
  if (!inner) {
    if (kind === 'http' || PATH_REQUIRED_SENSOR_KINDS.has(kind)) {
      return parseSensorSpec(name, { kind });
    }
    return { ok: true, sensor: { kind } };
  }
  const parts = splitTopLevelCommas(inner);
  if (!parts || parts.some((p) => !p)) {
    return { ok: false, code: 'INVALID_SENSOR', message: `Malformed sensor arguments in "${s}"`, fix_hint: 'Provide valid comma-separated arguments.' };
  }
  const unquote = (x) => {
    const r = parseScalarLiteral(x);
    return r.ok ? String(r.value) : x;
  };
  if (kind === 'http') {
    const first = unquote(parts[0]);
    if (parts.length >= 2 && VALID_HTTP_METHODS.has(first.toUpperCase()) && /^https?:/i.test(unquote(parts[1]).trim())) {
      const spec = { kind, method: first.toUpperCase(), url: unquote(parts[1]) };
      if (parts[2]) spec.query = unquote(parts[2]);
      return parseSensorSpec(name, spec);
    }
    const spec = { kind, url: first };
    if (parts[1]) spec.query = unquote(parts[1]);
    return parseSensorSpec(name, spec);
  }
  if (kind === 'file' || kind === 'png' || kind === 'wav') {
    return parseSensorSpec(name, { kind, path: unquote(parts[0]) });
  }
  if (kind === 'json') {
    const spec = { kind, path: unquote(parts[0]) };
    if (parts[1]) spec.query = unquote(parts[1]);
    return parseSensorSpec(name, spec);
  }
  if (kind === 'regex') {
    if (parts.length < 2) {
      return { ok: false, code: 'INVALID_SENSOR', message: `regex sensor "${name}" requires (source, pattern)`, fix_hint: 'Example: regex(stdout, "total=(\\\\d+)")' };
    }
    return parseSensorSpec(name, { kind, source: unquote(parts[0]), pattern: unquote(parts[1]) });
  }
  if (kind === 'sqlite') {
    if (parts.length < 2) {
      return { ok: false, code: 'INVALID_SENSOR', message: `sqlite sensor "${name}" requires (dbPath, query)`, fix_hint: 'Example: sqlite(seed/app.db, "SELECT count(*) FROM t")' };
    }
    return parseSensorSpec(name, { kind, path: unquote(parts[0]), query: unquote(parts[1]) });
  }
  return parseSensorSpec(name, { kind, target: unquote(parts[0]), ...(parts.length > 1 ? { args: parts.slice(1).map(unquote) } : {}) });
}

function formatSensorSpec(sensor) {
  const { kind } = sensor;
  if (kind === 'stdout' || kind === 'stderr' || kind === 'exit_code') return kind;
  if ((kind === 'file' || kind === 'png' || kind === 'wav') && sensor.path) {
    return `${kind}(${JSON.stringify(sensor.path)})`;
  }
  if (kind === 'json' && sensor.path) {
    return sensor.query ? `json(${JSON.stringify(sensor.path)}, ${JSON.stringify(sensor.query)})` : `json(${JSON.stringify(sensor.path)})`;
  }
  if (kind === 'regex' && sensor.source && sensor.pattern) {
    return `regex(${JSON.stringify(sensor.source)}, ${JSON.stringify(sensor.pattern)})`;
  }
  if (kind === 'sqlite' && sensor.path && sensor.query) {
    return `sqlite(${JSON.stringify(sensor.path)}, ${JSON.stringify(sensor.query)})`;
  }
  if (kind === 'http' && (sensor.url || sensor.target)) {
    const u = sensor.url || sensor.target;
    const method = sensor.method ? String(sensor.method).toUpperCase() : 'GET';
    if (method !== 'GET') {
      return sensor.query
        ? `http(${JSON.stringify(method)}, ${JSON.stringify(u)}, ${JSON.stringify(sensor.query)})`
        : `http(${JSON.stringify(method)}, ${JSON.stringify(u)})`;
    }
    return sensor.query ? `http(${JSON.stringify(u)}, ${JSON.stringify(sensor.query)})` : `http(${JSON.stringify(u)})`;
  }
  if (sensor.target) {
    const args = Array.isArray(sensor.args) ? [sensor.target, ...sensor.args] : [sensor.target];
    return `${kind}(${args.map((a) => JSON.stringify(a)).join(', ')})`;
  }
  return kind;
}

// ---------------------------------------------------------------------------
// Holonomy Compact Parsing
// ---------------------------------------------------------------------------

function splitArrowChain(raw) {
  const parts = String(raw || '').split(/\s*->\s*/).map((s) => s.trim());
  if (!parts.length || parts.some((p) => !p)) return null;
  return parts;
}

function parseHolonomyExpr(id, explicitKind, exprRaw) {
  if (explicitKind && !VALID_HOLONOMY_KINDS.has(explicitKind)) {
    return {
      ok: false,
      code: 'INVALID_HOLONOMY_KIND',
      message: `Unknown holonomy kind "${explicitKind}" on "${id}"`,
      fix_hint: `Use one of: ${[...VALID_HOLONOMY_KINDS].join(', ')}.`,
    };
  }
  const expr = String(exprRaw || '').trim();
  if (!expr) {
    return { ok: false, code: 'VACUOUS_HOLONOMY', message: `Empty holonomy specification for "${id}"`, fix_hint: 'Provide a closed loop (a -> b == id), commuting diamond (a -> b == b -> a), or conserve(obs) across a -> b.' };
  }
  // Conservation shorthand: conserve(<observable>) across step1 -> step2 [tol=<n>]
  const consMatch = /^conserve\(([^)]+)\)\s+across\s+(.+?)(?:\s+tol=([^\s]+))?$/i.exec(expr);
  if (consMatch) {
    if (explicitKind && explicitKind !== 'conserve') {
      return { ok: false, code: 'INVALID_HOLONOMY', message: `Holonomy "${id}" uses conserve(...) syntax with conflicting kind "${explicitKind}"`, fix_hint: 'Use [conserve] or omit the kind bracket.' };
    }
    const observable = consMatch[1].trim();
    const steps = splitArrowChain(consMatch[2]);
    const tol = consMatch[3] !== undefined ? Number(consMatch[3]) : 0;
    if (!Number.isFinite(tol) || tol < 0) {
      return { ok: false, code: 'INVALID_TOLERANCE', message: `Holonomy "${id}" tol must be a finite number >= 0, got "${consMatch[3]}"`, fix_hint: 'Use a finite non-negative tolerance, e.g. tol=0 or tol=0.001.' };
    }
    if (!observable || !steps) {
      return { ok: false, code: 'INVALID_HOLONOMY', message: `Malformed conserve holonomy "${id}"`, fix_hint: 'Use: conserve(balance) across debit -> credit' };
    }
    return { ok: true, entry: { id, kind: 'conserve', observable, steps, tolerance: Object.is(tol, -0) ? 0 : tol } };
  }

  let body = expr;
  let tolerance = 0;
  const tolMatch = /\s+tol=([^\s]+)$/.exec(body);
  if (tolMatch) {
    tolerance = Number(tolMatch[1]);
    if (!Number.isFinite(tolerance) || tolerance < 0) {
      return { ok: false, code: 'INVALID_TOLERANCE', message: `Holonomy "${id}" tol must be a finite number >= 0, got "${tolMatch[1]}"`, fix_hint: 'Use a finite non-negative tolerance, e.g. tol=0 or tol=0.001.' };
    }
    tolerance = Object.is(tolerance, -0) ? 0 : tolerance;
    body = body.slice(0, tolMatch.index).trim();
  }

  const eqParts = body.split(/\s*==\s*/);
  if (eqParts.length !== 2 || !eqParts[0].trim() || !eqParts[1].trim()) {
    return {
      ok: false,
      code: 'INVALID_HOLONOMY',
      message: `Holonomy "${id}" must compare two paths with "==" (or use "conserve(...) across ...")`,
      fix_hint: 'Example: holonomy roundtrip: push -> pop == id',
    };
  }
  const lhs = splitArrowChain(eqParts[0]);
  const rhsRaw = eqParts[1].trim();
  if (!lhs) {
    return { ok: false, code: 'INVALID_HOLONOMY', message: `Empty step in holonomy "${id}" left-hand path`, fix_hint: 'Separate non-empty steps with "->".' };
  }
  if (rhsRaw === 'id' || rhsRaw === 'identity' || rhsRaw === 'S0') {
    if (explicitKind && explicitKind !== 'loop') {
      return {
        ok: false,
        code: 'INVALID_HOLONOMY',
        message: `Holonomy "${id}" uses "== ${rhsRaw}" loop syntax with conflicting kind "${explicitKind}"`,
        fix_hint: 'Use [loop] (or omit kind) for "== id" closed loops.',
      };
    }
    return { ok: true, entry: { id, kind: 'loop', steps: lhs, tolerance } };
  }
  const rhs = splitArrowChain(rhsRaw);
  if (!rhs) {
    return { ok: false, code: 'INVALID_HOLONOMY', message: `Empty step in holonomy "${id}" right-hand path`, fix_hint: 'Separate non-empty steps with "->".' };
  }
  if (explicitKind === 'loop' || explicitKind === 'conserve') {
    return {
      ok: false,
      code: 'INVALID_HOLONOMY',
      message: `Holonomy "${id}" uses two-path comparison with conflicting kind "${explicitKind}"`,
      fix_hint: 'Use [diamond] or [idempotent] for two-path comparisons.',
    };
  }
  if (explicitKind === 'idempotent' || (!explicitKind && lhs.length === 2 && rhs.length === 1 && lhs[0] === lhs[1] && lhs[0] === rhs[0])) {
    return { ok: true, entry: { id, kind: 'idempotent', steps: rhs, tolerance } };
  }
  return { ok: true, entry: { id, kind: 'diamond', pathA: lhs, pathB: rhs, tolerance } };
}

function formatHolonomyEntry(h) {
  const tolSuffix = h.tolerance ? ` tol=${h.tolerance}` : '';
  if (h.kind === 'conserve') {
    return `holonomy ${h.id}: conserve(${h.observable}) across ${h.steps.join(' -> ')}${tolSuffix}`;
  }
  if (h.kind === 'loop') {
    return `holonomy ${h.id}: ${h.steps.join(' -> ')} == id${tolSuffix}`;
  }
  if (h.kind === 'idempotent') {
    const chain = h.steps.join(' -> ');
    return `holonomy ${h.id} [idempotent]: ${chain} -> ${chain} == ${chain}${tolSuffix}`;
  }
  return `holonomy ${h.id} [diamond]: ${h.pathA.join(' -> ')} == ${h.pathB.join(' -> ')}${tolSuffix}`;
}

// ---------------------------------------------------------------------------
// Sigma Compact DSL Parser & Formatter
// ---------------------------------------------------------------------------

export function parseSigmaCompact(text) {
  if (typeof text !== 'string' || !text.trim()) {
    return {
      ok: false,
      code: 'EMPTY_SIGMA',
      errors: [{ code: 'EMPTY_SIGMA', line: 1, message: 'Sigma Compact DSL input is empty', fix_hint: 'Start with "sigma v1 <id>" followed by target, domain, and law/holonomy lines.' }],
    };
  }
  const errors = [];
  const sigma = {
    version: null,
    id: null,
    target: { cmd: null, cwd: '.', runtime: 'auto', sources: [], env: {}, timeout_ms: DEFAULT_STOKES_TIMEOUT_MS, allow_net: false },
    domain: {},
    sensors: {},
    laws: [],
    holonomy: [],
  };
  const seenLaws = new Set();
  const seenHolonomy = new Set();

  const lines = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  for (let idx = 0; idx < lines.length; idx++) {
    const lineNo = idx + 1;
    const rawLine = lines[idx].trim();
    if (!rawLine || rawLine.startsWith('#')) continue;

    const firstSpace = rawLine.search(/\s/);
    const directive = (firstSpace === -1 ? rawLine : rawLine.slice(0, firstSpace)).toLowerCase();
    const rest = firstSpace === -1 ? '' : rawLine.slice(firstSpace).trim();

    if (directive === 'sigma') {
      if (sigma.id !== null) {
        errors.push({ code: 'DUPLICATE_HEADER', line: lineNo, message: 'Duplicate "sigma" header', fix_hint: 'Declare "sigma v1 <id>" once at the top.' });
        continue;
      }
      const m = /^(?:v(\d+)\s+)?([^\s]+)$/.exec(rest);
      if (!m) {
        errors.push({ code: 'INVALID_HEADER', line: lineNo, message: `Invalid sigma header: "${rawLine}"`, fix_hint: 'Use: sigma v1 <contract-id>' });
        continue;
      }
      const ver = m[1] ? Number(m[1]) : SIGMA_SCHEMA_VERSION;
      if (ver !== SIGMA_SCHEMA_VERSION) {
        errors.push({ code: 'UNSUPPORTED_VERSION', line: lineNo, message: `Unsupported sigma version v${ver}`, fix_hint: `Use sigma v${SIGMA_SCHEMA_VERSION} <id>.` });
        continue;
      }
      sigma.version = ver;
      sigma.id = m[2];
      continue;
    }

    if (directive === 'desc' || directive === 'description') {
      if (!rest) {
        errors.push({ code: 'EMPTY_DIRECTIVE', line: lineNo, message: 'Empty description directive', fix_hint: 'Provide a short contract description.' });
        continue;
      }
      sigma.description = rest;
      continue;
    }

    if (directive === 'target') {
      const tok = tokenizeCommand(rest);
      if (!tok.ok) {
        errors.push({ code: tok.code, line: lineNo, message: tok.message, fix_hint: tok.fix_hint });
        continue;
      }
      sigma.target.cmd = tok.argv;
      sigma.target.runtime = inferRuntimeFromArgv(tok.argv);
      continue;
    }

    if (directive === 'cwd') {
      if (!rest) {
        errors.push({ code: 'EMPTY_DIRECTIVE', line: lineNo, message: 'Empty cwd directive', fix_hint: 'Provide a repo-relative directory.' });
        continue;
      }
      sigma.target.cwd = normRelPath(rest);
      continue;
    }

    if (directive === 'runtime') {
      const rt = rest.toLowerCase();
      if (!VALID_RUNTIMES.has(rt)) {
        errors.push({ code: 'INVALID_RUNTIME', line: lineNo, message: `Unknown runtime "${rest}"`, fix_hint: `Use one of: ${[...VALID_RUNTIMES].join(', ')}.` });
        continue;
      }
      sigma.target.runtime = rt;
      continue;
    }

    if (directive === 'seed' || directive === 'seed_dir') {
      if (!rest) {
        errors.push({ code: 'EMPTY_DIRECTIVE', line: lineNo, message: 'Empty seed_dir directive', fix_hint: 'Provide a repo-relative seed directory path.' });
        continue;
      }
      sigma.target.seed_dir = normRelPath(rest);
      continue;
    }

    if (directive === 'sources') {
      const items = rest.split(/[\s,]+/).map(normRelPath).filter(Boolean);
      if (!items.length) {
        errors.push({ code: 'EMPTY_DIRECTIVE', line: lineNo, message: 'Empty sources directive', fix_hint: 'List one or more repo-relative source file paths.' });
        continue;
      }
      sigma.target.sources.push(...items);
      continue;
    }

    if (directive === 'timeout' || directive === 'timeout_ms') {
      const ms = Number(rest);
      if (!Number.isFinite(ms) || !Number.isInteger(ms)) {
        errors.push({ code: 'INVALID_TIMEOUT', line: lineNo, message: `Invalid timeout "${rest}"`, fix_hint: `Provide an integer in ${MIN_STOKES_TIMEOUT_MS}..${MAX_STOKES_TIMEOUT_MS}.` });
        continue;
      }
      sigma.target.timeout_ms = ms;
      continue;
    }

    if (directive === 'allow_net') {
      if (rest !== 'true' && rest !== 'false') {
        errors.push({ code: 'INVALID_BOOL', line: lineNo, message: `allow_net must be true or false, got "${rest}"`, fix_hint: 'Use allow_net false or allow_net true.' });
        continue;
      }
      sigma.target.allow_net = rest === 'true';
      continue;
    }

    if (directive === 'env') {
      const eq = rest.indexOf('=');
      if (eq <= 0) {
        errors.push({ code: 'INVALID_ENV', line: lineNo, message: `Malformed env directive "${rest}"`, fix_hint: 'Use: env KEY=VALUE' });
        continue;
      }
      const k = rest.slice(0, eq).trim();
      const v = rest.slice(eq + 1).trim();
      if (!isValidEnvKey(k)) {
        errors.push({ code: 'INVALID_ENV', line: lineNo, message: `Invalid environment variable name "${k}"`, fix_hint: 'Use an identifier matching [A-Za-z_][A-Za-z0-9_]*.' });
        continue;
      }
      if (isForbiddenEnvKey(k)) {
        errors.push({ code: 'FORBIDDEN_ENV_KEY', line: lineNo, message: `Contract env must never declare "${k}"`, fix_hint: `Remove ${k} from env directives.` });
        continue;
      }
      sigma.target.env[k] = v;
      continue;
    }

    if (directive === 'domain') {
      const colon = rest.indexOf(':');
      if (colon <= 0) {
        errors.push({ code: 'INVALID_DOMAIN', line: lineNo, message: `Malformed domain line "${rawLine}"`, fix_hint: 'Use: domain <name>: int(0..100)' });
        continue;
      }
      const name = rest.slice(0, colon).trim();
      const specRaw = rest.slice(colon + 1).trim();
      if (!isValidIdent(name)) {
        errors.push({ code: 'INVALID_IDENTIFIER', line: lineNo, message: `Invalid domain name "${name}"`, fix_hint: 'Use a safe identifier matching [A-Za-z_][A-Za-z0-9_.-]* (not __proto__/constructor/prototype).' });
        continue;
      }
      if (Object.hasOwn(sigma.domain, name)) {
        errors.push({ code: 'DUPLICATE_DOMAIN', line: lineNo, message: `Duplicate domain "${name}"`, fix_hint: 'Each domain variable name must be unique.' });
        continue;
      }
      const parsed = parseDomainSpec(specRaw);
      if (!parsed.ok) {
        errors.push({ code: parsed.code, line: lineNo, message: parsed.message, fix_hint: parsed.fix_hint });
        continue;
      }
      sigma.domain[name] = parsed.spec;
      continue;
    }

    if (directive === 'sensor') {
      const colon = rest.indexOf(':');
      if (colon <= 0) {
        errors.push({ code: 'INVALID_SENSOR', line: lineNo, message: `Malformed sensor line "${rawLine}"`, fix_hint: 'Use: sensor <name>: stdout | file(path) | sqlite(path, "SQL")' });
        continue;
      }
      const name = rest.slice(0, colon).trim();
      const specRaw = rest.slice(colon + 1).trim();
      if (!isValidIdent(name)) {
        errors.push({ code: 'INVALID_IDENTIFIER', line: lineNo, message: `Invalid sensor name "${name}"`, fix_hint: 'Use a safe identifier matching [A-Za-z_][A-Za-z0-9_.-]* (not __proto__/constructor/prototype).' });
        continue;
      }
      if (Object.hasOwn(sigma.sensors, name)) {
        errors.push({ code: 'DUPLICATE_SENSOR', line: lineNo, message: `Duplicate sensor "${name}"`, fix_hint: 'Each sensor name must be unique.' });
        continue;
      }
      const parsed = parseSensorSpec(name, specRaw);
      if (!parsed.ok) {
        errors.push({ code: parsed.code, line: lineNo, message: parsed.message, fix_hint: parsed.fix_hint });
        continue;
      }
      sigma.sensors[name] = parsed.sensor;
      continue;
    }

    if (directive === 'law') {
      const m = /^([A-Za-z_][A-Za-z0-9_.-]*)(?:\s+\[([A-Za-z0-9_-]+)\])?\s*:\s*(.*)$/.exec(rest);
      if (!m) {
        errors.push({ code: 'INVALID_LAW', line: lineNo, message: `Malformed law line "${rawLine}"`, fix_hint: 'Use: law <name> [<kind>]: <relational expression>' });
        continue;
      }
      const [, name, kindRaw, expr] = m;
      if (!isValidIdent(name)) {
        errors.push({ code: 'INVALID_IDENTIFIER', line: lineNo, message: `Invalid law name "${name}"`, fix_hint: 'Use a safe identifier (not __proto__/constructor/prototype).' });
        continue;
      }
      if (seenLaws.has(name)) {
        errors.push({ code: 'DUPLICATE_LAW', line: lineNo, message: `Duplicate law "${name}"`, fix_hint: 'Give each law a unique identifier.' });
        continue;
      }
      seenLaws.add(name);
      sigma.laws.push({
        id: name,
        kind: (kindRaw || 'differential').toLowerCase(),
        expr: expr.trim(),
      });
      continue;
    }

    if (directive === 'holonomy') {
      const m = /^([A-Za-z_][A-Za-z0-9_.-]*)(?:\s+\[([A-Za-z0-9_-]+)\])?\s*:\s*(.*)$/.exec(rest);
      if (!m) {
        errors.push({ code: 'INVALID_HOLONOMY', line: lineNo, message: `Malformed holonomy line "${rawLine}"`, fix_hint: 'Use: holonomy <name>: stepA -> stepB == id' });
        continue;
      }
      const [, name, kindRaw, expr] = m;
      if (!isValidIdent(name)) {
        errors.push({ code: 'INVALID_IDENTIFIER', line: lineNo, message: `Invalid holonomy name "${name}"`, fix_hint: 'Use a safe identifier (not __proto__/constructor/prototype).' });
        continue;
      }
      if (seenHolonomy.has(name)) {
        errors.push({ code: 'DUPLICATE_HOLONOMY', line: lineNo, message: `Duplicate holonomy "${name}"`, fix_hint: 'Give each holonomy loop a unique identifier.' });
        continue;
      }
      seenHolonomy.add(name);
      const parsed = parseHolonomyExpr(name, kindRaw ? kindRaw.toLowerCase() : null, expr);
      if (!parsed.ok) {
        errors.push({ code: parsed.code, line: lineNo, message: parsed.message, fix_hint: parsed.fix_hint });
        continue;
      }
      sigma.holonomy.push(parsed.entry);
      continue;
    }

    errors.push({
      code: 'UNKNOWN_DIRECTIVE',
      line: lineNo,
      message: `Unknown Sigma directive "${directive}"`,
      fix_hint: 'Supported directives: sigma, desc, target, cwd, runtime, seed, sources, timeout, allow_net, env, domain, sensor, law, holonomy.',
    });
  }

  if (errors.length) {
    return { ok: false, code: errors[0].code, errors };
  }
  return { ok: true, sigma };
}

export function formatSigmaCompact(rawSigma) {
  const norm = normalizeSigma(rawSigma);
  if (!norm.ok) {
    const err = new Error(norm.errors[0]?.message || 'Cannot format invalid Sigma contract');
    err.code = norm.code;
    err.errors = norm.errors;
    throw err;
  }
  const s = norm.sigma;
  const quoteArg = (a) => (/[\s"'\\]/.test(a) ? JSON.stringify(a) : a);
  const lines = [`sigma v${s.version} ${s.id}`];
  if (s.description) lines.push(`desc ${s.description}`);
  lines.push(`target ${s.target.cmd.map(quoteArg).join(' ')}`);
  if (s.target.cwd && s.target.cwd !== '.') lines.push(`cwd ${s.target.cwd}`);
  if (s.target.runtime && s.target.runtime !== inferRuntimeFromArgv(s.target.cmd)) {
    lines.push(`runtime ${s.target.runtime}`);
  }
  if (s.target.seed_dir) lines.push(`seed ${s.target.seed_dir}`);
  if (s.target.sources.length) lines.push(`sources ${s.target.sources.join(', ')}`);
  if (s.target.timeout_ms !== DEFAULT_STOKES_TIMEOUT_MS) lines.push(`timeout ${s.target.timeout_ms}`);
  if (s.target.allow_net) lines.push('allow_net true');
  for (const k of Object.keys(s.target.env).sort()) {
    lines.push(`env ${k}=${s.target.env[k]}`);
  }
  for (const k of Object.keys(s.domain).sort()) {
    lines.push(`domain ${k}: ${formatDomainSpec(s.domain[k])}`);
  }
  for (const k of Object.keys(s.sensors).sort()) {
    lines.push(`sensor ${k}: ${formatSensorSpec(s.sensors[k])}`);
  }
  for (const law of s.laws) {
    const kindPart = law.kind && law.kind !== 'differential' ? ` [${law.kind}]` : '';
    lines.push(`law ${law.id}${kindPart}: ${law.expr}`);
  }
  for (const h of s.holonomy) {
    lines.push(formatHolonomyEntry(h));
  }
  return `${lines.join('\n')}\n`;
}

// ---------------------------------------------------------------------------
// Normalization & Anti-Point-Assertion / Anti-Vacuity Validation
// ---------------------------------------------------------------------------

export function normalizeSigma(input) {
  let raw = input;
  if (typeof input === 'string') {
    const trimmed = input.trim();
    if (trimmed.startsWith('{')) {
      try {
        raw = JSON.parse(trimmed);
      } catch (err) {
        return {
          ok: false,
          code: 'INVALID_SIGMA_JSON',
          errors: [{ code: 'INVALID_SIGMA_JSON', path: '$', message: `Invalid Sigma JSON: ${err.message}`, fix_hint: 'Supply valid JSON or Sigma Compact DSL.' }],
        };
      }
    } else {
      const parsed = parseSigmaCompact(trimmed);
      if (!parsed.ok) return parsed;
      raw = parsed.sigma;
    }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      ok: false,
      code: 'INVALID_SIGMA',
      errors: [{ code: 'INVALID_SIGMA', path: '$', message: 'Sigma contract must be an object or Sigma Compact DSL string', fix_hint: 'Provide a Sigma object or Compact DSL string.' }],
    };
  }
  // Unwrap sealed manifest if someone passes { schema: 'foundry.stokes.seal.v1', sigma: {...} }
  if (raw.schema === SIGMA_SEAL_SCHEMA && raw.sigma && typeof raw.sigma === 'object') {
    raw = raw.sigma;
  }

  const errors = [];
  const version = raw.version ?? SIGMA_SCHEMA_VERSION;
  if (version !== SIGMA_SCHEMA_VERSION) {
    errors.push({ code: 'UNSUPPORTED_VERSION', path: 'version', message: `Unsupported Sigma version ${version}`, fix_hint: `Use version ${SIGMA_SCHEMA_VERSION}.` });
  }
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!VALID_ID_RE.test(id)) {
    errors.push({ code: 'INVALID_SIGMA_ID', path: 'id', message: `Invalid Sigma id "${id}"`, fix_hint: 'Use a non-empty id matching [A-Za-z0-9][A-Za-z0-9._:-]{0,127}.' });
  }

  // Target normalization
  const rawTarget = raw.target && typeof raw.target === 'object' && !Array.isArray(raw.target) ? raw.target : null;
  if (!rawTarget) {
    errors.push({ code: 'MISSING_TARGET', path: 'target', message: 'Sigma contract requires a target specification', fix_hint: 'Specify target.cmd pointing to a repository executable/script.' });
  }
  let cmdArgv = [];
  if (rawTarget) {
    const tok = tokenizeCommand(rawTarget.cmd);
    if (!tok.ok) {
      errors.push({ code: tok.code, path: 'target.cmd', message: tok.message, fix_hint: tok.fix_hint });
    } else {
      cmdArgv = tok.argv;
    }
  }

  const cwd = normRelPath(rawTarget?.cwd ?? '.');
  if (!isSafeRepoRelPath(cwd)) {
    errors.push({ code: 'PATH_ESCAPE', path: 'target.cwd', message: `target.cwd escapes repository root: ${rawTarget?.cwd}`, fix_hint: 'Use "." or a relative path inside the repository.' });
  }

  const runtime = String(rawTarget?.runtime || inferRuntimeFromArgv(cmdArgv)).toLowerCase();
  if (!VALID_RUNTIMES.has(runtime)) {
    errors.push({ code: 'INVALID_RUNTIME', path: 'target.runtime', message: `Invalid runtime "${runtime}"`, fix_hint: `Use one of: ${[...VALID_RUNTIMES].join(', ')}.` });
  }

  const rawSources = Array.isArray(rawTarget?.sources) ? rawTarget.sources : [];
  const sources = [];
  for (const s of rawSources) {
    const clean = normRelPath(s);
    if (!isSafeRepoRelPath(clean) || clean === '.') {
      errors.push({ code: 'PATH_ESCAPE', path: 'target.sources', message: `Invalid source path "${s}"`, fix_hint: 'Use repo-relative file paths without "..".' });
    } else {
      sources.push(clean);
    }
  }

  let seedDir = null;
  if (rawTarget?.seed_dir !== undefined && rawTarget?.seed_dir !== null && String(rawTarget.seed_dir).trim() !== '') {
    const cleanSeed = normRelPath(rawTarget.seed_dir);
    if (!isSafeRepoRelPath(cleanSeed) || cleanSeed === '.') {
      errors.push({ code: 'PATH_ESCAPE', path: 'target.seed_dir', message: `Invalid seed_dir "${rawTarget.seed_dir}"`, fix_hint: 'Use a repo-relative subdirectory for seed_dir.' });
    } else {
      seedDir = cleanSeed;
    }
  }

  const timeoutMs = rawTarget?.timeout_ms === undefined ? DEFAULT_STOKES_TIMEOUT_MS : Number(rawTarget.timeout_ms);
  if (!Number.isFinite(timeoutMs) || !Number.isInteger(timeoutMs) || timeoutMs < MIN_STOKES_TIMEOUT_MS || timeoutMs > MAX_STOKES_TIMEOUT_MS) {
    errors.push({
      code: 'INVALID_TIMEOUT',
      path: 'target.timeout_ms',
      message: `target.timeout_ms must be an integer in ${MIN_STOKES_TIMEOUT_MS}..${MAX_STOKES_TIMEOUT_MS}`,
      fix_hint: 'Choose a bounded integer timeout in milliseconds.',
    });
  }

  const env = {};
  if (rawTarget?.env && typeof rawTarget.env === 'object' && !Array.isArray(rawTarget.env)) {
    for (const k of Object.keys(rawTarget.env).sort()) {
      if (!isValidEnvKey(k)) {
        errors.push({
          code: 'INVALID_ENV',
          path: `target.env.${k}`,
          message: `Invalid environment variable key "${k}"`,
          fix_hint: 'Use keys matching [A-Za-z_][A-Za-z0-9_]* (not __proto__/constructor/prototype).',
        });
        continue;
      }
      if (isForbiddenEnvKey(k)) {
        errors.push({
          code: 'FORBIDDEN_ENV_KEY',
          path: `target.env.${k}`,
          message: `Contract target.env must never declare "${k}"`,
          fix_hint: `Remove ${k} from target.env.`,
        });
        continue;
      }
      env[k] = String(rawTarget.env[k] ?? '');
    }
  }

  // Domain normalization
  const domain = {};
  if (raw.domain !== undefined && raw.domain !== null) {
    if (typeof raw.domain !== 'object' || Array.isArray(raw.domain)) {
      errors.push({ code: 'INVALID_DOMAIN', path: 'domain', message: 'domain must be a key-value map of variable specs', fix_hint: 'Define named domains, e.g. { x: "int(0..100)" }.' });
    } else {
      for (const k of Object.keys(raw.domain).sort()) {
        if (!isValidIdent(k)) {
          errors.push({ code: 'INVALID_IDENTIFIER', path: `domain.${k}`, message: `Invalid domain identifier "${k}"`, fix_hint: 'Use valid variable identifiers.' });
          continue;
        }
        const res = parseDomainSpec(raw.domain[k]);
        if (!res.ok) {
          errors.push({ code: res.code, path: `domain.${k}`, message: res.message, fix_hint: res.fix_hint });
        } else {
          domain[k] = res.spec;
        }
      }
    }
  }

  // Sensors normalization
  const sensors = {};
  if (raw.sensors !== undefined && raw.sensors !== null) {
    if (typeof raw.sensors !== 'object' || Array.isArray(raw.sensors)) {
      errors.push({ code: 'INVALID_SENSOR', path: 'sensors', message: 'sensors must be a key-value map', fix_hint: 'Define named sensors, e.g. { out: "stdout" }.' });
    } else {
      for (const k of Object.keys(raw.sensors).sort()) {
        if (!isValidIdent(k)) {
          errors.push({ code: 'INVALID_IDENTIFIER', path: `sensors.${k}`, message: `Invalid sensor identifier "${k}"`, fix_hint: 'Use valid sensor identifiers.' });
          continue;
        }
        const res = parseSensorSpec(k, raw.sensors[k]);
        if (!res.ok) {
          errors.push({ code: res.code, path: `sensors.${k}`, message: res.message, fix_hint: res.fix_hint });
        } else {
          sensors[k] = res.sensor;
        }
      }
    }
  }

  // Laws normalization
  const laws = [];
  if (raw.laws !== undefined && raw.laws !== null) {
    if (!Array.isArray(raw.laws)) {
      errors.push({ code: 'INVALID_LAW', path: 'laws', message: 'laws must be an array', fix_hint: 'Provide laws as an array of differential law objects.' });
    } else {
      const seen = new Set();
      for (let i = 0; i < raw.laws.length; i++) {
        const entry = raw.laws[i];
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
          errors.push({ code: 'INVALID_LAW', path: `laws[${i}]`, message: 'Law entry must be an object', fix_hint: 'Provide { id, kind, expr }.' });
          continue;
        }
        const lid = String(entry.id || '').trim();
        if (!isValidIdent(lid)) {
          errors.push({ code: 'INVALID_LAW', path: `laws[${i}].id`, message: `Invalid law id "${lid}"`, fix_hint: 'Give each law a valid identifier.' });
          continue;
        }
        if (seen.has(lid)) {
          errors.push({ code: 'DUPLICATE_LAW', path: `laws[${i}].id`, message: `Duplicate law id "${lid}"`, fix_hint: 'Use unique law ids.' });
          continue;
        }
        seen.add(lid);
        const kind = String(entry.kind || 'differential').toLowerCase();
        const expr = typeof entry.expr === 'string' ? entry.expr.trim() : '';
        laws.push({
          id: lid,
          kind,
          expr,
          ...(entry.enabled === false ? { enabled: false } : {}),
          ...(entry.skip === true ? { skip: true } : {}),
          ...(entry.tolerance !== undefined ? { tolerance: entry.tolerance } : {}),
        });
      }
    }
  }

  // Holonomy normalization
  const holonomy = [];
  if (raw.holonomy !== undefined && raw.holonomy !== null) {
    if (!Array.isArray(raw.holonomy)) {
      errors.push({ code: 'INVALID_HOLONOMY', path: 'holonomy', message: 'holonomy must be an array', fix_hint: 'Provide holonomy loops as an array.' });
    } else {
      const seen = new Set();
      for (let i = 0; i < raw.holonomy.length; i++) {
        const entry = raw.holonomy[i];
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
          errors.push({ code: 'INVALID_HOLONOMY', path: `holonomy[${i}]`, message: 'Holonomy entry must be an object', fix_hint: 'Provide { id, kind, steps | pathA/pathB }.' });
          continue;
        }
        const hid = String(entry.id || '').trim();
        if (!isValidIdent(hid)) {
          errors.push({ code: 'INVALID_HOLONOMY', path: `holonomy[${i}].id`, message: `Invalid holonomy id "${hid}"`, fix_hint: 'Use a valid identifier.' });
          continue;
        }
        if (seen.has(hid)) {
          errors.push({ code: 'DUPLICATE_HOLONOMY', path: `holonomy[${i}].id`, message: `Duplicate holonomy id "${hid}"`, fix_hint: 'Use unique holonomy ids.' });
          continue;
        }
        seen.add(hid);
        const kind = String(entry.kind || 'loop').toLowerCase();
        const tolerance = entry.tolerance === undefined ? 0 : Number(entry.tolerance);
        const normH = {
          id: hid,
          kind,
          tolerance,
          ...(entry.steps !== undefined ? { steps: Array.isArray(entry.steps) ? entry.steps.map((s) => (typeof s === 'string' ? s.trim() : s)) : entry.steps } : {}),
          ...(entry.pathA !== undefined ? { pathA: Array.isArray(entry.pathA) ? entry.pathA.map((s) => (typeof s === 'string' ? s.trim() : s)) : entry.pathA } : {}),
          ...(entry.pathB !== undefined ? { pathB: Array.isArray(entry.pathB) ? entry.pathB.map((s) => (typeof s === 'string' ? s.trim() : s)) : entry.pathB } : {}),
          ...(entry.observable !== undefined ? { observable: String(entry.observable).trim() } : {}),
          ...(entry.check_fs !== undefined ? { check_fs: Boolean(entry.check_fs) } : {}),
          ...(entry.require_intermediate_delta !== undefined ? { require_intermediate_delta: Boolean(entry.require_intermediate_delta) } : {}),
        };
        holonomy.push(normH);
      }
    }
  }

  if (errors.length) {
    return { ok: false, code: errors[0].code, errors };
  }

  const normalized = {
    version: SIGMA_SCHEMA_VERSION,
    id,
    ...(typeof raw.description === 'string' && raw.description.trim() ? { description: raw.description.trim() } : {}),
    target: {
      cmd: cmdArgv,
      cwd,
      runtime,
      sources: [...new Set(sources)].sort(),
      ...(seedDir ? { seed_dir: seedDir } : {}),
      env,
      timeout_ms: timeoutMs,
      allow_net: Boolean(rawTarget?.allow_net),
    },
    domain,
    sensors,
    laws,
    holonomy,
  };
  return { ok: true, sigma: normalized };
}

// ---------------------------------------------------------------------------
// Anti-Point-Assertion & Anti-Vacuity Checks on Law Expressions
// ---------------------------------------------------------------------------

function stripStringsForExprScan(expr) {
  return String(expr || '').replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`/g, '""');
}

function extractIdentifiers(expr) {
  const clean = stripStringsForExprScan(expr);
  const idents = new Set();
  for (const m of clean.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)\b/g)) {
    idents.add(m[1]);
  }
  return idents;
}

function stripOuterParens(expr) {
  let s = String(expr || '').trim();
  while (s.startsWith('(') && s.endsWith(')')) {
    let depth = 0;
    let quote = null;
    let wrapsAll = true;
    for (let i = 0; i < s.length; i++) {
      const c = s[i];
      if (quote) {
        if (c === '\\') {
          i++;
          continue;
        }
        if (c === quote) quote = null;
        continue;
      }
      if (c === '"' || c === "'" || c === '`') {
        quote = c;
        continue;
      }
      if (c === '(') depth++;
      else if (c === ')') {
        depth--;
        if (depth === 0 && i < s.length - 1) {
          wrapsAll = false;
          break;
        }
      }
    }
    if (!wrapsAll || depth !== 0) break;
    s = s.slice(1, -1).trim();
  }
  return s;
}

function splitTopLevelOp(expr, op) {
  const s = String(expr || '');
  const parts = [];
  let start = 0;
  let depth = 0;
  let quote = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote) {
      if (c === '\\') {
        i++;
        continue;
      }
      if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      quote = c;
      continue;
    }
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') depth--;
    else if (depth === 0 && s.startsWith(op, i)) {
      if (op === 'implies' && (/[A-Za-z0-9_]/.test(s[i - 1] || '') || /[A-Za-z0-9_]/.test(s[i + op.length] || ''))) {
        continue;
      }
      parts.push(s.slice(start, i).trim());
      i += op.length - 1;
      start = i + 1;
    }
  }
  if (!parts.length) return null;
  parts.push(s.slice(start).trim());
  return parts;
}

const OBSERVABLE_LAW_SYMBOLS = new Set([
  'run', 'obs', 'pre', 'post', 'before', 'after', 'left', 'right', 'stdout', 'stderr', 'exit_code', 'out', 'fs',
]);

function isLiteralConstTrue(s) {
  return /^(?:true|1|!0|!false|ok|pass)$/i.test(stripOuterParens(s));
}

function isLiteralConstFalse(s) {
  return /^(?:false|0|!1|!true)$/i.test(stripOuterParens(s));
}

function checkReflexiveClause(clause) {
  const core = stripOuterParens(clause);
  const m = /^(.+?)\s*(===|!==|==|!=|<=|>=|<|>)\s*(.+)$/.exec(core);
  if (!m) return null;
  const lhs = stripOuterParens(m[1]);
  const op = m[2];
  const rhs = stripOuterParens(m[3]);
  if (lhs === rhs) {
    if (op === '===' || op === '==' || op === '<=' || op === '>=') {
      return { code: 'TAUTOLOGICAL_LAW', message: `compares an expression to itself ("${lhs} ${op} ${rhs}")` };
    }
    return { code: 'CONTRADICTORY_LAW', message: `irreflexively compares an expression to itself ("${lhs} ${op} ${rhs}")` };
  }
  const diffZero = /^(.+?)\s*-\s*(.+)$/.exec(lhs);
  if (diffZero && stripOuterParens(diffZero[1]) === stripOuterParens(diffZero[2]) && (rhs === '0' || rhs === '0.0')) {
    if (op === '===' || op === '==' || op === '<=' || op === '>=') {
      return { code: 'TAUTOLOGICAL_LAW', message: `is an algebraic tautology ("${core}")` };
    }
  }
  return null;
}

function validateLawExpression(law, domainKeys, sensorKeys) {
  const errors = [];
  const path = `laws.${law.id}`;

  if (law.enabled === false || law.skip === true) {
    errors.push({
      code: 'LAW_DISABLED',
      path,
      message: `Law "${law.id}" cannot be skipped or disabled`,
      fix_hint: 'Remove skip/enabled:false or delete the unused law.',
    });
    return errors;
  }

  if (FORBIDDEN_LAW_KINDS.has(law.kind)) {
    errors.push({
      code: 'POINT_ASSERTION_FORBIDDEN',
      path,
      message: `Law "${law.id}" uses forbidden point-assertion kind "${law.kind}"`,
      fix_hint: 'Express a differential, metamorphic, conservation, monotonic, roundtrip, or holonomy law over a multi-point domain.',
    });
    return errors;
  }

  if (!VALID_LAW_KINDS.has(law.kind)) {
    errors.push({
      code: 'UNKNOWN_LAW_KIND',
      path,
      message: `Law "${law.id}" has unknown kind "${law.kind}"`,
      fix_hint: `Use one of: ${[...VALID_LAW_KINDS].join(', ')}.`,
    });
    return errors;
  }

  if (law.tolerance !== undefined) {
    const tol = Number(law.tolerance);
    if (!Number.isFinite(tol) || tol < 0) {
      errors.push({
        code: 'INVALID_TOLERANCE',
        path: `${path}.tolerance`,
        message: `Law "${law.id}" tolerance must be a finite number >= 0`,
        fix_hint: 'Use a non-negative finite tolerance.',
      });
    }
  }

  const expr = stripOuterParens(String(law.expr || '').trim());
  if (!expr) {
    errors.push({
      code: 'VACUOUS_LAW',
      path,
      message: `Law "${law.id}" has an empty expression`,
      fix_hint: 'Provide a non-trivial differential or relational expression.',
    });
    return errors;
  }

  // 1. Literal boolean / numeric tautologies & contradictions (including parenthesized forms)
  if (isLiteralConstTrue(expr)) {
    errors.push({
      code: 'TAUTOLOGICAL_LAW',
      path,
      message: `Law "${law.id}" is a constant tautology ("${expr}")`,
      fix_hint: 'Compare observables across perturbed inputs or states.',
    });
    return errors;
  }
  if (isLiteralConstFalse(expr)) {
    errors.push({
      code: 'CONTRADICTORY_LAW',
      path,
      message: `Law "${law.id}" is a constant contradiction ("${expr}")`,
      fix_hint: 'Write a satisfiable relational invariant.',
    });
    return errors;
  }

  // 1b. Short-circuit tautological disjunctions / implications (`true || ...`, `false => ...`, `... => true`)
  const orParts = splitTopLevelOp(expr, '||');
  if (orParts) {
    if (orParts.some((p) => isLiteralConstTrue(p))) {
      errors.push({
        code: 'TAUTOLOGICAL_LAW',
        path,
        message: `Law "${law.id}" is a short-circuit disjunction tautology ("${expr}")`,
        fix_hint: 'Remove constant true branches from disjunctions.',
      });
      return errors;
    }
  }
  const impParts = splitTopLevelOp(expr, '=>') || splitTopLevelOp(expr, 'implies');
  if (impParts && impParts.length >= 2) {
    const isReflexiveImplication =
      impParts.length === 2 && stripOuterParens(impParts[0]) === stripOuterParens(impParts[1]);
    if (isLiteralConstFalse(impParts[0]) || isLiteralConstTrue(impParts[impParts.length - 1]) || isReflexiveImplication) {
      errors.push({
        code: 'TAUTOLOGICAL_LAW',
        path,
        message: `Law "${law.id}" is a vacuous implication tautology ("${expr}")`,
        fix_hint: 'Use a satisfiable antecedent and non-constant consequent.',
      });
      return errors;
    }
  }
  const andParts = splitTopLevelOp(expr, '&&');
  if (andParts) {
    if (andParts.some((p) => isLiteralConstFalse(p))) {
      errors.push({
        code: 'CONTRADICTORY_LAW',
        path,
        message: `Law "${law.id}" contains a constant false conjunct ("${expr}")`,
        fix_hint: 'Remove constant false branches from conjunctions.',
      });
      return errors;
    }
  }

  // 2. Weak existence / typeof / trivial non-negative / catch-all regex checks
  const stripped = stripStringsForExprScan(expr);
  if (
    /^typeof\s+[A-Za-z0-9_.[\]()'"`]+\s*[!=]==?\s*""$/.test(stripped) ||
    /^[A-Za-z0-9_.[\]()'"`]+\s*!==?\s*(?:undefined|null)$/.test(stripped) ||
    /^(?:Boolean|String|Number)\([^)]+\)$/.test(stripped) ||
    /^[A-Za-z0-9_.()]+\.(?:length|size|count)\s*>=\s*0$/.test(stripped) ||
    /^exit_code\s*>=\s*0$/.test(stripped) ||
    /\/\.\*\/|\/\^\/|\/\$\//.test(expr)
  ) {
    errors.push({
      code: 'VACUOUS_LAW',
      path,
      message: `Law "${law.id}" only checks weak existence/type/trivial bound ("${expr}")`,
      fix_hint: 'Assert a relational, conservation, monotonic, or differential property between observables.',
    });
    return errors;
  }

  // 3. Reflexive identity tautologies (`X === X`, `X == X`, `X <= X`, `X >= X`, `X - X == 0`), including inside && / || clauses
  const clauses = andParts || orParts || [expr];
  for (const clause of clauses) {
    const refHit = checkReflexiveClause(clause);
    if (refHit) {
      errors.push({
        code: refHit.code,
        path,
        message: `Law "${law.id}" ${refHit.message}`,
        fix_hint: 'Compare distinct states, perturbed runs, or independent observables.',
      });
      return errors;
    }
  }

  const cmpMatch = /^(.+?)\s*(===|!==|==|!=|<=|>=)\s*(.+)$/.exec(expr);
  if (cmpMatch) {
    const lhs = cmpMatch[1].trim();
    const rhs = cmpMatch[3].trim();
    // Check constant-only point comparison: e.g. `run(5) == 10` or `1 + 1 == 2` with zero domain vars and zero differential state tokens
    const idents = extractIdentifiers(expr);
    const hasDomainRef = [...idents].some((id) => domainKeys.has(id));
    const hasDiffStateRef = ['pre', 'post', 'left', 'right', 'before', 'after', 'delta'].some((k) => idents.has(k));
    const hasSensorRef = [...idents].some((id) => sensorKeys.has(id));
    const hasConstantCallArg = /\b(?:run|f|fn|eval|call|exec|obs)\s*\(\s*(?:-?\d+(?:\.\d+)?|""|true|false)\s*\)/.test(stripped);
    if (!hasDomainRef && !hasDiffStateRef) {
      if (hasConstantCallArg || !hasSensorRef) {
        errors.push({
          code: 'POINT_ASSERTION_FORBIDDEN',
          path,
          message: `Law "${law.id}" is a constant or single-point assertion with no domain variable or differential state ("${expr}")`,
          fix_hint: 'Bind at least one domain variable (e.g. run(x + delta) >= run(x)) or differential state pair (pre/post, left/right).',
        });
        return errors;
      }
      // Even with a sensor ref, `sensor == literal` without domain or pre/post is a single-point assertion
      const isLiteralRhs = /^(?:-?\d+(?:\.\d+)?|""|true|false|null)$/.test(stripStringsForExprScan(rhs));
      const isLiteralLhs = /^(?:-?\d+(?:\.\d+)?|""|true|false|null)$/.test(stripStringsForExprScan(lhs));
      if (isLiteralRhs || isLiteralLhs) {
        errors.push({
          code: 'POINT_ASSERTION_FORBIDDEN',
          path,
          message: `Law "${law.id}" asserts a single constant value without parameterized domain or differential pair ("${expr}")`,
          fix_hint: 'Reference a domain variable or compare across pre/post or left/right states.',
        });
        return errors;
      }
    }
  } else {
    // Non-infix expression: must still reference a domain variable or differential state pair and contain a relational operator or predicate call
    const idents = extractIdentifiers(expr);
    const hasDomainRef = [...idents].some((id) => domainKeys.has(id));
    const hasDiffStateRef = ['pre', 'post', 'left', 'right', 'before', 'after', 'delta'].some((k) => idents.has(k));
    const hasRelation = /(?:===|!==|==|!=|<=|>=|<|>|=>|implies|\bconserves?\b|\bmonotone\b|\bcommutes?\b|\bidempotent\b)/.test(expr);
    if (!hasRelation || (!hasDomainRef && !hasDiffStateRef)) {
      errors.push({
        code: 'POINT_ASSERTION_FORBIDDEN',
        path,
        message: `Law "${law.id}" lacks a relational operator over a domain or differential state ("${expr}")`,
        fix_hint: 'Write a relational law comparing perturbed inputs or states (e.g. out(x + 1) >= out(x)).',
      });
      return errors;
    }
  }

  // Ensure law is grounded in at least one execution observable or sensor (blocks pure domain tautologies like `x + 1 > x`)
  const idents = extractIdentifiers(expr);
  const referencesObservable =
    [...idents].some((id) => sensorKeys.has(id) || OBSERVABLE_LAW_SYMBOLS.has(id));
  if (!referencesObservable) {
    errors.push({
      code: 'UNGROUNDED_LAW',
      path,
      message: `Law "${law.id}" references no execution observable, sensor, or run()/obs() call`,
      fix_hint: 'Bind target behavior via run(...), obs(...), pre/post, stdout, or a declared sensor.',
    });
  }

  return errors;
}

function validateHolonomyEntry(h) {
  const errors = [];
  const path = `holonomy.${h.id}`;
  if (!VALID_HOLONOMY_KINDS.has(h.kind)) {
    errors.push({
      code: 'INVALID_HOLONOMY_KIND',
      path,
      message: `Unknown holonomy kind "${h.kind}"`,
      fix_hint: `Use one of: ${[...VALID_HOLONOMY_KINDS].join(', ')}.`,
    });
    return errors;
  }
  if (!Number.isFinite(h.tolerance) || h.tolerance < 0) {
    errors.push({
      code: 'INVALID_TOLERANCE',
      path: `${path}.tolerance`,
      message: `Holonomy "${h.id}" tolerance must be finite and >= 0`,
      fix_hint: 'Use a non-negative finite number (default 0).',
    });
  }
  if (h.kind === 'loop') {
    if (!Array.isArray(h.steps) || h.steps.length < 2) {
      errors.push({
        code: 'VACUOUS_HOLONOMY',
        path,
        message: `Closed-loop holonomy "${h.id}" requires at least 2 steps (e.g. apply -> revert)`,
        fix_hint: 'Provide at least 2 non-empty steps forming a closed loop.',
      });
    } else if (h.steps.some((s) => !s || (typeof s === 'string' && /^(?:noop|id|identity)$/i.test(s)))) {
      errors.push({
        code: 'VACUOUS_HOLONOMY',
        path,
        message: `Holonomy "${h.id}" contains an empty or trivial no-op step`,
        fix_hint: 'Use real state-transforming steps.',
      });
    }
  } else if (h.kind === 'diamond') {
    if (!Array.isArray(h.pathA) || !h.pathA.length || !Array.isArray(h.pathB) || !h.pathB.length) {
      errors.push({
        code: 'VACUOUS_HOLONOMY',
        path,
        message: `Commuting diamond "${h.id}" requires non-empty pathA and pathB`,
        fix_hint: 'Provide two distinct paths, e.g. opA -> opB == opB -> opA.',
      });
    } else if (canonicalizeJson(h.pathA) === canonicalizeJson(h.pathB)) {
      errors.push({
        code: 'TAUTOLOGICAL_HOLONOMY',
        path,
        message: `Commuting diamond "${h.id}" has identical pathA and pathB`,
        fix_hint: 'Compare two genuinely distinct operation orders or paths.',
      });
    }
  } else if (h.kind === 'idempotent') {
    if (!Array.isArray(h.steps) || h.steps.length < 1) {
      errors.push({
        code: 'VACUOUS_HOLONOMY',
        path,
        message: `Idempotence holonomy "${h.id}" requires at least 1 step`,
        fix_hint: 'Provide at least one step to verify f(f(s)) == f(s).',
      });
    }
  } else if (h.kind === 'conserve') {
    if (!h.observable) {
      errors.push({
        code: 'INVALID_HOLONOMY',
        path: `${path}.observable`,
        message: `Conservation holonomy "${h.id}" requires a non-empty observable name`,
        fix_hint: 'Specify the conserved observable (e.g. conserve(total) across step1 -> step2).',
      });
    }
    if (!Array.isArray(h.steps) || h.steps.length < 1) {
      errors.push({
        code: 'VACUOUS_HOLONOMY',
        path,
        message: `Conservation holonomy "${h.id}" requires at least 1 transition step`,
        fix_hint: 'Provide at least one transition step across which the observable is conserved.',
      });
    }
  }
  return errors;
}

export function validateSigma(input, { repoRoot = null, requireSources = Boolean(repoRoot) } = {}) {
  const norm = normalizeSigma(input);
  if (!norm.ok) return norm;
  const sigma = norm.sigma;
  const errors = [];

  // 1. Inline eval flag prohibition
  const evalCheck = checkInlineEvalFlags(sigma.target.cmd);
  if (!evalCheck.ok) {
    errors.push({ code: evalCheck.code, path: 'target.cmd', message: evalCheck.message, fix_hint: evalCheck.fix_hint });
  }

  // 2. Repo source & seed_dir resolution checks
  let resolvedSources = [];
  if (repoRoot) {
    const srcRes = resolveTargetSources(sigma, repoRoot);
    if (!srcRes.ok) {
      if (requireSources || srcRes.code !== 'NO_RESOLVED_SOURCE') {
        errors.push({ code: srcRes.code, path: 'target', message: srcRes.message, fix_hint: srcRes.fix_hint });
      }
    } else {
      resolvedSources = srcRes.sources;
    }

    if (sigma.target.seed_dir) {
      const rootAbs = realPathOrResolve(repoRoot);
      const seedAbs = resolve(rootAbs, sigma.target.seed_dir);
      if (!existsSync(seedAbs)) {
        errors.push({
          code: 'SEED_DIR_MISSING',
          path: 'target.seed_dir',
          message: `seed_dir does not exist: ${sigma.target.seed_dir}`,
          fix_hint: 'Create the seed directory or correct target.seed_dir.',
        });
      } else {
        const realSeed = realPathOrResolve(seedAbs);
        if (!isInsideRoot(rootAbs, realSeed)) {
          errors.push({
            code: 'PATH_ESCAPE',
            path: 'target.seed_dir',
            message: `seed_dir symlink escapes repository root: ${sigma.target.seed_dir}`,
            fix_hint: 'Point target.seed_dir to a real directory inside the repository.',
          });
        } else if (!statSync(realSeed).isDirectory()) {
          errors.push({
            code: 'SEED_DIR_NOT_DIRECTORY',
            path: 'target.seed_dir',
            message: `seed_dir is not a directory: ${sigma.target.seed_dir}`,
            fix_hint: 'Point target.seed_dir to a directory.',
          });
        }
      }
    }
  }

  // 3. Anti-vacuity: must have >= 1 law or >= 1 holonomy check
  if (sigma.laws.length === 0 && sigma.holonomy.length === 0) {
    errors.push({
      code: 'VACUOUS_CONTRACT',
      path: '$',
      message: 'Sigma contract must declare at least one differential law or holonomy check',
      fix_hint: 'Add at least one non-trivial law or holonomy loop.',
    });
  }

  // 4. Validate laws against anti-point-assertion / anti-tautology rules
  const domainKeys = new Set(Object.keys(sigma.domain));
  const sensorKeys = new Set(Object.keys(sigma.sensors));
  for (const law of sigma.laws) {
    errors.push(...validateLawExpression(law, domainKeys, sensorKeys));
  }

  // 5. Validate holonomy loops
  for (const h of sigma.holonomy) {
    errors.push(...validateHolonomyEntry(h));
  }

  // 6. Enforce CDP & HTTP sensor network policy against target.allow_net
  if (!sigma.target.allow_net) {
    for (const [sname, spec] of Object.entries(sigma.sensors)) {
      if (spec.kind === 'cdp') {
        const targetUrl = String(spec.url ?? spec.target ?? '').trim();
        if (/^https?:/i.test(targetUrl)) {
          try {
            const u = new URL(targetUrl);
            if (!isStrictLoopbackHost(u.hostname)) {
              errors.push({
                code: 'CDP_URL_BLOCKED',
                path: `sensors.${sname}`,
                message: `CDP sensor "${sname}" targets non-loopback host "${u.hostname}" while target.allow_net is false`,
                fix_hint: 'Use a loopback URL (127.0.0.1 / localhost) or repo-relative HTML file.',
              });
            }
          } catch {
            errors.push({
              code: 'CDP_INVALID_URL',
              path: `sensors.${sname}`,
              message: `CDP sensor "${sname}" has malformed URL "${targetUrl}"`,
              fix_hint: 'Provide a valid loopback URL or repo-relative file path.',
            });
          }
        }
      } else if (spec.kind === 'http') {
        const targetUrl = String(spec.url ?? spec.target ?? '').trim();
        try {
          const u = new URL(targetUrl);
          if (u.protocol !== 'http:' && u.protocol !== 'https:') {
            errors.push({
              code: 'HTTP_INVALID_URL',
              path: `sensors.${sname}`,
              message: `HTTP sensor "${sname}" has unsupported URL scheme "${u.protocol}"`,
              fix_hint: 'Provide a valid loopback http:// or https:// URL.',
            });
          } else if (!isStrictLoopbackHost(u.hostname)) {
            errors.push({
              code: 'HTTP_URL_BLOCKED',
              path: `sensors.${sname}`,
              message: `HTTP sensor "${sname}" targets non-loopback host "${u.hostname}" while target.allow_net is false`,
              fix_hint: 'Use a loopback URL (127.0.0.1 / ::1 / localhost) or set target allow_net true.',
            });
          }
        } catch {
          errors.push({
            code: 'HTTP_INVALID_URL',
            path: `sensors.${sname}`,
            message: `HTTP sensor "${sname}" has malformed URL "${targetUrl}"`,
            fix_hint: 'Provide a valid loopback http:// or https:// URL.',
          });
        }
      }
    }
  }

  if (errors.length) {
    return { ok: false, code: errors[0].code, errors };
  }
  return { ok: true, sigma, resolved_sources: resolvedSources };
}

// ---------------------------------------------------------------------------
// Canonical JSON Serialization, SHA-256 & HMAC Sealer
// ---------------------------------------------------------------------------

export function canonicalizeJson(value, seen = new Set()) {
  if (value === null) return 'null';
  const t = typeof value;
  if (t === 'boolean') return value ? 'true' : 'false';
  if (t === 'number') {
    if (!Number.isFinite(value)) {
      const err = new Error(`Cannot canonicalize non-finite number: ${value}`);
      err.code = 'CANONICAL_NON_FINITE';
      throw err;
    }
    return Object.is(value, -0) ? '0' : String(value);
  }
  if (t === 'string') {
    return JSON.stringify(value.replace(/\r\n/g, '\n').replace(/\r/g, '\n'));
  }
  if (t === 'undefined' || t === 'function' || t === 'symbol' || t === 'bigint') {
    const err = new Error(`Cannot canonicalize unsupported type: ${t}`);
    err.code = 'CANONICAL_UNSUPPORTED_TYPE';
    throw err;
  }
  if (seen.has(value)) {
    const err = new Error('Cannot canonicalize cyclic structure');
    err.code = 'CANONICAL_CYCLE';
    throw err;
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const parts = value.map((item) => canonicalizeJson(item, seen));
      return `[${parts.join(',')}]`;
    }
    const keys = Object.keys(value)
      .filter((k) => value[k] !== undefined)
      .sort();
    const parts = keys.map((k) => `${JSON.stringify(k)}:${canonicalizeJson(value[k], seen)}`);
    return `{${parts.join(',')}}`;
  } finally {
    seen.delete(value);
  }
}

export function canonicalSigmaBytes(input) {
  const norm = normalizeSigma(input);
  if (!norm.ok) {
    const err = new Error(norm.errors[0]?.message || 'Invalid Sigma contract');
    err.code = norm.code;
    err.errors = norm.errors;
    throw err;
  }
  return Buffer.from(canonicalizeJson(norm.sigma), 'utf8');
}

export function hashSigma(input) {
  return createHash('sha256').update(canonicalSigmaBytes(input)).digest('hex');
}

export function hmacSigma(input, key, { domainSeparator = SIGMA_HMAC_DOMAIN } = {}) {
  if ((typeof key !== 'string' || !key.length) && !Buffer.isBuffer(key)) {
    const err = new Error('HMAC sealing requires a non-empty secret key');
    err.code = 'HMAC_KEY_MISSING';
    throw err;
  }
  if (Buffer.isBuffer(key) && key.length === 0) {
    const err = new Error('HMAC sealing requires a non-empty secret key buffer');
    err.code = 'HMAC_KEY_MISSING';
    throw err;
  }
  const bytes = canonicalSigmaBytes(input);
  return createHmac('sha256', key)
    .update(domainSeparator, 'utf8')
    .update('\0', 'utf8')
    .update(bytes)
    .digest('hex');
}

export function hmacSealMetadata(manifest, key, { domainSeparator = SIGMA_SEAL_META_HMAC_DOMAIN } = {}) {
  if ((typeof key !== 'string' || !key.length) && !Buffer.isBuffer(key)) {
    const err = new Error('HMAC sealing requires a non-empty secret key');
    err.code = 'HMAC_KEY_MISSING';
    throw err;
  }
  if (Buffer.isBuffer(key) && key.length === 0) {
    const err = new Error('HMAC sealing requires a non-empty secret key buffer');
    err.code = 'HMAC_KEY_MISSING';
    throw err;
  }
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest) || !manifest.seal || typeof manifest.seal !== 'object' || Array.isArray(manifest.seal)) {
    const err = new Error('Seal metadata HMAC requires a manifest with a seal object');
    err.code = 'SEAL_MANIFEST_INVALID';
    throw err;
  }
  const sealBody = {};
  for (const [k, v] of Object.entries(manifest.seal)) {
    if (k === 'metadata_hmac' || v === undefined) continue;
    sealBody[k] = v;
  }
  const envelope = {
    schema: manifest.schema,
    sigma_sha256: String(manifest.sigma_sha256 || '').toLowerCase(),
    seal: sealBody,
  };
  return createHmac('sha256', key)
    .update(domainSeparator, 'utf8')
    .update('\0', 'utf8')
    .update(canonicalizeJson(envelope), 'utf8')
    .digest('hex');
}

export function sealSigma(
  input,
  {
    key = null,
    keyId = null,
    provenance = 'owner-sealed',
    repoRoot = null,
    requireSources = Boolean(repoRoot),
    sealedPreCode = null,
    createdAt = null,
  } = {}
) {
  if (!VALID_PROVENANCE.has(provenance)) {
    return {
      ok: false,
      code: 'INVALID_PROVENANCE',
      errors: [{ code: 'INVALID_PROVENANCE', path: 'provenance', message: `Invalid provenance "${provenance}"`, fix_hint: 'Use "owner-sealed" or "agent-write-once".' }],
    };
  }
  const validated = validateSigma(input, { repoRoot, requireSources });
  if (!validated.ok) return validated;

  const sigma = validated.sigma;
  const sigmaSha256 = hashSigma(sigma);
  const useHmac = key !== null && key !== undefined && (Buffer.isBuffer(key) ? key.length > 0 : String(key).length > 0);
  const alg = useHmac ? 'hmac-sha256' : 'sha256';
  const digest = useHmac ? hmacSigma(sigma, key) : sigmaSha256;

  const manifest = {
    schema: SIGMA_SEAL_SCHEMA,
    sigma,
    sigma_sha256: sigmaSha256,
    seal: {
      alg,
      digest,
      ...(keyId ? { key_id: String(keyId) } : {}),
      provenance,
      sealed_at: createdAt || new Date().toISOString(),
      ...(sealedPreCode ? { sealed_pre_code: String(sealedPreCode) } : {}),
      resolved_sources: validated.resolved_sources,
    },
  };
  const metadataHmac = useHmac ? hmacSealMetadata(manifest, key) : null;
  if (metadataHmac) {
    manifest.seal.metadata_hmac = metadataHmac;
  }
  return {
    ok: true,
    manifest,
    sigma_sha256: sigmaSha256,
    digest,
    ...(metadataHmac ? { metadata_hmac: metadataHmac } : {}),
    alg,
    provenance,
    resolved_sources: validated.resolved_sources,
  };
}

export function verifySigmaSeal(
  manifestInput,
  { key = null, requireHmac = false, repoRoot = null, requireSources = Boolean(repoRoot) } = {}
) {
  let manifest = manifestInput;
  if (typeof manifestInput === 'string') {
    try {
      manifest = JSON.parse(manifestInput);
    } catch (err) {
      return {
        ok: false,
        code: 'SEAL_MANIFEST_CORRUPT',
        errors: [{ code: 'SEAL_MANIFEST_CORRUPT', path: '$', message: `Corrupt seal manifest JSON: ${err.message}`, fix_hint: 'Re-seal the Sigma contract.' }],
      };
    }
  }
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    return {
      ok: false,
      code: 'SEAL_MANIFEST_CORRUPT',
      errors: [{ code: 'SEAL_MANIFEST_CORRUPT', path: '$', message: 'Seal manifest must be a JSON object', fix_hint: 'Provide a valid sealed Sigma manifest.' }],
    };
  }
  if (manifest.schema !== SIGMA_SEAL_SCHEMA || !manifest.sigma || !manifest.seal || typeof manifest.seal !== 'object' || Array.isArray(manifest.seal)) {
    return {
      ok: false,
      code: 'SEAL_MANIFEST_INVALID',
      errors: [{ code: 'SEAL_MANIFEST_INVALID', path: 'schema', message: `Expected schema "${SIGMA_SEAL_SCHEMA}" with sigma and seal blocks`, fix_hint: 'Seal the contract using sealSigma().' }],
    };
  }
  if (!VALID_PROVENANCE.has(manifest.seal.provenance)) {
    return {
      ok: false,
      code: 'INVALID_PROVENANCE',
      errors: [{ code: 'INVALID_PROVENANCE', path: 'seal.provenance', message: `Invalid seal provenance "${manifest.seal.provenance}"`, fix_hint: 'Provenance must be owner-sealed or agent-write-once.' }],
    };
  }

  // Re-validate Sigma rules (anti-vacuity, anti-point-assertion, no inline eval, resolved sources)
  const validated = validateSigma(manifest.sigma, { repoRoot, requireSources });
  if (!validated.ok) return validated;

  // Verify canonical SHA-256 matches sealed sigma_sha256
  const liveSha = hashSigma(validated.sigma);
  if (!timingSafeEqualHex(liveSha, manifest.sigma_sha256)) {
    return {
      ok: false,
      code: 'SIGMA_HASH_MISMATCH',
      errors: [{
        code: 'SIGMA_HASH_MISMATCH',
        path: 'sigma_sha256',
        message: 'Sigma contract content does not match sealed sigma_sha256',
        fix_hint: 'Restore the sealed contract or have the owner re-seal it.',
      }],
    };
  }

  const alg = manifest.seal.alg;
  if (alg !== 'sha256' && alg !== 'hmac-sha256') {
    return {
      ok: false,
      code: 'UNSUPPORTED_SEAL_ALG',
      errors: [{ code: 'UNSUPPORTED_SEAL_ALG', path: 'seal.alg', message: `Unsupported seal algorithm "${alg}"`, fix_hint: 'Use sha256 or hmac-sha256.' }],
    };
  }
  if (requireHmac && alg !== 'hmac-sha256') {
    return {
      ok: false,
      code: 'HMAC_REQUIRED',
      errors: [{ code: 'HMAC_REQUIRED', path: 'seal.alg', message: 'Verification requires an HMAC-SHA256 sealed manifest', fix_hint: 'Seal the contract with a per-repo HMAC key.' }],
    };
  }
  if (alg === 'sha256') {
    if (!timingSafeEqualHex(liveSha, manifest.seal.digest)) {
      return {
        ok: false,
        code: 'SIGMA_DIGEST_MISMATCH',
        errors: [{ code: 'SIGMA_DIGEST_MISMATCH', path: 'seal.digest', message: 'Sealed SHA-256 digest mismatch', fix_hint: 'Re-seal the unmodified contract.' }],
      };
    }
  } else {
    const hasKey = key !== null && key !== undefined && (Buffer.isBuffer(key) ? key.length > 0 : String(key).length > 0);
    if (!hasKey) {
      return {
        ok: false,
        code: 'HMAC_KEY_MISSING',
        errors: [{ code: 'HMAC_KEY_MISSING', path: 'seal.digest', message: 'HMAC-sealed manifest requires verification key', fix_hint: 'Provide the repository HMAC key to verify this seal.' }],
      };
    }
    const expectedHmac = hmacSigma(validated.sigma, key);
    if (!timingSafeEqualHex(expectedHmac, manifest.seal.digest)) {
      return {
        ok: false,
        code: 'HMAC_MISMATCH',
        errors: [{ code: 'HMAC_MISMATCH', path: 'seal.digest', message: 'HMAC-SHA256 verification failed: manifest tampered or wrong key', fix_hint: 'Verify key custody or restore the original sealed manifest.' }],
      };
    }
    if (typeof manifest.seal.metadata_hmac !== 'string' || !manifest.seal.metadata_hmac.trim()) {
      return {
        ok: false,
        code: 'HMAC_MISMATCH',
        errors: [{ code: 'HMAC_MISMATCH', path: 'seal.metadata_hmac', message: 'HMAC-SHA256 seal metadata tag is missing; provenance and seal metadata are unauthenticated', fix_hint: 'Re-seal the manifest so seal metadata is authenticated under HMAC.' }],
      };
    }
    let expectedMetaHmac;
    try {
      expectedMetaHmac = hmacSealMetadata({ ...manifest, sigma_sha256: liveSha }, key);
    } catch {
      return {
        ok: false,
        code: 'HMAC_MISMATCH',
        errors: [{ code: 'HMAC_MISMATCH', path: 'seal.metadata_hmac', message: 'HMAC-SHA256 seal metadata verification failed: non-canonical seal metadata', fix_hint: 'Restore the original sealed manifest or re-seal it.' }],
      };
    }
    if (!timingSafeEqualHex(expectedMetaHmac, manifest.seal.metadata_hmac)) {
      return {
        ok: false,
        code: 'HMAC_MISMATCH',
        errors: [{ code: 'HMAC_MISMATCH', path: 'seal.metadata_hmac', message: 'HMAC-SHA256 seal metadata verification failed: provenance or seal metadata tampered', fix_hint: 'Verify key custody or restore the original sealed manifest.' }],
      };
    }
  }

  return {
    ok: true,
    sigma: validated.sigma,
    sigma_sha256: liveSha,
    digest: manifest.seal.digest,
    ...(manifest.seal.metadata_hmac ? { metadata_hmac: manifest.seal.metadata_hmac } : {}),
    ...(manifest.seal.key_id ? { key_id: manifest.seal.key_id } : {}),
    alg,
    provenance: manifest.seal.provenance,
    sealed_at: manifest.seal.sealed_at || null,
    sealed_pre_code: manifest.seal.sealed_pre_code || null,
    resolved_sources: validated.resolved_sources,
  };
}
