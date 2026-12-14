// Copy-on-Write Polyglot Sandbox, LF-Normalized Repo-Relative codeDigest, and WAL-Safe Ephemeral seed_dir Snapshotting.
// Roadmap-independent (zero dependency on ROADMAP.jsonl or lib/ledger.mjs); zero external dependencies; zero dynamic import().
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  rmdirSync,
  rmSync,
  statSync,
  symlinkSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  gitExec,
  POLYGLOT_TOP_CACHE_DIRS,
  registerSignalCleanup,
  unlinkOneJunction,
  unlinkWorktreeJunctions,
  writeWorktreeOwner,
} from '../host-adapter.mjs';
import { RUNTIME_HOOK_PATH, RUNTIME_HOOK_URL } from './runtime-hook.mjs';
import {
  checkInlineEvalFlags,
  checkNodeSandboxFlags,
  DEFAULT_STOKES_TIMEOUT_MS,
  isForbiddenEnvKey,
  normalizeBinaryName,
  stripStokesEnv,
  tokenizeCommand,
  WRAPPER_BINARY_NAMES,
} from './sigma.mjs';

const requireBuiltin = createRequire(import.meta.url);
const WINDOWS = process.platform === 'win32';
const SQLITE_MAGIC = Buffer.from('SQLite format 3\0', 'ascii');
const DEFAULT_OUTPUT_CAP = 256 * 1024;

export const DEFAULT_IGNORE_DIRS = new Set([
  '.git',
  '.foundry',
  'node_modules',
  '.venv',
  'venv',
  '.pixi',
  'vendor',
  'target',
  '.gradle',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  '.next',
  '.nuxt',
  'dist',
  'build',
]);

const DEFAULT_IGNORE_FILES = new Set(['ROADMAP.jsonl', '.git']);
const BINARY_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.bmp', '.tiff', '.avif',
  '.pdf', '.wav', '.mp3', '.ogg', '.flac', '.mp4', '.webm', '.mov',
  '.zip', '.gz', '.tar', '.tgz', '.bz2', '.xz', '.7z', '.br', '.zst',
  '.wasm', '.sqlite', '.sqlite3', '.db', '.db-wal', '.db-shm',
  '.exe', '.dll', '.so', '.dylib', '.bin', '.dat', '.o', '.a', '.pyc', '.class',
  '.woff', '.woff2', '.ttf', '.otf', '.eot',
]);

function compareCodepoint(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function realOrResolve(targetPath) {
  const abs = resolve(String(targetPath));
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

function isInsideRoot(rootAbs, targetAbs) {
  const cmpRoot = WINDOWS ? rootAbs.toLowerCase() : rootAbs;
  const cmpTarget = WINDOWS ? targetAbs.toLowerCase() : targetAbs;
  const rel = relative(cmpRoot, cmpTarget);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !rel.startsWith('../') && !isAbsolute(rel));
}

export function copyFileCow(src, dst) {
  mkdirSync(dirname(dst), { recursive: true });
  try {
    copyFileSync(src, dst, fsConstants.COPYFILE_FICLONE);
  } catch {
    copyFileSync(src, dst);
  }
}

export function syncRelativeFile(srcRoot, dstRoot, rel) {
  const srcPath = join(srcRoot, rel);
  const dstPath = join(dstRoot, rel);
  if (!isInsideRoot(srcRoot, srcPath) || !isInsideRoot(dstRoot, dstPath)) return;
  let st = null;
  try {
    st = lstatSync(srcPath);
  } catch {
    st = null;
  }
  if (!st || !st.isFile()) {
    rmSync(dstPath, { recursive: true, force: true });
    return;
  }
  try {
    const dstSt = lstatSync(dstPath);
    if (!dstSt.isFile()) rmSync(dstPath, { recursive: true, force: true });
  } catch {
    /* absent */
  }
  copyFileCow(srcPath, dstPath);
}

export function filesMatchBytes(pathA, pathB) {
  let stA = null;
  let stB = null;
  try {
    stA = lstatSync(pathA);
  } catch {
    stA = null;
  }
  try {
    stB = lstatSync(pathB);
  } catch {
    stB = null;
  }
  const isFileA = Boolean(stA && stA.isFile());
  const isFileB = Boolean(stB && stB.isFile());
  if (isFileA !== isFileB) return false;
  if (!isFileA && !isFileB) return true;
  if (stA.size !== stB.size) return false;
  return readFileSync(pathA).equals(readFileSync(pathB));
}

export function clearDirContents(targetDir) {
  if (!targetDir || !existsSync(targetDir)) return;
  try {
    for (const ent of readdirSync(targetDir)) {
      rmSync(join(targetDir, ent), { recursive: true, force: true });
    }
  } catch {
    /* ignore */
  }
}

function rmDirSafe(targetDir) {
  if (!targetDir || !existsSync(targetDir)) return;
  try {
    rmSync(targetDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 120 });
  } catch {
    /* best-effort cleanup on Windows file handles */
  }
}

// ---------------------------------------------------------------------------
// LF-Normalized Repo-Relative codeDigest
// ---------------------------------------------------------------------------

export function isBinaryBuffer(buf, relPath = '') {
  if (relPath && BINARY_EXTS.has(extname(relPath).toLowerCase())) return true;
  if (!Buffer.isBuffer(buf) || buf.length === 0) return false;
  const probeLen = Math.min(buf.length, 8192);
  for (let i = 0; i < probeLen; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

export function normalizeTextLF(input) {
  const str = Buffer.isBuffer(input) ? input.toString('utf8') : String(input ?? '');
  return Buffer.from(str.replace(/\r\n/g, '\n').replace(/\r/g, '\n'), 'utf8');
}

export function hashFileLFNormalized(absPath, relPath = '') {
  const raw = readFileSync(absPath);
  const binary = isBinaryBuffer(raw, relPath || absPath);
  const payload = binary ? raw : normalizeTextLF(raw);
  return {
    sha256: createHash('sha256').update(payload).digest('hex'),
    bytes: payload.length,
    binary,
  };
}

function isSameDirPath(a, b) {
  return WINDOWS ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function isExcludedRelPath(rel, { ignoreDirs = DEFAULT_IGNORE_DIRS, ignoreFiles = DEFAULT_IGNORE_FILES } = {}) {
  const norm = String(rel || '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (!norm || norm === '.' || norm === '..' || norm.startsWith('../') || isAbsolute(norm)) return true;
  const parts = norm.split('/');
  const base = parts[parts.length - 1];
  if (!base || base === '.' || base === '..' || base === '.git') return true;
  for (let i = 0; i < parts.length - 1; i++) {
    if (ignoreDirs.has(parts[i])) return true;
  }
  if (parts.length === 1 && ignoreFiles.has(base)) return true;
  if (/^ROADMAP\.jsonl\.backup-/.test(norm)) return true;
  return false;
}

function walkRegularFiles(
  baseDir,
  { ignoreDirs = DEFAULT_IGNORE_DIRS, ignoreFiles = DEFAULT_IGNORE_FILES, dirsOut = null } = {},
  relDir = '',
  out = []
) {
  let entries = [];
  try {
    entries = readdirSync(join(baseDir, relDir), { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (ignoreDirs.has(entry.name)) continue;
      if (dirsOut) dirsOut.push(rel);
      walkRegularFiles(baseDir, { ignoreDirs, ignoreFiles, dirsOut }, rel, out);
    } else if (entry.isFile()) {
      if (entry.name === '.git') continue;
      if (!relDir && ignoreFiles.has(entry.name)) continue;
      if (/^ROADMAP\.jsonl\.backup-/.test(rel)) continue;
      out.push(rel);
    }
  }
  return out;
}

/**
 * Lists regular workspace files under `rootDir`. When `respectGit` is enabled and `rootDir` is a
 * non-ignored Git checkout, scopes strictly to Git-indexed and non-ignored workspace files
 * (`git ls-files --cached --others --exclude-standard`) so `.gitignore`d artifacts and secrets
 * never enter Stokes digests or sandboxes. Falls back to filesystem walk outside Git checkouts.
 */
export function listWorkspaceFiles(
  rootDir,
  { ignoreDirs = DEFAULT_IGNORE_DIRS, ignoreFiles = DEFAULT_IGNORE_FILES, respectGit = true, dirsOut = null } = {}
) {
  const rootAbs = realOrResolve(rootDir);
  if (respectGit) {
    const topRaw = gitExec(['rev-parse', '--show-toplevel'], rootAbs);
    if (topRaw !== null) {
      const topReal = realOrResolve(topRaw.trim());
      const useGit =
        isSameDirPath(topReal, rootAbs) ||
        (isInsideRoot(topReal, rootAbs) && gitExec(['check-ignore', '-q', '.'], rootAbs) === null);
      if (useGit) {
        const lsRaw = gitExec(
          ['--literal-pathspecs', 'ls-files', '--cached', '--others', '--exclude-standard', '-z', '--', '.'],
          rootAbs
        );
        if (lsRaw !== null) {
          const seen = new Set();
          const out = [];
          for (const raw of lsRaw.split('\0')) {
            if (!raw) continue;
            const rel = raw.replace(/\\/g, '/').replace(/^\.\//, '');
            if (seen.has(rel) || isExcludedRelPath(rel, { ignoreDirs, ignoreFiles })) continue;
            const abs = resolve(rootAbs, rel);
            if (!isInsideRoot(rootAbs, abs)) continue;
            try {
              if (!lstatSync(abs).isFile()) continue;
            } catch {
              continue;
            }
            seen.add(rel);
            out.push(rel);
          }
          return out.sort(compareCodepoint);
        }
      }
    }
  }
  return walkRegularFiles(rootAbs, { ignoreDirs, ignoreFiles, dirsOut }).sort(compareCodepoint);
}

export function computeCodeDigest(
  rootDir,
  { files = null, ignoreDirs = DEFAULT_IGNORE_DIRS, ignoreFiles = DEFAULT_IGNORE_FILES, respectGit = true, dirsOut = null } = {}
) {
  const rootAbs = realOrResolve(rootDir);
  if (!existsSync(rootAbs) || !statSync(rootAbs).isDirectory()) {
    const err = new Error(`codeDigest root does not exist or is not a directory: ${rootDir}`);
    err.code = 'CODE_ROOT_MISSING';
    throw err;
  }

  let relFiles;
  if (Array.isArray(files)) {
    relFiles = [
      ...new Set(
        files
          .map((f) => String(f || '').trim().replace(/\\/g, '/').replace(/^\.\//, ''))
          .filter(Boolean)
      ),
    ].sort(compareCodepoint);
  } else {
    relFiles = listWorkspaceFiles(rootAbs, { ignoreDirs, ignoreFiles, respectGit, dirsOut });
  }

  const hash = createHash('sha256');
  const records = [];
  for (const rel of relFiles) {
    const abs = resolve(rootAbs, rel);
    if (!isInsideRoot(rootAbs, abs)) {
      const err = new Error(`codeDigest path escapes root: ${rel}`);
      err.code = 'PATH_ESCAPE';
      throw err;
    }
    if (!existsSync(abs)) {
      hash.update(`D\0${rel}\n`);
      records.push({ path: rel, sha256: null, bytes: 0, binary: false, missing: true });
      continue;
    }
    const realFile = realOrResolve(abs);
    if (!isInsideRoot(rootAbs, realFile)) {
      const err = new Error(`codeDigest symlink escapes root: ${rel}`);
      err.code = 'PATH_ESCAPE';
      throw err;
    }
    if (!statSync(realFile).isFile()) continue;
    const info = hashFileLFNormalized(realFile, rel);
    hash.update(`F\0${rel}\0${info.binary ? '1' : '0'}\0${info.sha256}\n`);
    records.push({ path: rel, ...info });
  }

  return {
    digest: hash.digest('hex'),
    file_count: records.filter((r) => !r.missing).length,
    files: records,
  };
}

// ---------------------------------------------------------------------------
// WAL-Safe Ephemeral seed_dir Snapshotting
// ---------------------------------------------------------------------------

export function isSqliteFile(absPath) {
  try {
    const st = statSync(absPath);
    if (!st.isFile() || st.size < SQLITE_MAGIC.length) return false;
    const fd = openSync(absPath, 'r');
    try {
      const hdr = Buffer.alloc(SQLITE_MAGIC.length);
      const n = readSync(fd, hdr, 0, SQLITE_MAGIC.length, 0);
      return n === SQLITE_MAGIC.length && hdr.equals(SQLITE_MAGIC);
    } finally {
      closeSync(fd);
    }
  } catch {
    return false;
  }
}

function vacuumSqliteInto(srcFile, dstFile) {
  const { DatabaseSync } = requireBuiltin('node:sqlite');
  mkdirSync(dirname(dstFile), { recursive: true });
  rmSync(dstFile, { force: true });
  const escapedDst = dstFile.replace(/'/g, "''");

  // Primary path: read-only connection directly folds committed + WAL frames into dstFile without touching srcDir.
  let db = null;
  try {
    db = new DatabaseSync(srcFile, { open: true, readOnly: true });
    db.exec(`VACUUM INTO '${escapedDst}'`);
    return;
  } catch {
    // Fallback for read-only source directory with un-checkpointed -wal sidecar where SQLite cannot create -shm:
    // copy main db + -wal + -shm to a temp staging directory and VACUUM INTO dstFile from there.
    const stageDir = mkdtempSync(join(tmpdir(), 'foundry-stokes-wal-'));
    let stageDb = null;
    try {
      const base = basename(srcFile);
      const stageSrc = join(stageDir, base);
      const srcDirReal = realOrResolve(dirname(srcFile));
      copyFileSync(srcFile, stageSrc);
      for (const suffix of ['-wal', '-shm']) {
        const sidecar = `${srcFile}${suffix}`;
        if (existsSync(sidecar)) {
          const realSidecar = realOrResolve(sidecar);
          if (!isInsideRoot(srcDirReal, realSidecar)) {
            const err = new Error(`SQLite sidecar symlink escapes seed directory: ${base}${suffix}`);
            err.code = 'SYMLINK_ESCAPE';
            throw err;
          }
          copyFileSync(realSidecar, `${stageSrc}${suffix}`);
        }
      }
      stageDb = new DatabaseSync(stageSrc);
      stageDb.exec(`VACUUM INTO '${escapedDst}'`);
    } finally {
      if (stageDb) {
        try {
          stageDb.close();
        } catch {
          /* ignore */
        }
      }
      rmDirSafe(stageDir);
    }
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        /* ignore */
      }
    }
  }
}

const MAX_SEED_WALK_DEPTH = 64;

function walkSeedEntries(
  seedRootReal,
  repoRootReal,
  relDir = '',
  filesOut = [],
  visitedDirs = new Set([WINDOWS ? seedRootReal.toLowerCase() : seedRootReal]),
  depth = 0
) {
  if (depth > MAX_SEED_WALK_DEPTH) {
    const err = new Error(`seed_dir directory depth exceeds maximum (${MAX_SEED_WALK_DEPTH}): ${relDir}`);
    err.code = 'SYMLINK_CYCLE';
    throw err;
  }
  const curDir = join(seedRootReal, relDir);
  const entries = readdirSync(curDir, { withFileTypes: true });
  for (const entry of entries) {
    const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
    const abs = join(seedRootReal, rel);
    const lst = lstatSync(abs);
    if (lst.isSymbolicLink()) {
      const targetReal = realOrResolve(abs);
      if (!isInsideRoot(seedRootReal, targetReal) || (repoRootReal && !isInsideRoot(repoRootReal, targetReal))) {
        const err = new Error(`seed_dir symlink escapes boundary: ${rel}`);
        err.code = 'SYMLINK_ESCAPE';
        throw err;
      }
      const st = statSync(targetReal);
      if (st.isDirectory()) {
        const visitKey = WINDOWS ? targetReal.toLowerCase() : targetReal;
        if (visitedDirs.has(visitKey)) {
          const err = new Error(`seed_dir symlink cycle detected at: ${rel}`);
          err.code = 'SYMLINK_CYCLE';
          throw err;
        }
        const nextVisited = new Set(visitedDirs);
        nextVisited.add(visitKey);
        walkSeedEntries(seedRootReal, repoRootReal, rel, filesOut, nextVisited, depth + 1);
      } else if (st.isFile()) {
        filesOut.push({ rel, abs: targetReal });
      }
      continue;
    }
    if (lst.isDirectory()) {
      const realSub = realOrResolve(abs);
      const visitKey = WINDOWS ? realSub.toLowerCase() : realSub;
      if (visitedDirs.has(visitKey)) {
        const err = new Error(`seed_dir directory cycle detected at: ${rel}`);
        err.code = 'SYMLINK_CYCLE';
        throw err;
      }
      const nextVisited = new Set(visitedDirs);
      nextVisited.add(visitKey);
      walkSeedEntries(seedRootReal, repoRootReal, rel, filesOut, nextVisited, depth + 1);
    } else if (lst.isFile()) {
      filesOut.push({ rel, abs });
    }
  }
  return filesOut;
}

export function snapshotSeedDir(srcSeedDir, dstSeedDir, { repoRoot = null } = {}) {
  const srcAbs = resolve(srcSeedDir);
  if (!existsSync(srcAbs)) {
    const err = new Error(`seed_dir not found: ${srcSeedDir}`);
    err.code = 'SEED_DIR_MISSING';
    throw err;
  }
  const srcReal = realOrResolve(srcAbs);
  const repoReal = repoRoot ? realOrResolve(repoRoot) : null;
  if (repoReal && !isInsideRoot(repoReal, srcReal)) {
    const err = new Error(`seed_dir escapes repository root: ${srcSeedDir}`);
    err.code = 'PATH_ESCAPE';
    throw err;
  }
  if (!statSync(srcReal).isDirectory()) {
    const err = new Error(`seed_dir is not a directory: ${srcSeedDir}`);
    err.code = 'SEED_DIR_NOT_DIRECTORY';
    throw err;
  }

  rmDirSafe(dstSeedDir);
  mkdirSync(dstSeedDir, { recursive: true });

  const discovered = walkSeedEntries(srcReal, repoReal).sort((a, b) => compareCodepoint(a.rel, b.rel));
  const sqliteRelSet = new Set();
  const skipWalSidecars = new Set();

  for (const item of discovered) {
    if (isSqliteFile(item.abs)) {
      sqliteRelSet.add(item.rel);
      skipWalSidecars.add(`${item.rel}-wal`);
      skipWalSidecars.add(`${item.rel}-shm`);
      skipWalSidecars.add(`${item.rel}-journal`);
    }
  }

  const sqliteFiles = [];
  for (const item of discovered) {
    if (skipWalSidecars.has(item.rel)) continue;
    const dstPath = join(dstSeedDir, item.rel);
    if (sqliteRelSet.has(item.rel)) {
      vacuumSqliteInto(item.abs, dstPath);
      sqliteFiles.push(item.rel);
    } else {
      copyFileCow(item.abs, dstPath);
    }
  }

  const digestInfo = computeCodeDigest(dstSeedDir, { ignoreDirs: new Set(), ignoreFiles: new Set(), respectGit: false });
  return {
    ok: true,
    src_dir: srcReal,
    dst_dir: realOrResolve(dstSeedDir),
    seed_digest: digestInfo.digest,
    sqlite_files: sqliteFiles,
    file_count: digestInfo.file_count,
  };
}

// ---------------------------------------------------------------------------
// Process-Tree Bounded Execution
// ---------------------------------------------------------------------------

function killProcessTree(pid) {
  if (!pid) return;
  if (WINDOWS) {
    spawnSync('taskkill', ['/T', '/F', '/PID', String(pid)], { windowsHide: true, stdio: 'ignore', timeout: 5000 });
    return;
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* already exited */
    }
  }
}

const BASE_SCRUB_ENV_EXACT = new Set([
  'NODE_OPTIONS',
  'NODE_TEST_CONTEXT',
  'STOKES_SIGMA_HMAC_KEY',
  'STOKES_HOOK_CONFIG',
  'STOKES_RUNTIME_HOOK',
  'STOKES_ALLOW_NET',
  'STOKES_ALLOW_LOOPBACK',
  'STOKES_BLOCK_SPAWN',
  'STOKES_HOOK_LOG',
  'STOKES_DETERMINISTIC_SEED',
  'STOKES_FIXED_TIME_MS',
  'STOKES_SANDBOX_ROOT',
  'STOKES_WORK_DIR',
  'STOKES_TMP_DIR',
  'STOKES_SEED_DIR',
  'STOKES_BROWSER_PATH',
]);

function isAllowedRuntimeProbeEnvKey(key) {
  const upper = String(key || '').toUpperCase();
  return upper === 'STOKES_PROBE_JSON' || upper === 'STOKES_ARGS_JSON' || upper.startsWith('STOKES_VAR_');
}

function setEnvCaseInsensitive(envObj, key, value) {
  const upper = key.toUpperCase();
  for (const k of Object.keys(envObj)) {
    if (k !== key && k.toUpperCase() === upper) delete envObj[k];
  }
  envObj[key] = value;
}

function buildPolyglotEnv(workDir, tmpDir, seedDir, extraEnv = {}) {
  const rawBase = stripStokesEnv(process.env);
  const base = {};
  for (const [k, v] of Object.entries(rawBase)) {
    if (BASE_SCRUB_ENV_EXACT.has(k.toUpperCase())) continue;
    base[k] = v;
  }

  const absWork = resolve(workDir);
  const binDirs = [];
  let detectedVenv = null;
  for (const venvName of ['.venv', 'venv', '.pixi/envs/default']) {
    const cand = join(absWork, venvName, WINDOWS ? 'Scripts' : 'bin');
    if (existsSync(cand)) {
      binDirs.push(cand);
      if (!detectedVenv && (venvName === '.venv' || venvName === 'venv')) {
        detectedVenv = join(absWork, venvName);
      }
    }
  }
  const nmBin = join(absWork, 'node_modules', '.bin');
  if (existsSync(nmBin)) binDirs.push(nmBin);

  if (binDirs.length > 0) {
    const pathKeys = Object.keys(base).filter((k) => k.toLowerCase() === 'path');
    const pathKey = pathKeys[0] || 'PATH';
    const sep = WINDOWS ? ';' : ':';
    const existingRaw = pathKeys.map((k) => base[k]).filter(Boolean).join(sep);
    for (const k of pathKeys.slice(1)) delete base[k];
    const seen = new Set(binDirs.map((d) => (WINDOWS ? d.toLowerCase() : d)));
    const tail = existingRaw.split(sep).filter((p) => p && !seen.has(WINDOWS ? p.toLowerCase() : p));
    base[pathKey] = [...binDirs, ...tail].join(sep);
  }
  if (detectedVenv) setEnvCaseInsensitive(base, 'VIRTUAL_ENV', detectedVenv);

  const merged = { ...base };
  for (const [k, v] of Object.entries(stripStokesEnv(extraEnv))) {
    const upper = k.toUpperCase();
    if (BASE_SCRUB_ENV_EXACT.has(upper)) continue;
    if (!isAllowedRuntimeProbeEnvKey(k) && isForbiddenEnvKey(k)) continue;
    setEnvCaseInsensitive(merged, k, v);
  }
  setEnvCaseInsensitive(merged, 'TMPDIR', tmpDir);
  setEnvCaseInsensitive(merged, 'TEMP', tmpDir);
  setEnvCaseInsensitive(merged, 'TMP', tmpDir);
  setEnvCaseInsensitive(merged, 'PYTHONDONTWRITEBYTECODE', '1');
  setEnvCaseInsensitive(merged, 'STOKES_WORK_DIR', absWork);
  setEnvCaseInsensitive(merged, 'STOKES_TMP_DIR', tmpDir);
  if (seedDir) setEnvCaseInsensitive(merged, 'STOKES_SEED_DIR', seedDir);
  return merged;
}

function isNodeBinary(binToken) {
  const norm = normalizeBinaryName(binToken);
  return norm === 'node' || norm === 'nodejs' || resolve(String(binToken || '')) === resolve(process.execPath);
}

// ---------------------------------------------------------------------------
// Copy-on-Write Polyglot Sandbox
// ---------------------------------------------------------------------------

function populateCowWorkspace(
  srcRootReal,
  dstWorkDir,
  { ignoreDirs = DEFAULT_IGNORE_DIRS, ignoreFiles = DEFAULT_IGNORE_FILES, linkCaches = true, extraReadReals = [], respectGit = true } = {}
) {
  mkdirSync(dstWorkDir, { recursive: true });
  const files = listWorkspaceFiles(srcRootReal, { ignoreDirs, ignoreFiles, respectGit });
  for (const rel of files) {
    copyFileCow(join(srcRootReal, rel), join(dstWorkDir, rel));
  }

  const linkedJunctions = [];
  const junctionRealpaths = [];
  if (linkCaches) {
    const cacheCandidates = [...POLYGLOT_TOP_CACHE_DIRS];
    if (existsSync(join(srcRootReal, 'Cargo.toml'))) cacheCandidates.push('target');
    if (['build.gradle', 'build.gradle.kts', 'settings.gradle', 'settings.gradle.kts'].some((f) => existsSync(join(srcRootReal, f)))) {
      cacheCandidates.push('.gradle');
    }
    for (const name of cacheCandidates) {
      const srcCache = join(srcRootReal, name);
      const dstCache = join(dstWorkDir, name);
      let lst;
      try {
        lst = lstatSync(srcCache);
      } catch {
        continue;
      }
      if (existsSync(dstCache)) continue;
      if (!existsSync(srcCache)) continue;
      const realCache = realOrResolve(srcCache);
      const allowedByRepoOrExtra =
        isInsideRoot(srcRootReal, realCache) || extraReadReals.some((r) => isInsideRoot(r, realCache));
      if (!allowedByRepoOrExtra) {
        const err = new Error(`Cache directory symlink "${name}" escapes repository root`);
        err.code = 'SYMLINK_ESCAPE';
        throw err;
      }
      try {
        if (!statSync(realCache).isDirectory()) continue;
        if (!lst.isDirectory() && !lst.isSymbolicLink()) continue;
        symlinkSync(realCache, dstCache, WINDOWS ? 'junction' : 'dir');
        linkedJunctions.push(dstCache);
        junctionRealpaths.push(realCache);
      } catch {
        /* optional cache junction */
      }
    }
  }
  return { linkedJunctions, junctionRealpaths };
}

const ACTIVE_COW_SANDBOXES = new Set();

export function disposeActiveCowSandboxes() {
  for (const sbx of [...ACTIVE_COW_SANDBOXES]) {
    try {
      sbx.dispose();
    } catch {
      /* continue disposing remaining sandboxes */
    }
  }
}

function diffFileMap(baselineFiles, currentFiles) {
  const baseMap = new Map(baselineFiles.map((f) => [f.path, f.sha256]));
  const curMap = new Map(currentFiles.map((f) => [f.path, f.sha256]));
  const added = [];
  const modified = [];
  const deleted = [];
  for (const [p, sha] of curMap) {
    if (!baseMap.has(p)) added.push(p);
    else if (baseMap.get(p) !== sha) modified.push(p);
  }
  for (const p of baseMap.keys()) {
    if (!curMap.has(p)) deleted.push(p);
  }
  added.sort(compareCodepoint);
  modified.sort(compareCodepoint);
  deleted.sort(compareCodepoint);
  return {
    clean: added.length === 0 && modified.length === 0 && deleted.length === 0,
    added,
    modified,
    deleted,
  };
}

export function createCowSandbox({
  repoRoot,
  seedDir = null,
  seedRoot = null,
  respectGit = true,
  linkCaches = true,
  allowNet = false,
  allowLoopback = false,
  allowChildProcess = false,
  blockSpawn = false,
  useNodePermission = true,
  useRuntimeHook = true,
  deterministicSeed = null,
  fixedTimeMs = null,
  extraReadRoots = [],
  prefix = 'foundry-stokes-sbx-',
} = {}) {
  if (!repoRoot) {
    const err = new Error('createCowSandbox requires repoRoot');
    err.code = 'MISSING_REPO_ROOT';
    throw err;
  }
  const repoRootReal = realOrResolve(repoRoot);
  if (!existsSync(repoRootReal) || !statSync(repoRootReal).isDirectory()) {
    const err = new Error(`repoRoot does not exist or is not a directory: ${repoRoot}`);
    err.code = 'REPO_ROOT_MISSING';
    throw err;
  }
  const seedRootReal = seedRoot ? realOrResolve(seedRoot) : repoRootReal;

  const sandboxRoot = realOrResolve(mkdtempSync(join(tmpdir(), prefix)));
  writeWorktreeOwner(sandboxRoot, repoRootReal, { gitWorktree: false });
  const workDir = join(sandboxRoot, 'work');
  const tmpDir = join(sandboxRoot, 'tmp');
  const hookDir = join(sandboxRoot, 'hooks');
  const seedOutDir = seedDir ? join(sandboxRoot, 'seed') : null;
  const seedBaseDir = seedDir ? join(sandboxRoot, 'seed-base') : null;

  mkdirSync(workDir, { recursive: true });
  mkdirSync(tmpDir, { recursive: true });
  mkdirSync(hookDir, { recursive: true });

  let linkedJunctions = [];
  let junctionRealpaths = [];
  let seedSnapshot = null;
  let baselineWork = null;
  let baselineSeed = null;
  let baselineDirSet = new Set();
  let disposed = false;
  let runSeq = 0;
  const activeExecs = new Set();

  const runtimeHookFileReal = realOrResolve(RUNTIME_HOOK_PATH);
  const extraReadReals = extraReadRoots.filter(Boolean).map((p) => realOrResolve(p));

  const setup = () => {
    const pop = populateCowWorkspace(repoRootReal, workDir, { linkCaches, extraReadReals, respectGit });
    linkedJunctions = pop.linkedJunctions;
    junctionRealpaths = pop.junctionRealpaths;
    const baseDirs = [];
    baselineWork = computeCodeDigest(workDir, { respectGit: false, dirsOut: baseDirs });
    baselineDirSet = new Set(baseDirs);

    if (seedDir) {
      const seedSrc = isAbsolute(seedDir) ? seedDir : resolve(seedRootReal, seedDir);
      seedSnapshot = snapshotSeedDir(seedSrc, seedOutDir, { repoRoot: seedRootReal });
      baselineSeed = computeCodeDigest(seedOutDir, { ignoreDirs: new Set(), ignoreFiles: new Set(), respectGit: false });
      rmDirSafe(seedBaseDir);
      mkdirSync(seedBaseDir, { recursive: true });
      for (const f of baselineSeed.files) {
        if (!f.missing) copyFileCow(join(seedOutDir, f.path), join(seedBaseDir, f.path));
      }
    }
  };

  try {
    setup();
  } catch (err) {
    for (const lp of linkedJunctions) unlinkOneJunction(lp);
    unlinkWorktreeJunctions(workDir);
    rmDirSafe(sandboxRoot);
    throw err;
  }

  const prepareSpawnSpec = (cmdOrArgv, opts = {}) => {
    if (disposed) {
      const err = new Error('Cannot execute inside a disposed Stokes sandbox');
      err.code = 'SANDBOX_DISPOSED';
      throw err;
    }
    const tok = tokenizeCommand(cmdOrArgv);
    if (!tok.ok) {
      const err = new Error(tok.message);
      err.code = tok.code;
      throw err;
    }
    const leadingBin = normalizeBinaryName(tok.argv[0]);
    if (WRAPPER_BINARY_NAMES.has(leadingBin)) {
      const err = new Error(`Command wrapper "${leadingBin}" is forbidden inside Stokes sandbox (prevents confinement bypass)`);
      err.code = 'SANDBOX_WRAPPER_FORBIDDEN';
      throw err;
    }
    if (!opts.allowInlineEval) {
      const evalCheck = checkInlineEvalFlags(tok.argv);
      if (!evalCheck.ok) {
        const err = new Error(evalCheck.message);
        err.code = evalCheck.code;
        throw err;
      }
    } else {
      const nodeFlagCheck = checkNodeSandboxFlags(tok.argv);
      if (!nodeFlagCheck.ok) {
        const err = new Error(nodeFlagCheck.message);
        err.code = nodeFlagCheck.code;
        throw err;
      }
    }

    const cwdRel = opts.cwd ? String(opts.cwd).trim().replace(/\\/g, '/').replace(/^\.\//, '') : '.';
    const targetCwd = cwdRel === '.' ? workDir : resolve(workDir, cwdRel);
    const realTargetCwd = realOrResolve(targetCwd);
    if (!isInsideRoot(workDir, targetCwd) || !isInsideRoot(workDir, realTargetCwd)) {
      const err = new Error(`Execution cwd escapes sandbox workDir: ${opts.cwd}`);
      err.code = 'PATH_ESCAPE';
      throw err;
    }
    if (!existsSync(realTargetCwd) || !statSync(realTargetCwd).isDirectory()) {
      const err = new Error(`Execution cwd does not exist or is not a directory inside sandbox: ${opts.cwd}`);
      err.code = 'CWD_NOT_FOUND';
      throw err;
    }

    const runId = ++runSeq;
    const runHookDir = join(hookDir, `run-${runId}-${randomBytes(3).toString('hex')}`);
    mkdirSync(runHookDir, { recursive: true });
    const hookLogPath = join(runHookDir, 'telemetry.json');
    const env = buildPolyglotEnv(workDir, tmpDir, seedOutDir, opts.env || {});
    setEnvCaseInsensitive(env, 'STOKES_SANDBOX_ROOT', sandboxRoot);

    const effAllowNet = opts.allowNet ?? allowNet;
    const effAllowLoopback = opts.allowLoopback ?? allowLoopback;
    const effBlockSpawn = opts.blockSpawn ?? blockSpawn;
    const effSeed = opts.deterministicSeed ?? deterministicSeed;
    const effTime = opts.fixedTimeMs ?? fixedTimeMs;
    const effAllowChild = opts.allowChildProcess ?? allowChildProcess;
    const effUsePerm = opts.useNodePermission ?? useNodePermission;
    const effUseHook = opts.useRuntimeHook ?? useRuntimeHook;

    let command = tok.argv[0];
    let args = tok.argv.slice(1);
    const isNode = isNodeBinary(command);

    if (isNode) {
      const nodeFlagCheck = checkNodeSandboxFlags([process.execPath, ...args]);
      if (!nodeFlagCheck.ok) {
        const err = new Error(nodeFlagCheck.message);
        err.code = nodeFlagCheck.code;
        throw err;
      }
      command = process.execPath;
      const nodeFlags = ['--no-warnings'];
      if (effUsePerm) {
        nodeFlags.push('--permission');
        const readRoots = [
          ...new Set([
            workDir,
            tmpDir,
            ...(seedOutDir ? [seedOutDir] : []),
            runtimeHookFileReal,
            ...junctionRealpaths,
            ...extraReadReals,
          ]),
        ];
        const writeRoots = [
          ...new Set([
            workDir,
            tmpDir,
            ...(effUseHook ? [runHookDir] : []),
            ...(seedOutDir ? [seedOutDir] : []),
          ]),
        ];
        for (const r of readRoots) nodeFlags.push(`--allow-fs-read=${r}`);
        for (const w of writeRoots) nodeFlags.push(`--allow-fs-write=${w}`);
        if (effAllowChild) nodeFlags.push('--allow-child-process');
      }
      if (effUseHook) {
        nodeFlags.push('--import', RUNTIME_HOOK_URL);
        setEnvCaseInsensitive(env, 'STOKES_RUNTIME_HOOK', '1');
        setEnvCaseInsensitive(
          env,
          'STOKES_HOOK_CONFIG',
          JSON.stringify({
            allowNet: Boolean(effAllowNet),
            allowLoopback: Boolean(effAllowLoopback),
            blockSpawn: Boolean(effBlockSpawn),
            allowedWriteRoots: [workDir, tmpDir, ...(seedOutDir ? [seedOutDir] : [])],
            deterministicSeed: effSeed,
            fixedTimeMs: effTime,
            hookLogPath,
          })
        );
      }
      args = [...nodeFlags, ...args];
    }

    const timeoutMs = Number.isFinite(Number(opts.timeoutMs))
      ? Math.max(100, Math.trunc(Number(opts.timeoutMs)))
      : DEFAULT_STOKES_TIMEOUT_MS;
    const outputCap = Number.isFinite(Number(opts.maxOutputBytes))
      ? Math.max(1024, Math.trunc(Number(opts.maxOutputBytes)))
      : DEFAULT_OUTPUT_CAP;

    return { command, args, cwd: targetCwd, env, timeoutMs, outputCap, hookLogPath, isNode, useHook: isNode && effUseHook };
  };

  const readHookTelemetry = (hookLogPath) => {
    if (!hookLogPath || !existsSync(hookLogPath)) return null;
    try {
      return JSON.parse(readFileSync(hookLogPath, 'utf8'));
    } catch {
      return null;
    }
  };

  const exec = (cmdOrArgv, opts = {}) => {
    const spec = prepareSpawnSpec(cmdOrArgv, opts);
    return new Promise((done) => {
      const started = Date.now();
      let stdout = '';
      let stderr = '';
      let timedOut = false;
      let settled = false;

      const child = spawn(spec.command, spec.args, {
        cwd: spec.cwd,
        env: spec.env,
        detached: !WINDOWS,
        windowsHide: true,
        stdio: [opts.input !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      });

      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        stdout = (stdout + chunk).slice(-spec.outputCap);
      });
      child.stderr.on('data', (chunk) => {
        stderr = (stderr + chunk).slice(-spec.outputCap);
      });

      if (opts.input !== undefined && child.stdin) {
        child.stdin.end(String(opts.input));
      }

      const finish = (exitCode, errorMsg = null) => {
        if (settled) return;
        settled = true;
        activeExecs.delete(execHandle);
        clearTimeout(timer);
        if (!WINDOWS && child.pid) {
          try {
            process.kill(-child.pid, 'SIGKILL');
          } catch {
            /* empty process group */
          }
        }
        const durationMs = Date.now() - started;
        const code = typeof exitCode === 'number' ? exitCode : timedOut ? 124 : 1;
        const hookTelemetry = spec.useHook ? readHookTelemetry(spec.hookLogPath) : null;
        if (spec.hookLogPath) rmDirSafe(dirname(spec.hookLogPath));
        done({
          ok: !timedOut && !errorMsg && code === 0,
          exit_code: code,
          timed_out: timedOut,
          error: errorMsg,
          duration_ms: durationMs,
          stdout,
          stderr,
          hook_telemetry: hookTelemetry,
        });
      };

      const execHandle = {
        child,
        abort: () => finish(null, 'Sandbox disposed'),
      };
      activeExecs.add(execHandle);

      const timer = setTimeout(() => {
        timedOut = true;
        killProcessTree(child.pid);
        setTimeout(() => finish(null, `Command timed out after ${spec.timeoutMs} ms`), 1500).unref();
      }, spec.timeoutMs);

      child.on('error', (err) => finish(null, err.message));
      child.on('close', (code) => finish(timedOut ? null : code, timedOut ? `Command timed out after ${spec.timeoutMs} ms` : null));
    });
  };

  const diffWorkspace = () => {
    const current = computeCodeDigest(workDir, { respectGit: false });
    return {
      ...diffFileMap(baselineWork.files, current.files),
      baseline_digest: baselineWork.digest,
      current_digest: current.digest,
    };
  };

  const diffSeed = () => {
    if (!seedOutDir || !baselineSeed) return null;
    const current = computeCodeDigest(seedOutDir, { ignoreDirs: new Set(), ignoreFiles: new Set(), respectGit: false });
    return {
      ...diffFileMap(baselineSeed.files, current.files),
      baseline_digest: baselineSeed.digest,
      current_digest: current.digest,
    };
  };

  const deltaRestore = ({ srcRoot = repoRootReal, extraFiles = [] } = {}) => {
    if (disposed) {
      const err = new Error('Cannot restore a disposed Stokes sandbox');
      err.code = 'SANDBOX_DISPOSED';
      throw err;
    }
    clearDirContents(tmpDir);
    const srcAbs = realOrResolve(srcRoot);
    const curDirs = [];
    const current = computeCodeDigest(workDir, { respectGit: false, dirsOut: curDirs });
    const diff = diffFileMap(baselineWork.files, current.files);
    const candidates = new Set([...diff.added, ...diff.modified, ...diff.deleted, ...extraFiles]);
    for (const rel of candidates) {
      if (!rel) continue;
      const dstPath = join(workDir, rel);
      const srcPath = join(srcAbs, rel);
      if (!isInsideRoot(workDir, dstPath) || !isInsideRoot(srcAbs, srcPath)) continue;
      if (!filesMatchBytes(dstPath, srcPath)) {
        syncRelativeFile(srcAbs, workDir, rel);
      }
    }
    for (const relDir of curDirs.sort((a, b) => b.length - a.length || compareCodepoint(b, a))) {
      if (baselineDirSet.has(relDir)) continue;
      const dirAbs = join(workDir, relDir);
      try {
        if (lstatSync(dirAbs).isDirectory() && readdirSync(dirAbs).length === 0) {
          rmdirSync(dirAbs);
        }
      } catch {
        /* ignore non-empty or already-removed dirs */
      }
    }
    if (seedOutDir && seedBaseDir && baselineSeed) {
      const sDiff = diffSeed();
      if (sDiff && !sDiff.clean) {
        const seedCandidates = new Set([...sDiff.added, ...sDiff.modified, ...sDiff.deleted]);
        for (const rel of seedCandidates) {
          if (!filesMatchBytes(join(seedOutDir, rel), join(seedBaseDir, rel))) {
            syncRelativeFile(seedBaseDir, seedOutDir, rel);
          }
        }
      }
    }
  };

  const reset = () => {
    if (disposed) {
      const err = new Error('Cannot reset a disposed Stokes sandbox');
      err.code = 'SANDBOX_DISPOSED';
      throw err;
    }
    for (const lp of linkedJunctions) unlinkOneJunction(lp);
    unlinkWorktreeJunctions(workDir);
    linkedJunctions = [];
    junctionRealpaths = [];
    rmDirSafe(workDir);
    rmDirSafe(tmpDir);
    if (seedOutDir) rmDirSafe(seedOutDir);
    if (seedBaseDir) rmDirSafe(seedBaseDir);
    mkdirSync(workDir, { recursive: true });
    mkdirSync(tmpDir, { recursive: true });
    setup();
  };

  const fork = (overrides = {}) =>
    createCowSandbox({
      repoRoot: repoRootReal,
      seedDir,
      seedRoot: seedRootReal,
      respectGit,
      linkCaches,
      allowNet,
      allowLoopback,
      allowChildProcess,
      blockSpawn,
      useNodePermission,
      useRuntimeHook,
      deterministicSeed,
      fixedTimeMs,
      extraReadRoots,
      prefix,
      ...overrides,
    });

  let api = null;
  let cleanupHandle = null;

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    ACTIVE_COW_SANDBOXES.delete(api);
    cleanupHandle?.unregister();
    for (const execHandle of [...activeExecs]) {
      killProcessTree(execHandle.child?.pid);
      execHandle.abort();
    }
    for (const lp of linkedJunctions) unlinkOneJunction(lp);
    unlinkWorktreeJunctions(workDir);
    linkedJunctions = [];
    rmDirSafe(sandboxRoot);
  };

  api = {
    sandboxRoot,
    workDir,
    tmpDir,
    seedDir: seedOutDir,
    repoRoot: repoRootReal,
    codeDigest: baselineWork.digest,
    seedDigest: seedSnapshot?.seed_digest ?? null,
    seedSqliteFiles: seedSnapshot?.sqlite_files ?? [],
    junctionRealpaths: [...junctionRealpaths],
    exec,
    diffWorkspace,
    diffSeed,
    deltaRestore,
    reset,
    fork,
    dispose,
  };
  ACTIVE_COW_SANDBOXES.add(api);
  cleanupHandle = registerSignalCleanup(dispose);
  return api;
}
