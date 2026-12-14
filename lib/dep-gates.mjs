// Dependency, manifest, import, new-file-budget gates and unused-dependency auditor.
//  - Antigravity edit_file.Edits (MultiEdit) and write_file.Append via extractFileMutations
//  - installedDeps unions manifests up to the monorepo/repository root
//  - import-guard blanks comments/strings/docstrings via blankRegions and limits ^py to Python
//  - file-meter exempts /brain/[^/]+/scratch/ and %LOCALAPPDATA%\Temp while counting ~/.gemini/antigravity/scratch/<app>/
//  - respects foundry allow overrides and returns compact JSON denial objects
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path, { basename, dirname, join, resolve } from 'node:path';
import { blankRegions, isCheckAllowed, matchScope, readProjectCheckSettings, relativeFile } from './code-checks.mjs';
import {
  extractFileMutations,
  gitExec,
  settingGiven,
  settingNumber,
  settingOff,
  turnKeyOf,
} from './host-adapter.mjs';

// ---------------------------------------------------------------------------
// Manifest Readers & Monorepo-Aware installedDeps
// ---------------------------------------------------------------------------

function readText(file) {
  try {
    return readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  } catch {
    return null;
  }
}

function specName(spec) {
  return String(spec || '').split(/[<>=!~;\[\s@(]/)[0].trim();
}

export function readNodeDeps(dir) {
  const text = readText(join(dir, 'package.json'));
  if (text === null) return null;
  try {
    const pkg = JSON.parse(text);
    return Object.keys({
      ...pkg.dependencies,
      ...pkg.devDependencies,
      ...pkg.optionalDependencies,
      ...pkg.peerDependencies,
    });
  } catch {
    return null;
  }
}

export function pyprojectDepNames(text) {
  const names = new Set();
  let section = '';
  let arrayDepth = 0;
  for (const line of String(text || '').split(/\r?\n/)) {
    if (arrayDepth === 0) {
      const header = line.match(/^\s*\[(.+)\]\s*$/);
      if (header) {
        section = header[1];
        continue;
      }
    }
    if (/^tool\.poetry(\.group\.[^.\]]+)?\.(dev-)?dependencies$/.test(section)) {
      const kv = line.match(/^\s*([A-Za-z0-9_.-]+)\s*=/);
      if (kv && kv[1].toLowerCase() !== 'python') names.add(kv[1].toLowerCase());
      continue;
    }
    const startsArray =
      (section === 'project' && /^\s*dependencies\s*=\s*\[/.test(line)) ||
      ((section === 'project.optional-dependencies' || section === 'dependency-groups') &&
        /^\s*[A-Za-z0-9_.-]+\s*=\s*\[/.test(line));
    if (arrayDepth > 0 || startsArray) {
      if (/include-group/.test(line)) {
        arrayDepth += (line.match(/\[/g) || []).length - (line.match(/\]/g) || []).length;
        if (arrayDepth < 0) arrayDepth = 0;
        continue;
      }
      for (const q of line.matchAll(/["']([^"']+)["']/g)) {
        const name = specName(q[1]);
        if (name) names.add(name.toLowerCase());
      }
      arrayDepth += (line.match(/\[/g) || []).length - (line.match(/\]/g) || []).length;
      if (arrayDepth < 0) arrayDepth = 0;
    }
  }
  return names;
}

function requirementsNames(file, names, seen) {
  const resolved = resolve(file);
  if (seen.has(resolved) || seen.size > 16) return;
  seen.add(resolved);
  const text = readText(resolved);
  if (text === null) return;
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const inc = t.match(/^(?:-r|--requirement)[=\s]+(\S+)/);
    if (inc) {
      requirementsNames(join(dirname(resolved), inc[1]), names, seen);
      continue;
    }
    if (t.startsWith('-')) continue;
    const name = specName(t);
    if (name) names.add(name);
  }
}

export function readPythonDeps(dir) {
  const names = new Set();
  const toml = readText(join(dir, 'pyproject.toml'));
  if (toml !== null) for (const n of pyprojectDepNames(toml)) names.add(n);
  const reqPath = join(dir, 'requirements.txt');
  const hasReq = readText(reqPath) !== null;
  if (hasReq) requirementsNames(reqPath, names, new Set());
  if (toml === null && !hasReq) return null;
  return [...names];
}

export function cargoDepNames(toml) {
  const names = new Set();
  let inDeps = false;
  for (const line of String(toml || '').split(/\r?\n/)) {
    const header = line.match(/^\s*\[(.+)\]\s*$/);
    if (header) {
      const h = header[1];
      const table = h.match(/^(?:workspace\.)?(?:dev-|build-)?dependencies(?:\.(.+))?$/);
      inDeps = Boolean(table && !table[1]);
      if (table && table[1]) names.add(table[1].toLowerCase());
      continue;
    }
    if (!inDeps) continue;
    const kv = line.match(/^\s*([A-Za-z0-9_-]+)\s*=/);
    if (kv) names.add(kv[1].toLowerCase());
  }
  return names;
}

function readCargoDeps(dir) {
  const toml = readText(join(dir, 'Cargo.toml'));
  return toml === null ? null : [...cargoDepNames(toml)];
}

export function goDepNames(mod) {
  const names = new Set();
  let inBlock = false;
  for (const line of String(mod || '').split(/\r?\n/)) {
    const t = line.trim();
    if (t.startsWith('require (')) {
      inBlock = true;
      continue;
    }
    if (inBlock && t.startsWith(')')) {
      inBlock = false;
      continue;
    }
    const single = t.match(/^require\s+(\S+)\s+v/);
    if (single) names.add(single[1].toLowerCase());
    else if (inBlock) {
      const entry = t.match(/^(\S+)\s+v/);
      if (entry) names.add(entry[1].toLowerCase());
    }
  }
  return names;
}

function readGoDeps(dir) {
  const mod = readText(join(dir, 'go.mod'));
  return mod === null ? null : [...goDepNames(mod)];
}

export function composerDepNames(text) {
  try {
    const j = JSON.parse(text);
    return new Set(
      Object.keys({ ...j.require, ...j['require-dev'] })
        .filter((n) => n !== 'php' && !n.startsWith('ext-'))
        .map((n) => n.toLowerCase())
    );
  } catch {
    return null;
  }
}

function readComposerDeps(dir) {
  const text = readText(join(dir, 'composer.json'));
  if (text === null) return null;
  const names = composerDepNames(text);
  return names ? [...names] : null;
}

export function gemDepNames(text) {
  const names = new Set();
  for (const m of String(text || '').matchAll(/^\s*gem\s+['"]([^'"]+)['"]/gm)) {
    names.add(m[1].toLowerCase());
  }
  return names;
}

function readGemDeps(dir) {
  const text = readText(join(dir, 'Gemfile'));
  return text === null ? null : [...gemDepNames(text)];
}

function readDotnetDeps(dir) {
  let files;
  try {
    files = readdirSync(dir).filter((f) => /\.(cs|fs)proj$/.test(f));
  } catch {
    return null;
  }
  if (!files.length) return null;
  const names = new Set();
  for (const f of files) {
    const text = readText(join(dir, f));
    if (text === null) continue;
    for (const m of text.matchAll(/PackageReference\s+Include="([^"]+)"/g)) names.add(m[1]);
  }
  return [...names];
}

const READERS = {
  npm: readNodeDeps,
  pnpm: readNodeDeps,
  yarn: readNodeDeps,
  bun: readNodeDeps,
  pip: readPythonDeps,
  pip3: readPythonDeps,
  pipenv: readPythonDeps,
  poetry: readPythonDeps,
  uv: readPythonDeps,
  cargo: readCargoDeps,
  go: readGoDeps,
  composer: readComposerDeps,
  gem: readGemDeps,
  dotnet: readDotnetDeps,
};

/**
 * Walk from startDir up to the outermost repository / monorepo root and
 * union every manifest along the ancestor chain so hoisted workspace dependencies
 * are recognized in subpackages.
 */
export function installedDeps(manager, startDir) {
  const reader = READERS[manager];
  if (!reader || !startDir) return null;

  let dir = resolve(startDir);
  const chain = [];
  for (let i = 0; i < 16; i++) {
    chain.push(dir);
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  // Stop at the outermost .git or monorepo workspace boundary above startDir, or scan up to 12 levels if no .git.
  let ceilingIdx = -1;
  for (let i = 0; i < chain.length; i++) {
    const d = chain[i];
    if (
      existsSync(join(d, '.git')) ||
      existsSync(join(d, 'pnpm-workspace.yaml')) ||
      existsSync(join(d, 'lerna.json')) ||
      existsSync(join(d, 'nx.json')) ||
      existsSync(join(d, 'turbo.json'))
    ) {
      ceilingIdx = i;
    }
  }
  const limit = ceilingIdx !== -1 ? ceilingIdx + 1 : Math.min(chain.length, 12);

  let sawAnyManifest = false;
  const union = new Set();
  for (let i = 0; i < limit; i++) {
    const found = reader(chain[i]);
    if (found !== null) {
      sawAnyManifest = true;
      for (const dep of found) union.add(dep);
    }
  }
  return sawAnyManifest ? [...union] : null;
}

export function ledgerName(name) {
  return String(name).toLowerCase().replace(/-/g, '_');
}

// ---------------------------------------------------------------------------
// 1. dep-guard (Shell package manager install commands)
// ---------------------------------------------------------------------------

const ADD_SUBCOMMANDS = {
  npm: ['install', 'i', 'add'],
  pnpm: ['install', 'i', 'add'],
  yarn: ['add'],
  bun: ['add', 'install', 'i'],
  pip: ['install'],
  pip3: ['install'],
  pipenv: ['install'],
  poetry: ['add'],
  uv: ['add'],
  cargo: ['add'],
  go: ['get'],
  composer: ['require'],
  gem: ['install'],
};

const PIP_RESTORE_FLAGS = new Set(['-r', '--requirement', '-e', '--editable']);
// Managers whose install command has a real --dry-run; elsewhere the flag is ignored or an error.
const DRY_RUN_MANAGERS = new Set(['npm', 'bun', 'pip', 'pip3', 'poetry', 'cargo', 'composer']);
const VALUE_FLAGS = new Set([
  '-t', '--target', '-i', '--index-url', '--extra-index-url', '-f', '--find-links',
  '-c', '--constraint', '--python', '--prefix', '--registry', '--tag',
  '-w', '--workspace', '--features', '--manifest-path',
  '--group', '--filter', '--branch', '--rev', '-p', '--package',
]);

const MANAGER_ECO = {
  npm: 'node', pnpm: 'node', yarn: 'node', bun: 'node',
  pip: 'python', pip3: 'python', pipenv: 'python', poetry: 'python', uv: 'python',
  cargo: 'rust', go: 'go', composer: 'php', gem: 'ruby',
};

function isLocationSpec(a) {
  return (
    /^\.{1,2}[\\/]/.test(a) || a === './...' || a.startsWith('/') || a.startsWith('~/') ||
    /^[A-Za-z]:[\\/]/.test(a) || a.includes('://') || a.startsWith('file:')
  );
}

function packageArgs(args) {
  const out = [];
  let skipNext = false;
  for (const raw of args) {
    if (skipNext) {
      skipNext = false;
      continue;
    }
    const a = raw.replace(/^['"]+|['"]+$/g, '');
    if (!a || a === '.') continue;
    if (a.startsWith('-')) {
      if (VALUE_FLAGS.has(a)) skipNext = true;
      continue;
    }
    const redirect = a.match(/^\d*(?:>>?|<<?|&>>?)(.*)$/);
    if (redirect) {
      if (!redirect[1]) skipNext = true;
      continue;
    }
    if (isLocationSpec(a)) continue;
    out.push(a);
  }
  return out;
}

const QUOTED = String.raw`(?:'(?<single>[^']*)'|"(?<double>(?:\\.|[^"\\])*)")`;
const WRAPPERS = [
  new RegExp(String.raw`^(?:sh|bash|zsh)\s+-[a-z]*c\s+${QUOTED}`),
  new RegExp(String.raw`^(?:pwsh|powershell)(?:\.exe)?(?:\s+-(?!(?:c|command)\b)\w+(?:\s+[^\s"'-]\S*)?)*\s+-(?:c|command)\s+(?:${QUOTED}|(?<bare>.+))`, 'is'),
  new RegExp(String.raw`^cmd(?:\.exe)?(?:\s+\/[a-z])*\s+\/[ck]\s+(?:${QUOTED}|(?<bare>.+))`, 'is'),
];
const SEGMENT_RE = /(?:\\['"]|'[^']*'|"(?:\\.|[^"\\])*"|(?<!&)&(?!&)|[^;&|\n])+/g;
const HEREDOC_RE = /((?<!<)<<(?!<)-?[ \t]*(['"]?)([A-Za-z_][\w.-]*)\2[^\n]*)\n(?:[\s\S]*?\n)?[ \t]*\3[ \t]*(?=\r?\n|$)/g;

function parseSegment(segment) {
  const rest = segment
    .trim()
    .replace(/^(?:(?:[A-Za-z_][A-Za-z0-9_]*=\S*|sudo|env|command|&)(?:\s+|$)|\{\s*)*/, '')
    .replace(/(?<!\$\{[^\s{}]*)\s*\}$/, '');
  for (const wrapper of WRAPPERS) {
    const found = rest.match(wrapper);
    if (!found) continue;
    const { single, double, bare } = found.groups;
    return parseInstallCommands(single ?? bare ?? double.replace(/\\(["\\$`])/g, '$1'));
  }
  const program = rest.match(/^(?:"([^"]*)"|'([^']*)'|(\S+))/);
  if (!program) return [];
  const tokens = rest.slice(program[0].length).split(/\s+/).filter(Boolean);
  let cmd = path.win32.basename(program[1] ?? program[2] ?? program[3]).toLowerCase().replace(/\.(exe|cmd)$/, '');

  if ((cmd === 'python' || cmd === 'python3' || cmd === 'py') && tokens[0] === '-m' && /^pip3?$/.test(tokens[1] || '')) {
    cmd = tokens[1];
    tokens.splice(0, 2);
  }
  if (cmd === 'uv' && tokens[0] === 'pip') {
    cmd = 'pip';
    tokens.shift();
  }
  if (cmd === 'yarn' && tokens[0] === 'global') tokens.shift();
  if (cmd === 'dotnet' && tokens[0] === 'add') {
    const idx = tokens.indexOf('package');
    if (idx !== -1 && tokens[idx + 1]) return [{ manager: 'dotnet', packages: [tokens[idx + 1]] }];
    return [];
  }
  if (!Object.hasOwn(ADD_SUBCOMMANDS, cmd)) return [];
  const sub = (tokens.shift() || '').toLowerCase();
  if (!ADD_SUBCOMMANDS[cmd].includes(sub)) return [];
  if (/^pip3?$/.test(cmd) && tokens.some((t) => PIP_RESTORE_FLAGS.has(t))) return [];
  if (DRY_RUN_MANAGERS.has(cmd) && tokens.includes('--dry-run')) return [];
  const packages = packageArgs(tokens);
  if (!packages.length) return [];
  if (packages.length === 1 && packages[0].toLowerCase() === cmd) return [];
  return [{ manager: cmd, packages }];
}

export function parseInstallCommands(command) {
  const text = String(command || '').replace(/[\\`]\r?\n/g, ' ').replace(HEREDOC_RE, '$1');
  return (text.match(SEGMENT_RE) || []).flatMap((seg) => parseSegment(seg));
}

export function packageName(token) {
  const t = String(token || '');
  const at = t.indexOf('@', 1);
  const spec = t.search(/[=<>!~[]/);
  const end = Math.min(at === -1 ? t.length : at, spec === -1 ? t.length : spec);
  return t.slice(0, end) || t;
}

function isDeclaredIn(name, deps) {
  const norm = (s) => String(s).toLowerCase().replace(/-/g, '_');
  const n = norm(name);
  return (deps || []).some((d) => norm(d) === n);
}

function isStrictDepPolicy(root, settings = null) {
  const cfg = settings ?? readProjectCheckSettings(root);
  return typeof cfg?.dep_policy === 'string' && cfg.dep_policy.trim().toLowerCase() === 'strict';
}

export function checkDepGuard(call, state, root = process.cwd(), { overrides = null, taskId = null, settings = null, consume = true } = {}) {
  if (settingOff('DEP_GUARD') || isCheckAllowed('dep-guard', { root, settings, overrides, taskId, ignoreOnce: true })) return null;
  if (call?.tool !== 'Bash' && call?.tool !== 'PowerShell') return null;

  const strict = isStrictDepPolicy(root, settings);
  for (const hit of parseInstallCommands(call.input?.command)) {
    const names = hit.packages.map(packageName);
    const deps = installedDeps(hit.manager, call.cwd || root);
    if (deps && names.every((n) => isDeclaredIn(n, deps))) continue;

    const key = `${hit.manager}:${names.map(ledgerName).sort().join(',')}`;
    const eco = MANAGER_ECO[hit.manager];
    if (!strict) {
      if (state.deniedDeps?.[key]) continue;
      if (eco && state.deniedImports && names.every((n) => state.deniedImports[`${eco}:${ledgerName(n)}`])) {
        continue;
      }
    }
    if (isCheckAllowed('dep-guard', { root, settings, overrides, taskId, consume })) continue;

    if (!strict) {
      state.deniedDeps = state.deniedDeps || {};
      state.deniedDeps[key] = true;
      if (eco) {
        state.deniedImports = state.deniedImports || {};
        for (const n of names) state.deniedImports[`${eco}:${ledgerName(n)}`] = true;
      }
    }

    const declaredSample = deps ? [...new Set(deps)].sort().slice(0, 20) : [];
    return {
      gate: 'dep-guard',
      code: 'NEW_DEPENDENCY_INSTALL',
      manager: hit.manager,
      packages: names,
      declared: declaredSample,
      once: !strict,
      ...(strict ? { policy: 'strict' } : {}),
      msg: strict
        ? `Installing '${hit.packages.join(' ')}' adds a new ${hit.manager} dependency, blocked by dep_policy: strict.`
        : `Installing '${hit.packages.join(' ')}' adds a new ${hit.manager} dependency (automated checkpoint, not user refusal).`,
      fix: strict
        ? 'Use stdlib, platform APIs, or declared deps, or ask the user to run foundry allow dep-guard --why "<reason>" in their own terminal.'
        : 'Check stdlib, platform APIs, and declared deps first; retry this install if genuinely needed.',
    };
  }
  return null;
}

// ---------------------------------------------------------------------------
// 2. manifest-guard (Direct edits adding new packages to existing manifests)
// ---------------------------------------------------------------------------

function jsonDepNames(text) {
  try {
    const pkg = JSON.parse(text);
    return new Set(
      Object.keys({
        ...(pkg.dependencies || {}),
        ...(pkg.devDependencies || {}),
        ...(pkg.optionalDependencies || {}),
        ...(pkg.peerDependencies || {}),
      }).map((n) => n.toLowerCase())
    );
  } catch {
    return null;
  }
}

function reqDepNames(text) {
  const names = new Set();
  for (const line of String(text || '').split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('#') || t.startsWith('-')) continue;
    const name = specName(t);
    if (name) names.add(name.toLowerCase());
  }
  return names;
}

export const GUARDED_MANIFESTS = {
  'package.json': { eco: 'node', manager: 'npm', extract: jsonDepNames },
  'requirements.txt': { eco: 'python', manager: 'pip', extract: reqDepNames },
  'pyproject.toml': { eco: 'python', manager: 'pip', extract: pyprojectDepNames },
  'cargo.toml': { eco: 'rust', manager: 'cargo', extract: cargoDepNames },
  'go.mod': { eco: 'go', manager: 'go', extract: goDepNames },
  'composer.json': { eco: 'php', manager: 'composer', extract: composerDepNames },
  'gemfile': { eco: 'ruby', manager: 'gem', extract: gemDepNames },
};

export function checkManifestGuard(call, state, root = process.cwd(), { overrides = null, taskId = null, settings = null, consume = true } = {}) {
  if (settingOff('MANIFEST_GUARD') || isCheckAllowed('manifest-guard', { root, settings, overrides, taskId, ignoreOnce: true })) return null;
  const strict = isStrictDepPolicy(root, settings);
  for (const mut of extractFileMutations(call)) {
    if (mut.kind === 'delete' || mut.isNewFile || !mut.filePath || /node_modules/.test(mut.filePath)) continue;
    const name = basename(mut.filePath).toLowerCase();
    if (!Object.hasOwn(GUARDED_MANIFESTS, name)) continue;
    if (!mut.canLand || typeof mut.resultingText !== 'string' || !mut.existingText) continue;

    const spec = GUARDED_MANIFESTS[name];
    const before = spec.extract(mut.existingText);
    const after = spec.extract(mut.resultingText);
    if (!before || !after) continue;

    const fresh = [...after].filter((n) => !before.has(n)).sort();
    if (!fresh.length) continue;

    let unseen = fresh;
    if (!strict) {
      state.deniedImports = state.deniedImports || {};
      unseen = fresh.filter((n) => !state.deniedImports[`${spec.eco}:${ledgerName(n)}`]);
      if (!unseen.length) continue;
    }
    const relFile = relativeFile(root, mut.filePath, call.cwd || root);
    if (isCheckAllowed('manifest-guard', { root, relFile, settings, overrides, taskId, consume })) continue;
    if (!strict) {
      for (const n of unseen) state.deniedImports[`${spec.eco}:${ledgerName(n)}`] = true;
    }

    const deps = installedDeps(spec.manager, dirname(mut.filePath));
    const fileFlag = relFile ? ` --file "${relFile}"` : '';
    return {
      gate: 'manifest-guard',
      code: 'NEW_MANIFEST_DEPENDENCY',
      file: basename(mut.filePath),
      ecosystem: spec.eco,
      packages: unseen,
      declared: deps ? [...new Set(deps)].sort().slice(0, 20) : [],
      once: !strict,
      ...(strict ? { policy: 'strict' } : {}),
      msg: strict
        ? `Editing ${basename(mut.filePath)} adds new ${spec.eco} dependency (${unseen.join(', ')}), blocked by dep_policy: strict.`
        : `Editing ${basename(mut.filePath)} adds new ${spec.eco} dependency (${unseen.join(', ')}) (automated checkpoint, not user refusal).`,
      fix: strict
        ? `Use stdlib or declared deps, or ask the user to run foundry allow manifest-guard${fileFlag} --why "<reason>" in their own terminal.`
        : `Check stdlib and declared deps first; retry this ${call.rawTool || call.tool} if genuinely needed.`,
    };
  }
  return null;
}

// ---------------------------------------------------------------------------
// 3. import-guard (blankRegions + ^py limited to Python)
// ---------------------------------------------------------------------------

const NODE_BUILTINS = new Set([
  'assert', 'async_hooks', 'buffer', 'child_process', 'cluster', 'console',
  'constants', 'crypto', 'dgram', 'diagnostics_channel', 'dns', 'domain',
  'events', 'fs', 'http', 'http2', 'https', 'inspector', 'module', 'net',
  'os', 'path', 'perf_hooks', 'process', 'punycode', 'querystring',
  'readline', 'repl', 'sqlite', 'stream', 'string_decoder', 'test', 'timers',
  'tls', 'trace_events', 'tty', 'url', 'util', 'v8', 'vm', 'wasi',
  'worker_threads', 'zlib',
]);

const PY_STDLIB = new Set([
  '__future__', 'abc', 'argparse', 'array', 'ast', 'asyncio', 'atexit',
  'base64', 'bdb', 'binascii', 'bisect', 'builtins', 'bz2', 'calendar',
  'cmath', 'cmd', 'code', 'codecs', 'collections', 'colorsys',
  'concurrent', 'configparser', 'contextlib', 'contextvars', 'copy',
  'copyreg', 'cProfile', 'csv', 'ctypes', 'curses', 'dataclasses',
  'datetime', 'dbm', 'decimal', 'difflib', 'dis', 'doctest', 'email',
  'encodings', 'ensurepip', 'enum', 'errno', 'faulthandler', 'fcntl', 'filecmp',
  'fileinput', 'fnmatch', 'fractions', 'ftplib', 'functools', 'gc',
  'getopt', 'getpass', 'gettext', 'glob', 'graphlib', 'grp', 'gzip',
  'hashlib', 'heapq', 'hmac', 'html', 'http', 'idlelib', 'imaplib', 'importlib',
  'inspect', 'io', 'ipaddress', 'itertools', 'json', 'keyword', 'linecache',
  'locale', 'logging', 'lzma', 'mailbox', 'marshal', 'math', 'mimetypes',
  'mmap', 'msvcrt', 'multiprocessing', 'netrc', 'ntpath', 'numbers',
  'operator', 'os', 'pathlib', 'pdb', 'pickle', 'pickletools', 'pkgutil', 'platform',
  'plistlib', 'poplib', 'posixpath', 'pprint', 'profile', 'pstats', 'pty',
  'pwd', 'py_compile', 'pyclbr', 'pydoc', 'queue', 'quopri', 'random',
  're', 'readline', 'reprlib', 'resource', 'rlcompleter', 'runpy', 'sched',
  'secrets', 'select', 'selectors', 'shelve', 'shlex', 'shutil', 'signal',
  'site', 'smtplib', 'socket', 'socketserver', 'sqlite3', 'ssl', 'stat',
  'statistics', 'string', 'stringprep', 'struct', 'subprocess', 'symtable',
  'sys', 'sysconfig', 'syslog', 'tarfile', 'tempfile', 'termios', 'test',
  'textwrap', 'threading', 'time', 'timeit', 'tkinter', 'token', 'tokenize', 'tomllib',
  'trace', 'traceback', 'tracemalloc', 'tty', 'turtle', 'turtledemo', 'types', 'typing',
  'unicodedata', 'unittest', 'urllib', 'uuid', 'venv', 'warnings', 'wave',
  'weakref', 'webbrowser', 'winreg', 'winsound', 'wsgiref', 'xml',
  'xmlrpc', 'zipapp', 'zipfile', 'zipimport', 'zlib', 'zoneinfo',
]);

const JS_EXT = /\.(js|mjs|cjs|jsx|ts|tsx|mts|cts)$/i;
const PY_EXT = /\.py$/i;
const TEST_SUFFIX = /[._](test|spec)\.(js|mjs|cjs|jsx|ts|tsx|mts|cts)$/;

export function ecosystemOf(filePath) {
  if (JS_EXT.test(filePath)) return 'node';
  if (PY_EXT.test(filePath)) return 'python';
  return null;
}

export function isTestFile(filePath) {
  const parts = String(filePath).split(/[\\/]/);
  const name = (parts.at(-1) || '').toLowerCase();
  return (
    name.startsWith('test_') ||
    name.endsWith('_test.py') ||
    TEST_SUFFIX.test(name) ||
    parts.some((p) => /^(test|tests|__tests__)$/i.test(p))
  );
}

function specRoot(spec) {
  if (!spec || spec.startsWith('.') || spec.startsWith('/') || spec.startsWith('#') || /^[A-Za-z]:[\\/]/.test(spec)) return null;
  if (spec === '~' || spec.startsWith('~/') || spec.startsWith('@/')) return null;
  if (/^(node|bun):/.test(spec)) return null;
  const root = spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0];
  if (!root || NODE_BUILTINS.has(root) || NODE_BUILTINS.has(spec)) return null;
  return root;
}

export function jsTypeImportRoots(text, rel = 'file.ts') {
  const roots = new Set();
  const clean = blankRegions(String(text || ''), rel, {
    stripComments: true,
    stripStrings: true,
    keepImportStrings: true,
  });
  const pat = /\b(?:import|export)\s+type\b[^'"\n]*?from\s+['"]([^'"\n]+)['"]/g;
  for (const m of clean.matchAll(pat)) {
    const r = specRoot(m[1]);
    if (r) roots.add(r);
  }
  return roots;
}

export function jsImportRoots(text, rel = 'file.js') {
  const roots = new Set();
  const clean = blankRegions(String(text || ''), rel, {
    stripComments: true,
    stripStrings: true,
    keepImportStrings: true,
  }).replace(/\b(?:import|export)\s+type\b[^;\n]*;?/g, '');

  const pats = [
    /\brequire\s*\(\s*['"]([^'"\n]+)['"]/g,
    /\bimport\s*\(\s*['"]([^'"\n]+)['"]/g,
    /\bimport\s+[^'";]*?from\s+['"]([^'"\n]+)['"]/g,
    /\bexport\s+[^'";]*?from\s+['"]([^'"\n]+)['"]/g,
    /\bimport\s+['"]([^'"\n]+)['"]/g,
  ];
  for (const pat of pats) {
    for (const m of clean.matchAll(pat)) {
      const r = specRoot(m[1]);
      if (r) roots.add(r);
    }
  }
  return roots;
}

export function pyImportRoots(text, rel = 'file.py') {
  const roots = new Set();
  const clean = blankRegions(String(text || ''), rel, {
    stripComments: true,
    stripStrings: true,
  });
  for (const line of clean.split(/\r?\n/)) {
    const im = line.match(/^\s*import\s+(.+)/);
    if (im) {
      for (const part of im[1].split(',')) {
        const root = part.trim().split(/\s+as\s+/)[0].split('.')[0].trim();
        if (root && /^[A-Za-z_][A-Za-z0-9_]*$/.test(root) && !PY_STDLIB.has(root)) roots.add(root);
      }
      continue;
    }
    const fm = line.match(/^\s*from\s+([A-Za-z_][A-Za-z0-9_.]*)\s+import\b/);
    if (fm) {
      const root = fm[1].split('.')[0];
      if (!PY_STDLIB.has(root)) roots.add(root);
    }
  }
  return roots;
}

export const KNOWN_IMPORT_NAMES = {
  pillow: 'pil',
  beautifulsoup4: 'bs4',
  'opencv-python': 'cv2',
  'scikit-learn': 'sklearn',
  pymupdf: 'fitz',
  grpcio: 'grpc',
  protobuf: 'google',
  dnspython: 'dns',
  attrs: 'attr',
  pyyaml: 'yaml',
  pyjwt: 'jwt',
  pyserial: 'serial',
  pyzmq: 'zmq',
  pygithub: 'github',
  'python-dotenv': 'dotenv',
  'python-dateutil': 'dateutil',
  'python-docx': 'docx',
  'python-pptx': 'pptx',
  'python-magic': 'magic',
  'python-multipart': 'multipart',
  'psycopg2-binary': 'psycopg2',
};

/**
 * Limit ^py / ^python- / -binary / underscore normalization strictly to Python!
 * In Node (eco === 'node'), npm package names match exact lowercase names only.
 */
export function declaredNameForms(name, eco = 'node') {
  const n = String(name || '').toLowerCase();
  if (eco !== 'python') return new Set([n]);
  const forms = new Set([
    n,
    n.replace(/-/g, '_'),
    n.replace(/^python-/, ''),
    n.replace(/^py/, ''),
    n.replace(/-binary$/, ''),
  ]);
  if (KNOWN_IMPORT_NAMES[n]) forms.add(KNOWN_IMPORT_NAMES[n]);
  return forms;
}

export function isDeclared(importRoot, deps, eco = 'node') {
  const r = String(importRoot || '').toLowerCase();
  const rUnder = eco === 'python' ? r.replace(/-/g, '_') : r;
  for (const d of deps || []) {
    const forms = declaredNameForms(d, eco);
    if (forms.has(r) || forms.has(rUnder)) return true;
  }
  return false;
}

const ECO_MANIFESTS = { node: ['package.json'], python: ['pyproject.toml', 'requirements.txt'] };

export function findManifest(eco, startDir) {
  if (!startDir || !ECO_MANIFESTS[eco]) return null;
  let dir = resolve(startDir);
  for (let i = 0; i < 16; i++) {
    for (const name of ECO_MANIFESTS[eco]) {
      try {
        if (existsSync(join(dir, name))) return { dir, name };
      } catch {
        /* continue */
      }
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

function isLocalPyModule(importRoot, dirs) {
  for (const base of dirs) {
    try {
      if (existsSync(join(base, importRoot)) || existsSync(join(base, `${importRoot}.py`))) return true;
    } catch {
      /* continue */
    }
  }
  return false;
}

export function newImports(eco, incomingText, existingText, deps, filePath = '') {
  const extract = eco === 'node' ? jsImportRoots : pyImportRoots;
  const rel = filePath || (eco === 'node' ? 'file.js' : 'file.py');
  const incoming = extract(incomingText, rel);
  if (!incoming.size) return [];
  const existing = extract(existingText, rel);
  return [...incoming].filter((r) => !existing.has(r) && !isDeclared(r, deps, eco)).sort();
}

export function checkImportGuard(call, state, root = process.cwd(), { overrides = null, taskId = null, settings = null, consume = true } = {}) {
  if (settingOff('IMPORT_GUARD') || isCheckAllowed('import-guard', { root, settings, overrides, taskId, ignoreOnce: true })) return null;
  const strict = isStrictDepPolicy(root, settings);

  for (const mut of extractFileMutations(call)) {
    if (mut.kind === 'delete' || !mut.filePath || /node_modules/.test(mut.filePath) || isTestFile(mut.filePath)) {
      continue;
    }
    const eco = /\.ipynb$/i.test(mut.filePath) ? 'python' : ecosystemOf(mut.filePath);
    if (!eco) continue;
    if (!mut.canLand) continue;

    const inspectText = typeof mut.resultingText === 'string' ? mut.resultingText : mut.addedText;
    if (!inspectText) continue;

    const fileDir = dirname(resolve(mut.filePath));
    const manifest = findManifest(eco, fileDir);
    if (!manifest) continue;

    const deps = installedDeps(eco === 'node' ? 'npm' : 'pip', fileDir);
    let fresh = newImports(eco, inspectText, mut.existingText, deps, mut.filePath);
    if (eco === 'python') {
      const localDirs = [fileDir, manifest.dir, join(manifest.dir, 'src')];
      fresh = fresh.filter((r) => !isLocalPyModule(r, localDirs));
    } else if (fresh.length) {
      // Node resolves a package's own name to itself only when its nearest manifest names it and has exports.
      // The manifest is read from disk, so a name changed in this same edit does not count.
      let pkg = null;
      try {
        pkg = JSON.parse(readText(join(manifest.dir, manifest.name)));
      } catch {
        /* no self-reference */
      }
      if (pkg && typeof pkg.name === 'string' && pkg.name && pkg.exports != null) fresh = fresh.filter((r) => r !== pkg.name);
    }
    if (!fresh.length) continue;

    let unseen = fresh;
    if (!strict) {
      state.deniedImports = state.deniedImports || {};
      unseen = fresh.filter((r) => !state.deniedImports[`${eco}:${ledgerName(r)}`]);
      if (!unseen.length) continue;
    }
    const relFile = relativeFile(root, mut.filePath, call.cwd || root);
    if (isCheckAllowed('import-guard', { root, relFile, settings, overrides, taskId, consume })) continue;
    if (!strict) {
      for (const r of unseen) state.deniedImports[`${eco}:${ledgerName(r)}`] = true;
    }

    const fileFlag = relFile ? ` --file "${relFile}"` : '';
    return {
      gate: 'import-guard',
      code: 'UNDECLARED_IMPORT',
      file: basename(mut.filePath),
      ecosystem: eco,
      manifest: manifest.name,
      packages: unseen,
      declared: deps ? [...new Set(deps)].sort().slice(0, 20) : [],
      once: !strict,
      ...(strict ? { policy: 'strict' } : {}),
      msg: strict
        ? `Importing ${unseen.join(', ')} in ${basename(mut.filePath)} adds an undeclared ${eco} dependency not in ${manifest.name}, blocked by dep_policy: strict.`
        : `Importing ${unseen.join(', ')} in ${basename(mut.filePath)} adds an undeclared ${eco} dependency not in ${manifest.name} (automated checkpoint, not user refusal).`,
      fix: strict
        ? `Use stdlib or declared deps, or ask the user to run foundry allow import-guard${fileFlag} --why "<reason>" in their own terminal.`
        : `Use stdlib or declared deps first; retry this ${call.rawTool || call.tool} if genuinely needed.`,
    };
  }
  return null;
}

// ---------------------------------------------------------------------------
// 4. file-meter (exempt /brain/[^/]+/ & %LOCALAPPDATA%\Temp, keep ~/.gemini/antigravity/scratch/<app>/)
// ---------------------------------------------------------------------------

function normPath(p) {
  return resolve(p).replace(/\\/g, '/').toLowerCase();
}

function isInsideDir(target, dir) {
  const prefix = dir.endsWith('/') ? dir : `${dir}/`;
  return target === dir || target.startsWith(prefix);
}

function isTempExempt(target, normRoot, tempDir) {
  if (!isInsideDir(target, tempDir)) return false;
  if (normRoot && normRoot !== tempDir && isInsideDir(normRoot, tempDir) && isInsideDir(target, normRoot)) {
    return false;
  }
  return true;
}

export function isExemptFileMeterPath(filePath, root = null) {
  const target = normPath(root ? resolve(root, filePath) : filePath);
  const normRoot = root ? normPath(root) : null;

  if (isTempExempt(target, normRoot, normPath(tmpdir()))) return true;

  if (process.env.LOCALAPPDATA) {
    if (isTempExempt(target, normRoot, normPath(join(process.env.LOCALAPPDATA, 'Temp')))) return true;
  }
  if (/\/appdata\/local\/temp(\/|$)/i.test(target)) {
    const rootInAppDataTemp = Boolean(normRoot && /\/appdata\/local\/temp\/.+/i.test(normRoot));
    if (!(rootInAppDataTemp && isInsideDir(target, normRoot))) return true;
  }

  if (target.includes('/scratchpad/')) return true;
  // Exempt Antigravity per-conversation artifact directory (/brain/<conv-id>/...),
  // while deliberately NOT exempting ~/.gemini/antigravity/scratch/<app>/ projects.
  if (/\/brain\/[^/]+(\/|$)/.test(target)) return true;

  return false;
}

export function classifyFileKind(filePath) {
  const p = normPath(filePath);
  const name = p.slice(p.lastIndexOf('/') + 1);
  if (/(^|\/)(dist|build|out|coverage|node_modules|__generated__|generated)\//.test(p)) return 'generated';
  if (/\.min\.js$|\.d\.ts$|\.g\.dart$|\.generated\.|_pb2\.py$|\.pb\.go$/.test(p)) return 'generated';
  if (/(^|\/)(tests?|__tests__|specs?)\//.test(p)) return 'test';
  if (/^test_.+/.test(name) || /[._](test|spec)\.[a-z0-9]+$/.test(name)) return 'test';
  if (/(^|\/)(fixtures?|__fixtures__|testdata|mocks?|__mocks__|__snapshots__)\//.test(p)) return 'fixture';
  if (/\.snap$/.test(name)) return 'fixture';
  if (/(^|\/)(migrations?|migrate)\//.test(p)) return 'migration';
  if (/(^|\/)docs?\//.test(p) || /\.(md|mdx|rst|adoc|txt)$/.test(name)) return 'docs';
  if (/\.(json|ya?ml|toml|ini|cfg|conf|env|properties|lock)$/.test(name)) return 'config';
  if (/^\.[^/]+rc(\.[a-z]+)?$/.test(name) || /^(dockerfile|makefile)$/.test(name)) return 'config';
  if (/\.config\.[a-z]+$/.test(name) || name.startsWith('.')) return 'config';
  if (/\.(svg|png|jpe?g|gif|ico|webp|avif|bmp|woff2?|ttf|otf|eot|mp4|webm|mp3|wav|pdf)$/.test(name)) return 'asset';
  return 'production';
}

function isGitIgnored(filePath) {
  const file = resolve(filePath);
  let dir = dirname(file);
  while (!existsSync(dir)) {
    const up = dirname(dir);
    if (up === dir) return false;
    dir = up;
  }
  return gitExec(['check-ignore', '-q', '--', path.relative(dir, file)], dir) !== null;
}

export function stepTurnBudget(turn, key, budget, kind = 'production', countAll = false) {
  const next =
    turn && turn.turnKey === key
      ? { ...turn, kinds: { ...(turn.kinds || {}) } }
      : { turnKey: key, count: 0, fired: false, kinds: {} };
  next.kinds[kind] = (next.kinds[kind] || 0) + 1;
  const counts = countAll || kind === 'production';
  if (counts) next.count += 1;
  const deny = counts && next.count > budget && !next.fired;
  if (deny) next.fired = true;
  return { next, deny };
}

export function checkFileMeter(
  call,
  state,
  event = {},
  host = 'claude',
  root = process.cwd(),
  { overrides = null, taskId = null, task = null, settings = null, optInOnly = false, consume = true } = {}
) {
  const cfgBudget = Number(settings?.file_budget);
  const hasCfgBudget = Number.isFinite(cfgBudget) && cfgBudget > 0;
  const hasEnabledCheck = Array.isArray(settings?.enabled_checks) && settings.enabled_checks.includes('file-meter');
  if (optInOnly && !settingGiven('FILE_BUDGET') && !settingGiven('FILE_METER') && !hasCfgBudget && !hasEnabledCheck) {
    return null;
  }
  const budget = settingNumber('FILE_BUDGET', hasCfgBudget ? Math.trunc(cfgBudget) : 4);
  if (budget <= 0 || settingOff('FILE_METER') || isCheckAllowed('file-meter', { root, overrides, taskId, ignoreOnce: true })) {
    return null;
  }
  const rawCeiling = settingGiven('FILE_BUDGET') || hasCfgBudget;
  const turnKey = turnKeyOf(event, host);

  for (const mut of extractFileMutations(call)) {
    if (!mut.isNewFile || !mut.filePath || isExemptFileMeterPath(mut.filePath, root)) continue;
    const relFile = relativeFile(root, mut.filePath, call.cwd || root);
    if (
      relFile &&
      Array.isArray(task?.planned_touches) &&
      task.planned_touches.some((pat) => matchScope(pat, relFile))
    ) {
      continue;
    }
    if (relFile && isCheckAllowed('file-meter', { root, relFile, overrides, taskId, ignoreOnce: true })) continue;
    const kind = classifyFileKind(mut.filePath);
    if ((rawCeiling || kind === 'production') && isGitIgnored(mut.filePath)) continue;

    const { next, deny } = stepTurnBudget(state.turn, turnKey, budget, kind, rawCeiling);
    if (deny && isCheckAllowed('file-meter', { root, relFile, overrides, taskId, consume })) {
      next.fired = false;
      state.turn = next;
      continue;
    }
    state.turn = next;
    if (!deny) continue;

    return {
      gate: 'file-meter',
      code: 'NEW_FILE_BUDGET_EXCEEDED',
      file: basename(mut.filePath),
      count: next.count,
      budget,
      once: true,
      msg: `New ${rawCeiling ? 'file' : 'production file'} #${next.count} this turn exceeds budget ${budget} (automated checkpoint, not user refusal).`,
      fix: `Check if an existing module covers this; retry this ${call.rawTool || call.tool} to keep creating files this turn.`,
    };
  }
  return null;
}

// ---------------------------------------------------------------------------
// 5. Unused-Dependencies Audit (for `foundry doctor --unused-deps`)
// ---------------------------------------------------------------------------

const SKIP_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', 'out', 'target', 'coverage',
  '.venv', 'venv', '__pycache__', '.next', '.nuxt', '.cache', '.turbo',
  'vendor', '.tox', '.eggs', 'egg-info',
]);
const COMPONENT_EXT = /\.(vue|svelte|astro|mdx)$/i;

function walkSourceFiles(dir) {
  const files = [];
  const walk = (d) => {
    let entries;
    try {
      entries = readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = join(d, e.name);
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(e.name) || e.name.endsWith('.egg-info')) continue;
        walk(full);
      } else if (e.isFile()) {
        if (ecosystemOf(full) || COMPONENT_EXT.test(full)) files.push(full);
      }
    }
  };
  walk(dir);
  return files;
}

export function auditUnusedDeps(projectDir) {
  const root = resolve(projectDir);
  const nodeDeps = readNodeDeps(root);
  const pyDeps = readPythonDeps(root);
  if (!nodeDeps && !pyDeps) {
    return { ok: true, ecosystems: [], confirmed: [], likely: [], unknown: [] };
  }

  const importedNode = new Set();
  const importedPy = new Set();
  const allTextChunks = [];
  for (const file of walkSourceFiles(root)) {
    const text = readText(file);
    if (!text) continue;
    allTextChunks.push(text);
    const eco = ecosystemOf(file) || 'node';
    if (eco === 'node') {
      for (const r of jsImportRoots(text, file)) importedNode.add(r.toLowerCase());
      for (const r of jsTypeImportRoots(text, file)) importedNode.add(r.toLowerCase());
    } else {
      for (const r of pyImportRoots(text, file)) importedPy.add(r.toLowerCase());
    }
  }

  let pkgJson = null;
  try {
    pkgJson = JSON.parse(readText(join(root, 'package.json')) || 'null');
  } catch {
    pkgJson = null;
  }
  const scriptsText = pkgJson ? Object.values(pkgJson.scripts || {}).join('\n') : '';
  const corpus = `${scriptsText}\n${allTextChunks.join('\n')}`;

  const peerOnly = new Set();
  const devDeps = new Set(Object.keys(pkgJson?.devDependencies || {}));
  if (pkgJson) {
    const carried = new Set(Object.keys({ ...pkgJson.dependencies, ...pkgJson.devDependencies, ...pkgJson.optionalDependencies }));
    for (const p of Object.keys(pkgJson.peerDependencies || {})) {
      if (!carried.has(p)) peerOnly.add(p);
    }
  }

  const confirmed = [];
  const likely = [];
  const unknown = [];
  const ecosystems = [];

  if (nodeDeps) {
    ecosystems.push('node');
    const hasNodeModules = existsSync(join(root, 'node_modules'));
    for (const dep of nodeDeps) {
      if (peerOnly.has(dep)) continue;
      if (importedNode.has(dep.toLowerCase())) continue;
      if (dep.startsWith('@types/') || ['typescript', 'ts-node', 'tsx'].includes(dep)) {
        unknown.push({ ecosystem: 'node', package: dep, reason: 'types/toolchain' });
        continue;
      }
      if (corpus.includes(dep)) {
        unknown.push({ ecosystem: 'node', package: dep, reason: 'mentioned-in-scripts-or-source' });
        continue;
      }
      let hasBinOrPeer = false;
      if (hasNodeModules) {
        try {
          const depPkg = JSON.parse(readText(join(root, 'node_modules', dep, 'package.json')) || '{}');
          if (depPkg.bin) hasBinOrPeer = true;
        } catch {
          /* ignore */
        }
      }
      if (hasBinOrPeer || devDeps.has(dep)) {
        unknown.push({ ecosystem: 'node', package: dep, reason: hasBinOrPeer ? 'ships-cli-bin' : 'devDependency' });
      } else if (hasNodeModules) {
        confirmed.push({ ecosystem: 'node', package: dep });
      } else {
        likely.push({ ecosystem: 'node', package: dep });
      }
    }
  }

  if (pyDeps) {
    ecosystems.push('python');
    const usedList = [...importedPy];
    for (const dep of pyDeps) {
      const forms = declaredNameForms(dep, 'python');
      if (usedList.some((u) => forms.has(u) || forms.has(u.replace(/-/g, '_')))) continue;
      if (corpus.toLowerCase().includes(dep.toLowerCase())) {
        unknown.push({ ecosystem: 'python', package: dep, reason: 'mentioned-in-source' });
      } else {
        likely.push({ ecosystem: 'python', package: dep });
      }
    }
  }

  return { ok: true, ecosystems, confirmed, likely, unknown };
}
