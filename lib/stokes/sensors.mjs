// Bounded Physical Sensors for Stokes Differential Contracts (`lib/stokes/sensors.mjs`).
// Provides bounded, fail-closed SQLite, regex, PNG, WAV, CDP (with cross-OS browser discovery
// and process-tree teardown), plus stdout/stderr/exit_code/file/json/fs sensors.
// Roadmap-independent; zero external dependencies; zero dynamic import().
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { createRequire } from 'node:module';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep, win32 } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { inflateSync } from 'node:zlib';
import { extractObservable } from './holonomy.mjs';
import { canonicalizeJson, DEFAULT_STOKES_TIMEOUT_MS, isStrictLoopbackHost, stripStokesEnv } from './sigma.mjs';

const requireBuiltin = createRequire(import.meta.url);
const WINDOWS = process.platform === 'win32';

export const DEFAULT_MAX_FILE_BYTES = 2 * 1024 * 1024;
export const DEFAULT_MAX_REGEX_BYTES = 256 * 1024;
export const DEFAULT_MAX_REGEX_PATTERN_CHARS = 512;
export const DEFAULT_MAX_REGEX_MATCHES = 256;
export const DEFAULT_MAX_SQLITE_ROWS = 1_000;
export const HARD_MAX_SQLITE_ROWS = 10_000;
export const DEFAULT_MAX_SQLITE_BYTES = 1 * 1024 * 1024;
export const DEFAULT_MAX_SQLITE_QUERY_CHARS = 4_096;
export const DEFAULT_MAX_PNG_BYTES = 16 * 1024 * 1024;
export const DEFAULT_MAX_PNG_PIXELS = 16_777_216; // 4096 x 4096
export const DEFAULT_MAX_WAV_BYTES = 32 * 1024 * 1024;
export const DEFAULT_MAX_WAV_SAMPLES = 10_000_000;
export const DEFAULT_MAX_CDP_FRAME_BYTES = 16 * 1024 * 1024;
export const DEFAULT_CDP_TIMEOUT_MS = 15_000;
export const DEFAULT_MAX_HTTP_BYTES = 1 * 1024 * 1024;
export const DEFAULT_HTTP_TIMEOUT_MS = 10_000;
export const DEFAULT_MAX_HTTP_REDIRECTS = 5;
const HARD_MAX_HTTP_REDIRECTS = 10;
const VALID_HTTP_SENSOR_METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const WS_MAGIC_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

// Precomputed IEEE 802.3 CRC-32 table for PNG chunk integrity checks.
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf, offset = 0, length = buf.length - offset) {
  let c = 0xffffffff;
  const end = offset + length;
  for (let i = offset; i < end; i++) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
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

function isLoopbackHost(host) {
  return isStrictLoopbackHost(host);
}

function round6(n) {
  if (!Number.isFinite(n)) return null;
  const r = Math.round(n * 1e6) / 1e6;
  return Object.is(r, -0) ? 0 : r;
}

function rmDirSafe(dir) {
  if (!dir || !existsSync(dir)) return;
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 120 });
  } catch {
    /* best-effort cleanup */
  }
}

// ---------------------------------------------------------------------------
// Confined Sensor Path Resolution
// ---------------------------------------------------------------------------

export function resolveSensorPath(workDir, rawRelPath, { seedDir = null, maxBytes = DEFAULT_MAX_FILE_BYTES, requireFile = true } = {}) {
  if (!workDir) {
    return { ok: false, code: 'MISSING_WORKDIR', message: 'Sensor requires a workspace directory' };
  }
  if (typeof rawRelPath !== 'string' || !rawRelPath.trim()) {
    return { ok: false, code: 'INVALID_SENSOR_PATH', message: 'Sensor path must be a non-empty string' };
  }
  const cleanRaw = rawRelPath.trim().replace(/\\/g, '/');
  let baseDir = workDir;
  let rel = cleanRaw.replace(/^\.\//, '');

  if (rel.startsWith('seed:')) {
    if (!seedDir) {
      return { ok: false, code: 'SEED_DIR_MISSING', message: `Sensor path "${rawRelPath}" references seed: but no seedDir is configured` };
    }
    baseDir = seedDir;
    rel = rel.slice('seed:'.length).replace(/^\.\//, '');
  }

  if (!rel || isAbsolute(rel) || /^[A-Za-z]:/.test(rel) || rel.split('/').some((seg) => seg === '..')) {
    return {
      ok: false,
      code: 'PATH_ESCAPE',
      message: `Sensor path escapes workspace boundary: ${rawRelPath}`,
      fix_hint: 'Use a relative path inside the sandbox workspace or seed directory.',
    };
  }

  const baseReal = realOrResolve(baseDir);
  let targetAbs = resolve(baseReal, rel);
  let activeRoot = baseReal;

  if (!existsSync(targetAbs) && seedDir && baseDir === workDir && rel.startsWith('seed/')) {
    const seedReal = realOrResolve(seedDir);
    const seedAlt = resolve(seedReal, rel.slice('seed/'.length));
    if (existsSync(seedAlt)) {
      targetAbs = seedAlt;
      activeRoot = seedReal;
    }
  }

  if (!isInsideRoot(activeRoot, targetAbs)) {
    return { ok: false, code: 'PATH_ESCAPE', message: `Sensor path escapes root: ${rawRelPath}` };
  }
  if (!existsSync(targetAbs)) {
    return { ok: false, code: 'SENSOR_FILE_MISSING', message: `Sensor target not found: ${rawRelPath}` };
  }
  const targetReal = realOrResolve(targetAbs);
  if (!isInsideRoot(activeRoot, targetReal)) {
    return { ok: false, code: 'PATH_ESCAPE', message: `Sensor symlink escapes workspace boundary: ${rawRelPath}` };
  }
  const st = statSync(targetReal);
  if (requireFile) {
    if (!st.isFile()) {
      return { ok: false, code: 'SENSOR_NOT_FILE', message: `Sensor target is not a regular file: ${rawRelPath}` };
    }
    if (maxBytes > 0 && st.size > maxBytes) {
      return {
        ok: false,
        code: 'SENSOR_FILE_TOO_LARGE',
        message: `Sensor file "${rawRelPath}" is ${st.size} bytes (limit ${maxBytes})`,
        fix_hint: 'Reduce artifact size or raise maxBytes explicitly.',
      };
    }
  }
  return { ok: true, absPath: targetReal, relPath: rel, size: st.size, isDirectory: st.isDirectory() };
}

// ---------------------------------------------------------------------------
// 1. Bounded SQLite Sensor (Read-Only, Single-Statement, Row & Byte Capped)
// ---------------------------------------------------------------------------

function stripSqlCommentsAndStrings(sql) {
  let out = '';
  let i = 0;
  const len = sql.length;
  while (i < len) {
    const c = sql[i];
    const next = sql[i + 1];
    if (c === '-' && next === '-') {
      const nl = sql.indexOf('\n', i + 2);
      i = nl === -1 ? len : nl + 1;
      out += ' ';
      continue;
    }
    if (c === '/' && next === '*') {
      const close = sql.indexOf('*/', i + 2);
      if (close === -1) return null; // unclosed comment -> fail closed
      i = close + 2;
      out += ' ';
      continue;
    }
    if (c === "'" || c === '"') {
      const quote = c;
      i++;
      while (i < len) {
        if (sql[i] === quote) {
          if (sql[i + 1] === quote) {
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      out += " '' ";
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

const SQL_FORBIDDEN_KEYWORDS_RE =
  /\b(?:INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|REPLACE|ATTACH|DETACH|VACUUM|REINDEX|PRAGMA|BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE|ANALYZE|LOAD_EXTENSION)\b/i;

export function validateReadOnlySql(query, { maxQueryChars = DEFAULT_MAX_SQLITE_QUERY_CHARS } = {}) {
  if (typeof query !== 'string' || !query.trim()) {
    return { ok: false, code: 'INVALID_SQL_QUERY', message: 'SQLite sensor query must be a non-empty string' };
  }
  if (query.length > maxQueryChars) {
    return {
      ok: false,
      code: 'SQL_QUERY_TOO_LONG',
      message: `SQLite query length (${query.length}) exceeds cap (${maxQueryChars})`,
    };
  }
  const stripped = stripSqlCommentsAndStrings(query);
  if (stripped === null) {
    return { ok: false, code: 'INVALID_SQL_QUERY', message: 'SQLite query contains an unclosed block comment' };
  }
  const trimmed = stripped.trim().replace(/;\s*$/, '').trim();
  if (!trimmed) {
    return { ok: false, code: 'INVALID_SQL_QUERY', message: 'SQLite query has no executable SQL statement' };
  }
  if (trimmed.includes(';')) {
    return {
      ok: false,
      code: 'SQLITE_MULTI_STATEMENT',
      message: 'SQLite sensor permits only a single read-only SQL statement',
      fix_hint: 'Remove extra statements separated by ";".',
    };
  }
  if (!/^(?:SELECT|WITH)\b/i.test(trimmed)) {
    return {
      ok: false,
      code: 'SQLITE_MUTATING_QUERY',
      message: 'SQLite sensor only permits read-only SELECT / WITH queries',
      fix_hint: 'Rewrite the sensor query as a single read-only SELECT statement.',
    };
  }
  if (SQL_FORBIDDEN_KEYWORDS_RE.test(trimmed)) {
    return {
      ok: false,
      code: 'SQLITE_MUTATING_QUERY',
      message: 'SQLite sensor rejected a forbidden mutating or control keyword in query',
      fix_hint: 'Remove mutating/PRAGMA/ATTACH keywords from the sensor query.',
    };
  }
  return { ok: true, sql: query.trim().replace(/;\s*$/, '') };
}

function normalizeSqlCell(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'bigint') return Number.isSafeInteger(Number(v)) ? Number(v) : v.toString();
  if (v instanceof Uint8Array || Buffer.isBuffer(v)) return `hex:${Buffer.from(v).toString('hex')}`;
  if (typeof v === 'number' && !Number.isFinite(v)) return null;
  return v;
}

export function readSqliteSensor(
  dbPathOrRel,
  query,
  {
    workDir = null,
    seedDir = null,
    maxRows = DEFAULT_MAX_SQLITE_ROWS,
    maxBytes = DEFAULT_MAX_SQLITE_BYTES,
    maxQueryChars = DEFAULT_MAX_SQLITE_QUERY_CHARS,
    maxFileBytes = DEFAULT_MAX_WAV_BYTES,
    strictLimit = false,
  } = {}
) {
  const sqlCheck = validateReadOnlySql(query, { maxQueryChars });
  if (!sqlCheck.ok) return { ...sqlCheck, kind: 'sqlite' };

  let absDb = dbPathOrRel;
  if (workDir) {
    const resolved = resolveSensorPath(workDir, dbPathOrRel, { seedDir, maxBytes: maxFileBytes });
    if (!resolved.ok) return { ...resolved, kind: 'sqlite' };
    absDb = resolved.absPath;
  } else if (!absDb || !existsSync(absDb)) {
    return { ok: false, kind: 'sqlite', code: 'SENSOR_FILE_MISSING', message: `SQLite file not found: ${dbPathOrRel}` };
  }

  const rowCap = Math.max(1, Math.min(HARD_MAX_SQLITE_ROWS, Math.trunc(Number(maxRows) || DEFAULT_MAX_SQLITE_ROWS)));
  const byteCap = Math.max(1024, Math.trunc(Number(maxBytes) || DEFAULT_MAX_SQLITE_BYTES));

  const { DatabaseSync } = requireBuiltin('node:sqlite');
  let db = null;
  let stageDir = null;

  const openReadOnlyDb = () => {
    try {
      return new DatabaseSync(absDb, { open: true, readOnly: true });
    } catch {
      // WAL fallback if DB lives in a read-only directory with active -wal/-shm sidecars.
      stageDir = mkdtempSync(join(tmpdir(), 'foundry-stokes-sql-'));
      const stagePath = join(stageDir, basename(absDb));
      const allowedRoots = workDir
        ? [realOrResolve(workDir), ...(seedDir ? [realOrResolve(seedDir)] : [])]
        : [realOrResolve(dirname(absDb))];
      copyFileSync(absDb, stagePath);
      for (const sfx of ['-wal', '-shm']) {
        const sidecar = `${absDb}${sfx}`;
        if (existsSync(sidecar)) {
          const realSidecar = realOrResolve(sidecar);
          if (!allowedRoots.some((r) => isInsideRoot(r, realSidecar))) {
            const err = new Error(`SQLite sidecar symlink escapes sandbox boundary: ${basename(absDb)}${sfx}`);
            err.code = 'PATH_ESCAPE';
            throw err;
          }
          copyFileSync(realSidecar, `${stagePath}${sfx}`);
        }
      }
      return new DatabaseSync(stagePath, { open: true, readOnly: true });
    }
  };

  try {
    db = openReadOnlyDb();
    const stmt = db.prepare(sqlCheck.sql);
    const iter = stmt.iterate();
    const rows = [];
    let columns = [];
    let truncated = false;
    let approxBytes = 2;

    for (const rawRow of iter) {
      if (rows.length >= rowCap) {
        truncated = true;
        break;
      }
      const cleanRow = {};
      const keys = Object.keys(rawRow);
      if (columns.length === 0) columns = keys;
      for (const k of keys) {
        cleanRow[k] = normalizeSqlCell(rawRow[k]);
      }
      const rowJsonLen = Buffer.byteLength(JSON.stringify(cleanRow), 'utf8') + 1;
      if (approxBytes + rowJsonLen > byteCap) {
        truncated = true;
        break;
      }
      approxBytes += rowJsonLen;
      rows.push(cleanRow);
    }

    if (truncated && strictLimit) {
      return {
        ok: false,
        kind: 'sqlite',
        code: 'SQLITE_RESULT_TRUNCATED',
        message: `SQLite sensor output exceeded bounds (rows=${rows.length}/${rowCap}, bytes=${approxBytes}/${byteCap})`,
        fix_hint: 'Add a LIMIT/aggregation to the query or increase maxRows/maxBytes.',
      };
    }

    const scalarValue =
      rows.length === 1 && columns.length === 1
        ? rows[0][columns[0]]
        : rows.length === 0
          ? null
          : rows;

    const digest = createHash('sha256').update(canonicalizeJson({ columns, rows }), 'utf8').digest('hex');
    return {
      ok: true,
      kind: 'sqlite',
      path: String(dbPathOrRel),
      query: sqlCheck.sql,
      columns,
      rows,
      row_count: rows.length,
      truncated,
      value: scalarValue,
      digest,
    };
  } catch (err) {
    return {
      ok: false,
      kind: 'sqlite',
      code: err?.code === 'PATH_ESCAPE' ? 'PATH_ESCAPE' : 'SQLITE_QUERY_ERROR',
      message: `SQLite sensor failed: ${err?.message || String(err)}`,
    };
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        /* ignore */
      }
    }
    if (stageDir) rmDirSafe(stageDir);
  }
}

// ---------------------------------------------------------------------------
// 2. Bounded Regex Sensor (ReDoS Guard, Input & Match Capped)
// ---------------------------------------------------------------------------

// Static nested-quantifier / catastrophic-backtracking guard.
export function isUnsafeRegexPattern(pattern) {
  const src = String(pattern ?? '');
  if (!src) return true;
  // Detect quantified groups that themselves contain an inner quantifier (`(a+)+`, `(.+)*`, `(\w{1,5}){2,}`)
  const stack = [];
  let inClass = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (ch === '\\') {
      i++;
      continue;
    }
    if (inClass) {
      if (ch === ']') inClass = false;
      continue;
    }
    if (ch === '[') {
      inClass = true;
      continue;
    }
    if (ch === '(') {
      stack.push({ hasQuantifier: false, hasAlternation: false });
      continue;
    }
    if (ch === '|' && stack.length > 0) {
      stack[stack.length - 1].hasAlternation = true;
      continue;
    }
    if (ch === ')') {
      const group = stack.pop();
      if (!group) continue;
      const next = src[i + 1];
      const quantified = next === '+' || next === '*' || (next === '{' && /^\{\d+,\d*\}/.test(src.slice(i + 1)));
      if (quantified && (group.hasQuantifier || group.hasAlternation)) {
        return true;
      }
      if (stack.length > 0 && (group.hasQuantifier || quantified)) {
        stack[stack.length - 1].hasQuantifier = true;
      }
      continue;
    }
    if (ch === '+' || ch === '*' || (ch === '{' && /^\{\d+,\d*\}/.test(src.slice(i)))) {
      if (stack.length > 0) stack[stack.length - 1].hasQuantifier = true;
    }
  }
  return false;
}

function compileSafeRegex(rawPattern, explicitFlags = '') {
  let pattern = String(rawPattern ?? '');
  let flags = String(explicitFlags ?? '');
  const slashMatch = /^\/(.+)\/([a-z]*)$/s.exec(pattern);
  if (slashMatch) {
    pattern = slashMatch[1];
    flags = flags || slashMatch[2];
  }
  if (!pattern) {
    return { ok: false, code: 'INVALID_REGEX', message: 'Regex sensor pattern cannot be empty' };
  }
  if (pattern.length > DEFAULT_MAX_REGEX_PATTERN_CHARS) {
    return {
      ok: false,
      code: 'REGEX_PATTERN_TOO_LONG',
      message: `Regex pattern length (${pattern.length}) exceeds cap (${DEFAULT_MAX_REGEX_PATTERN_CHARS})`,
    };
  }
  if (isUnsafeRegexPattern(pattern)) {
    return {
      ok: false,
      code: 'REGEX_UNSAFE_PATTERN',
      message: `Regex pattern "${pattern}" contains nested quantifiers or repeated alternation prone to ReDoS`,
      fix_hint: 'Rewrite the regex without nested quantifiers (e.g. avoid (a+)+ or (x|xx)+).',
    };
  }
  const cleanFlags = [...new Set(flags.replace(/[^imsu]/g, '').split(''))].join('');
  try {
    const regex = new RegExp(pattern, `${cleanFlags}g`);
    return { ok: true, regex, pattern, flags: cleanFlags };
  } catch (err) {
    return { ok: false, code: 'INVALID_REGEX', message: `Invalid regex pattern: ${err?.message || String(err)}` };
  }
}

export function readRegexSensor(
  textOrSource,
  rawPattern,
  {
    flags = '',
    maxInputBytes = DEFAULT_MAX_REGEX_BYTES,
    maxMatches = DEFAULT_MAX_REGEX_MATCHES,
    group = 1,
    sourceLabel = 'inline',
  } = {}
) {
  const compiled = compileSafeRegex(rawPattern, flags);
  if (!compiled.ok) return { ...compiled, kind: 'regex' };

  const rawText = String(textOrSource ?? '');
  const capBytes = Math.max(1024, Math.trunc(Number(maxInputBytes) || DEFAULT_MAX_REGEX_BYTES));
  const bufLen = Buffer.byteLength(rawText, 'utf8');
  let inputTruncated = false;
  let boundedText = rawText;
  if (bufLen > capBytes) {
    boundedText = Buffer.from(rawText, 'utf8').subarray(0, capBytes).toString('utf8');
    inputTruncated = true;
  }

  const matchCap = Math.max(1, Math.min(4096, Math.trunc(Number(maxMatches) || DEFAULT_MAX_REGEX_MATCHES)));
  const matches = [];
  let truncated = inputTruncated;
  const re = compiled.regex;
  re.lastIndex = 0;

  for (;;) {
    const m = re.exec(boundedText);
    if (!m) break;
    if (matches.length >= matchCap) {
      truncated = true;
      break;
    }
    const captures = m.slice(1).map((v) => (v === undefined ? null : v));
    matches.push({
      match: m[0],
      index: m.index,
      captures,
      ...(m.groups ? { groups: { ...m.groups } } : {}),
    });
    if (m[0].length === 0) {
      re.lastIndex++;
      if (re.lastIndex > boundedText.length) break;
    }
  }

  const firstEntry = matches[0] ?? null;
  const extracted =
    firstEntry === null
      ? null
      : typeof group === 'string' && firstEntry.groups && Object.hasOwn(firstEntry.groups, group)
        ? firstEntry.groups[group]
        : typeof group === 'number' && group >= 1 && firstEntry.captures[group - 1] !== undefined
          ? firstEntry.captures[group - 1]
          : firstEntry.match;

  let numericValue = null;
  if (typeof extracted === 'string' && /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(extracted.trim())) {
    const n = Number(extracted.trim());
    if (Number.isFinite(n)) numericValue = Object.is(n, -0) ? 0 : n;
  }

  return {
    ok: true,
    kind: 'regex',
    source: sourceLabel,
    pattern: compiled.pattern,
    flags: compiled.flags,
    matched: matches.length > 0,
    count: matches.length,
    truncated,
    first: firstEntry ? firstEntry.match : null,
    extracted,
    numeric_value: numericValue,
    value: numericValue !== null ? numericValue : extracted,
    matches,
  };
}

// ---------------------------------------------------------------------------
// 3. Bounded PNG Physical Pixel Sensor (Pure Node.js, Zero Deps)
// ---------------------------------------------------------------------------

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

export function decodePngBuffer(
  buf,
  { maxBytes = DEFAULT_MAX_PNG_BYTES, maxPixels = DEFAULT_MAX_PNG_PIXELS, verifyCrc = true } = {}
) {
  if (!Buffer.isBuffer(buf)) {
    return { ok: false, kind: 'png', code: 'PNG_INVALID_INPUT', message: 'PNG input must be a Buffer' };
  }
  if (buf.length > maxBytes) {
    return { ok: false, kind: 'png', code: 'PNG_TOO_LARGE', message: `PNG size (${buf.length} bytes) exceeds cap (${maxBytes})` };
  }
  if (buf.length < 33 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    return { ok: false, kind: 'png', code: 'PNG_INVALID_SIGNATURE', message: 'File does not start with a valid PNG signature' };
  }

  let pos = 8;
  let ihdr = null;
  let plte = null;
  let trns = null;
  const idatParts = [];
  let sawIend = false;
  let chunkCount = 0;

  while (pos + 12 <= buf.length) {
    if (++chunkCount > 4096) {
      return { ok: false, kind: 'png', code: 'PNG_TOO_MANY_CHUNKS', message: 'PNG exceeds maximum chunk count (4096)' };
    }
    const len = buf.readUInt32BE(pos);
    const type = buf.subarray(pos + 4, pos + 8).toString('ascii');
    const dataStart = pos + 8;
    const dataEnd = dataStart + len;
    const crcEnd = dataEnd + 4;
    if (len > 0x7fffffff || crcEnd > buf.length) {
      return { ok: false, kind: 'png', code: 'PNG_TRUNCATED', message: `PNG chunk "${type}" is truncated` };
    }
    if (verifyCrc) {
      const expectedCrc = buf.readUInt32BE(dataEnd);
      const actualCrc = crc32(buf, pos + 4, 4 + len);
      if (expectedCrc !== actualCrc) {
        return {
          ok: false,
          kind: 'png',
          code: 'PNG_CORRUPT_CRC',
          message: `PNG chunk "${type}" failed CRC-32 verification (expected ${expectedCrc.toString(16)}, got ${actualCrc.toString(16)})`,
        };
      }
    }

    const chunkData = buf.subarray(dataStart, dataEnd);
    if (type === 'IHDR') {
      if (len !== 13 || ihdr !== null) {
        return { ok: false, kind: 'png', code: 'PNG_INVALID_IHDR', message: 'Invalid or duplicate PNG IHDR chunk' };
      }
      const width = chunkData.readUInt32BE(0);
      const height = chunkData.readUInt32BE(4);
      const bitDepth = chunkData[8];
      const colorType = chunkData[9];
      const compression = chunkData[10];
      const filter = chunkData[11];
      const interlace = chunkData[12];
      if (width === 0 || height === 0) {
        return { ok: false, kind: 'png', code: 'PNG_INVALID_DIMENSIONS', message: 'PNG width and height must be > 0' };
      }
      if (width * height > maxPixels) {
        return {
          ok: false,
          kind: 'png',
          code: 'PNG_TOO_LARGE',
          message: `PNG dimensions ${width}x${height} (${width * height} px) exceed maxPixels (${maxPixels})`,
        };
      }
      if (compression !== 0 || filter !== 0) {
        return { ok: false, kind: 'png', code: 'PNG_UNSUPPORTED_METHOD', message: 'Unsupported PNG compression or filter method' };
      }
      if (interlace !== 0) {
        return { ok: false, kind: 'png', code: 'PNG_UNSUPPORTED_INTERLACE', message: 'Interlaced (Adam7) PNGs are not supported by bounded sensor' };
      }
      if (![0, 2, 3, 4, 6].includes(colorType)) {
        return { ok: false, kind: 'png', code: 'PNG_UNSUPPORTED_COLOR', message: `Unsupported PNG color type ${colorType}` };
      }
      if (![8, 16].includes(bitDepth) || (colorType === 3 && bitDepth !== 8)) {
        return { ok: false, kind: 'png', code: 'PNG_UNSUPPORTED_DEPTH', message: `Unsupported PNG bitDepth=${bitDepth} for colorType=${colorType}` };
      }
      ihdr = { width, height, bitDepth, colorType, interlace };
    } else if (type === 'PLTE') {
      if (len === 0 || len % 3 !== 0 || len > 768) {
        return { ok: false, kind: 'png', code: 'PNG_INVALID_PLTE', message: 'Invalid PNG PLTE palette chunk' };
      }
      plte = chunkData;
    } else if (type === 'tRNS') {
      trns = chunkData;
    } else if (type === 'IDAT') {
      idatParts.push(chunkData);
    } else if (type === 'IEND') {
      sawIend = true;
      break;
    }
    pos = crcEnd;
  }

  if (!ihdr || !sawIend || idatParts.length === 0) {
    return { ok: false, kind: 'png', code: 'PNG_INCOMPLETE', message: 'PNG is missing IHDR, IDAT, or IEND chunk' };
  }
  if (ihdr.colorType === 3 && !plte) {
    return { ok: false, kind: 'png', code: 'PNG_MISSING_PLTE', message: 'Indexed PNG (colorType=3) is missing PLTE chunk' };
  }

  const samplesPerPixel = ihdr.colorType === 0 ? 1 : ihdr.colorType === 2 ? 3 : ihdr.colorType === 3 ? 1 : ihdr.colorType === 4 ? 2 : 4;
  const bytesPerChannel = ihdr.bitDepth / 8;
  const bpp = samplesPerPixel * bytesPerChannel;
  const stride = ihdr.width * bpp;
  const expectedInflated = ihdr.height * (stride + 1);

  let rawScanlines;
  try {
    const compressed = Buffer.concat(idatParts);
    rawScanlines = inflateSync(compressed, { maxOutputLength: expectedInflated + 64 });
  } catch (err) {
    const isBomb = err?.code === 'ERR_BUFFER_TOO_LARGE' || /maxOutputLength/i.test(err?.message || '');
    return {
      ok: false,
      kind: 'png',
      code: isBomb ? 'PNG_BOMB_LIMIT' : 'PNG_DECOMPRESS_ERROR',
      message: `PNG IDAT decompression failed: ${err?.message || String(err)}`,
    };
  }
  if (rawScanlines.length < expectedInflated) {
    return { ok: false, kind: 'png', code: 'PNG_TRUNCATED_IDAT', message: 'Decompressed PNG scanline data is truncated' };
  }

  // Unfilter scanlines
  const unfiltered = Buffer.alloc(ihdr.height * stride);
  for (let y = 0; y < ihdr.height; y++) {
    const srcOff = y * (stride + 1);
    const dstOff = y * stride;
    const filterType = rawScanlines[srcOff];
    for (let x = 0; x < stride; x++) {
      const rawByte = rawScanlines[srcOff + 1 + x];
      const a = x >= bpp ? unfiltered[dstOff + x - bpp] : 0;
      const b = y > 0 ? unfiltered[dstOff - stride + x] : 0;
      const c = x >= bpp && y > 0 ? unfiltered[dstOff - stride + x - bpp] : 0;
      let val;
      if (filterType === 0) val = rawByte;
      else if (filterType === 1) val = (rawByte + a) & 0xff;
      else if (filterType === 2) val = (rawByte + b) & 0xff;
      else if (filterType === 3) val = (rawByte + ((a + b) >>> 1)) & 0xff;
      else if (filterType === 4) val = (rawByte + paethPredictor(a, b, c)) & 0xff;
      else {
        return { ok: false, kind: 'png', code: 'PNG_INVALID_FILTER', message: `Invalid PNG scanline filter type ${filterType} on row ${y}` };
      }
      unfiltered[dstOff + x] = val;
    }
  }

  // Convert to canonical RGBA8
  const pixelCount = ihdr.width * ihdr.height;
  const rgba = Buffer.alloc(pixelCount * 4);
  for (let p = 0; p < pixelCount; p++) {
    const s = p * bpp;
    const d = p * 4;
    if (ihdr.colorType === 6) {
      rgba[d] = unfiltered[s];
      rgba[d + 1] = unfiltered[s + bytesPerChannel];
      rgba[d + 2] = unfiltered[s + 2 * bytesPerChannel];
      rgba[d + 3] = unfiltered[s + 3 * bytesPerChannel];
    } else if (ihdr.colorType === 2) {
      rgba[d] = unfiltered[s];
      rgba[d + 1] = unfiltered[s + bytesPerChannel];
      rgba[d + 2] = unfiltered[s + 2 * bytesPerChannel];
      rgba[d + 3] = 255;
    } else if (ihdr.colorType === 0) {
      const g = unfiltered[s];
      rgba[d] = g;
      rgba[d + 1] = g;
      rgba[d + 2] = g;
      rgba[d + 3] = 255;
    } else if (ihdr.colorType === 4) {
      const g = unfiltered[s];
      const a = unfiltered[s + bytesPerChannel];
      rgba[d] = g;
      rgba[d + 1] = g;
      rgba[d + 2] = g;
      rgba[d + 3] = a;
    } else if (ihdr.colorType === 3) {
      const idx = unfiltered[s];
      const pOff = idx * 3;
      if (pOff + 2 >= plte.length) {
        return { ok: false, kind: 'png', code: 'PNG_PALETTE_OOB', message: `Palette index ${idx} out of bounds` };
      }
      rgba[d] = plte[pOff];
      rgba[d + 1] = plte[pOff + 1];
      rgba[d + 2] = plte[pOff + 2];
      rgba[d + 3] = trns && idx < trns.length ? trns[idx] : 255;
    }
  }

  return { ok: true, ...ihdr, pixelCount, rgba };
}

export function readPngSensor(
  pathOrBuffer,
  {
    workDir = null,
    seedDir = null,
    maxBytes = DEFAULT_MAX_PNG_BYTES,
    maxPixels = DEFAULT_MAX_PNG_PIXELS,
    includePixels = false,
  } = {}
) {
  let buf;
  let label = '<buffer>';
  if (Buffer.isBuffer(pathOrBuffer)) {
    buf = pathOrBuffer;
  } else {
    let absPath = pathOrBuffer;
    label = String(pathOrBuffer);
    if (workDir) {
      const resolved = resolveSensorPath(workDir, pathOrBuffer, { seedDir, maxBytes });
      if (!resolved.ok) return { ...resolved, kind: 'png' };
      absPath = resolved.absPath;
    } else if (!absPath || !existsSync(absPath)) {
      return { ok: false, kind: 'png', code: 'SENSOR_FILE_MISSING', message: `PNG file not found: ${pathOrBuffer}` };
    }
    const st = statSync(absPath);
    if (st.size > maxBytes) {
      return { ok: false, kind: 'png', code: 'PNG_TOO_LARGE', message: `PNG file is ${st.size} bytes (limit ${maxBytes})` };
    }
    buf = readFileSync(absPath);
  }

  const decoded = decodePngBuffer(buf, { maxBytes, maxPixels });
  if (!decoded.ok) return decoded;

  const { width, height, bitDepth, colorType, pixelCount, rgba } = decoded;
  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  let sumLuma = 0;
  let sumLumaSq = 0;
  let opaqueCount = 0;
  let nonBlankCount = 0;
  const bgR = rgba[0];
  const bgG = rgba[1];
  const bgB = rgba[2];
  const bgA = rgba[3];
  const UNIQUE_CAP = 4096;
  const uniqueColors = new Set();
  let uniqueCapped = false;

  for (let p = 0; p < pixelCount; p++) {
    const o = p * 4;
    const r = rgba[o];
    const g = rgba[o + 1];
    const b = rgba[o + 2];
    const a = rgba[o + 3];
    sumR += r;
    sumG += g;
    sumB += b;
    const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    sumLuma += luma;
    sumLumaSq += luma * luma;
    if (a > 0) opaqueCount++;
    if (r !== bgR || g !== bgG || b !== bgB || a !== bgA) nonBlankCount++;
    if (!uniqueCapped) {
      const key = (((r << 24) | (g << 16) | (b << 8) | a) >>> 0);
      uniqueColors.add(key);
      if (uniqueColors.size >= UNIQUE_CAP) uniqueCapped = true;
    }
  }

  const meanLuma = sumLuma / pixelCount;
  const lumaVar = Math.max(0, sumLumaSq / pixelCount - meanLuma * meanLuma);

  return {
    ok: true,
    kind: 'png',
    path: label,
    width,
    height,
    bit_depth: bitDepth,
    color_type: colorType,
    has_alpha: colorType === 4 || colorType === 6 || opaqueCount < pixelCount,
    pixel_count: pixelCount,
    mean_rgb: [round6(sumR / pixelCount), round6(sumG / pixelCount), round6(sumB / pixelCount)],
    mean_luma: round6(meanLuma),
    luma_std: round6(Math.sqrt(lumaVar)),
    opaque_ratio: round6(opaqueCount / pixelCount),
    non_blank_ratio: round6(nonBlankCount / pixelCount),
    unique_color_count: uniqueColors.size,
    unique_colors_capped: uniqueCapped,
    pixel_sha256: createHash('sha256').update(rgba).digest('hex'),
    raw_sha256: createHash('sha256').update(buf).digest('hex'),
    ...(includePixels ? { rgba } : {}),
  };
}

export function comparePngSensors(inputA, inputB, opts = {}) {
  const a = readPngSensor(inputA, { ...opts, includePixels: true });
  if (!a.ok) return a;
  const b = readPngSensor(inputB, { ...opts, includePixels: true });
  if (!b.ok) return b;
  if (a.width !== b.width || a.height !== b.height) {
    return {
      ok: false,
      kind: 'png_diff',
      code: 'PNG_DIMENSION_MISMATCH',
      message: `Cannot diff ${a.width}x${a.height} against ${b.width}x${b.height}`,
    };
  }
  const len = a.rgba.length;
  let absSum = 0;
  let sqSum = 0;
  let maxDelta = 0;
  let changedPixels = 0;
  for (let i = 0; i < len; i += 4) {
    let pixelChanged = false;
    for (let c = 0; c < 4; c++) {
      const d = Math.abs(a.rgba[i + c] - b.rgba[i + c]);
      if (d > 0) pixelChanged = true;
      if (d > maxDelta) maxDelta = d;
      absSum += d;
      sqSum += d * d;
    }
    if (pixelChanged) changedPixels++;
  }
  const mae = absSum / len;
  const mse = sqSum / len;
  const rmse = Math.sqrt(mse);
  const psnr = mse === 0 ? null : round6(20 * Math.log10(255 / rmse));
  return {
    ok: true,
    kind: 'png_diff',
    width: a.width,
    height: a.height,
    identical: changedPixels === 0,
    changed_pixels: changedPixels,
    changed_pixel_ratio: round6(changedPixels / a.pixel_count),
    max_channel_delta: maxDelta,
    mae: round6(mae),
    rmse: round6(rmse),
    psnr,
  };
}

// ---------------------------------------------------------------------------
// 4. Bounded WAV Physical Audio Sensor (Pure Node.js, Zero Deps)
// ---------------------------------------------------------------------------

export function readWavSensor(
  pathOrBuffer,
  {
    workDir = null,
    seedDir = null,
    maxBytes = DEFAULT_MAX_WAV_BYTES,
    maxSamples = DEFAULT_MAX_WAV_SAMPLES,
    rejectNonFinite = true,
  } = {}
) {
  let buf;
  let label = '<buffer>';
  if (Buffer.isBuffer(pathOrBuffer)) {
    buf = pathOrBuffer;
  } else {
    let absPath = pathOrBuffer;
    label = String(pathOrBuffer);
    if (workDir) {
      const resolved = resolveSensorPath(workDir, pathOrBuffer, { seedDir, maxBytes });
      if (!resolved.ok) return { ...resolved, kind: 'wav' };
      absPath = resolved.absPath;
    } else if (!absPath || !existsSync(absPath)) {
      return { ok: false, kind: 'wav', code: 'SENSOR_FILE_MISSING', message: `WAV file not found: ${pathOrBuffer}` };
    }
    const st = statSync(absPath);
    if (st.size > maxBytes) {
      return { ok: false, kind: 'wav', code: 'WAV_TOO_LARGE', message: `WAV file is ${st.size} bytes (limit ${maxBytes})` };
    }
    buf = readFileSync(absPath);
  }

  if (!Buffer.isBuffer(buf) || buf.length < 44) {
    return { ok: false, kind: 'wav', code: 'WAV_CORRUPT', message: 'WAV buffer is smaller than minimum 44-byte header' };
  }
  if (buf.length > maxBytes) {
    return { ok: false, kind: 'wav', code: 'WAV_TOO_LARGE', message: `WAV size (${buf.length} bytes) exceeds cap (${maxBytes})` };
  }
  if (buf.subarray(0, 4).toString('ascii') !== 'RIFF' || buf.subarray(8, 12).toString('ascii') !== 'WAVE') {
    return { ok: false, kind: 'wav', code: 'WAV_INVALID_SIGNATURE', message: 'File does not have a valid RIFF/WAVE header' };
  }

  let pos = 12;
  let fmt = null;
  let dataChunk = null;
  let chunks = 0;

  while (pos + 8 <= buf.length) {
    if (++chunks > 1024) {
      return { ok: false, kind: 'wav', code: 'WAV_CORRUPT', message: 'WAV exceeds maximum RIFF chunk count (1024)' };
    }
    const id = buf.subarray(pos, pos + 4).toString('ascii');
    const size = buf.readUInt32LE(pos + 4);
    const start = pos + 8;
    const end = start + size;
    if (end > buf.length) {
      return { ok: false, kind: 'wav', code: 'WAV_TRUNCATED', message: `WAV chunk "${id}" exceeds file size` };
    }
    if (id === 'fmt ') {
      if (size < 16) {
        return { ok: false, kind: 'wav', code: 'WAV_CORRUPT', message: 'WAV fmt chunk smaller than 16 bytes' };
      }
      fmt = {
        audioFormat: buf.readUInt16LE(start),
        channels: buf.readUInt16LE(start + 2),
        sampleRate: buf.readUInt32LE(start + 4),
        byteRate: buf.readUInt32LE(start + 8),
        blockAlign: buf.readUInt16LE(start + 12),
        bitsPerSample: buf.readUInt16LE(start + 14),
      };
    } else if (id === 'data') {
      dataChunk = buf.subarray(start, end);
    }
    pos = end + (size % 2); // RIFF word-alignment padding byte
  }

  if (!fmt || !dataChunk) {
    return { ok: false, kind: 'wav', code: 'WAV_INCOMPLETE', message: 'WAV file missing fmt or data chunk' };
  }
  if (fmt.channels < 1 || fmt.sampleRate < 1) {
    return { ok: false, kind: 'wav', code: 'WAV_CORRUPT', message: 'WAV channels and sampleRate must be >= 1' };
  }

  const isPcm = fmt.audioFormat === 1 && [8, 16, 24, 32].includes(fmt.bitsPerSample);
  const isFloat = fmt.audioFormat === 3 && [32, 64].includes(fmt.bitsPerSample);
  if (!isPcm && !isFloat) {
    return {
      ok: false,
      kind: 'wav',
      code: 'WAV_UNSUPPORTED_FORMAT',
      message: `Unsupported WAV format=${fmt.audioFormat} bitsPerSample=${fmt.bitsPerSample}`,
    };
  }

  const bytesPerSample = fmt.bitsPerSample / 8;
  const totalSamples = Math.floor(dataChunk.length / bytesPerSample);
  if (totalSamples > maxSamples) {
    return {
      ok: false,
      kind: 'wav',
      code: 'WAV_TOO_MANY_SAMPLES',
      message: `WAV sample count (${totalSamples}) exceeds maxSamples (${maxSamples})`,
    };
  }
  const frameCount = Math.floor(totalSamples / fmt.channels);
  const sampleCount = frameCount * fmt.channels;

  let peak = 0;
  let sumSq = 0;
  let sum = 0;
  let clipped = 0;
  let nonFinite = 0;
  let zeroCrossings = 0;
  let prevCh0 = null;

  for (let i = 0; i < sampleCount; i++) {
    const off = i * bytesPerSample;
    let s = 0;
    if (isPcm) {
      if (fmt.bitsPerSample === 8) s = (dataChunk[off] - 128) / 128;
      else if (fmt.bitsPerSample === 16) s = dataChunk.readInt16LE(off) / 32768;
      else if (fmt.bitsPerSample === 24) {
        let v = dataChunk[off] | (dataChunk[off + 1] << 8) | (dataChunk[off + 2] << 16);
        if (v & 0x800000) v |= 0xff000000;
        s = v / 8388608;
      } else {
        s = dataChunk.readInt32LE(off) / 2147483648;
      }
    } else if (fmt.bitsPerSample === 32) {
      s = dataChunk.readFloatLE(off);
    } else {
      s = dataChunk.readDoubleLE(off);
    }

    if (!Number.isFinite(s)) {
      nonFinite++;
      continue;
    }
    const absS = Math.abs(s);
    if (absS > peak) peak = absS;
    if (absS >= 0.9999) clipped++;
    sum += s;
    sumSq += s * s;

    if (i % fmt.channels === 0) {
      if (prevCh0 !== null && ((prevCh0 >= 0 && s < 0) || (prevCh0 < 0 && s >= 0))) {
        zeroCrossings++;
      }
      prevCh0 = s;
    }
  }

  if (nonFinite > 0 && rejectNonFinite) {
    return {
      ok: false,
      kind: 'wav',
      code: 'NON_FINITE_AUDIO_SAMPLE',
      message: `WAV audio contains ${nonFinite} non-finite (NaN/Infinity) sample(s)`,
      non_finite_samples: nonFinite,
    };
  }

  const validSamples = Math.max(1, sampleCount - nonFinite);
  const rms = sampleCount > 0 ? Math.sqrt(sumSq / validSamples) : 0;
  const durationSec = frameCount / fmt.sampleRate;
  const peakDbfs = peak > 0 ? round6(20 * Math.log10(peak)) : null;
  const rmsDbfs = rms > 0 ? round6(20 * Math.log10(rms)) : null;

  return {
    ok: true,
    kind: 'wav',
    path: label,
    audio_format: isFloat ? 'ieee_float' : 'pcm',
    sample_rate: fmt.sampleRate,
    channels: fmt.channels,
    bits_per_sample: fmt.bitsPerSample,
    frame_count: frameCount,
    sample_count: sampleCount,
    duration_sec: round6(durationSec),
    peak_amplitude: round6(peak),
    peak_dbfs: peakDbfs,
    rms: round6(rms),
    rms_dbfs: rmsDbfs,
    dc_offset: sampleCount > 0 ? round6(sum / validSamples) : 0,
    clipped_samples: clipped,
    clipped_ratio: sampleCount > 0 ? round6(clipped / sampleCount) : 0,
    zero_crossing_rate: durationSec > 0 ? round6(zeroCrossings / durationSec) : 0,
    silent: peak < 1e-6,
    non_finite_samples: nonFinite,
    pcm_sha256: createHash('sha256').update(dataChunk).digest('hex'),
    raw_sha256: createHash('sha256').update(buf).digest('hex'),
  };
}

// ---------------------------------------------------------------------------
// 5. Cross-OS Chromium Discovery, Process-Tree Teardown & Bounded CDP Sensor
// ---------------------------------------------------------------------------

export function killProcessTree(pid, { platform = process.platform } = {}) {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return;
  if (platform === 'win32') {
    spawnSync('taskkill', ['/T', '/F', '/PID', String(pid)], {
      windowsHide: true,
      stdio: 'ignore',
      timeout: 5000,
    });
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

export function discoverChromiumBrowser({
  platform = process.platform,
  env = process.env,
  exists = existsSync,
  extraCandidates = [],
} = {}) {
  const searched = [];
  const tryCandidate = (candPath, browser, source) => {
    if (!candPath) return null;
    searched.push(candPath);
    try {
      if (exists(candPath)) return { found: true, path: candPath, browser, source };
    } catch {
      /* ignore inaccessible path */
    }
    return null;
  };

  for (const p of extraCandidates) {
    const hit = tryCandidate(p, 'custom', 'explicit');
    if (hit) return hit;
  }

  for (const key of ['STOKES_BROWSER_PATH', 'EDGE_PATH', 'CHROME_PATH', 'PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH']) {
    const val = env?.[key];
    if (val) {
      const hit = tryCandidate(val, key.toLowerCase(), `env:${key}`);
      if (hit) return hit;
    }
  }

  const candidates = [];
  if (platform === 'win32') {
    const pf86 = env?.['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    const pf = env?.ProgramFiles || 'C:\\Program Files';
    const localApp = env?.LOCALAPPDATA || '';
    // Prefer headless Edge on Windows workstations, then Chrome, Brave, Chromium.
    candidates.push(
      [win32.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'), 'edge'],
      [win32.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'), 'edge'],
      ...(localApp ? [[win32.join(localApp, 'Microsoft', 'Edge', 'Application', 'msedge.exe'), 'edge']] : []),
      [win32.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'), 'chrome'],
      [win32.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'), 'chrome'],
      ...(localApp ? [[win32.join(localApp, 'Google', 'Chrome', 'Application', 'chrome.exe'), 'chrome']] : []),
      [win32.join(pf, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'), 'brave'],
      ...(localApp ? [[win32.join(localApp, 'Chromium', 'Application', 'chrome.exe'), 'chromium']] : [])
    );
  } else if (platform === 'darwin') {
    candidates.push(
      ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', 'chrome'],
      ['/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge', 'edge'],
      ['/Applications/Chromium.app/Contents/MacOS/Chromium', 'chromium'],
      ['/Applications/Brave Browser.app/Contents/MacOS/Brave Browser', 'brave']
    );
  } else {
    for (const bin of [
      ['chromium', 'chromium'],
      ['chromium-browser', 'chromium'],
      ['google-chrome', 'chrome'],
      ['google-chrome-stable', 'chrome'],
      ['microsoft-edge', 'edge'],
      ['microsoft-edge-stable', 'edge'],
      ['brave-browser', 'brave'],
    ]) {
      for (const dir of ['/usr/bin', '/usr/local/bin', '/snap/bin']) {
        candidates.push([join(dir, bin[0]), bin[1]]);
      }
    }
  }

  for (const [p, browser] of candidates) {
    const hit = tryCandidate(p, browser, 'standard');
    if (hit) return hit;
  }

  // PATH scan (no subprocess needed)
  const pathRaw = env?.PATH || env?.Path || '';
  const pathSep = platform === 'win32' ? ';' : ':';
  const pathBins =
    platform === 'win32'
      ? [
          ['msedge.exe', 'edge'],
          ['chrome.exe', 'chrome'],
          ['chromium.exe', 'chromium'],
          ['brave.exe', 'brave'],
        ]
      : [
          ['chromium', 'chromium'],
          ['chromium-browser', 'chromium'],
          ['google-chrome', 'chrome'],
          ['microsoft-edge', 'edge'],
        ];
  for (const dir of pathRaw.split(pathSep).filter(Boolean)) {
    for (const [bin, browser] of pathBins) {
      const hit = tryCandidate(join(dir, bin), browser, 'path');
      if (hit) return hit;
    }
  }

  return { found: false, path: null, browser: null, source: null, searched };
}

// Pure-Node RFC 6455 loopback WebSocket client for zero-warning, bounded CDP communication.
export function connectCdpWebSocket(
  wsUrl,
  { timeoutMs = DEFAULT_CDP_TIMEOUT_MS, maxFrameBytes = DEFAULT_MAX_CDP_FRAME_BYTES, allowNet = false } = {}
) {
  let parsed;
  try {
    parsed = new URL(wsUrl);
  } catch {
    return Promise.reject(Object.assign(new Error(`Invalid CDP WebSocket URL: ${wsUrl}`), { code: 'CDP_INVALID_URL' }));
  }
  if (parsed.protocol !== 'ws:') {
    return Promise.reject(Object.assign(new Error(`CDP client only supports ws:// URLs, got ${parsed.protocol}`), { code: 'CDP_INVALID_URL' }));
  }
  if (!allowNet && !isLoopbackHost(parsed.hostname)) {
    return Promise.reject(
      Object.assign(new Error(`CDP refused non-loopback WebSocket host "${parsed.hostname}"`), { code: 'CDP_HOST_BLOCKED' })
    );
  }

  return new Promise((resolveConn, rejectConn) => {
    const port = Number(parsed.port) || 80;
    const host = parsed.hostname;
    const pathAndQuery = `${parsed.pathname || '/'}${parsed.search || ''}`;
    const wsKey = randomBytes(16).toString('base64');
    const expectedAccept = createHash('sha1').update(`${wsKey}${WS_MAGIC_GUID}`, 'ascii').digest('base64');

    const socket = net.createConnection({ host, port });
    let upgraded = false;
    let closed = false;
    let recvBuf = Buffer.alloc(0);
    let fragChunks = [];
    let fragBytes = 0;
    let fragOpcode = 0;
    const maxRecvBufBytes = Math.max(maxFrameBytes * 2, 65536);
    let nextId = 1;
    const pending = new Map();
    const eventListeners = new Map();

    const connectTimer = setTimeout(() => {
      if (!upgraded) {
        socket.destroy();
        rejectConn(Object.assign(new Error(`CDP WebSocket connect timed out after ${timeoutMs} ms`), { code: 'CDP_TIMEOUT' }));
      }
    }, timeoutMs);

    const failAllPending = (err) => {
      for (const [, entry] of pending) {
        clearTimeout(entry.timer);
        entry.reject(err);
      }
      pending.clear();
    };

    const sendFrame = (opcode, payloadBuf) => {
      if (closed || socket.destroyed) return;
      const maskKey = randomBytes(4);
      const len = payloadBuf.length;
      let header;
      if (len < 126) {
        header = Buffer.alloc(6);
        header[0] = 0x80 | (opcode & 0x0f);
        header[1] = 0x80 | len;
        maskKey.copy(header, 2);
      } else if (len < 65536) {
        header = Buffer.alloc(8);
        header[0] = 0x80 | (opcode & 0x0f);
        header[1] = 0x80 | 126;
        header.writeUInt16BE(len, 2);
        maskKey.copy(header, 4);
      } else {
        header = Buffer.alloc(14);
        header[0] = 0x80 | (opcode & 0x0f);
        header[1] = 0x80 | 127;
        header.writeBigUInt64BE(BigInt(len), 2);
        maskKey.copy(header, 10);
      }
      const masked = Buffer.alloc(len);
      for (let i = 0; i < len; i++) masked[i] = payloadBuf[i] ^ maskKey[i & 3];
      socket.write(Buffer.concat([header, masked]));
    };

    const handleTextMessage = (text) => {
      let msg;
      try {
        msg = JSON.parse(text);
      } catch {
        return;
      }
      if (typeof msg.id === 'number' && pending.has(msg.id)) {
        const entry = pending.get(msg.id);
        pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) {
          const err = new Error(`CDP error (${msg.error.code}): ${msg.error.message}`);
          err.code = 'CDP_PROTOCOL_ERROR';
          entry.reject(err);
        } else {
          entry.resolve(msg.result ?? {});
        }
        return;
      }
      if (typeof msg.method === 'string') {
        const set = eventListeners.get(msg.method);
        if (set) {
          for (const fn of [...set]) {
            try {
              fn(msg.params ?? {});
            } catch {
              /* listener errors must not crash transport */
            }
          }
        }
      }
    };

    const drainFrames = () => {
      while (recvBuf.length >= 2) {
        const b0 = recvBuf[0];
        const b1 = recvBuf[1];
        const fin = (b0 & 0x80) !== 0;
        const opcode = b0 & 0x0f;
        const masked = (b1 & 0x80) !== 0;
        let payloadLen = b1 & 0x7f;
        let off = 2;
        if (payloadLen === 126) {
          if (recvBuf.length < 4) return;
          payloadLen = recvBuf.readUInt16BE(2);
          off = 4;
        } else if (payloadLen === 127) {
          if (recvBuf.length < 10) return;
          const bigLen = recvBuf.readBigUInt64BE(2);
          if (bigLen > BigInt(maxFrameBytes)) {
            socket.destroy();
            failAllPending(Object.assign(new Error(`CDP frame exceeds maxFrameBytes (${maxFrameBytes})`), { code: 'CDP_FRAME_TOO_LARGE' }));
            return;
          }
          payloadLen = Number(bigLen);
          off = 10;
        }
        if (payloadLen > maxFrameBytes) {
          socket.destroy();
          failAllPending(Object.assign(new Error(`CDP frame exceeds maxFrameBytes (${maxFrameBytes})`), { code: 'CDP_FRAME_TOO_LARGE' }));
          return;
        }
        const maskLen = masked ? 4 : 0;
        if (recvBuf.length < off + maskLen + payloadLen) return;
        let payload = recvBuf.subarray(off + maskLen, off + maskLen + payloadLen);
        if (masked) {
          const maskKey = recvBuf.subarray(off, off + 4);
          const unmasked = Buffer.alloc(payloadLen);
          for (let i = 0; i < payloadLen; i++) unmasked[i] = payload[i] ^ maskKey[i & 3];
          payload = unmasked;
        }
        recvBuf = recvBuf.subarray(off + maskLen + payloadLen);

        if (opcode === 0x8) {
          closed = true;
          socket.end();
          failAllPending(Object.assign(new Error('CDP WebSocket closed by peer'), { code: 'CDP_CLOSED' }));
          return;
        }
        if (opcode === 0x9) {
          sendFrame(0x0a, payload); // Pong
          continue;
        }
        if (opcode === 0x0a) continue; // Pong ignored

        if (opcode === 0x1 || opcode === 0x2) {
          fragOpcode = opcode;
          fragChunks = [payload];
          fragBytes = payload.length;
        } else if (opcode === 0x0) {
          fragChunks.push(payload);
          fragBytes += payload.length;
        }
        if (fragBytes > maxFrameBytes) {
          socket.destroy();
          fragChunks = [];
          fragBytes = 0;
          fragOpcode = 0;
          failAllPending(Object.assign(new Error(`CDP message exceeds maxFrameBytes (${maxFrameBytes})`), { code: 'CDP_FRAME_TOO_LARGE' }));
          return;
        }
        if (fin && (fragOpcode === 0x1 || fragOpcode === 0x2)) {
          const isText = fragOpcode === 0x1;
          const full = isText ? (fragChunks.length === 1 ? fragChunks[0] : Buffer.concat(fragChunks)) : null;
          fragChunks = [];
          fragBytes = 0;
          fragOpcode = 0;
          if (isText && full) handleTextMessage(full.toString('utf8'));
        }
      }
    };

    const client = {
      send(method, params = {}, callTimeoutMs = timeoutMs, sessionId = null) {
        if (closed || socket.destroyed) {
          return Promise.reject(Object.assign(new Error('CDP WebSocket is closed'), { code: 'CDP_CLOSED' }));
        }
        const id = nextId++;
        return new Promise((res, rej) => {
          const timer = setTimeout(() => {
            pending.delete(id);
            rej(Object.assign(new Error(`CDP command "${method}" timed out after ${callTimeoutMs} ms`), { code: 'CDP_TIMEOUT' }));
          }, callTimeoutMs);
          pending.set(id, { resolve: res, reject: rej, timer });
          const body = { id, method, params, ...(sessionId ? { sessionId } : {}) };
          sendFrame(0x1, Buffer.from(JSON.stringify(body), 'utf8'));
        });
      },
      on(method, fn) {
        if (!eventListeners.has(method)) eventListeners.set(method, new Set());
        eventListeners.get(method).add(fn);
        return () => eventListeners.get(method)?.delete(fn);
      },
      close() {
        if (closed) return;
        closed = true;
        try {
          sendFrame(0x8, Buffer.alloc(0));
        } catch {
          /* ignore */
        }
        socket.destroy();
        failAllPending(Object.assign(new Error('CDP WebSocket closed'), { code: 'CDP_CLOSED' }));
      },
    };

    socket.on('connect', () => {
      const req =
        `GET ${pathAndQuery} HTTP/1.1\r\n` +
        `Host: ${host}:${port}\r\n` +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Key: ${wsKey}\r\n` +
        'Sec-WebSocket-Version: 13\r\n\r\n';
      socket.write(req);
    });

    socket.on('data', (chunk) => {
      if (recvBuf.length + chunk.length > maxRecvBufBytes) {
        clearTimeout(connectTimer);
        socket.destroy();
        const err = Object.assign(new Error(`CDP receive buffer exceeded cap (${maxRecvBufBytes} bytes)`), { code: 'CDP_FRAME_TOO_LARGE' });
        if (!upgraded) rejectConn(err);
        failAllPending(err);
        return;
      }
      recvBuf = Buffer.concat([recvBuf, chunk]);
      if (!upgraded) {
        const hdrEnd = recvBuf.indexOf('\r\n\r\n');
        if (hdrEnd === -1) {
          if (recvBuf.length > 16384) {
            clearTimeout(connectTimer);
            socket.destroy();
            rejectConn(Object.assign(new Error('CDP handshake response too large'), { code: 'CDP_HANDSHAKE_FAILED' }));
          }
          return;
        }
        const hdrText = recvBuf.subarray(0, hdrEnd).toString('latin1');
        recvBuf = recvBuf.subarray(hdrEnd + 4);
        const lines = hdrText.split('\r\n');
        const statusOk = /^HTTP\/1\.1 101\b/.test(lines[0] || '');
        const acceptLine = lines.find((l) => /^sec-websocket-accept:/i.test(l));
        const actualAccept = acceptLine ? acceptLine.split(':')[1]?.trim() : '';
        clearTimeout(connectTimer);
        if (!statusOk || actualAccept !== expectedAccept) {
          socket.destroy();
          rejectConn(Object.assign(new Error('CDP WebSocket handshake rejected'), { code: 'CDP_HANDSHAKE_FAILED' }));
          return;
        }
        upgraded = true;
        resolveConn(client);
      }
      drainFrames();
    });

    socket.on('error', (err) => {
      clearTimeout(connectTimer);
      closed = true;
      if (!upgraded) rejectConn(Object.assign(new Error(`CDP connect error: ${err.message}`), { code: 'CDP_CONNECT_ERROR' }));
      failAllPending(err);
    });

    socket.on('close', () => {
      clearTimeout(connectTimer);
      closed = true;
      failAllPending(Object.assign(new Error('CDP connection closed'), { code: 'CDP_CLOSED' }));
    });
  });
}

function validateCdpUrlPolicy(rawUrl, { workDir = null, seedDir = null, allowNet = false } = {}) {
  const target = String(rawUrl || '').trim();
  if (!target) {
    return { ok: false, code: 'CDP_INVALID_URL', message: 'CDP URL cannot be empty' };
  }
  if (/^about:blank$/i.test(target) || /^data:/i.test(target)) {
    return { ok: true, url: target };
  }
  if (/^https?:/i.test(target)) {
    let u;
    try {
      u = new URL(target);
    } catch {
      return { ok: false, code: 'CDP_INVALID_URL', message: `Malformed CDP URL: ${target}` };
    }
    if (!allowNet && !isLoopbackHost(u.hostname)) {
      return {
        ok: false,
        code: 'CDP_URL_BLOCKED',
        message: `CDP sensor blocked non-loopback URL "${target}" (set allow_net=true to permit)`,
      };
    }
    return { ok: true, url: u.href };
  }
  if (/^file:/i.test(target)) {
    if (!workDir) {
      return {
        ok: false,
        code: 'CDP_URL_BLOCKED',
        message: `CDP sensor blocked file:// URL without a confined workDir: ${target}`,
      };
    }
    let u;
    let fsPath;
    try {
      u = new URL(target);
      if (u.protocol !== 'file:') {
        return { ok: false, code: 'CDP_INVALID_URL', message: `Malformed file URL: ${target}` };
      }
      if (u.hostname && u.hostname.toLowerCase() !== 'localhost') {
        return {
          ok: false,
          code: 'PATH_ESCAPE',
          message: `CDP file:// URL targets remote host "${u.hostname}"`,
        };
      }
      fsPath = fileURLToPath(u);
    } catch {
      return { ok: false, code: 'CDP_INVALID_URL', message: `Malformed CDP file:// URL: ${target}` };
    }
    const workReal = realOrResolve(workDir);
    const seedReal = seedDir ? realOrResolve(seedDir) : null;
    const realFile = realOrResolve(fsPath);
    const insideWork = isInsideRoot(workReal, realFile);
    const insideSeed = seedReal ? isInsideRoot(seedReal, realFile) : false;
    if (!insideWork && !insideSeed) {
      return {
        ok: false,
        code: 'PATH_ESCAPE',
        message: `CDP file:// URL escapes sandbox boundary: ${target}`,
      };
    }
    if (!existsSync(realFile)) {
      return { ok: false, code: 'SENSOR_FILE_MISSING', message: `CDP file target not found: ${target}` };
    }
    if (!statSync(realFile).isFile()) {
      return { ok: false, code: 'SENSOR_NOT_FILE', message: `CDP file target is not a regular file: ${target}` };
    }
    return { ok: true, url: pathToFileURL(realFile).href };
  }
  return { ok: false, code: 'CDP_INVALID_URL', message: `Unsupported CDP URL scheme: ${target}` };
}

function buildIsolatedBrowserEnv(env = process.env, { allowNet = false } = {}) {
  const cleaned = stripStokesEnv(env);
  if (!allowNet) {
    for (const k of Object.keys(cleaned)) {
      if (k.toUpperCase().endsWith('_PROXY')) delete cleaned[k];
    }
  }
  return cleaned;
}

async function launchHeadlessBrowser({ browserPath, timeoutMs = DEFAULT_CDP_TIMEOUT_MS, env = process.env, allowNet = false } = {}) {
  const userDataDir = mkdtempSync(join(tmpdir(), 'foundry-stokes-cdp-'));
  const args = [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-domain-reliability',
    '--disable-extensions',
    '--disable-sync',
    '--metrics-recording-only',
    ...(!allowNet
      ? [
          '--no-proxy-server',
          '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE localhost , EXCLUDE 127.0.0.1 , EXCLUDE ::1',
        ]
      : []),
    '--remote-debugging-address=127.0.0.1',
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    'about:blank',
  ];

  const child = spawn(browserPath, args, {
    env: buildIsolatedBrowserEnv(env, { allowNet }),
    detached: !WINDOWS,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const dispose = () => {
    killProcessTree(child.pid);
    rmDirSafe(userDataDir);
  };

  try {
    const wsUrl = await new Promise((res, rej) => {
      let stderrBuf = '';
      let settled = false;
      const done = (err, url) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) rej(err);
        else res(url);
      };
      const timer = setTimeout(() => {
        done(Object.assign(new Error(`Headless browser did not emit DevTools URL within ${timeoutMs} ms`), { code: 'CDP_LAUNCH_TIMEOUT' }));
      }, timeoutMs);

      const onData = (chunk) => {
        stderrBuf = (stderrBuf + chunk.toString('utf8')).slice(-16384);
        const m = /DevTools listening on (ws:\/\/[^\s]+)/.exec(stderrBuf);
        if (m) done(null, m[1].trim());
      };
      child.stderr.on('data', onData);
      child.stdout.on('data', onData);
      child.on('error', (err) => done(Object.assign(new Error(`Browser spawn failed: ${err.message}`), { code: 'CDP_LAUNCH_ERROR' })));
      child.on('exit', (code) =>
        done(Object.assign(new Error(`Browser exited early (code=${code}) before DevTools ready`), { code: 'CDP_LAUNCH_ERROR' }))
      );
    });
    return { child, pid: child.pid, wsUrl, userDataDir, dispose };
  } catch (err) {
    dispose();
    throw err;
  }
}

export async function readCdpSensor(
  spec = {},
  {
    workDir = null,
    seedDir = null,
    allowNet = false,
    timeoutMs = DEFAULT_CDP_TIMEOUT_MS,
    browserPath = null,
    wsUrl = null,
    maxFrameBytes = DEFAULT_MAX_CDP_FRAME_BYTES,
  } = {}
) {
  const started = Date.now();
  const safeSpec = spec && typeof spec === 'object' ? spec : {};
  for (const forbiddenOpt of ['browser_path', 'browserPath', 'ws_url', 'wsUrl']) {
    if (safeSpec[forbiddenOpt] !== undefined) {
      return {
        ok: false,
        kind: 'cdp',
        code: 'FORBIDDEN_SENSOR_OPTION',
        message: `CDP sensor spec cannot supply "${forbiddenOpt}" (must be provided by trusted caller options)`,
      };
    }
  }
  if ((safeSpec.allow_net === true || safeSpec.allowNet === true) && !allowNet) {
    return {
      ok: false,
      kind: 'cdp',
      code: 'FORBIDDEN_SENSOR_OPTION',
      message: 'CDP sensor spec cannot escalate allow_net above caller policy',
    };
  }

  const callerTimeout = Math.max(500, Math.trunc(Number(timeoutMs) || DEFAULT_CDP_TIMEOUT_MS));
  const specTimeout =
    safeSpec.timeout_ms !== undefined ? Math.max(500, Math.trunc(Number(safeSpec.timeout_ms) || callerTimeout)) : callerTimeout;
  const effectiveTimeout = Math.min(callerTimeout, specTimeout);

  // Resolve and validate target URL strictly within workDir/seedDir or loopback policy
  let targetUrl = String(safeSpec.url || safeSpec.target || 'about:blank').trim();
  if (workDir && !/^(?:https?:|file:|data:|about:)/i.test(targetUrl)) {
    const resolved = resolveSensorPath(workDir, targetUrl, { seedDir, maxBytes: DEFAULT_MAX_PNG_BYTES });
    if (!resolved.ok) return { ...resolved, kind: 'cdp' };
    targetUrl = pathToFileURL(resolved.absPath).href;
  }
  const urlPolicy = validateCdpUrlPolicy(targetUrl, { workDir, seedDir, allowNet });
  if (!urlPolicy.ok) {
    return { ...urlPolicy, kind: 'cdp' };
  }
  targetUrl = urlPolicy.url;

  let launched = null;
  let client = null;
  let discoveredBrowser = null;
  let createdTargetId = null;
  let createdContextId = null;
  const blockedRequests = [];

  try {
    let endpoint = wsUrl || null;
    if (!endpoint) {
      const found = discoverChromiumBrowser({ extraCandidates: browserPath ? [browserPath] : [] });
      if (!found.found) {
        return {
          ok: false,
          kind: 'cdp',
          code: 'BROWSER_NOT_FOUND',
          message: 'No Chromium/Edge/Chrome browser binary found for CDP sensor',
          fix_hint: 'Install Edge/Chrome/Chromium or set STOKES_BROWSER_PATH.',
        };
      }
      discoveredBrowser = found;
      launched = await launchHeadlessBrowser({ browserPath: found.path, timeoutMs: effectiveTimeout, allowNet });
      endpoint = launched.wsUrl;
    }

    client = await connectCdpWebSocket(endpoint, { timeoutMs: effectiveTimeout, maxFrameBytes, allowNet });

    // Attach to an isolated page target when connected to a browser-level endpoint (/devtools/browser/...).
    let sessionId = null;
    if (/\/devtools\/browser\//i.test(endpoint)) {
      try {
        const ctx = await client.send('Target.createBrowserContext', { disposeOnDetach: true }, effectiveTimeout);
        if (typeof ctx?.browserContextId === 'string' && ctx.browserContextId) {
          createdContextId = ctx.browserContextId;
        }
      } catch {
        /* minimal CDP endpoints may not implement BrowserContext; fall back to default context */
      }
      const created = await client.send(
        'Target.createTarget',
        { url: 'about:blank', ...(createdContextId ? { browserContextId: createdContextId } : {}) },
        effectiveTimeout
      );
      createdTargetId = created?.targetId ?? null;
      const attached = await client.send(
        'Target.attachToTarget',
        { targetId: created.targetId, flatten: true },
        effectiveTimeout
      );
      sessionId = attached.sessionId;
    }

    const consoleErrors = [];
    const pageErrors = [];
    client.on('Runtime.consoleAPICalled', (p) => {
      if (p.type === 'error' && consoleErrors.length < 32) {
        const text = Array.isArray(p.args) ? p.args.map((a) => a.value ?? a.description ?? '').join(' ') : '';
        consoleErrors.push(text.slice(0, 512));
      }
    });
    client.on('Runtime.exceptionThrown', (p) => {
      if (pageErrors.length < 32) {
        const text = p.exceptionDetails?.exception?.description || p.exceptionDetails?.text || 'Unhandled exception';
        pageErrors.push(String(text).slice(0, 512));
      }
    });

    await client.send('Page.enable', {}, effectiveTimeout, sessionId);
    await client.send('Runtime.enable', {}, effectiveTimeout, sessionId);

    // Enforce CDP-level request/redirect/subresource confinement when allowNet is false.
    if (!allowNet) {
      client.on('Fetch.requestPaused', (p) => {
        const reqId = p?.requestId;
        if (!reqId) return;
        const reqUrl = String(p?.request?.url || '');
        const check = validateCdpUrlPolicy(reqUrl, { workDir, seedDir, allowNet: false });
        if (check.ok) {
          client.send('Fetch.continueRequest', { requestId: reqId }, effectiveTimeout, sessionId).catch(() => {});
        } else {
          if (blockedRequests.length < 32) {
            blockedRequests.push({ url: reqUrl.slice(0, 512), code: check.code, resource_type: p?.resourceType || null });
          }
          client
            .send(
              'Fetch.failRequest',
              { requestId: reqId, errorReason: check.code === 'PATH_ESCAPE' ? 'AccessDenied' : 'BlockedByClient' },
              effectiveTimeout,
              sessionId
            )
            .catch(() => {});
        }
      });
      try {
        await client.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] }, effectiveTimeout, sessionId);
      } catch {
        /* minimal endpoints without Fetch domain rely on URL policy + host-resolver-rules */
      }
    }

    if (safeSpec.viewport && Number.isInteger(safeSpec.viewport.width) && Number.isInteger(safeSpec.viewport.height)) {
      await client.send(
        'Emulation.setDeviceMetricsOverride',
        {
          width: safeSpec.viewport.width,
          height: safeSpec.viewport.height,
          deviceScaleFactor: Number(safeSpec.viewport.deviceScaleFactor) || 1,
          mobile: Boolean(safeSpec.viewport.mobile),
        },
        effectiveTimeout,
        sessionId
      );
    }

    if (targetUrl !== 'about:blank') {
      let loadTimer = null;
      const loadFired = new Promise((res) => {
        const off = client.on('Page.loadEventFired', () => {
          if (loadTimer) clearTimeout(loadTimer);
          off();
          res(true);
        });
        loadTimer = setTimeout(() => {
          off();
          res(false);
        }, Math.min(effectiveTimeout, 5000));
        loadTimer.unref();
      });
      const nav = await client.send('Page.navigate', { url: targetUrl }, effectiveTimeout, sessionId);
      if (nav && typeof nav.errorText === 'string' && nav.errorText) {
        if (loadTimer) clearTimeout(loadTimer);
        return {
          ok: false,
          kind: 'cdp',
          code: 'CDP_NAVIGATION_ERROR',
          message: `CDP navigation failed: ${nav.errorText}`,
          ...(blockedRequests.length ? { blocked_requests: blockedRequests } : {}),
          duration_ms: Date.now() - started,
        };
      }
      await loadFired;
    }

    let evalValue = null;
    if (typeof safeSpec.expression === 'string' && safeSpec.expression.trim()) {
      const ev = await client.send(
        'Runtime.evaluate',
        { expression: safeSpec.expression, returnByValue: true, awaitPromise: true },
        effectiveTimeout,
        sessionId
      );
      if (ev.exceptionDetails) {
        return {
          ok: false,
          kind: 'cdp',
          code: 'CDP_EVAL_EXCEPTION',
          message: ev.exceptionDetails.exception?.description || ev.exceptionDetails.text || 'CDP evaluation threw an exception',
          console_errors: consoleErrors,
          page_errors: pageErrors,
          ...(blockedRequests.length ? { blocked_requests: blockedRequests } : {}),
          duration_ms: Date.now() - started,
        };
      }
      evalValue = ev.result?.value ?? null;
    }

    let screenshot = null;
    if (safeSpec.screenshot) {
      const shot = await client.send('Page.captureScreenshot', { format: 'png' }, effectiveTimeout, sessionId);
      if (typeof shot.data === 'string' && shot.data.length > 0) {
        const pngBuf = Buffer.from(shot.data, 'base64');
        const pngTelemetry = readPngSensor(pngBuf);
        if (!pngTelemetry.ok) return { ...pngTelemetry, kind: 'cdp' };
        screenshot = pngTelemetry;
      }
    }

    return {
      ok: true,
      kind: 'cdp',
      url: targetUrl,
      browser: discoveredBrowser?.browser ?? 'external-ws',
      value: evalValue,
      console_errors: consoleErrors,
      page_errors: pageErrors,
      ...(blockedRequests.length ? { blocked_requests: blockedRequests } : {}),
      ...(screenshot ? { screenshot } : {}),
      duration_ms: Date.now() - started,
    };
  } catch (err) {
    return {
      ok: false,
      kind: 'cdp',
      code: err?.code || 'CDP_ERROR',
      message: err?.message || String(err),
      ...(blockedRequests.length ? { blocked_requests: blockedRequests } : {}),
      duration_ms: Date.now() - started,
    };
  } finally {
    if (client && !launched) {
      if (createdTargetId) {
        try {
          await client.send('Target.closeTarget', { targetId: createdTargetId }, Math.min(effectiveTimeout, 1000));
        } catch {
          /* best-effort target cleanup */
        }
      }
      if (createdContextId) {
        try {
          await client.send('Target.disposeBrowserContext', { browserContextId: createdContextId }, Math.min(effectiveTimeout, 1000));
        } catch {
          /* best-effort context cleanup */
        }
      }
    }
    if (client) {
      try {
        client.close();
      } catch {
        /* ignore */
      }
    }
    if (launched) launched.dispose();
  }
}

// ---------------------------------------------------------------------------
// 5b. Bounded Loopback HTTP Sensor (Strict Loopback, Redirect & Byte Capped)
// ---------------------------------------------------------------------------

function makeStrictLoopbackDnsLookup() {
  return function loopbackOnlyLookup(hostname, options, callback) {
    let opts = options;
    let cb = callback;
    if (typeof opts === 'function') {
      cb = opts;
      opts = {};
    }
    if (!isLoopbackHost(hostname)) {
      const err = new Error(`HTTP sensor blocked non-loopback host "${hostname}"`);
      err.code = 'HTTP_URL_BLOCKED';
      cb(err);
      return;
    }
    dnsLookup(hostname, opts, (err, address, family) => {
      if (err) return cb(err);
      if (Array.isArray(address)) {
        const bad = address.find((ent) => !isLoopbackHost(ent?.address));
        if (!address.length || bad) {
          const bErr = new Error(`HTTP sensor blocked non-loopback resolved address "${bad?.address || 'unknown'}" for "${hostname}"`);
          bErr.code = 'HTTP_URL_BLOCKED';
          return cb(bErr);
        }
        return cb(null, address);
      }
      if (!isLoopbackHost(address)) {
        const bErr = new Error(`HTTP sensor blocked non-loopback resolved address "${address}" for "${hostname}"`);
        bErr.code = 'HTTP_URL_BLOCKED';
        return cb(bErr);
      }
      return cb(null, address, family);
    });
  };
}

function validateHttpSensorUrl(rawUrl, { allowNet = false } = {}) {
  const target = String(rawUrl || '').trim();
  if (!target) {
    return { ok: false, code: 'HTTP_INVALID_URL', message: 'HTTP sensor requires a non-empty URL' };
  }
  let u;
  try {
    u = new URL(target);
  } catch {
    return { ok: false, code: 'HTTP_INVALID_URL', message: `Malformed HTTP sensor URL: ${target}` };
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    return { ok: false, code: 'HTTP_INVALID_URL', message: `Unsupported HTTP sensor URL scheme "${u.protocol}"` };
  }
  if (!allowNet && !isLoopbackHost(u.hostname)) {
    return {
      ok: false,
      code: 'HTTP_URL_BLOCKED',
      message: `HTTP sensor blocked non-loopback URL "${u.href}" (set allow_net=true to permit)`,
    };
  }
  return { ok: true, url: u };
}

function sendSingleHttpSensorRequest(urlObj, { method, headers, body, timeoutMs, maxBytes, allowNet }) {
  return new Promise((resolveReq, rejectReq) => {
    const mod = urlObj.protocol === 'https:' ? https : http;
    let settled = false;
    const finishOk = (val) => {
      if (settled) return;
      settled = true;
      resolveReq(val);
    };
    const finishErr = (err) => {
      if (settled) return;
      settled = true;
      rejectReq(err);
    };

    const reqOpts = {
      protocol: urlObj.protocol,
      hostname: urlObj.hostname.replace(/^\[|\]$/g, ''),
      port: urlObj.port ? Number(urlObj.port) : undefined,
      path: `${urlObj.pathname}${urlObj.search}`,
      method,
      headers,
      ...(!allowNet ? { lookup: makeStrictLoopbackDnsLookup() } : {}),
    };

    const req = mod.request(reqOpts, (res) => {
      const status = res.statusCode ?? 0;
      const normalizedHeaders = {};
      for (const [k, v] of Object.entries(res.headers || {})) {
        normalizedHeaders[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : String(v ?? '');
      }
      if ([301, 302, 303, 307, 308].includes(status) && normalizedHeaders.location) {
        res.resume();
        finishOk({ status, headers: normalizedHeaders, body: Buffer.alloc(0) });
        return;
      }

      const chunks = [];
      let totalBytes = 0;
      res.on('data', (chunk) => {
        if (settled) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        totalBytes += buf.length;
        if (totalBytes > maxBytes) {
          res.destroy();
          req.destroy();
          const err = new Error(`HTTP sensor response body exceeded cap (${maxBytes} bytes)`);
          err.code = 'HTTP_BODY_TOO_LARGE';
          finishErr(err);
          return;
        }
        chunks.push(buf);
      });
      res.on('end', () => {
        finishOk({ status, headers: normalizedHeaders, body: Buffer.concat(chunks, totalBytes) });
      });
      res.on('error', (err) => {
        const wrapped = new Error(`HTTP sensor response error: ${err?.message || String(err)}`);
        wrapped.code = err?.code === 'HTTP_URL_BLOCKED' ? 'HTTP_URL_BLOCKED' : 'HTTP_REQUEST_ERROR';
        finishErr(wrapped);
      });
    });

    const timer = setTimeout(() => {
      req.destroy();
      const err = new Error(`HTTP sensor timed out after ${timeoutMs}ms`);
      err.code = 'HTTP_TIMEOUT';
      finishErr(err);
    }, timeoutMs);
    timer.unref?.();

    const clearAll = () => clearTimeout(timer);
    req.on('close', clearAll);
    req.on('error', (err) => {
      clearAll();
      if (err?.code === 'HTTP_URL_BLOCKED' || err?.code === 'HTTP_BODY_TOO_LARGE' || err?.code === 'HTTP_TIMEOUT') {
        finishErr(err);
        return;
      }
      const wrapped = new Error(`HTTP sensor request failed: ${err?.message || String(err)}`);
      wrapped.code = 'HTTP_REQUEST_ERROR';
      finishErr(wrapped);
    });

    if (body !== null && body !== undefined && method !== 'GET' && method !== 'HEAD') {
      req.write(body);
    }
    req.end();
  });
}

export async function readHttpSensor(
  specOrUrl = {},
  {
    allowNet = false,
    timeoutMs = DEFAULT_HTTP_TIMEOUT_MS,
    maxBytes = DEFAULT_MAX_HTTP_BYTES,
    maxRedirects = DEFAULT_MAX_HTTP_REDIRECTS,
  } = {}
) {
  const started = Date.now();
  const safeSpec = typeof specOrUrl === 'string' ? { url: specOrUrl } : specOrUrl && typeof specOrUrl === 'object' ? specOrUrl : {};
  if ((safeSpec.allow_net === true || safeSpec.allowNet === true) && !allowNet) {
    return {
      ok: false,
      kind: 'http',
      code: 'FORBIDDEN_SENSOR_OPTION',
      message: 'HTTP sensor spec cannot escalate allow_net above caller policy',
      duration_ms: Date.now() - started,
    };
  }

  const rawUrl = safeSpec.url ?? safeSpec.target ?? '';
  const initialCheck = validateHttpSensorUrl(rawUrl, { allowNet });
  if (!initialCheck.ok) {
    return { ...initialCheck, kind: 'http', duration_ms: Date.now() - started };
  }

  let method = String(safeSpec.method || 'GET').trim().toUpperCase();
  if (!VALID_HTTP_SENSOR_METHODS.has(method)) {
    return {
      ok: false,
      kind: 'http',
      code: 'HTTP_INVALID_METHOD',
      message: `Unsupported HTTP sensor method "${safeSpec.method}"`,
      duration_ms: Date.now() - started,
    };
  }

  const callerTimeout = Math.max(100, Math.trunc(Number(timeoutMs) || DEFAULT_HTTP_TIMEOUT_MS));
  const specTimeout =
    safeSpec.timeout_ms !== undefined ? Math.max(100, Math.trunc(Number(safeSpec.timeout_ms) || callerTimeout)) : callerTimeout;
  const effectiveTimeout = Math.min(callerTimeout, specTimeout);

  const callerMaxBytes = Math.max(1, Math.trunc(Number(maxBytes) || DEFAULT_MAX_HTTP_BYTES));
  const specMaxBytes =
    safeSpec.max_bytes !== undefined ? Math.max(1, Math.trunc(Number(safeSpec.max_bytes) || callerMaxBytes)) : callerMaxBytes;
  const effectiveMaxBytes = Math.min(callerMaxBytes, specMaxBytes);

  const rawRedir = safeSpec.max_redirects !== undefined ? Number(safeSpec.max_redirects) : Number(maxRedirects);
  const effectiveMaxRedirects = Number.isFinite(rawRedir)
    ? Math.max(0, Math.min(HARD_MAX_HTTP_REDIRECTS, Math.trunc(rawRedir)))
    : DEFAULT_MAX_HTTP_REDIRECTS;

  let headers = {};
  if (safeSpec.headers && typeof safeSpec.headers === 'object' && !Array.isArray(safeSpec.headers)) {
    for (const [hk, hv] of Object.entries(safeSpec.headers)) {
      if (!hk || hk === '__proto__' || hk === 'constructor' || hk === 'prototype' || /[\r\n]/.test(hk)) {
        return { ok: false, kind: 'http', code: 'INVALID_SENSOR', message: `Invalid HTTP header name "${hk}"`, duration_ms: Date.now() - started };
      }
      const sv = String(hv ?? '');
      if (/[\r\n]/.test(sv)) {
        return { ok: false, kind: 'http', code: 'INVALID_SENSOR', message: `HTTP header "${hk}" contains CR/LF`, duration_ms: Date.now() - started };
      }
      headers[hk] = sv;
    }
  }

  let body = null;
  if (safeSpec.body !== undefined && safeSpec.body !== null) {
    body = Buffer.isBuffer(safeSpec.body)
      ? safeSpec.body
      : typeof safeSpec.body === 'string'
        ? Buffer.from(safeSpec.body, 'utf8')
        : Buffer.from(JSON.stringify(safeSpec.body), 'utf8');
    if (!Object.keys(headers).some((k) => k.toLowerCase() === 'content-length')) {
      headers['content-length'] = String(body.length);
    }
    if (typeof safeSpec.body === 'object' && !Buffer.isBuffer(safeSpec.body) && !Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')) {
      headers['content-type'] = 'application/json';
    }
  }

  let currentUrl = initialCheck.url;
  let redirects = 0;
  let response = null;
  const deadline = started + effectiveTimeout;

  try {
    for (;;) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        const err = new Error(`HTTP sensor timed out after ${effectiveTimeout}ms`);
        err.code = 'HTTP_TIMEOUT';
        throw err;
      }
      response = await sendSingleHttpSensorRequest(currentUrl, {
        method,
        headers,
        body,
        timeoutMs: remaining,
        maxBytes: effectiveMaxBytes,
        allowNet,
      });

      if (![301, 302, 303, 307, 308].includes(response.status) || !response.headers.location) {
        break;
      }
      let nextUrl;
      try {
        nextUrl = new URL(response.headers.location, currentUrl);
      } catch {
        return {
          ok: false,
          kind: 'http',
          code: 'HTTP_INVALID_URL',
          message: `Malformed HTTP redirect Location "${response.headers.location}"`,
          duration_ms: Date.now() - started,
        };
      }
      const nextCheck = validateHttpSensorUrl(nextUrl.href, { allowNet });
      if (!nextCheck.ok) {
        return { ...nextCheck, kind: 'http', duration_ms: Date.now() - started };
      }
      if (redirects >= effectiveMaxRedirects) {
        return {
          ok: false,
          kind: 'http',
          code: 'HTTP_TOO_MANY_REDIRECTS',
          message: `HTTP sensor exceeded maximum redirects (${effectiveMaxRedirects})`,
          duration_ms: Date.now() - started,
        };
      }
      redirects++;
      const dropBody = response.status === 303 || ((response.status === 301 || response.status === 302) && method === 'POST');
      if (dropBody) {
        method = 'GET';
        body = null;
      }
      const nextHeaders = {};
      for (const [hk, hv] of Object.entries(headers)) {
        const low = hk.toLowerCase();
        if (nextUrl.origin !== currentUrl.origin && (low === 'authorization' || low === 'cookie')) continue;
        if (dropBody && (low === 'content-length' || low === 'content-type')) continue;
        nextHeaders[hk] = hv;
      }
      headers = nextHeaders;
      currentUrl = nextCheck.url;
    }
  } catch (err) {
    return {
      ok: false,
      kind: 'http',
      code: err?.code || 'HTTP_REQUEST_ERROR',
      message: err?.message || String(err),
      duration_ms: Date.now() - started,
    };
  }

  if (safeSpec.expect_status !== undefined && safeSpec.expect_status !== null) {
    const allowedStatuses = Array.isArray(safeSpec.expect_status)
      ? safeSpec.expect_status.map(Number)
      : [Number(safeSpec.expect_status)];
    if (!allowedStatuses.includes(response.status)) {
      return {
        ok: false,
        kind: 'http',
        code: 'HTTP_UNEXPECTED_STATUS',
        status: response.status,
        url: currentUrl.href,
        message: `HTTP sensor expected status ${allowedStatuses.join('|')}, got ${response.status}`,
        duration_ms: Date.now() - started,
      };
    }
  }

  const raw = response.body;
  const sha256 = createHash('sha256').update(raw).digest('hex');
  const text = raw.toString('utf8').replace(/\r\n/g, '\n');
  const trimmed = text.trim();
  const contentType = String(response.headers['content-type'] || '').toLowerCase();
  const wantsJson = Boolean(safeSpec.query) || contentType.includes('json') || trimmed.startsWith('{') || trimmed.startsWith('[');

  let parsedJson;
  if (wantsJson && trimmed.length > 0) {
    try {
      parsedJson = JSON.parse(trimmed);
    } catch (err) {
      if (safeSpec.query) {
        return {
          ok: false,
          kind: 'http',
          code: 'JSON_PARSE_ERROR',
          status: response.status,
          url: currentUrl.href,
          message: `HTTP sensor failed to parse JSON response for query "${safeSpec.query}": ${err.message}`,
          duration_ms: Date.now() - started,
        };
      }
    }
  } else if (safeSpec.query) {
    return {
      ok: false,
      kind: 'http',
      code: 'JSON_PARSE_ERROR',
      status: response.status,
      url: currentUrl.href,
      message: `HTTP sensor received empty body for JSON query "${safeSpec.query}"`,
      duration_ms: Date.now() - started,
    };
  }

  let value;
  if (safeSpec.query) {
    const ext = extractObservable(parsedJson, safeSpec.query);
    if (!ext.found) {
      return {
        ok: false,
        kind: 'http',
        code: 'OBSERVABLE_MISSING',
        status: response.status,
        url: currentUrl.href,
        message: `JSON path "${safeSpec.query}" not found in HTTP response from ${currentUrl.href}`,
        duration_ms: Date.now() - started,
      };
    }
    value = ext.value;
  } else if (parsedJson !== undefined) {
    value = parsedJson;
  } else if (/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(trimmed)) {
    const n = Number(trimmed);
    value = Number.isFinite(n) ? (Object.is(n, -0) ? 0 : n) : trimmed;
  } else {
    value = trimmed;
  }

  return {
    ok: true,
    kind: 'http',
    url: currentUrl.href,
    method,
    status: response.status,
    headers: response.headers,
    bytes: raw.length,
    sha256,
    text,
    ...(parsedJson !== undefined ? { json: parsedJson } : {}),
    ...(safeSpec.query ? { query: safeSpec.query } : {}),
    redirects,
    value,
    duration_ms: Date.now() - started,
  };
}

// ---------------------------------------------------------------------------
// 6. Unified Sensor Dispatcher (`evaluateSensor`, `evaluateSensors`)
// ---------------------------------------------------------------------------

function readFsSensor(workDir, targetRel = '.', { seedDir = null, maxEntries = 2048 } = {}) {
  if (!workDir) {
    return { ok: false, kind: 'fs', code: 'MISSING_WORKDIR', message: 'fs sensor requires a workspace directory' };
  }
  const resolved = resolveSensorPath(workDir, targetRel === '.' ? '.' : targetRel, {
    seedDir,
    maxBytes: 0,
    requireFile: false,
  });
  if (!resolved.ok && targetRel !== '.') return { ...resolved, kind: 'fs' };
  const absTarget = targetRel === '.' ? realOrResolve(workDir) : resolved.absPath;
  const st = lstatSync(absTarget);
  if (st.isFile()) {
    const raw = readFileSync(absTarget);
    return {
      ok: true,
      kind: 'fs',
      target: targetRel,
      type: 'file',
      bytes: raw.length,
      sha256: createHash('sha256').update(raw).digest('hex'),
    };
  }
  const files = [];
  let truncated = false;
  const walk = (dir, prefix = '') => {
    if (truncated) return;
    for (const ent of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (ent.name === '.git' || ent.name === 'node_modules') continue;
      const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        walk(join(dir, ent.name), rel);
      } else if (ent.isFile()) {
        if (files.length >= maxEntries) {
          truncated = true;
          return;
        }
        const sha = createHash('sha256').update(readFileSync(join(dir, ent.name))).digest('hex');
        files.push({ path: rel, sha256: sha });
      }
    }
  };
  walk(absTarget);
  const digest = createHash('sha256').update(canonicalizeJson(files), 'utf8').digest('hex');
  return {
    ok: true,
    kind: 'fs',
    target: targetRel,
    type: 'directory',
    file_count: files.length,
    truncated,
    digest,
  };
}

export async function evaluateSensor(sensorSpec, ctx = {}) {
  if (!sensorSpec || typeof sensorSpec !== 'object') {
    return { ok: false, code: 'INVALID_SENSOR', message: 'Sensor spec must be an object' };
  }
  const kind = String(sensorSpec.kind || '').toLowerCase();
  const workDir = ctx.workDir || ctx.sandbox?.workDir || null;
  const seedDir = ctx.seedDir || ctx.sandbox?.seedDir || null;
  const run = ctx.run || {};

  if (kind === 'stdout') {
    const text = String(run.stdout ?? '').replace(/\r\n/g, '\n');
    const trimmed = text.trim();
    let value = trimmed;
    if (/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(trimmed)) {
      const n = Number(trimmed);
      if (Number.isFinite(n)) value = Object.is(n, -0) ? 0 : n;
    }
    return { ok: true, kind: 'stdout', text, value, bytes: Buffer.byteLength(text, 'utf8') };
  }
  if (kind === 'stderr') {
    const text = String(run.stderr ?? '').replace(/\r\n/g, '\n');
    return { ok: true, kind: 'stderr', text, value: text.trim(), bytes: Buffer.byteLength(text, 'utf8') };
  }
  if (kind === 'exit_code') {
    const code = typeof run.exit_code === 'number' ? run.exit_code : 0;
    return { ok: true, kind: 'exit_code', value: code };
  }
  if (kind === 'file') {
    const resolved = resolveSensorPath(workDir, sensorSpec.path, {
      seedDir,
      maxBytes: sensorSpec.max_bytes ?? DEFAULT_MAX_FILE_BYTES,
    });
    if (!resolved.ok) return { ...resolved, kind: 'file' };
    const raw = readFileSync(resolved.absPath);
    const text = raw.toString('utf8').replace(/\r\n/g, '\n');
    return {
      ok: true,
      kind: 'file',
      path: sensorSpec.path,
      bytes: raw.length,
      sha256: createHash('sha256').update(raw).digest('hex'),
      text,
      value: text.trim(),
    };
  }
  if (kind === 'json') {
    const resolved = resolveSensorPath(workDir, sensorSpec.path, {
      seedDir,
      maxBytes: sensorSpec.max_bytes ?? DEFAULT_MAX_FILE_BYTES,
    });
    if (!resolved.ok) return { ...resolved, kind: 'json' };
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(resolved.absPath, 'utf8'));
    } catch (err) {
      return { ok: false, kind: 'json', code: 'JSON_PARSE_ERROR', message: `Invalid JSON in ${sensorSpec.path}: ${err.message}` };
    }
    if (sensorSpec.query) {
      const ext = extractObservable(parsed, sensorSpec.query);
      if (!ext.found) {
        return { ok: false, kind: 'json', code: 'OBSERVABLE_MISSING', message: `JSON path "${sensorSpec.query}" not found in ${sensorSpec.path}` };
      }
      return { ok: true, kind: 'json', path: sensorSpec.path, query: sensorSpec.query, value: ext.value };
    }
    return { ok: true, kind: 'json', path: sensorSpec.path, value: parsed };
  }
  if (kind === 'fs') {
    return readFsSensor(workDir, sensorSpec.target || sensorSpec.path || '.', { seedDir });
  }
  if (kind === 'regex') {
    const srcName = String(sensorSpec.source || 'stdout');
    let text = '';
    if (srcName === 'stdout') text = String(run.stdout ?? '');
    else if (srcName === 'stderr') text = String(run.stderr ?? '');
    else {
      const resolved = resolveSensorPath(workDir, srcName, { seedDir, maxBytes: DEFAULT_MAX_REGEX_BYTES });
      if (!resolved.ok) return { ...resolved, kind: 'regex' };
      text = readFileSync(resolved.absPath, 'utf8');
    }
    return readRegexSensor(text, sensorSpec.pattern, {
      flags: sensorSpec.flags,
      group: sensorSpec.group ?? 1,
      maxInputBytes: sensorSpec.max_bytes,
      maxMatches: sensorSpec.max_matches,
      sourceLabel: srcName,
    });
  }
  if (kind === 'sqlite') {
    return readSqliteSensor(sensorSpec.path, sensorSpec.query, {
      workDir,
      seedDir,
      maxRows: sensorSpec.max_rows,
      maxBytes: sensorSpec.max_bytes,
      strictLimit: Boolean(sensorSpec.strict_limit),
    });
  }
  if (kind === 'png') {
    return readPngSensor(sensorSpec.path, {
      workDir,
      seedDir,
      maxBytes: sensorSpec.max_bytes,
      maxPixels: sensorSpec.max_pixels,
    });
  }
  if (kind === 'wav') {
    return readWavSensor(sensorSpec.path, {
      workDir,
      seedDir,
      maxBytes: sensorSpec.max_bytes,
      maxSamples: sensorSpec.max_samples,
    });
  }
  if (kind === 'cdp') {
    const ctxTimeout = ctx.timeoutMs ?? DEFAULT_STOKES_TIMEOUT_MS;
    return readCdpSensor(sensorSpec, {
      workDir,
      seedDir,
      allowNet: Boolean(ctx.allowNet),
      timeoutMs: ctxTimeout,
      browserPath: ctx.browserPath ?? null,
      wsUrl: ctx.wsUrl ?? null,
    });
  }
  if (kind === 'http') {
    const ctxTimeout = ctx.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
    return readHttpSensor(sensorSpec, {
      allowNet: Boolean(ctx.allowNet),
      timeoutMs: ctxTimeout,
      maxBytes: sensorSpec.max_bytes ?? DEFAULT_MAX_HTTP_BYTES,
      maxRedirects: sensorSpec.max_redirects ?? DEFAULT_MAX_HTTP_REDIRECTS,
    });
  }

  return { ok: false, code: 'UNSUPPORTED_SENSOR_KIND', message: `Unsupported sensor kind "${kind}"` };
}

export async function evaluateSensors(sensorMap, ctx = {}) {
  const started = Date.now();
  const entries = Object.entries(sensorMap || {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const readings = {};
  const values = {};
  let allOk = true;
  let firstError = null;

  for (const [name, spec] of entries) {
    const res = await evaluateSensor(spec, ctx);
    readings[name] = res;
    if (!res.ok) {
      allOk = false;
      if (!firstError) firstError = { sensor: name, code: res.code, message: res.message };
    } else {
      values[name] = Object.hasOwn(res, 'value') ? res.value : res;
    }
  }

  return {
    ok: allOk,
    ...(firstError ? { code: firstError.code, error: `${firstError.sensor}: ${firstError.message}` } : {}),
    readings,
    values,
    meter: {
      elapsed_ms: Date.now() - started,
      sensors_evaluated: entries.length,
    },
  };
}
