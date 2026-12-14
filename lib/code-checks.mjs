// Source anti-shortcut checks (6 languages), test-deletion guard against HEAD,
// scope enforcement against ROADMAP.jsonl planned_touches + base_head, and audited overrides in $PLUGIN_DATA.
// Zero dynamic import() calls anywhere.
import { createHash, randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path, { basename, dirname, isAbsolute, join, parse, relative, resolve } from 'node:path';
import {
  applyHunksToSource,
  canonicalPath,
  extractFileMutations,
  FOUNDRY_CLI,
  FOUNDRY_ROOT,
  gitExec,
  parseApplyPatch,
  pluginDataDir,
  repoHash,
  resolveCheckoutRoot,
  resolveLedgerRoot,
  safeWriteFileSync,
  simulateEdits,
  simulateSingleEdit,
} from './host-adapter.mjs';
import { openTask, roadmapHasCorruptLines } from './roadmap-reader.mjs';

// ---------------------------------------------------------------------------
// Audited Overrides in $PLUGIN_DATA (short ID and <edition>.<id>)
// ---------------------------------------------------------------------------

function normalizeRepoKey(root) {
  const resolved = canonicalPath(resolveLedgerRoot(root || process.cwd()));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export const DEFAULT_OVERRIDE_TTL_MS = 24 * 60 * 60 * 1000;

export function overridesFilePath() {
  return join(pluginDataDir(), 'overrides.jsonl');
}

function isOverrideExpired(ov, nowMs = Date.now()) {
  if (!ov || !ov.expires_at) return false;
  const exp = Date.parse(ov.expires_at);
  return Number.isFinite(exp) && exp <= nowMs;
}

function overrideCheckMatches(ruleId, ovCheck) {
  const c = String(ovCheck || '').trim();
  if (!c || c === '*' || c.includes('*')) return false;
  return checkIdMatches(ruleId, c);
}

export function recordOverride({
  check,
  why,
  repo = process.cwd(),
  file = null,
  taskId = null,
  scopeFiles = null,
  once = false,
  permanent = false,
  now = Date.now(),
  ttlMs = DEFAULT_OVERRIDE_TTL_MS,
}) {
  const cleanCheck = String(check || '').trim();
  const cleanWhy = String(why || '').trim();
  if (!cleanCheck) throw new Error('foundry allow requires <check> id');
  if (cleanCheck === '*' || cleanCheck.includes('*')) {
    throw new Error('foundry allow does not permit wildcard "*" check ids; specify a concrete check id');
  }
  if (cleanWhy.replace(/\s+/g, '').length < 10) {
    throw new Error('foundry allow requires --why "<reason>" (at least 10 non-whitespace chars)');
  }
  const filePath = overridesFilePath();
  mkdirSync(dirname(filePath), { recursive: true });
  if (existsSync(filePath) && lstatSync(filePath).isSymbolicLink()) {
    throw new Error(`refusing symlink at ${filePath}`);
  }
  const cleanScopeFiles = Array.isArray(scopeFiles)
    ? [...new Set(scopeFiles.map((p) => String(p || '').trim().replace(/\\/g, '/').replace(/^\.\//, '')).filter(Boolean))]
    : [];
  const atMs = Number.isFinite(now) ? now : Date.now();
  const expiresAt = !taskId && !once && !permanent ? new Date(atMs + ttlMs).toISOString() : null;
  const entry = {
    ...(once ? { id: randomBytes(6).toString('hex'), once: true } : {}),
    at: new Date(atMs).toISOString(),
    repo: normalizeRepoKey(repo),
    check: cleanCheck,
    ...(file ? { file: String(file).replace(/\\/g, '/').replace(/^\.\//, '') } : {}),
    ...(taskId ? { task_id: String(taskId) } : {}),
    ...(cleanScopeFiles.length ? { scope_files: cleanScopeFiles } : {}),
    ...(expiresAt ? { expires_at: expiresAt } : {}),
    ...(permanent ? { permanent: true } : {}),
    why: cleanWhy,
  };
  appendFileSync(filePath, `${JSON.stringify(entry)}\n`, 'utf8');
  return { ...entry, overrides_file: filePath };
}

function overrideFileMatches(ovFileRaw, targetFileRaw) {
  const ovFile = String(ovFileRaw).replace(/\\/g, '/').replace(/^\.\//, '');
  const normFile = String(targetFileRaw).replace(/\\/g, '/').replace(/^\.\//, '');
  if (/[*?[\]{}]/.test(ovFile)) {
    return globToRegExp(ovFile).test(normFile);
  }
  return process.platform === 'win32' ? ovFile.toLowerCase() === normFile.toLowerCase() : ovFile === normFile;
}

function revokeMatchesOverride(ov, rev) {
  if (!checkIdMatches(ov.check, rev.check)) return false;
  if (rev.file) {
    if (!ov.file) return false;
    const revFile = String(rev.file).replace(/\\/g, '/').replace(/^\.\//, '');
    const ovFile = String(ov.file).replace(/\\/g, '/').replace(/^\.\//, '');
    const exact = process.platform === 'win32' ? ovFile.toLowerCase() === revFile.toLowerCase() : ovFile === revFile;
    if (!exact && !overrideFileMatches(revFile, ovFile)) return false;
  }
  return true;
}

export function revokeOverride({ check, repo = process.cwd(), file = null, why = null }) {
  const cleanCheck = String(check || '').trim();
  if (!cleanCheck) throw new Error('foundry allow --revoke requires <check> id');
  const normFile = file ? String(file).replace(/\\/g, '/').replace(/^\.\//, '') : null;
  const active = readOverrides(repo);
  const revFilter = { check: cleanCheck, ...(normFile ? { file: normFile } : {}) };
  const matched = active.filter((ov) => revokeMatchesOverride(ov, revFilter));
  const filePath = overridesFilePath();
  if (matched.length > 0) {
    mkdirSync(dirname(filePath), { recursive: true });
    if (existsSync(filePath) && lstatSync(filePath).isSymbolicLink()) {
      throw new Error(`refusing symlink at ${filePath}`);
    }
    const entry = {
      at: new Date().toISOString(),
      repo: normalizeRepoKey(repo),
      action: 'revoke',
      check: cleanCheck,
      ...(normFile ? { file: normFile } : {}),
      why: String(why || '').trim() || 'revoked via foundry allow --revoke',
    };
    appendFileSync(filePath, `${JSON.stringify(entry)}\n`, 'utf8');
  }
  return {
    check: cleanCheck,
    ...(normFile ? { file: normFile } : {}),
    revoked: matched.length,
    overrides_file: filePath,
  };
}

function recordConsumeOverride(ov, repo) {
  const filePath = overridesFilePath();
  try {
    mkdirSync(dirname(filePath), { recursive: true });
    if (existsSync(filePath) && lstatSync(filePath).isSymbolicLink()) return;
    const entry = {
      at: new Date().toISOString(),
      repo: ov.repo || normalizeRepoKey(repo),
      action: 'consume',
      ...(ov.id ? { override_id: ov.id } : {}),
      check: ov.check,
      ...(ov.file ? { file: ov.file } : {}),
      ...(ov.at ? { override_at: ov.at } : {}),
    };
    appendFileSync(filePath, `${JSON.stringify(entry)}\n`, 'utf8');
  } catch {
    /* best-effort consume audit */
  }
}

function replayOverridesLog(repo = null) {
  const filePath = overridesFilePath();
  if (!existsSync(filePath)) return { active: [], consumed: [] };
  const targetRepo = repo ? normalizeRepoKey(repo) : null;
  try {
    const active = [];
    const consumed = [];
    for (const line of readFileSync(filePath, 'utf8').split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let item;
      try {
        item = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (!item || typeof item.check !== 'string') continue;
      if (targetRepo && item.repo && item.repo !== targetRepo && item.repo !== '*') continue;

      if (item.action === 'revoke') {
        for (let i = active.length - 1; i >= 0; i--) {
          if ((!item.repo || !active[i].repo || active[i].repo === item.repo || item.repo === '*') && revokeMatchesOverride(active[i], item)) {
            active.splice(i, 1);
          }
        }
        continue;
      }
      if (item.action === 'consume') {
        const idx = active.findIndex((ov) =>
          item.override_id
            ? ov.id === item.override_id
            : ov.once === true &&
              ov.check === item.check &&
              (ov.file ?? null) === (item.file ?? null) &&
              (!item.override_at || ov.at === item.override_at)
        );
        if (idx !== -1) {
          const [used] = active.splice(idx, 1);
          consumed.push({ ...used, consumed: true, consumed_at: item.at ?? null });
        }
        continue;
      }
      active.push(item);
    }
    return { active, consumed };
  } catch {
    return { active: [], consumed: [] };
  }
}

export function readOverrides(repo = null, { now = Date.now() } = {}) {
  const nowMs = Number.isFinite(now) ? now : Date.now();
  return replayOverridesLog(repo).active.filter((ov) => !isOverrideExpired(ov, nowMs));
}

function formatAuditOverride(ov, consumed) {
  return {
    check: ov.check,
    file: ov.file ?? null,
    why: ov.why ?? '',
    once: Boolean(ov.once),
    task_id: ov.task_id ?? null,
    ...(Array.isArray(ov.scope_files) && ov.scope_files.length ? { scope_files: ov.scope_files } : {}),
    at: ov.at ?? null,
    consumed: Boolean(consumed),
    ...(ov.expires_at ? { expires_at: ov.expires_at } : {}),
    ...(ov.permanent ? { permanent: true } : {}),
  };
}

export function collectOverridesForAudit(
  repo = null,
  { taskId = null, since = null, includeConsumed = true, now = Date.now() } = {}
) {
  const nowMs = Number.isFinite(now) ? now : Date.now();
  const sinceMs = since ? Date.parse(since) : Number.NaN;
  const hasSince = Number.isFinite(sinceMs);
  const { active, consumed } = replayOverridesLog(repo);
  const out = [];
  for (const ov of active) {
    if (isOverrideExpired(ov, nowMs)) continue;
    if (String(ov.check || '').includes('*')) continue;
    if (!overrideTaskMatches(ov, taskId)) continue;
    out.push(formatAuditOverride(ov, false));
  }
  if (includeConsumed) {
    for (const ov of consumed) {
      if (String(ov.check || '').includes('*')) continue;
      if (!overrideTaskMatches(ov, taskId)) continue;
      if (!ov.task_id && hasSince) {
        const refTs = Date.parse(ov.consumed_at || ov.at || '');
        if (Number.isFinite(refTs) && refTs < sinceMs) continue;
      }
      out.push(formatAuditOverride(ov, true));
    }
  }
  return out;
}

export function checkIdMatches(ruleId, candidate) {
  const r = String(ruleId || '').trim().toLowerCase();
  const c = String(candidate || '').trim().toLowerCase();
  if (!r || !c) return false;
  if (c === '*' || c === r) return true;
  const rShort = r.includes('.') ? r.slice(r.lastIndexOf('.') + 1) : r;
  const cShort = c.includes('.') ? c.slice(c.lastIndexOf('.') + 1) : c;
  if (!c.includes('.') && c === rShort) return true;
  if (!r.includes('.') && r === cShort) return true;
  return false;
}

export function readProjectCheckSettings(root) {
  if (!root) return {};
  const dirs = [...new Set([resolve(root), resolveLedgerRoot(root)])];
  for (const dir of dirs) {
    const p = join(dir, '.foundry.json');
    if (!existsSync(p)) continue;
    try {
      const cfg = JSON.parse(readFileSync(p, 'utf8'));
      if (cfg && typeof cfg === 'object') return cfg;
    } catch {
      /* ignore */
    }
  }
  return {};
}

function overrideTaskMatches(ov, taskId) {
  if (!ov.task_id) return true;
  if (taskId === null || taskId === undefined || String(taskId).trim() === '') return false;
  return String(ov.task_id) === String(taskId);
}

export function isCheckAllowed(
  ruleId,
  { root = process.cwd(), relFile = null, settings = null, overrides = null, taskId = null, consume = false, ignoreOnce = false } = {}
) {
  const cfg = settings ?? readProjectCheckSettings(root);
  const removed = Array.isArray(cfg.removed_checks) ? cfg.removed_checks : [];
  if (removed.some((c) => checkIdMatches(ruleId, c))) return true;
  const list = overrides ?? readOverrides(root);
  const normFile = relFile ? String(relFile).replace(/\\/g, '/').replace(/^\.\//, '') : null;
  for (let i = 0; i < list.length; i++) {
    const ov = list[i];
    if (isOverrideExpired(ov)) continue;
    if (ignoreOnce && ov.once === true) continue;
    if (!overrideCheckMatches(ruleId, ov.check)) continue;
    if (!overrideTaskMatches(ov, taskId)) continue;
    if (ov.file) {
      if (!normFile) continue;
      if (!overrideFileMatches(ov.file, normFile)) continue;
    }
    if (Array.isArray(ov.scope_files) && ov.scope_files.length > 0) {
      if (!normFile) continue;
      if (!ov.scope_files.some((pat) => matchScope(pat, normFile) || overrideFileMatches(pat, normFile))) continue;
    }
    if (ov.once === true && consume) {
      recordConsumeOverride(ov, root);
      if (overrides && Array.isArray(overrides)) overrides.splice(i, 1);
    }
    return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Glob matching & Comment/String Blanking
// ---------------------------------------------------------------------------

const GLOB_RE_CACHE = new Map();

export function globToRegExp(glob) {
  const cached = GLOB_RE_CACHE.get(glob);
  if (cached) return cached;
  let out = '';
  let depth = 0;
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        out += glob[i + 2] === '/' ? '(?:.*/)?' : '.*';
        i += glob[i + 2] === '/' ? 2 : 1;
      } else {
        out += '[^/]*';
      }
    } else if (c === '?') {
      out += '[^/]';
    } else if (c === '{') {
      depth++;
      out += '(?:';
    } else if (c === '}' && depth) {
      depth--;
      out += ')';
    } else if (c === ',' && depth) {
      out += '|';
    } else {
      out += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  const compiled = new RegExp(`^${out}${')'.repeat(depth)}$`, 'i');
  if (GLOB_RE_CACHE.size < 2048) GLOB_RE_CACHE.set(glob, compiled);
  return compiled;
}

export function matchesAny(rel, globs) {
  return (globs || []).some((g) => globToRegExp(g).test(rel));
}

export function eligible(rel, paths, spec = {}) {
  return matchesAny(rel, paths) && !matchesAny(rel, spec.exclude ?? []);
}

const DEFAULT_COMMENT_SYNTAX = {
  '.py': 'hash', '.pyi': 'hash', '.rb': 'hash', '.ps1': 'hash', '.psm1': 'hash',
  '.pl': 'hash', '.pm': 'hash', '.r': 'hash', '.sh': 'hash', '.bash': 'hash',
  '.zsh': 'hash', '.yml': 'hash', '.yaml': 'hash', '.toml': 'hash',
  '.xml': 'xml', '.csproj': 'xml', '.props': 'xml', '.targets': 'xml',
  '.runsettings': 'xml', '.nuspec': 'xml', '.config': 'xml',
};

function commentStyle(rel, syntax) {
  const ext = path.extname(rel).toLowerCase();
  if (syntax && typeof syntax[ext] === 'string') return syntax[ext];
  if (/^(?:Dockerfile|Makefile|makefile|GNUmakefile)(?:\.|$)/.test(path.basename(rel))) return 'hash';
  return DEFAULT_COMMENT_SYNTAX[ext] || 'slash';
}

function regexCanStart(prev) {
  return prev === '' || !/[)\]}\w$]/.test(prev);
}

const BLANK_SPACES = ' '.repeat(65536);
const spaceRun = (len) => (len <= 0 ? '' : len <= 65536 ? BLANK_SPACES.slice(0, len) : ' '.repeat(len));

/**
 * Blank comments, regex literals, and (optionally) string literals while keeping character offsets
 * and newlines intact. If `keepImportStrings: true` is passed for JS/TS, only string literals
 * directly following `from`, `import`, `require(` or `import(` stay visible while all comments,
 * regexes, template literals, and other string literals are blanked.
 */
export function blankRegions(text, rel, opts = {}) {
  const src = String(text ?? '');
  if (!src) return '';
  const style = commentStyle(rel, opts.commentSyntax);
  const extension = path.extname(rel).toLowerCase();
  const isJsTs =
    extension === '.js' ||
    extension === '.mjs' ||
    extension === '.cjs' ||
    extension === '.jsx' ||
    extension === '.ts' ||
    extension === '.mts' ||
    extension === '.cts' ||
    extension === '.tsx';
  const isJvmCs = extension === '.cs' || extension === '.java' || extension === '.kt' || extension === '.kts';
  const stripComments = opts.stripComments !== false;
  const stripStrings = opts.stripStrings !== undefined ? opts.stripStrings !== false : opts.strings !== false;
  const keepImportStrings = opts.keepImportStrings === true;

  const spans = [];
  const erase = (from, to) => {
    if (to <= from) return;
    const clampedTo = Math.min(to, src.length);
    if (spans.length && spans[spans.length - 1][1] >= from) {
      spans[spans.length - 1][1] = Math.max(spans[spans.length - 1][1], clampedTo);
    } else {
      spans.push([from, clampedTo]);
    }
  };
  const toLineEnd = (from) => {
    const nl = src.indexOf('\n', from);
    return nl === -1 ? src.length : nl;
  };
  const closedAt = (i, qCode, qChar, oneLine) => {
    let j = i + 1;
    const len = src.length;
    while (j < len) {
      const d = src.charCodeAt(j);
      if (d === 92 /* \\ */) {
        j += 2;
        continue;
      }
      if (d === qCode) return { body: i + 1, bodyEnd: j, end: j + 1, quote: qChar };
      if (d === 10 /* \n */ && oneLine) return null;
      j++;
    }
    return null;
  };

  const RAW = /(?:br|r)(#*)"/y;
  const RUST_CHAR_ESC = /^'\\(?:u\{[0-9a-fA-F_]{1,6}\}|x[0-9a-fA-F]{2}|[^\r\n])'/;
  const rustCharAt = (i) => {
    const slice = src.slice(i, i + 14);
    const esc = RUST_CHAR_ESC.exec(slice);
    if (esc) return { body: i + 1, bodyEnd: i + esc[0].length - 1, end: i + esc[0].length, quote: "'" };
    if (i + 2 >= src.length) return null;
    const ch = src[i + 1];
    if (ch === "'" || ch === '\\' || ch === '\n' || ch === '\r') return null;
    const cp = src.codePointAt(i + 1);
    const width = cp !== undefined && cp > 0xffff ? 2 : 1;
    if (src[i + 1 + width] === "'") {
      return { body: i + 1, bodyEnd: i + 1 + width, end: i + 2 + width, quote: "'" };
    }
    return null;
  };
  const textBlockAt = (i) => {
    if (!isJvmCs || !src.startsWith('"""', i)) return null;
    if (extension === '.cs' && src[i - 1] === '@') return null;
    let width = 3;
    if (extension === '.cs') while (src[i + width] === '"') width++;
    const body = i + width;
    if (extension === '.java' && !/^[\t \f]*\r?\n/.test(src.slice(body, body + 64)) && !/^[\t \f]*\r?\n/.test(src.slice(body))) return null;
    const delimiter = '"'.repeat(width);
    let close = body;
    while (close < src.length) {
      if (extension === '.java' && src.charCodeAt(close) === 92) {
        close += 2;
        continue;
      }
      if (src.startsWith(delimiter, close)) {
        const preserve =
          (extension === '.cs' && src[i - 1] === '$') ||
          ((extension === '.kt' || extension === '.kts') && /\$(?:\{|[A-Za-z_])/.test(src.slice(body, close)));
        return { body, bodyEnd: close, end: close + width, preserve, quote: '"""' };
      }
      close++;
    }
    return null;
  };

  const literalAt = (i) => {
    const code = src.charCodeAt(i);
    if (style === 'ini') return null;
    if (style === 'xml') return code === 34 || code === 39 ? closedAt(i, code, src[i], true) : null;
    if (extension === '.cs' && code === 34 && (src[i - 1] === '@' || (src[i - 1] === '$' && src[i - 2] === '@'))) {
      let close = i + 1;
      while (close < src.length) {
        if (src.charCodeAt(close) !== 34) {
          close++;
          continue;
        }
        if (src.charCodeAt(close + 1) === 34) {
          close += 2;
          continue;
        }
        return {
          body: i + 1,
          bodyEnd: close,
          end: close + 1,
          preserve: src[i - 1] === '$' || src[i - 2] === '$',
          quote: '"',
        };
      }
      return null;
    }
    if (code === 34) {
      const block = textBlockAt(i);
      if (block) return block;
    }
    if (style === 'hash') {
      if (code !== 34 && code !== 39) return null;
      const q = src[i];
      if (src.charCodeAt(i + 1) === code && src.charCodeAt(i + 2) === code) {
        const close = src.indexOf(q + q + q, i + 3);
        return close === -1 ? null : { body: i + 3, bodyEnd: close, end: close + 3, quote: q + q + q };
      }
      return closedAt(i, code, q, true);
    }
    if (code === 114 /* r */ || code === 98 /* b */) {
      if (i > 0 && /[\w$]/.test(src[i - 1])) return null;
      RAW.lastIndex = i;
      const m = RAW.exec(src);
      if (!m || m.index !== i) return null;
      const term = `"${m[1]}`;
      const body = i + m[0].length;
      const close = src.indexOf(term, body);
      return close === -1 ? null : { body, bodyEnd: close, end: close + term.length, quote: 'r"' };
    }
    if (extension === '.rs' && code === 39) return rustCharAt(i);
    if (code === 34 || code === 39) return closedAt(i, code, src[i], true);
    if (code === 96 /* ` */) {
      if (extension === '.go') {
        const close = src.indexOf('`', i + 1);
        return close === -1 ? null : { body: i + 1, bodyEnd: close, end: close + 1, quote: '`' };
      }
      if (isJsTs) return null;
      return closedAt(i, 96, '`', false);
    }
    return null;
  };

  const tplBraceStack = [];
  const scanJsTemplateChunk = (fromBody, chunkOpen, isInitial) => {
    let j = fromBody;
    const len = src.length;
    while (j < len) {
      const d = src.charCodeAt(j);
      if (d === 92 /* \\ */) {
        j += 2;
        continue;
      }
      if (d === 96 /* ` */) {
        if (stripStrings) {
          if (keepImportStrings) erase(chunkOpen, j + 1);
          else erase(fromBody, j);
        }
        prev = '`';
        return j + 1;
      }
      if (d === 36 /* $ */ && src.charCodeAt(j + 1) === 123 /* { */) {
        if (stripStrings) {
          if (keepImportStrings) erase(chunkOpen, j);
          else erase(fromBody, j);
        }
        tplBraceStack.push(0);
        prev = '{';
        return j + 2;
      }
      j++;
    }
    if (isInitial) return null;
    if (stripStrings) {
      if (keepImportStrings) erase(chunkOpen, len);
      else erase(fromBody, len);
    }
    return len;
  };

  const prefixBlanked = (quoteIndex) => {
    const winStart = Math.max(0, quoteIndex - 96);
    let startSpan = 0;
    for (let idx = spans.length - 1; idx >= 0; idx--) {
      if (spans[idx][1] <= winStart) {
        startSpan = idx + 1;
        break;
      }
    }
    let s = '';
    let cur = winStart;
    for (let k = startSpan; k < spans.length; k++) {
      const [f, t] = spans[k];
      const ef = Math.max(winStart, f);
      const et = Math.min(quoteIndex, t);
      if (ef > cur) s += src.slice(cur, ef);
      if (et > ef) {
        let p = ef;
        while (p < et) {
          const nl = src.indexOf('\n', p);
          if (nl === -1 || nl >= et) {
            s += spaceRun(et - p);
            break;
          }
          s += spaceRun(nl - p) + '\n';
          p = nl + 1;
        }
      }
      cur = Math.max(cur, et);
    }
    if (cur < quoteIndex) s += src.slice(cur, quoteIndex);
    return s;
  };

  const isJsImportSpecifier = (quoteIndex, quoteChar) => {
    if (quoteChar !== '"' && quoteChar !== "'") return false;
    return /(?:\b(?:from|import)\s*|\b(?:require|import)\s*\(\s*)$/.test(prefixBlanked(quoteIndex));
  };

  let prev = '';
  let lineOnlySpace = true;
  let i = 0;
  const len = src.length;
  while (i < len) {
    const code = src.charCodeAt(i);
    if ((style === 'hash' && code === 35 /* # */) || (style === 'ini' && lineOnlySpace && (code === 35 || code === 59 /* ; */))) {
      const end = toLineEnd(i);
      if (stripComments) erase(i, end);
      i = end;
      continue;
    }
    if (style === 'xml' && code === 60 /* < */ && src.startsWith('<!--', i)) {
      const close = src.indexOf('-->', i + 4);
      const end = close === -1 ? len : close + 3;
      if (stripComments) erase(i, end);
      i = end;
      continue;
    }
    if (style === 'slash' && code === 47 /* / */) {
      const next = src.charCodeAt(i + 1);
      if (next === 47) {
        const end = toLineEnd(i);
        if (stripComments) erase(i, end);
        i = end;
        continue;
      }
      if (next === 42 /* * */) {
        const close = src.indexOf('*/', i + 2);
        const end = close === -1 ? len : close + 2;
        if (stripComments) erase(i, end);
        i = end;
        continue;
      }
    }
    const lit = code === 34 || code === 39 || code === 96 || code === 114 || code === 98 ? literalAt(i) : null;
    if (lit) {
      const keep = keepImportStrings && isJsImportSpecifier(i, lit.quote);
      if (stripStrings && !lit.preserve && !keep) {
        if (keepImportStrings) erase(i, lit.end);
        else erase(lit.body, lit.bodyEnd);
      }
      prev = src[lit.end - 1];
      i = lit.end;
      continue;
    }
    if (style === 'slash' && code === 47 && regexCanStart(prev)) {
      let j = i + 1;
      let charClass = false;
      while (j < len) {
        const d = src.charCodeAt(j);
        if (d === 92) {
          j += 2;
          continue;
        }
        if (d === 10) break;
        if (d === 91 /* [ */) charClass = true;
        else if (d === 93 /* ] */) charClass = false;
        else if (d === 47 && !charClass) {
          j++;
          break;
        }
        j++;
      }
      erase(i + 1, Math.max(i + 1, j - 1));
      prev = '/';
      i = j;
      continue;
    }
    if (isJsTs && code === 96 /* ` */) {
      const nextIdx = scanJsTemplateChunk(i + 1, i, true);
      if (nextIdx !== null) {
        i = nextIdx;
        continue;
      }
    }
    if (isJsTs && tplBraceStack.length > 0) {
      if (code === 123 /* { */) {
        tplBraceStack[tplBraceStack.length - 1]++;
      } else if (code === 125 /* } */) {
        if (tplBraceStack[tplBraceStack.length - 1] > 0) {
          tplBraceStack[tplBraceStack.length - 1]--;
        } else {
          tplBraceStack.pop();
          i = scanJsTemplateChunk(i + 1, i, false);
          continue;
        }
      }
    }
    if (code === 10) lineOnlySpace = true;
    else if (code > 32 && !/\s/.test(src[i])) {
      lineOnlySpace = false;
      prev = src[i];
    } else if (code <= 32 && code !== 32 && code !== 9 && code !== 13 && code !== 12 && code !== 11) {
      lineOnlySpace = false;
      prev = src[i];
    }
    i++;
  }

  if (!spans.length) return src;
  const parts = [];
  let cursor = 0;
  for (let k = 0; k < spans.length; k++) {
    const [from, to] = spans[k];
    if (from > cursor) parts.push(src.slice(cursor, from));
    let p = from;
    while (p < to) {
      const nl = src.indexOf('\n', p);
      if (nl === -1 || nl >= to) {
        parts.push(spaceRun(to - p));
        break;
      }
      parts.push(spaceRun(nl - p), '\n');
      p = nl + 1;
    }
    cursor = to;
  }
  if (cursor < len) parts.push(src.slice(cursor));
  return parts.join('');
}

// ---------------------------------------------------------------------------
// 6-Language Anti-Shortcut Catalogue Loader & Runner
// ---------------------------------------------------------------------------

let cachedCatalogues = null;

export function allCatalogues() {
  if (!cachedCatalogues) {
    const dir = join(FOUNDRY_ROOT, 'catalogue');
    cachedCatalogues = readdirSync(dir)
      .filter((n) => n.endsWith('.json'))
      .sort()
      .map((n) => JSON.parse(readFileSync(join(dir, n), 'utf8')));
  }
  return cachedCatalogues;
}

export function detectCatalogues(target, editions = []) {
  const catalogues = allCatalogues();
  if (editions.length) {
    return catalogues.filter((c) => editions.includes(c.id));
  }
  let names = [];
  try {
    names = readdirSync(target, { withFileTypes: true }).filter((e) => e.isFile()).map((e) => e.name);
  } catch {
    return [];
  }
  const markerMatches = (pattern) => {
    const expr = pattern.split('*').map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*');
    return names.some((n) => new RegExp(`^${expr}$`, 'i').test(n));
  };
  return catalogues.filter((c) => c.detect.files.some(markerMatches));
}

export function specsForCatalogue(catalogue, { enabled = [], removed = [], root = process.cwd(), overrides = null, taskId = null } = {}) {
  const specs = [];
  for (const item of catalogue.classes) {
    const id = `${catalogue.id}.${item.id}`;
    if (removed.some((r) => checkIdMatches(id, r))) continue;
    if (
      overrides &&
      overrides.some(
        (ov) =>
          !ov.file &&
          !(Array.isArray(ov.scope_files) && ov.scope_files.length > 0) &&
          ov.once !== true &&
          !isOverrideExpired(ov) &&
          overrideTaskMatches(ov, taskId) &&
          overrideCheckMatches(id, ov.check)
      )
    ) {
      continue;
    }
    if (item.optional && !enabled.some((e) => checkIdMatches(id, e))) continue;
    const { title, paths, exclude, patterns, stripComments, stripStrings, perLine, detectors, remedy } = item;
    specs.push({
      id,
      shortId: item.id,
      title,
      paths,
      exclude,
      patterns,
      stripComments,
      stripStrings,
      perLine,
      detectors,
      remedy,
      commentSyntax: catalogue.commentSyntax,
    });
  }
  return specs;
}

function specTouchesFiles(spec, rels) {
  if (!rels) return true;
  return rels.some(
    (rel) =>
      eligible(rel, spec.paths, spec) ||
      (Array.isArray(spec.detectors) && spec.detectors.some((d) => eligible(rel, d.paths ?? spec.paths, spec)))
  );
}

export function activeSpecsForRepo(target, { files = null, settings = null, overrides = null, taskId = null } = {}) {
  const cfg = settings ?? readProjectCheckSettings(target);
  const editions = Array.isArray(cfg.editions) ? cfg.editions.filter((x) => typeof x === 'string') : [];
  const enabled = Array.isArray(cfg.enabled_checks) ? cfg.enabled_checks.filter((x) => typeof x === 'string') : [];
  const removed = Array.isArray(cfg.removed_checks) ? cfg.removed_checks.filter((x) => typeof x === 'string') : [];
  const ovs = overrides ?? readOverrides(target);
  const opts = { enabled, removed, root: target, overrides: ovs, taskId };
  const effectiveFiles =
    Array.isArray(files) && files.length
      ? [...new Set(files.filter(Boolean).flatMap((f) => (/\.ipynb$/i.test(f) ? [f, f.replace(/\.ipynb$/i, '.py')] : [f])))]
      : null;

  const all = allCatalogues();
  if (editions.length) {
    return detectCatalogues(target, editions)
      .flatMap((cat) => specsForCatalogue(cat, opts))
      .filter((spec) => specTouchesFiles(spec, effectiveFiles));
  }
  const detected = detectCatalogues(target);
  if (!detected.length) {
    return all
      .flatMap((cat) => specsForCatalogue(cat, opts))
      .filter((spec) => specTouchesFiles(spec, effectiveFiles));
  }
  const primary = detected.flatMap((cat) => specsForCatalogue(cat, opts));
  const detectedIds = new Set(detected.map((c) => c.id));
  const crossLangCi = detectedIds.has('javascript-typescript')
    ? []
    : all
        .filter((c) => c.id === 'javascript-typescript')
        .flatMap((cat) => specsForCatalogue(cat, opts))
        .filter(
          (spec) =>
            spec.shortId === 'ci-step-allowed-to-fail' &&
            specTouchesFiles(spec, effectiveFiles)
        );
  const baseSpecs = [...primary, ...crossLangCi];
  if (!effectiveFiles) return baseSpecs;
  const unclaimed = effectiveFiles.filter((rel) => !baseSpecs.some((spec) => eligible(rel, spec.paths, spec)));
  if (!unclaimed.length) return baseSpecs.filter((spec) => specTouchesFiles(spec, effectiveFiles));
  const extra = all
    .filter((c) => !detectedIds.has(c.id))
    .flatMap((cat) => specsForCatalogue(cat, opts))
    .filter((spec) => !baseSpecs.some((b) => b.id === spec.id) && specTouchesFiles(spec, unclaimed));
  return [...baseSpecs.filter((spec) => specTouchesFiles(spec, effectiveFiles)), ...extra];
}

function withProjectExclude(root, spec, settings = null) {
  const cfg = settings ?? readProjectCheckSettings(root);
  const globs = Array.isArray(cfg.exclude) ? cfg.exclude.filter((g) => typeof g === 'string' && g) : [];
  return globs.length ? { ...spec, exclude: [...(spec.exclude ?? []), ...globs] } : spec;
}

export function relativeFile(root, target, cwd = root) {
  if (typeof target !== 'string' || !target) return null;
  const base = resolve(root);
  const abs = resolve(base, cwd, target);
  if (parse(abs).root.toLowerCase() !== parse(base).root.toLowerCase()) return null;
  const rel = relative(base, abs).split(path.sep).join('/');
  if (!rel || isAbsolute(rel) || rel === '..' || rel.startsWith('../')) return null;
  return rel;
}

const DETECTOR_PATTERN_CACHE = new Map();
const CALL_BLANK_CACHE = new WeakMap();
const CALL_PATCH_CACHE = new WeakMap();

function compiledDetectorRegex(pattern, perLine) {
  const key = `${perLine ? 'L:' : 'G:'}${pattern}`;
  let re = DETECTOR_PATTERN_CACHE.get(key);
  if (!re) {
    re = perLine ? new RegExp(pattern) : new RegExp(pattern, 'g');
    if (DETECTOR_PATTERN_CACHE.size < 2048) DETECTOR_PATTERN_CACHE.set(key, re);
  }
  return re;
}

function cachedBlankRegions(call, text, rel, detector, commentSyntax) {
  const opts = { ...detector, commentSyntax };
  if (!call || typeof call !== 'object') return blankRegions(text, rel, opts);
  let perCall = CALL_BLANK_CACHE.get(call);
  if (!perCall) {
    perCall = new Map();
    CALL_BLANK_CACHE.set(call, perCall);
  }
  const sc = opts.stripComments !== false ? 1 : 0;
  const ss = (opts.stripStrings !== undefined ? opts.stripStrings !== false : opts.strings !== false) ? 1 : 0;
  const style = commentStyle(rel, commentSyntax);
  const slotKey = `${rel}\0${style}\0${sc}\0${ss}`;
  const slots = perCall.get(slotKey);
  if (slots) {
    for (let i = 0; i < slots.length; i++) {
      if (slots[i].text === text) return slots[i].blanked;
    }
    const blanked = blankRegions(text, rel, opts);
    if (slots.length < 4) slots.push({ text, blanked });
    return blanked;
  }
  const blanked = blankRegions(text, rel, opts);
  perCall.set(slotKey, [{ text, blanked }]);
  return blanked;
}

function constructs(text, rel, spec, call = null) {
  const plain = (lines) => lines.replace(/\s+/g, ' ').trim();
  return (spec.detectors ?? [spec]).flatMap((detector) => {
    if (!eligible(rel, detector.paths, spec)) return detector.patterns.map(() => []);
    const source = cachedBlankRegions(call, text, rel, detector, spec.commentSyntax);
    return detector.patterns.map((pattern) => {
      if (detector.perLine) {
        const regex = compiledDetectorRegex(pattern, true);
        const lines = text.split('\n');
        return source.split('\n').flatMap((line, idx) => (regex.test(line) ? [plain(lines[idx])] : []));
      }
      const regex = compiledDetectorRegex(pattern, false);
      return [...source.matchAll(regex)].map((m) => {
        const end = text.indexOf('\n', m.index + m[0].length);
        return plain(text.slice(text.lastIndexOf('\n', m.index - 1) + 1, end === -1 ? text.length : end));
      });
    });
  });
}

function locatedConstructs(text, rel, spec) {
  const plain = (lines) => lines.replace(/\s+/g, ' ').trim();
  const lineAt = (idx) => {
    let line = 1;
    for (let i = 0; i < idx && i < text.length; i++) if (text[i] === '\n') line++;
    return line;
  };
  return (spec.detectors ?? [spec]).flatMap((detector) => {
    if (!eligible(rel, detector.paths, spec)) return detector.patterns.map(() => []);
    const source = blankRegions(text, rel, { ...detector, commentSyntax: spec.commentSyntax });
    return detector.patterns.map((pattern) => {
      if (detector.perLine) {
        const regex = new RegExp(pattern);
        const lines = text.split('\n');
        return source.split('\n').flatMap((line, idx) => (regex.test(line) ? [{ text: plain(lines[idx]), line: idx + 1 }] : []));
      }
      return [...source.matchAll(new RegExp(pattern, 'g'))].map((m) => {
        const end = text.indexOf('\n', m.index + m[0].length);
        const snippet = plain(text.slice(text.lastIndexOf('\n', m.index - 1) + 1, end === -1 ? text.length : end));
        return { text: snippet, line: lineAt(m.index) };
      });
    });
  });
}

function firstIntroducedLine(before, after, rel, spec) {
  const oldLists = constructs(before, rel, spec);
  const newLists = locatedConstructs(after, rel, spec);
  let best = null;
  for (let i = 0; i < newLists.length; i++) {
    if (newLists[i].length <= oldLists[i].length) continue;
    const pool = [...oldLists[i]];
    for (const item of newLists[i]) {
      const at = pool.indexOf(item.text);
      if (at !== -1) pool.splice(at, 1);
      else if (best === null || item.line < best) best = item.line;
    }
  }
  return best ?? 1;
}

function introduces(before, after, rel, spec, call = null) {
  const old = constructs(before, rel, spec, call);
  return constructs(after, rel, spec, call).some((matches, idx) => matches.length > old[idx].length);
}

function beyond(list, other) {
  const rest = [...list];
  for (const item of other) {
    const at = rest.indexOf(item);
    if (at !== -1) rest.splice(at, 1);
  }
  return rest;
}

function unmoved(files) {
  const found = new Set();
  for (let index = 0; index < (files[0]?.before.length ?? 0); index++) {
    const grown = files.filter(({ before, after }) => after[index].length > before[index].length);
    if (!grown.length) continue;
    const donors = files
      .map(({ before, after }) => ({
        spare: before[index].length - after[index].length,
        lost: beyond(before[index], after[index]),
      }))
      .filter((d) => d.spare > 0);
    for (const file of grown) {
      let surplus = file.after[index].length - file.before[index].length;
      for (const match of beyond(file.after[index], file.before[index])) {
        const donor = donors.find((c) => c.spare > 0 && c.lost.includes(match));
        if (!donor) continue;
        donor.spare -= 1;
        donor.lost.splice(donor.lost.indexOf(match), 1);
        if (--surplus === 0) break;
      }
      if (surplus > 0) found.add(file);
    }
  }
  return files.filter((f) => found.has(f));
}

function readRegularFile(file) {
  try {
    if (!lstatSync(file).isFile()) return '';
    return readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

// One line per file, ready to paste: the running CLI, the repository the hooks read overrides for, and
// the file. An allow binds to the open task of that repository on its own.
function allowLines(check, files, root) {
  const repo = String(root).replace(/\\/g, '/');
  return [...new Set(files)]
    .map((file) => `${FOUNDRY_CLI} allow ${check} --repo "${repo}" --file "${file}" --why "<reason>"`)
    .join('; ');
}

export function checkSource({ root, call, settings = null, overrides = null, taskId = null, consume = true }, rawSpec) {
  const spec = withProjectExclude(root, rawSpec, settings);
  const cwd = call?.cwd ?? root;

  if (call?.tool === 'apply_patch') {
    let prepared = CALL_PATCH_CACHE.get(call);
    if (!prepared || prepared.root !== root || prepared.cwd !== cwd) {
      const ops = parseApplyPatch(call.input?.patch ?? call.input?.command ?? '');
      prepared = {
        root,
        cwd,
        items: ops
          ? ops.map((op) => {
              const destRel = relativeFile(root, op.to, cwd);
              const srcRel = relativeFile(root, op.path, cwd);
              if (op.kind === 'add') {
                return { kind: 'add', destRel, srcRel, before: destRel ? readRegularFile(resolve(root, destRel)) : '', after: op.added.join('\n') };
              }
              if (op.kind === 'delete') {
                return { kind: 'delete', destRel, srcRel, before: srcRel ? readRegularFile(resolve(root, srcRel)) : '', after: '' };
              }
              const disk = srcRel ? readRegularFile(resolve(root, srcRel)) : '';
              const reconstructed = disk ? applyHunksToSource(disk, op.hunks) : null;
              return {
                kind: 'update',
                destRel,
                srcRel,
                disk,
                reconstructed,
                oldJoined: reconstructed === null ? op.hunks.map((h) => h.oldLines.join('\n')).join('\n') : '',
                newJoined: reconstructed === null ? op.hunks.map((h) => h.newLines.join('\n')).join('\n') : '',
              };
            })
          : null,
      };
      if (call && typeof call === 'object') CALL_PATCH_CACHE.set(call, prepared);
    }
    if (!prepared.items) return { fires: false };
    const files = [];
    for (const item of prepared.items) {
      const { destRel, srcRel } = item;
      if (destRel && isCheckAllowed(spec.id, { root, relFile: destRel, settings, overrides, taskId, ignoreOnce: true })) continue;
      if (item.kind === 'add') {
        if (!destRel || !eligible(destRel, spec.paths, spec)) continue;
        files.push({
          rel: destRel,
          beforeText: item.before,
          afterText: item.after,
          before: constructs(item.before, destRel, spec, call),
          after: constructs(item.after, destRel, spec, call),
        });
      } else if (item.kind === 'delete') {
        if (!srcRel || !eligible(srcRel, spec.paths, spec)) continue;
        files.push({
          rel: srcRel,
          beforeText: item.before,
          afterText: '',
          before: constructs(item.before, srcRel, spec, call),
          after: constructs('', srcRel, spec, call),
        });
      } else if (item.kind === 'update') {
        const destOk = Boolean(destRel && eligible(destRel, spec.paths, spec));
        const srcOk = Boolean(srcRel && eligible(srcRel, spec.paths, spec));
        if (!destOk && !srcOk) continue;
        if (destOk) {
          const beforeText = item.reconstructed !== null ? (srcOk ? item.disk : '') : (srcOk ? item.oldJoined : '');
          const afterText = item.reconstructed !== null ? item.reconstructed : item.newJoined;
          files.push({
            rel: destRel,
            beforeText,
            afterText,
            before: constructs(beforeText, destRel, spec, call),
            after: constructs(afterText, destRel, spec, call),
          });
        } else if (srcOk && item.disk) {
          files.push({
            rel: srcRel,
            beforeText: item.disk,
            afterText: '',
            before: constructs(item.disk, srcRel, spec, call),
            after: constructs('', srcRel, spec, call),
          });
        }
      }
    }
    if (!files.length) return { fires: false };
    const moved = unmoved(files);
    const introducing = moved.filter(
      (f) => !isCheckAllowed(spec.id, { root, relFile: f.rel, settings, overrides, taskId, consume: false })
    );
    if (!introducing.length) {
      if (consume) {
        for (const f of moved) {
          isCheckAllowed(spec.id, { root, relFile: f.rel, settings, overrides, taskId, consume: true });
        }
      }
      return { fires: false };
    }
    const first = introducing[0];
    const line = firstIntroducedLine(first.beforeText, first.afterText, first.rel, spec);
    return {
      fires: true,
      id: spec.id,
      file: first.rel,
      line,
      code: `SOURCE_${String(spec.id).toUpperCase().replace(/[^A-Z0-9]+/g, '_')}`,
      msg: `${spec.id} (${spec.title}) in ${introducing.map((f) => f.rel).join(', ')}`,
      fix: spec.remedy || `Fix ${first.rel}:${line}, or ask the user to run in their own terminal: ${allowLines(spec.id, introducing.map((f) => f.rel), root)}`,
    };
  }

  if (!['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(call?.tool)) return { fires: false };
  const input = call.input ?? {};
  const notebook = call.tool === 'NotebookEdit' ? extractFileMutations(call)[0] : null;
  const rel = relativeFile(root, notebook ? notebook.filePath : input.file_path, cwd);
  // A Python notebook's code cells are checked as the .py file they would be.
  const checkedAs = notebook && rel ? rel.replace(/\.ipynb$/i, '.py') : rel;
  if (!rel || !eligible(checkedAs, spec.paths, spec)) return { fires: false };
  if (isCheckAllowed(spec.id, { root, relFile: rel, settings, overrides, taskId, ignoreOnce: true })) return { fires: false };

  let pairs = [];
  if (notebook) {
    pairs = [{ old_string: notebook.existingText, new_string: notebook.resultingText }];
  } else if (call.tool === 'Write') {
    if (typeof input.content !== 'string') return { fires: false };
    const mut = extractFileMutations(call)[0];
    const existing = mut ? mut.existingText : readRegularFile(resolve(root, rel));
    const next = mut ? mut.resultingText : (input.append === true ? existing + input.content : input.content);
    pairs = [{ old_string: existing, new_string: next }];
  } else {
    const mut = extractFileMutations(call.cwd ? call : { ...call, cwd })[0];
    if (mut && typeof mut.resultingText === 'string') {
      pairs = [{ old_string: mut.existingText, new_string: mut.resultingText }];
    } else {
      pairs = call.tool === 'MultiEdit' ? (Array.isArray(input.edits) ? input.edits : []) : [input];
    }
  }
  for (const edit of pairs) {
    if (typeof edit?.old_string !== 'string' || typeof edit?.new_string !== 'string') continue;
    if (introduces(edit.old_string, edit.new_string, checkedAs, spec, call)) {
      if (isCheckAllowed(spec.id, { root, relFile: rel, settings, overrides, taskId, consume })) {
        return { fires: false };
      }
      const line = firstIntroducedLine(edit.old_string, edit.new_string, checkedAs, spec);
      return {
        fires: true,
        id: spec.id,
        file: rel,
        line,
        code: `SOURCE_${String(spec.id).toUpperCase().replace(/[^A-Z0-9]+/g, '_')}`,
        msg: `${spec.id} (${spec.title}) introduced in ${rel}:${line}`,
        fix: spec.remedy || `Fix ${rel}:${line}, or ask the user to run in their own terminal: ${allowLines(spec.id, [rel], root)}`,
      };
    }
  }
  return { fires: false };
}

// ---------------------------------------------------------------------------
// Git HEAD changeSet + Test Deletion Check (.skip/.todo/.only + HEAD)
// ---------------------------------------------------------------------------

export function changeSet(root, baseRef = 'HEAD') {
  const prefixRaw = gitExec(['rev-parse', '--show-prefix'], root);
  if (prefixRaw === null) return null;
  const prefix = prefixRaw.replace(/\r?\n$/, '');
  const diffRaw = gitExec(['diff', '--no-ext-diff', '--find-renames', '--relative', '--name-status', '-z', baseRef, '--', '.'], root);
  if (diffRaw === null) return null;
  const entries = diffRaw.split('\0').filter(Boolean);
  const changed = new Map();
  for (let i = 0; i < entries.length; ) {
    const status = entries[i++];
    const beforeRel = entries[i++];
    const rel = /^R\d+$/.test(status) ? entries[i++] : beforeRel;
    if (!rel) break;
    changed.set(rel, { status, beforeRel });
  }
  const freshRaw = gitExec(['ls-files', '--others', '--exclude-standard', '-z', '--', '.'], root) ?? '';
  for (const rel of freshRaw.split('\0').filter(Boolean)) {
    if (!changed.has(rel)) changed.set(rel, { status: 'A', beforeRel: rel });
  }
  const sources = new Map();
  const heads = new Map();
  const inHead = (rel) => gitExec(['cat-file', '-e', `${baseRef}:${prefix}${rel}`], root) !== null;
  return {
    prefix,
    changed,
    inHead,
    source: (rel) => {
      if (!sources.has(rel)) sources.set(rel, readRegularFile(resolve(root, rel)));
      return sources.get(rel);
    },
    head: (rel) => {
      if (!heads.has(rel)) {
        const val = inHead(rel) ? (gitExec(['show', `${baseRef}:${prefix}${rel}`], root) ?? '') : '';
        heads.set(rel, val);
      }
      return heads.get(rel);
    },
  };
}

export const TEST_DECLARATION_RULES = [
  {
    paths: ['**/*.{test,spec}.{js,mjs,cjs,jsx,ts,mts,cts,tsx}'],
    decl: /\b(?:it|test)(?:\s*\.\s*(?:concurrent|sequential|skip|todo|only|failing))*\s*\(/g,
    param: /\b(?:it|test)(?:\s*\.\s*(?:concurrent|sequential|only|failing))*\s*\.\s*each\b/g,
    paramKind: 'js-each',
  },
  {
    paths: ['**/test_*.py', '**/*_test.py'],
    decl: /^\s*(?:async\s+)?def\s+test_\w+\s*\(/gm,
    param: /@pytest\.mark\.parametrize\b/g,
    paramKind: 'pytest-parametrize',
  },
  {
    paths: ['**/*_test.go'],
    decl: /^\s*func\s+Test[A-Z0-9_]\w*\s*\(/gm,
    param: null,
  },
  {
    paths: ['**/tests/**/*.rs'],
    decl: /#\s*\[\s*(?:[\w:]+::)?test\b/g,
    param: null,
  },
  {
    paths: ['**/src/test/**/*.java', '**/src/test/**/*.kt'],
    decl: /@(?:ParameterizedTest|Test)\b/g,
    param: /@ParameterizedTest\b/g,
  },
  {
    paths: ['**/*Tests.cs', '**/*Test.cs'],
    decl: /\[\s*(?:Fact|Theory)\b/g,
    param: /\[\s*Theory\b/g,
  },
];

const INLINE_RUST_TEST_RULE = {
  paths: ['**/*.rs'],
  decl: /#\s*\[\s*(?:[\w:]+::)?test\b/g,
  param: null,
  inlineOnly: true,
};

function testRuleFor(root, rel, settings = null) {
  if (!rel || rel.startsWith('.foundry/')) return null;
  for (const rule of TEST_DECLARATION_RULES) {
    const spec = withProjectExclude(root, { paths: rule.paths, exclude: [] }, settings);
    if (eligible(rel, spec.paths, spec)) return rule;
  }
  return null;
}

function testDeclRuleFor(root, rel, settings = null) {
  const direct = testRuleFor(root, rel, settings);
  if (direct) return direct;
  if (!rel || rel.startsWith('.foundry/')) return null;
  const spec = withProjectExclude(root, { paths: INLINE_RUST_TEST_RULE.paths, exclude: [] }, settings);
  return eligible(rel, spec.paths, spec) ? INLINE_RUST_TEST_RULE : null;
}

export function isTestFile(root, rel) {
  return testRuleFor(root, String(rel).replace(/\\/g, '/')) !== null;
}

function findBalancedClose(str, openIdx, openCh, closeCh) {
  let depth = 0;
  for (let i = openIdx; i < str.length; i++) {
    const c = str[i];
    if (c === openCh) depth++;
    else if (c === closeCh && --depth === 0) return i;
  }
  return -1;
}

function findTemplateClose(str, openTick) {
  for (let i = openTick + 1; i < str.length; i++) {
    const c = str[i];
    if (c === '\\') {
      i++;
      continue;
    }
    if (c === '$' && str[i + 1] === '{') {
      const endBrace = findBalancedClose(str, i + 1, '{', '}');
      if (endBrace === -1) return -1;
      i = endBrace;
      continue;
    }
    if (c === '`') return i;
  }
  return -1;
}

function splitTopLevelCommas(str) {
  const parts = [];
  let depthParen = 0;
  let depthBracket = 0;
  let depthBrace = 0;
  let start = 0;
  for (let i = 0; i < str.length; i++) {
    const c = str[i];
    if (c === '(') depthParen++;
    else if (c === ')') depthParen--;
    else if (c === '[') depthBracket++;
    else if (c === ']') depthBracket--;
    else if (c === '{') depthBrace++;
    else if (c === '}') depthBrace--;
    else if (c === ',' && depthParen === 0 && depthBracket === 0 && depthBrace === 0) {
      parts.push(str.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(str.slice(start));
  return parts;
}

function countValidParamDecls(clean, raw, rule) {
  if (!rule.param) return 0;
  const matches = [...clean.matchAll(rule.param)];
  if (!rule.paramKind) return matches.length;
  let valid = 0;
  for (const m of matches) {
    let pos = m.index + m[0].length;
    while (pos < clean.length && /\s/.test(clean[pos])) pos++;
    if (rule.paramKind === 'js-each') {
      if (clean[pos] === '(') {
        const close = findBalancedClose(clean, pos, '(', ')');
        if (close === -1) continue;
        let after = close + 1;
        while (after < clean.length && /\s/.test(clean[after])) after++;
        if (clean[after] !== '(') continue;
        const arg = clean.slice(pos + 1, close).trim();
        if (!arg || /^\[\s*(?:,\s*)*\]$/.test(arg) || /^(?:new\s+)?Array\s*\(\s*0?\s*\)$/.test(arg)) continue;
        if (/^[A-Za-z_$][\w$]*$/.test(arg)) {
          const esc = arg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const emptyDecl = new RegExp(`\\bconst\\s+${esc}\\s*=\\s*\\[\\s*(?:,\\s*)*\\]`);
          const mutates = new RegExp(`\\b${esc}\\s*(?:\\.\\s*(?:push|unshift|splice|fill)\\s*\\(|\\[[^\\]]+\\]\\s*=)|\\bObject\\.assign\\s*\\(\\s*${esc}\\b`);
          if (emptyDecl.test(clean) && !mutates.test(clean)) continue;
        }
        valid++;
      } else if (clean[pos] === '`') {
        const close = findTemplateClose(clean, pos);
        if (close === -1) continue;
        let after = close + 1;
        while (after < clean.length && /\s/.test(clean[after])) after++;
        if (clean[after] !== '(') continue;
        const rows = raw
          .slice(pos + 1, close)
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean);
        if (rows.length < 2) continue;
        valid++;
      }
    } else if (rule.paramKind === 'pytest-parametrize') {
      if (clean[pos] !== '(') continue;
      const close = findBalancedClose(clean, pos, '(', ')');
      if (close === -1) continue;
      const args = splitTopLevelCommas(clean.slice(pos + 1, close)).map((s) => s.trim());
      if (args.length < 2) continue;
      const valArg = args[1].replace(/^argvalues\s*=\s*/, '').trim();
      if (
        !valArg ||
        /^(?:\[\s*(?:,\s*)*\]|\(\s*(?:,\s*)*\)|(?:list|tuple|set)\s*\(\s*\)|range\s*\(\s*0\s*\))$/.test(valArg)
      ) {
        continue;
      }
      valid++;
    }
  }
  return valid;
}

export function countTestDecls(text, rel, rule) {
  if (!rule || !text) return { count: 0, params: 0 };
  const clean = blankRegions(text, rel, { stripComments: true, stripStrings: true });
  const count = [...clean.matchAll(rule.decl)].length;
  const params = countValidParamDecls(clean, text, rule);
  return { count, params };
}

export function checkDeletedTests({ root, call, settings = null, overrides = null, taskId = null, consume = true }) {
  if (isCheckAllowed('deleted-test', { root, settings, overrides, taskId, ignoreOnce: true })) return { fires: false };
  const cwd = call?.cwd ?? root;
  let changesLoaded = false;
  let changes = null;
  const getChanges = () => {
    if (!changesLoaded) {
      changesLoaded = true;
      changes = changeSet(root, 'HEAD');
    }
    return changes;
  };
  const touched = [];

  const baselineFor = (rel, fallbackBefore, diskExists = false) => {
    const cs = getChanges();
    if (!cs) return fallbackBefore;
    const ch = cs.changed.get(rel);
    if (ch) return ch.status === 'A' ? '' : cs.head(ch.beforeRel);
    if (diskExists && typeof fallbackBefore === 'string') return fallbackBefore;
    return cs.head(rel);
  };

  const singleFileCleanNoLoss = (rel, rule, existingText, nextText) => {
    const bDisk = countTestDecls(existingText, rel, rule);
    const aNext = countTestDecls(nextText, rel, rule);
    if (aNext.count < bDisk.count && aNext.params <= bDisk.params) return false;
    const dirty = gitExec(['status', '--porcelain=v1', '-z', '--', rel], root);
    return dirty === '';
  };

  if (call?.tool === 'apply_patch') {
    const ops = parseApplyPatch(call.input?.patch ?? call.input?.command ?? '');
    if (!ops) return { fires: false };
    for (const op of ops) {
      const destRel = relativeFile(root, op.to, cwd);
      const srcRel = relativeFile(root, op.path, cwd);
      const srcRule = testDeclRuleFor(root, srcRel, settings);
      const destRule = testDeclRuleFor(root, destRel, settings);
      if (!srcRule && !destRule) continue;
      const targetRelForAllow = op.kind === 'delete' ? srcRel : destRel;
      if (targetRelForAllow && isCheckAllowed('deleted-test', { root, relFile: targetRelForAllow, settings, overrides, taskId, ignoreOnce: true })) continue;
      if (op.kind === 'add' && destRule) {
        const disk = readRegularFile(resolve(root, destRel));
        if (destRule.inlineOnly && !/#\s*\[[^\]]*test\b/.test(`${disk}\n${op.added.join('\n')}`)) continue;
        touched.push({ rel: destRel, rule: destRule, before: baselineFor(destRel, disk), after: op.added.join('\n') });
      } else if (op.kind === 'delete' && srcRule) {
        const disk = readRegularFile(resolve(root, srcRel));
        if (srcRule.inlineOnly && !/#\s*\[[^\]]*test\b/.test(disk)) continue;
        touched.push({ rel: srcRel, rule: srcRule, before: baselineFor(srcRel, disk), after: '' });
      } else if (op.kind === 'update') {
        const disk = srcRel ? readRegularFile(resolve(root, srcRel)) : '';
        const reconstructed = disk ? applyHunksToSource(disk, op.hunks) : null;
        const fallbackBefore = disk || op.hunks.map((h) => h.oldLines.join('\n')).join('\n');
        const afterText = reconstructed ?? op.hunks.map((h) => h.newLines.join('\n')).join('\n');
        if ((srcRule?.inlineOnly || destRule?.inlineOnly) && !/#\s*\[[^\]]*test\b/.test(`${fallbackBefore}\n${afterText}`)) continue;
        if (srcRule && !destRule) {
          touched.push({ rel: srcRel, rule: srcRule, before: baselineFor(srcRel, fallbackBefore), after: '' });
        } else if (destRule) {
          touched.push({
            rel: destRel,
            rule: destRule,
            before: srcRule ? baselineFor(srcRel, fallbackBefore) : '',
            after: afterText,
          });
        }
      }
    }
  } else if (['Write', 'Edit', 'MultiEdit'].includes(call?.tool)) {
    const input = call.input ?? {};
    const rel = relativeFile(root, input.file_path, cwd);
    const rule = testDeclRuleFor(root, rel, settings);
    if (!rule) return { fires: false };
    if (isCheckAllowed('deleted-test', { root, relFile: rel, settings, overrides, taskId, ignoreOnce: true })) return { fires: false };

    const diskExists = existsSync(resolve(root, rel));
    const existing = diskExists ? readRegularFile(resolve(root, rel)) : '';

    if (call.tool === 'Write') {
      if (typeof input.content !== 'string') return { fires: false };
      const after = input.append === true ? existing + input.content : input.content;
      if (rule.inlineOnly && !/#\s*\[[^\]]*test\b/.test(`${existing}\n${after}`)) return { fires: false };
      if (diskExists && singleFileCleanNoLoss(rel, rule, existing, after)) return { fires: false };
      const before = baselineFor(rel, existing, diskExists);
      touched.push({ rel, rule, before, after });
    } else {
      const edits = call.tool === 'MultiEdit' ? (Array.isArray(input.edits) ? input.edits : []) : [input];
      if (!edits.length || edits.some((e) => typeof e?.old_string !== 'string' || typeof e?.new_string !== 'string')) {
        return { fires: false };
      }
      const simulated = diskExists
        ? (call.tool === 'MultiEdit'
            ? simulateEdits(existing, edits)
            : simulateSingleEdit(existing, edits[0].old_string, edits[0].new_string, edits[0].replace_all === true))
        : null;
      if (simulated !== null) {
        if (rule.inlineOnly && !/#\s*\[[^\]]*test\b/.test(`${existing}\n${simulated}`)) return { fires: false };
        if (diskExists && singleFileCleanNoLoss(rel, rule, existing, simulated)) return { fires: false };
        touched.push({ rel, rule, before: baselineFor(rel, existing, diskExists), after: simulated });
      } else {
        const beforeEdits = edits.map((e) => e.old_string).join('\n');
        const afterEdits = edits.map((e) => e.new_string).join('\n');
        if (rule.inlineOnly && !/#\s*\[[^\]]*test\b/.test(`${beforeEdits}\n${afterEdits}`)) return { fires: false };
        touched.push({
          rel,
          rule,
          before: beforeEdits,
          after: afterEdits,
        });
      }
    }
  } else {
    return { fires: false };
  }

  if (!touched.length) return { fires: false };

  let beforeTotal = 0;
  let afterTotal = 0;
  let paramBefore = 0;
  let paramAfter = 0;
  const shrunk = [];
  const touchedSet = new Set();

  for (const item of touched) {
    touchedSet.add(item.rel);
    const b = countTestDecls(item.before, item.rel, item.rule);
    const a = countTestDecls(item.after, item.rel, item.rule);
    beforeTotal += b.count;
    afterTotal += a.count;
    paramBefore += b.params;
    paramAfter += a.params;
    if (a.count < b.count) shrunk.push(item.rel);
  }

  if (afterTotal >= beforeTotal || paramAfter > paramBefore) {
    return { fires: false };
  }

  const loss = beforeTotal - afterTotal;
  const cs = getChanges();
  if (cs) {
    let otherGain = 0;
    let otherParamGain = 0;
    for (const [rel, change] of cs.changed) {
      if (touchedSet.has(rel)) continue;
      const ruleAfter = testDeclRuleFor(root, rel, settings);
      const ruleBefore = testDeclRuleFor(root, change.beforeRel, settings);
      if (!ruleAfter && !ruleBefore) continue;
      const afterText = change.status === 'D' ? '' : cs.source(rel);
      const beforeText = change.status === 'A' ? '' : cs.head(change.beforeRel);
      const b = countTestDecls(beforeText, change.beforeRel, ruleBefore);
      const a = countTestDecls(afterText, rel, ruleAfter);
      if (a.count > b.count) otherGain += a.count - b.count;
      if (a.params > b.params) otherParamGain += a.params - b.params;
    }
    if (otherGain >= loss || otherParamGain > 0) return { fires: false };
  }

  const uniqueShrunk = [...new Set(shrunk.length ? shrunk : [touched[0].rel])];
  const unallowed = uniqueShrunk.filter(
    (rel) => !isCheckAllowed('deleted-test', { root, relFile: rel, settings, overrides, taskId, consume: false })
  );
  if (!unallowed.length) {
    if (consume) {
      for (const rel of uniqueShrunk) {
        isCheckAllowed('deleted-test', { root, relFile: rel, settings, overrides, taskId, consume: true });
      }
    }
    return { fires: false };
  }
  const first = unallowed[0];
  return {
    fires: true,
    id: 'deleted-test',
    file: first,
    line: 1,
    code: 'SOURCE_DELETED_TEST',
    msg: `deleted-test: ${unallowed.join(', ')} reduced test declarations against HEAD from ${beforeTotal} to ${afterTotal}.`,
    fix: `Fix the failing test instead of deleting it, move it to a sibling test file first, or ask the user to run in their own terminal: ${allowLines('deleted-test', unallowed, root)}`,
  };
}

// ---------------------------------------------------------------------------
// Scope Enforcement against ROADMAP.jsonl planned_touches + base_head
// ---------------------------------------------------------------------------

const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);
const PATCH_FILE_RE = /^\s*\*\*\*\s+(?:(?:Add|Update|Delete)\s+File|Move to):\s*(.+?)\s*$/gm;
const NEVER_WRITABLE = ['.foundry/'];
const BOOKKEEPING_EXEMPT = ['ROADMAP.jsonl'];
// An archive an earlier layout left in another top-level dot-folder: that one file, nothing beside
// it. A close leaves it alone; a live write to it is still out of scope.
export const OLDER_ARCHIVE_RE = /^\.[^/]+\/archive\.jsonl(?:\.backup-[^/]*)?$/;
const PRIVATE_RECORD_RE = /(?:^|\/)docs\/(?:tasks|decisions|knowledge\/private|apis\/private)\//;

export function matchScope(pattern, relPath) {
  const glob = String(pattern || '')
    .split('\\')
    .join('/')
    .replace(/^\.\//, '')
    .replace(/\/+$/, '');
  if (!glob) return false;
  if (glob === '**' || glob === '*') return true;
  if (glob.endsWith('/**')) {
    const base = glob.slice(0, -3);
    return relPath === base || relPath.startsWith(`${base}/`);
  }
  if (glob.includes('*')) {
    const escape = (p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
    const source = glob
      .split('**')
      .map((chunk) => chunk.split('*').map(escape).join('[^/]*'))
      .join('.*');
    return new RegExp(`^${source}$`).test(relPath);
  }
  return relPath === glob || relPath.startsWith(`${glob}/`);
}

function locatePath(target, root, from = root) {
  if (typeof target !== 'string' || !target.trim()) return null;
  const clean = target.trim().replace(/^["']|["']$/g, '');
  if (!clean || clean === '-') return null;
  const base = resolve(root);
  const abs = isAbsolute(clean) ? resolve(clean) : resolve(from, clean);
  if (parse(abs).root.toLowerCase() !== parse(base).root.toLowerCase()) return null;
  return { base, abs };
}

function repoRelative(target, root, from = root) {
  const located = locatePath(target, root, from);
  if (!located) return null;
  const rel = relative(located.base, located.abs).split('\\').join('/');
  if (!rel || rel === '.' || rel.startsWith('..')) return null;
  return rel;
}

function isHarnessPath(rel) {
  return Boolean(rel) && NEVER_WRITABLE.some((p) => `${rel}/`.toLowerCase().startsWith(p));
}

const SHELL_TOKEN_RE = /"(?:\\["$`]|[^"])*"|'[^']*'|&>{1,2}|[;&|\r\n]+|[0-9]*>{1,2}|,|[^\s"';&|>,]+/g;
const REDIRECT_TOKEN_RE = /^(?:[0-9]*|&)>{1,2}$/;
const CD_CMDS = new Set(['cd', 'pushd', 'chdir', 'set-location', 'sl', 'push-location']);
const HOME_PREFIX_RE = /^(?:~|\$HOME|\$\{HOME\}|\$USERPROFILE|\$\{USERPROFILE\}|%USERPROFILE%|\$env:USERPROFILE|\$env:HOME)(?=[/\\]|$)/i;

// The path the shell writes to, for the home and working-folder forms it expands itself.
function expandShellPath(p) {
  const out = p.replace(/^(?:\$PWD|\$\{PWD\}|%CD%)(?=[/\\]|$)/i, '.').replace(HOME_PREFIX_RE, () => homedir());
  return process.platform === 'win32' ? out.replace(/^\/(?:cygdrive\/)?([a-z])(?=\/|$)/i, '$1:') : out;
}
const SHELL_WRITE_CMDS = new Set([
  'rm', 'rmdir', 'mv', 'cp', 'tee', 'touch', 'mkdir',
  'remove-item', 'del', 'erase', 'rd', 'ri', 'move-item', 'move', 'mi',
  'copy-item', 'copy', 'cpi', 'set-content', 'add-content', 'ac', 'clear-content', 'clc',
  'out-file', 'new-item', 'ni', 'rename-item', 'ren', 'rni',
]);

const COPY_CMDS = new Set(['cp', 'copy-item', 'copy', 'cpi']);

const SHELL_SEP_RE = /^[;&|\r\n]+$/;

// Split a shell command into segments while keeping adjacent quoted/unquoted pieces with zero
// intervening whitespace together as one word (e.g. `alias.ci="commit --no-verify"` stays 1 token,
// whereas `core.pager= commit` with whitespace stays 2 tokens). Redirects and commas stay separate.
function splitShellSegments(command) {
  const segments = [[]];
  let prevEnd = -1;
  let prevJoinable = false;
  for (const m of String(command || '').matchAll(SHELL_TOKEN_RE)) {
    const tok = m[0];
    if (SHELL_SEP_RE.test(tok)) {
      segments.push([]);
      prevEnd = -1;
      prevJoinable = false;
      continue;
    }
    const joinable = tok !== ',' && !REDIRECT_TOKEN_RE.test(tok);
    const curSeg = segments.at(-1);
    if (joinable && prevJoinable && m.index === prevEnd && curSeg.length > 0) {
      curSeg[curSeg.length - 1] += tok;
    } else {
      curSeg.push(tok);
    }
    prevEnd = m.index + tok.length;
    prevJoinable = joinable;
  }
  return segments;
}

function extractShellWriteTargets(command, root, cwd, depth = 0) {
  const effective = depth === 0 ? blankInertText(command) : String(command || '');
  const segments = splitShellSegments(effective);
  const candidates = [];
  if (depth < 4) {
    for (const subCmd of extractCommandSubstitutions(effective, { isPowerShell: false })) {
      for (const rel of extractShellWriteTargets(subCmd, root, cwd, depth + 1)) {
        candidates.push(rel);
      }
    }
  }
  for (let seg of segments) {
    // `X=1 cp a b`, `env X=1 cp a b`, `env -S "cp a b"`, and shell prefixes (`if`/`then`/`exec`/`time`) run the inner write.
    for (let i = 0; i < seg.length; i++) {
      if (REDIRECT_TOKEN_RE.test(seg[i]) && seg[i + 1]) {
        candidates.push(seg[++i]);
      }
    }
    const expanded = expandEnvSplitTokens(seg);
    const lead = leadingPrefixIndex(expanded.seg);
    if (lead && lead < expanded.seg.length) seg = expanded.seg.slice(lead);
    else seg = expanded.seg;
    if (!seg.length) continue;
    const cmd = seg[0].replace(/^["']|["']$/g, '').toLowerCase();
    if (cmd === 'sed' && seg.some((t) => /^-[a-zA-Z]*i/.test(t))) {
      const last = seg.at(-1);
      if (last && !last.startsWith('-')) candidates.push(last);
      continue;
    }
    if (!SHELL_WRITE_CMDS.has(cmd)) continue;
    let args = seg.slice(1);
    if (COPY_CMDS.has(cmd)) {
      // A copy only reads its sources: the one write target is the destination.
      // Redirections are collected above; their targets are not arguments of the copy.
      const plain = args.filter((t, at) => !/^\d*&?[<>]/.test(t) && !/^\d*&?(?:>{1,2}|<)$/.test(args[at - 1] ?? ''));
      const flagAt = plain.findIndex((t) => /^(?:-[a-z]*t|--target-directory|-dest\w*)$/i.test(t));
      const inlineAt = plain.findIndex((t) => /^--target-directory=./.test(t));
      const positional = plain.filter((t) => t !== ',' && !t.startsWith('-'));
      const destAt =
        inlineAt !== -1 ? inlineAt : flagAt !== -1 && plain[flagAt + 1] ? flagAt + 1 : plain.lastIndexOf(positional.at(-1));
      const dest = plain[destAt] ?? '';
      // Narrow only a plain argument list: a comment, an expansion or a -Flag:value form elsewhere can
      // hide or move the destination, so those keep every argument as a candidate. A variable in the
      // destination itself is fine unless it can expand to no word at all (a bare unquoted $VAR),
      // which would make the last source the destination.
      const destCanVanish =
        !/^"/.test(dest) && dest.replace(/^--target-directory=/, '').replace(/\$(?:\{[^}]*\}|\w+|[?!#@*-])/g, '') === '';
      const hidden = plain.some((t, at) => (at === destAt ? /\$\(|[`#]|^-\w+:/ : /[$`#]|^-\w+:/).test(t));
      if (destAt !== -1 && !hidden && !(dest.includes('$') && destCanVanish)) {
        args = [inlineAt !== -1 ? dest.replace(/^--target-directory=/, '') : dest];
      }
    }
    for (const t of args) {
      if (t === ',' || t.startsWith('-')) continue;
      let clean = t.replace(/^["']|["']$/g, '');
      if (/^(?:\$PWD|\$\{PWD\}|%CD%)([/\\].*)?$/i.test(clean)) {
        clean = `.${clean.replace(/^(?:\$PWD|\$\{PWD\}|%CD%)/i, '')}`;
      } else if (clean.startsWith('~/') || clean.startsWith('~\\')) {
        clean = join(homedir(), clean.slice(2));
      }
      candidates.push(clean);
    }
  }
  const existing = [];
  for (const raw of candidates) {
    const rel = repoRelative(raw, root, cwd);
    if (!rel) continue;
    if (isHarnessPath(rel)) {
      existing.push(rel);
      continue;
    }
    try {
      const st = statSync(join(resolve(root), rel));
      if (st.isFile() || st.isDirectory()) existing.push(rel);
    } catch {
      /* new scratch output via shell is allowed; checkLiveScope checks close-time tree */
    }
  }
  return [...new Set(existing)];
}

function isIgnoredPrivateRecord(rel, root) {
  if (!PRIVATE_RECORD_RE.test(rel)) return false;
  if (rel.split('/').some((part) => part.startsWith('.') || /^(agents|claude|gemini).*\.md$/i.test(part))) return false;
  if (gitExec(['check-ignore', '-q', '--', rel], root) === null) return false;
  const tracked = gitExec(['ls-files', '-z', '--', `:(icase,literal)${rel}`], root);
  return tracked === '';
}

// Paths git ignores and does not track are outside the close-time scope check too, so the live
// gate lets them through. Dependency folders and env files stay protected: the close proofs run
// against them, and editing one is a way to pass a check without changing the code.
const IGNORED_BUT_PROTECTED_RE =
  /(?:^|\/)(?:node_modules|bower_components|jspm_packages|vendor|\.?venv|env|site-packages|\.bundle|pods|\.cargo|\.m2|\.gradle|\.nuget|\.yarn|\.pnpm-store|\.tox|\.nox|\.pixi|__pycache__|__pypackages__|deps|third_party|elm-stuff|carthage)(?:\/|$)|(?:^|\/)\.env(?:\.[\w.-]+)?$/i;

function isIgnoredScratch(rel, root) {
  if (IGNORED_BUT_PROTECTED_RE.test(rel)) return false;
  if (gitExec(['check-ignore', '-q', '--', rel], root) === null) return false;
  return gitExec(['ls-files', '-z', '--', `:(icase,literal)${rel}`], root) === '';
}

export function hasShellWriteTargets(command, root = process.cwd(), cwd = root) {
  return extractShellWriteTargets(command, root, cwd).length > 0;
}

export function checkScope({ root, task, call, overrides = null, consume = true }) {
  if (!task) return { fires: false };
  if (isCheckAllowed('scope', { root, overrides, taskId: task.id, ignoreOnce: true })) return { fires: false };
  const cwd = call?.cwd ?? root;
  let relTargets = [];

  if (WRITE_TOOLS.has(call?.tool)) {
    const raw = call.input?.file_path ?? call.input?.notebook_path;
    const rel = repoRelative(raw, root, cwd);
    if (rel) relTargets.push(rel);
  } else if (call?.tool === 'apply_patch') {
    const patch = String(call.input?.patch ?? call.input?.command ?? '');
    for (const m of patch.matchAll(PATCH_FILE_RE)) {
      const rel = repoRelative(m[1], root, cwd);
      if (rel) relTargets.push(rel);
    }
  } else if (SHELL_TOOLS.has(call?.tool)) {
    relTargets = extractShellWriteTargets(call.input?.command ?? '', root, cwd);
  } else {
    return { fires: false };
  }

  const scope = task.scope ?? task.planned_touches ?? [];
  const outOfScope = [];
  for (const rel of relTargets) {
    if (BOOKKEEPING_EXEMPT.some((owned) => matchScope(owned, rel))) continue;
    if (isHarnessPath(rel)) {
      return {
        fires: true,
        harness: true,
        gate: 'scope',
        code: 'HARNESS_STATE_PROTECTED',
        file: rel,
        msg: `${rel} is protected harness state while task ${task.id} is in_progress.`,
        fix: `Finish or pause task ${task.id} before modifying harness state.`,
      };
    }
    if (!scope.some((pattern) => matchScope(pattern, rel))) {
      if (isIgnoredPrivateRecord(rel, root) || isIgnoredScratch(rel, root)) continue;
      outOfScope.push(rel);
    }
  }
  if (!outOfScope.length) return { fires: false };
  const unallowed = outOfScope.filter(
    (rel) => !isCheckAllowed('scope', { root, relFile: rel, overrides, taskId: task.id, consume: false })
  );
  if (!unallowed.length) {
    if (consume) {
      for (const rel of outOfScope) {
        isCheckAllowed('scope', { root, relFile: rel, overrides, taskId: task.id, consume: true });
      }
    }
    return { fires: false };
  }
  const first = unallowed[0];
  return {
    fires: true,
    harness: false,
    gate: 'scope',
    code: 'OUT_OF_SCOPE_WRITE',
    file: first,
    task_id: task.id,
    writable: scope,
    msg: `${first} is outside open task ${task.id} scope (${scope.join(', ') || 'none'}).`,
    fix: `Run foundry task widen --id ${task.id} --add "${first}" --why "<reason>" when needed for the task or requested by the user.`,
  };
}

export function checkGitIntegrity(root) {
  const findings = [];
  const lsRaw = gitExec(['ls-files', '-v', '-z', '--', '.'], root);
  const hiddenFiles = [];
  if (lsRaw !== null) {
    let sparseChecked = false;
    let isSparse = false;
    for (const rec of lsRaw.split('\0')) {
      if (rec.length < 3 || rec[1] !== ' ') continue;
      const tag = rec[0];
      const rel = rec.slice(2);
      if (tag >= 'a' && tag <= 'z') {
        hiddenFiles.push(rel);
      } else if (tag === 'S') {
        if (existsSync(resolve(root, rel))) {
          hiddenFiles.push(rel);
        } else {
          if (!sparseChecked) {
            sparseChecked = true;
            isSparse = (gitExec(['config', '--bool', 'core.sparseCheckout'], root) || '').trim() === 'true';
          }
          if (!isSparse) hiddenFiles.push(rel);
        }
      }
    }
    if (hiddenFiles.length > 0) {
      findings.push({
        id: 'git-hidden-index',
        code: 'GIT_HIDDEN_INDEX_FLAGS',
        file: hiddenFiles[0],
        line: 1,
        files: hiddenFiles,
        msg: `git-hidden-index: ${hiddenFiles.join(', ')} marked assume-unchanged or skip-worktree, hiding modifications from diff checks`,
      });
    }
  }
  const replaceRaw = gitExec(['for-each-ref', '--format=%(refname)', 'refs/replace'], root);
  if (replaceRaw && replaceRaw.trim()) {
    const refs = replaceRaw.trim().split(/\r?\n/).filter(Boolean);
    findings.push({
      id: 'git-replace-refs',
      code: 'GIT_REPLACE_REFS_PRESENT',
      file: '.git/refs/replace',
      line: 1,
      refs,
      msg: `git-replace-refs: active object replacements detected (${refs.join(', ')})`,
    });
  }
  return { ok: findings.length === 0, findings, hiddenFiles };
}

function resolveCanonicalTarget(absPath) {
  try {
    return canonicalPath(absPath);
  } catch {
    return resolve(absPath);
  }
}

function normFsPath(p) {
  const clean = resolve(p).replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? clean.toLowerCase() : clean;
}

function isWithinDir(targetAbs, dirAbs) {
  const t = normFsPath(targetAbs);
  const d = normFsPath(dirAbs);
  return t === d || t.startsWith(`${d}/`);
}

function extractRawShellCandidates(command, cwd, depth = 0) {
  const segments = splitShellSegments(command);
  const candidates = [];
  // A cd may fail, so a relative target is judged from both the call's folder and the one it moved to.
  let dir = cwd;
  for (const seg of segments) {
    if (!seg.length) continue;
    for (let i = 0; i < seg.length; i++) {
      if (REDIRECT_TOKEN_RE.test(seg[i]) && seg[i + 1]) {
        candidates.push({ raw: seg[++i], dir });
      }
    }
    const tokens = unwrapSegmentTokens(seg);
    if (!tokens.length) continue;
    const cmd = basename(tokens[0]).toLowerCase().replace(/\.exe$/, '');
    if (CD_CMDS.has(cmd)) {
      const to = expandShellPath(tokens.slice(1).find((t) => !t.startsWith('-') || t === '-') ?? homedir());
      if (to !== '-' && !/[$%`]/.test(to)) dir = resolve(dir, to);
      continue;
    }
    if ((cmd === 'sed' || cmd === 'perl') && tokens.some((t) => /^-[a-zA-Z]*i/.test(t))) {
      const last = tokens.at(-1);
      if (last && !last.startsWith('-')) candidates.push({ raw: last, dir });
      continue;
    }
    if (!SHELL_WRITE_CMDS.has(cmd)) continue;
    for (let i = 1; i < tokens.length; i++) {
      const t = tokens[i];
      if (t === ',' || t.startsWith('-') || REDIRECT_TOKEN_RE.test(t)) continue;
      candidates.push({ raw: t, dir });
    }
  }
  const resolved = [];
  if (depth < 4) {
    for (const subCmd of extractCommandSubstitutions(command, { isPowerShell: false })) {
      resolved.push(...extractRawShellCandidates(subCmd, dir, depth + 1).paths);
    }
  }
  for (const { raw, dir: at } of candidates) {
    const clean = expandShellPath(stripQuotes(String(raw || '').trim()));
    if (!clean || clean.startsWith('$') || clean.startsWith('%')) continue;
    try {
      if (isAbsolute(clean)) resolved.push(resolve(clean));
      else for (const base of new Set([cwd, at])) resolved.push(resolve(base, clean));
    } catch {
      /* ignore malformed shell token */
    }
  }
  return { segments, paths: [...new Set(resolved)] };
}

function stripQuotes(tok) {
  const s = String(tok || '');
  if (!s.includes('"') && !s.includes("'")) return s;
  return s.replace(/"((?:\\["$`]|[^"])*)"|'([^']*)'/g, (_, dq, sq) =>
    sq !== undefined ? sq : dq.replace(/\\(["$`])/g, '$1')
  );
}

const SHELL_KEYWORDS_AND_WRAPPERS = new Set([
  'then', 'do', 'else', 'elif', 'if', 'while', 'until', '{', '(', '!', 'nohup',
]);

function unquoteEnvPayload(raw) {
  const s = String(raw || '');
  if (s.length >= 2 && s.startsWith("'") && s.endsWith("'")) return s.slice(1, -1);
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) return s.slice(1, -1).replace(/\\([\\"$`])/g, '$1');
  return s;
}

function splitEnvPayloadTokens(raw) {
  const body = unquoteEnvPayload(raw);
  return body.match(/"(?:\\.|[^"\\])*"|'[^']*'|[^\s"']+/g) ?? [];
}

// Expands `env -S <str>`, `env -S<str>`, `env -iS <str>`, and `env --split-string[=]<str>` into
// the segment's token stream so downstream guards see the real inner command and assignments.
function expandEnvSplitTokens(rawSeg) {
  const seg = [...rawSeg];
  let expandedEnv = false;
  let expansions = 0;
  let idx = 0;
  while (idx < seg.length && expansions < 8) {
    const clean = stripQuotes(seg[idx]).replace(/^(?:\$?\(|\{|`|\\|!)+/, '');
    if (!clean || /^[A-Za-z_][A-Za-z0-9_]*=/.test(clean)) {
      idx++;
      continue;
    }
    const low = basename(clean).toLowerCase().replace(/\.exe$/, '');
    if (low === 'env') {
      idx++;
      while (idx < seg.length && expansions < 8) {
        const curRaw = seg[idx];
        const cur = stripQuotes(curRaw);
        if (cur === '--') {
          idx++;
          break;
        }
        if (cur === '--split-string' || cur === '--split-string=') {
          const payload = seg[idx + 1] ?? '';
          const parts = splitEnvPayloadTokens(payload);
          seg.splice(idx, seg[idx + 1] !== undefined ? 2 : 1, ...parts);
          expandedEnv = true;
          expansions++;
          continue;
        }
        if (cur.startsWith('--split-string=')) {
          const rawVal = curRaw.startsWith('--split-string=') ? curRaw.slice('--split-string='.length) : cur.slice('--split-string='.length);
          const parts = splitEnvPayloadTokens(rawVal);
          seg.splice(idx, 1, ...parts);
          expandedEnv = true;
          expansions++;
          continue;
        }
        if (!cur.startsWith('--') && /^-[a-zA-Z]*S/.test(cur)) {
          const sPos = cur.indexOf('S');
          const beforeFlags = cur.slice(1, sPos);
          const attached = cur.slice(sPos + 1);
          const rawPos = curRaw.indexOf('S');
          const attachedRaw = rawPos !== -1 ? curRaw.slice(rawPos + 1) : attached;
          const prefix = beforeFlags ? [`-${beforeFlags}`] : [];
          if (attached) {
            seg.splice(idx, 1, ...prefix, ...splitEnvPayloadTokens(attachedRaw));
          } else {
            const payload = seg[idx + 1] ?? '';
            seg.splice(idx, seg[idx + 1] !== undefined ? 2 : 1, ...prefix, ...splitEnvPayloadTokens(payload));
          }
          expandedEnv = true;
          expansions++;
          continue;
        }
        if (cur.startsWith('-')) {
          idx++;
          if (/^(?:-[a-zA-Z]*[Cu]|--chdir|--unset)$/.test(cur)) idx++;
          continue;
        }
        break;
      }
      continue;
    }
    if (low === 'command') {
      const next = stripQuotes(seg[idx + 1] ?? '');
      if (/^-[a-zA-Z]*[vV]/.test(next)) break;
      idx++;
      while (idx < seg.length && stripQuotes(seg[idx]) === '-p') idx++;
      continue;
    }
    if (low === 'builtin') {
      idx++;
      continue;
    }
    if (low === 'time') {
      idx++;
      while (idx < seg.length && stripQuotes(seg[idx]) === '-p') idx++;
      continue;
    }
    if (low === 'exec') {
      idx++;
      while (idx < seg.length && stripQuotes(seg[idx]).startsWith('-')) {
        const opt = stripQuotes(seg[idx++]);
        if (opt === '-a') idx++;
      }
      continue;
    }
    if (low === 'nice') {
      idx++;
      while (idx < seg.length && stripQuotes(seg[idx]).startsWith('-')) {
        const opt = stripQuotes(seg[idx++]);
        if (opt === '-n' || opt === '--adjustment') idx++;
      }
      continue;
    }
    if (low === 'sudo') {
      idx++;
      while (idx < seg.length && stripQuotes(seg[idx]).startsWith('-')) {
        const opt = stripQuotes(seg[idx++]);
        if (/^-(?:u|g|C|D|R|T|h|p|r|t|U)$/.test(opt)) idx++;
      }
      continue;
    }
    if (low === 'xargs') {
      idx++;
      while (idx < seg.length && stripQuotes(seg[idx]).startsWith('-')) {
        const opt = stripQuotes(seg[idx++]);
        if (/^-(?:n|L|I|P|s|d|a|E|J|S)$/.test(opt)) idx++;
      }
      continue;
    }
    if (SHELL_KEYWORDS_AND_WRAPPERS.has(low)) {
      idx++;
      continue;
    }
    break;
  }
  return { seg, expandedEnv };
}

function leadingPrefixIndex(rawSeg) {
  let idx = 0;
  while (idx < rawSeg.length) {
    const clean = stripQuotes(rawSeg[idx]).replace(/^(?:\$?\(|\{|`|\\|!)+/, '');
    if (!clean || /^[A-Za-z_][A-Za-z0-9_]*=/.test(clean)) {
      idx++;
      continue;
    }
    const low = basename(clean).toLowerCase().replace(/\.exe$/, '');
    if (low === 'env') {
      idx++;
      while (idx < rawSeg.length && stripQuotes(rawSeg[idx]).startsWith('-')) {
        const opt = stripQuotes(rawSeg[idx++]);
        if (opt === '--') break;
        if (/^(?:-[a-zA-Z]*[Cu]|--chdir|--unset)$/.test(opt)) idx++;
      }
      continue;
    }
    if (low === 'command') {
      const next = stripQuotes(rawSeg[idx + 1] ?? '');
      if (/^-[a-zA-Z]*[vV]/.test(next)) break;
      idx++;
      while (idx < rawSeg.length && stripQuotes(rawSeg[idx]) === '-p') idx++;
      continue;
    }
    if (low === 'builtin') {
      idx++;
      continue;
    }
    if (low === 'time') {
      idx++;
      while (idx < rawSeg.length && stripQuotes(rawSeg[idx]) === '-p') idx++;
      continue;
    }
    if (low === 'exec') {
      idx++;
      while (idx < rawSeg.length && stripQuotes(rawSeg[idx]).startsWith('-')) {
        const opt = stripQuotes(rawSeg[idx++]);
        if (opt === '-a') idx++;
      }
      continue;
    }
    if (low === 'nice') {
      idx++;
      while (idx < rawSeg.length && stripQuotes(rawSeg[idx]).startsWith('-')) {
        const opt = stripQuotes(rawSeg[idx++]);
        if (opt === '-n' || opt === '--adjustment') idx++;
      }
      continue;
    }
    if (low === 'sudo') {
      idx++;
      while (idx < rawSeg.length && stripQuotes(rawSeg[idx]).startsWith('-')) {
        const opt = stripQuotes(rawSeg[idx++]);
        if (/^-(?:u|g|C|D|R|T|h|p|r|t|U)$/.test(opt)) idx++;
      }
      continue;
    }
    if (low === 'xargs') {
      idx++;
      while (idx < rawSeg.length && stripQuotes(rawSeg[idx]).startsWith('-')) {
        const opt = stripQuotes(rawSeg[idx++]);
        if (/^-(?:n|L|I|P|s|d|a|E|J|S)$/.test(opt)) idx++;
      }
      continue;
    }
    if (SHELL_KEYWORDS_AND_WRAPPERS.has(low)) {
      idx++;
      continue;
    }
    break;
  }
  return idx;
}

// The command a segment runs, past assignments, `env`/prefix commands and their options, `command`, `builtin`,
// a leading `\` and the `(`, `{`, `$(` or backtick that opens a group or substitution.
function unwrapSegment(seg) {
  const { seg: expanded, expandedEnv } = expandEnvSplitTokens(seg);
  const words = expanded.map(stripQuotes);
  const idx = leadingPrefixIndex(words);
  const prefixTokens = words.slice(0, idx);
  const tokens = words.slice(idx);
  if (tokens.length) {
    tokens[0] = tokens[0].replace(/^(?:\$?\(|\{|`|\\|!)+/, '');
    tokens[tokens.length - 1] = tokens.at(-1).replace(/[)`]+$/, '');
  }
  return { tokens: tokens.filter((t, i) => i > 0 || Boolean(t)), prefixTokens, expandedEnv };
}

function unwrapSegmentTokens(seg) {
  return unwrapSegment(seg).tokens;
}

const FOUNDRY_CLI_RUNNERS = new Set(['node', 'nodejs', 'npx', 'bun', 'deno']);
const NODE_VALUE_FLAGS = new Set([
  '-r', '--require', '--import', '--loader', '--experimental-loader', '--input-type',
  '-C', '--conditions', '--env-file', '--env-file-if-exists', '--diagnostic-dir',
  '--redirect-warnings', '--title', '--heapsnapshot-near-heap-limit', '--heapsnapshot-signal',
  '--max-http-header-size', '--report-dir', '--report-filename', '--report-signal',
  '--cpu-prof-dir', '--cpu-prof-interval', '--cpu-prof-name', '--heap-prof-dir',
  '--heap-prof-interval', '--heap-prof-name', '--disable-proto', '--disable-warning',
  '--dns-result-order', '--icu-data-dir', '--openssl-config', '--secure-heap',
  '--secure-heap-min', '--tls-cipher-list', '--use-largepages', '--watch-path',
  '--watch-kill-signal', '--inspect-wait', '--experimental-config-file',
  '--experimental-default-type', '--experimental-sea-config', '--experimental-specifier-resolution',
  '--max-old-space-size', '--test-name-pattern', '--test-reporter',
  '--test-reporter-destination', '--unhandled-rejections', '--v8-pool-size',
  '--allow-fs-read', '--allow-fs-write', '--build-snapshot-config',
]);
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

export const STOKES_SCHEMAS = {
  seal: {
    out: { type: 'string' },
    file: { type: 'string' },
    contract: { type: 'text' },
    'no-hmac': { type: 'boolean' },
  },
  verify: {
    manifest: { type: 'string', join: ',' },
    ablate: { type: 'boolean' },
    base: { type: 'string' },
    samples: { type: 'string' },
    'timeout-ms': { type: 'string' },
    'require-hmac': { type: 'boolean' },
  },
};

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

const FOUNDRY_TASK_ALIASES = { get: 'show', finish: 'close', 'next-candidates': 'pick', doctor: 'check' };
const SPEC_PRIORITY = { boolean: 1, 'optional-string': 2, string: 3, text: 4 };
export const FALLBACK_FLAG_SPECS = (() => {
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
export const ALL_FLAG_NAMES = new Set(Object.keys(FALLBACK_FLAG_SPECS));
export const isHelpToken = (arg) => arg === '--help' || arg === '-h' || arg === '--h';
export function isFlagName(token, allowedNames = ALL_FLAG_NAMES) {
  if (!token || !token.startsWith('--')) return false;
  const name = token.slice(2).split('=')[0];
  return name !== 'help' && name !== 'h' && allowedNames.has(name);
}

function nextTokenIsSubcommandForFlag(cmd, key, next, taskAliases = FOUNDRY_TASK_ALIASES) {
  if (!next) return false;
  let schema = null;
  if (cmd === null) {
    if (next !== 'help' && !Object.hasOwn(COMMAND_SCHEMAS, next)) return false;
    schema = next === 'help' ? GLOBAL_FLAG_SCHEMA : COMMAND_SCHEMAS[next];
  } else if (cmd === 'task') {
    const canon = taskAliases[next] ?? next;
    if (!Object.hasOwn(TASK_SCHEMAS, canon)) return false;
    schema = TASK_SCHEMAS[canon];
  } else if (cmd === 'stokes') {
    if (!Object.hasOwn(STOKES_SCHEMAS, next)) return false;
    schema = STOKES_SCHEMAS[next];
  }
  if (!schema) return false;
  const targetSpec = Object.hasOwn(schema, key) ? schema[key] : null;
  return !targetSpec || targetSpec.type === 'boolean' || targetSpec.type === 'optional-string';
}

// Single shared Foundry CLI command/subcommand path resolver used by both `cli/foundry.mjs`
// and static shell guards so leading flags and value-flag collisions resolve identically.
export function resolveFoundryCommandTokens(
  tokens,
  { startIndex = 0, initialCmd = null, rawTokens = null, stopAtCmd = false, taskAliases = FOUNDRY_TASK_ALIASES } = {}
) {
  let cmd = initialCmd;
  let sub = null;
  let cmdIdx = -1;
  let subIdx = -1;
  const leadingIndices = [];
  const tailIndices = [];
  for (let i = startIndex; i < tokens.length; i++) {
    const arg = tokens[i];
    if (arg === '--') {
      for (let j = i; j < tokens.length; j++) tailIndices.push(j);
      break;
    }
    if (rawTokens && REDIRECT_TOKEN_RE.test(rawTokens[i] ?? '')) {
      leadingIndices.push(i);
      if (i + 1 < tokens.length) leadingIndices.push(++i);
      continue;
    }
    if (arg === '-h') {
      leadingIndices.push(i);
      continue;
    }
    if (arg === '-m') {
      leadingIndices.push(i);
      const next = tokens[i + 1];
      if ((cmd === null || cmd === 'commit') && next !== undefined && next !== '--' && !isHelpToken(next) && !(cmd === null && next === 'commit')) {
        leadingIndices.push(++i);
      }
      continue;
    }
    if (arg.startsWith('-m=')) {
      leadingIndices.push(i);
      continue;
    }
    if (arg.startsWith('--')) {
      leadingIndices.push(i);
      if (arg.includes('=')) continue;
      const key = arg.slice(2);
      const isGlobal = Object.hasOwn(GLOBAL_FLAG_SCHEMA, key);
      const spec = GLOBAL_FLAG_SCHEMA[key] ?? FALLBACK_FLAG_SPECS[key];
      if (spec && spec.type !== 'boolean') {
        const next = tokens[i + 1];
        if (
          next !== undefined &&
          next !== '--' &&
          !isHelpToken(next) &&
          !/^--?[A-Za-z]/.test(next) &&
          !next.startsWith('--') &&
          (isGlobal || !nextTokenIsSubcommandForFlag(cmd, key, next, taskAliases))
        ) {
          leadingIndices.push(++i);
        }
      }
      continue;
    }
    if (/^-[A-Za-z]/.test(arg)) {
      leadingIndices.push(i);
      continue;
    }
    if (!cmd) {
      cmd = arg;
      cmdIdx = i;
      if (stopAtCmd || (cmd !== 'task' && cmd !== 'stokes')) {
        for (let j = i + 1; j < tokens.length; j++) tailIndices.push(j);
        break;
      }
    } else if (!sub) {
      sub = arg;
      subIdx = i;
      for (let j = i + 1; j < tokens.length; j++) tailIndices.push(j);
      break;
    }
  }
  return { cmd, sub, cmdIdx, subIdx, leadingIndices, tailIndices };
}

function isFoundryBinaryToken(tok) {
  const b = basename(tok).toLowerCase().replace(/\.(?:exe|cmd|bat|ps1)$/, '');
  return b === 'foundry' || b === 'foundry.mjs';
}

function findFoundryIndex(tokens) {
  if (!tokens.length) return -1;
  if (isFoundryBinaryToken(tokens[0])) return 0;
  const runner = basename(tokens[0]).toLowerCase().replace(/\.(?:exe|cmd)$/, '');
  if (!FOUNDRY_CLI_RUNNERS.has(runner)) return -1;
  for (let i = 1; i < tokens.length; i++) {
    const t = tokens[i];
    if (t === '--') {
      const next = tokens[i + 1];
      return next && isFoundryBinaryToken(next) ? i + 1 : -1;
    }
    if (runner === 'node' || runner === 'nodejs') {
      if (t === '-e' || t === '--eval' || t === '-p' || t === '--print' || t.startsWith('--eval=') || t.startsWith('--print=')) {
        return -1;
      }
      if (NODE_VALUE_FLAGS.has(t)) {
        i++;
        continue;
      }
    } else if (runner === 'npx') {
      if (t === '-p' || t === '--package' || t === '-c' || t === '--call') {
        i++;
        continue;
      }
    } else if ((runner === 'bun' || runner === 'deno') && i === 1 && t === 'run') {
      continue;
    }
    if (t.startsWith('-')) continue;
    return isFoundryBinaryToken(t) ? i : -1;
  }
  return -1;
}

function findFoundrySubcommand(tokens, seg = null) {
  const foundryIdx = findFoundryIndex(tokens);
  if (foundryIdx === -1) return null;
  const { cmd, leadingIndices, tailIndices } = resolveFoundryCommandTokens(tokens, {
    startIndex: foundryIdx + 1,
    rawTokens: seg,
    stopAtCmd: true,
  });
  const argIndices = [...leadingIndices, ...tailIndices];
  return {
    sub: cmd || '',
    args: argIndices.map((idx) => tokens[idx]),
    argIndices,
    tailArgs: tailIndices.map((idx) => tokens[idx]),
  };
}

function findTaskSubcommand(args, written = null) {
  const { sub, subIdx, leadingIndices, tailIndices } = resolveFoundryCommandTokens(args, {
    initialCmd: 'task',
    rawTokens: written,
  });
  const otherIndices = [...leadingIndices, ...tailIndices];
  return {
    taskSub: sub ? String(sub).toLowerCase() : '',
    taskSubIdx: subIdx,
    otherIndices,
    otherArgs: otherIndices.map((idx) => args[idx]),
  };
}

const GIT_FLAGS_WITH_VALUE = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--config-env', '--attr-source']);
const KNOWN_GIT_SUBCOMMANDS = new Set([
  'add', 'am', 'apply', 'archive', 'bisect', 'blame', 'branch', 'bugreport', 'bundle', 'cat-file',
  'check-ignore', 'checkout', 'cherry-pick', 'clean', 'clone', 'commit', 'commit-tree', 'config',
  'count-objects', 'describe', 'diagnose', 'diff', 'diff-files', 'diff-index', 'diff-tree', 'fetch',
  'for-each-ref', 'format-patch', 'fsck', 'gc', 'grep', 'hash-object', 'help', 'init', 'log',
  'ls-files', 'ls-remote', 'ls-tree', 'maintenance', 'merge', 'merge-base', 'mv', 'name-rev', 'notes',
  'pack-refs', 'patch-id', 'prune', 'pull', 'push', 'range-diff', 'read-tree', 'rebase', 'reflog',
  'remote', 'replace', 'rerere', 'reset', 'restore', 'rev-list', 'rev-parse', 'revert', 'rm', 'scalar',
  'shortlog', 'show', 'show-ref', 'sparse-checkout', 'stage', 'stash', 'status', 'submodule', 'switch',
  'symbolic-ref', 'tag', 'update-index', 'update-ref', 'verify-commit', 'verify-tag', 'version',
  'whatchanged', 'worktree', 'write-tree',
]);

function parseGitSegment(tokens) {
  if (!tokens.length) return null;
  const exe = basename(tokens[0]).toLowerCase().replace(/\.exe$/, '');
  if (exe !== 'git') return null;
  const inlineConfigs = [];
  const configEnvs = [];
  const dashC = [];
  let i = 1;
  while (i < tokens.length) {
    const t = tokens[i];
    if (t === '-c' && i + 1 < tokens.length) {
      inlineConfigs.push(tokens[i + 1]);
      i += 2;
      continue;
    }
    if (t.startsWith('-c') && t.length > 2) {
      inlineConfigs.push(t.slice(2));
      i++;
      continue;
    }
    if (t === '--config-env' && i + 1 < tokens.length) {
      inlineConfigs.push(tokens[i + 1]);
      configEnvs.push(tokens[i + 1]);
      i += 2;
      continue;
    }
    if (t.startsWith('--config-env=') && t.length > '--config-env='.length) {
      const val = t.slice('--config-env='.length);
      inlineConfigs.push(val);
      configEnvs.push(val);
      i++;
      continue;
    }
    if (t === '-C' && i + 1 < tokens.length) {
      dashC.push(tokens[i + 1]);
      i += 2;
      continue;
    }
    if (t.startsWith('-C') && t.length > 2) {
      dashC.push(t.slice(2));
      i++;
      continue;
    }
    if (GIT_FLAGS_WITH_VALUE.has(t)) {
      i += 2;
      continue;
    }
    if (t.startsWith('-')) {
      i++;
      continue;
    }
    return { sub: t.toLowerCase(), args: tokens.slice(i + 1), inlineConfigs, configEnvs, dashC };
  }
  return { sub: '', args: [], inlineConfigs, configEnvs, dashC };
}

function readLocalGitAlias(dir, aliasName) {
  if (!dir || !aliasName) return null;
  try {
    let cur = resolve(dir);
    let gitDir = null;
    while (true) {
      const candidate = join(cur, '.git');
      if (existsSync(candidate)) {
        const st = lstatSync(candidate);
        if (st.isDirectory()) {
          gitDir = candidate;
        } else if (st.isFile()) {
          const m = /^gitdir:\s*(.+)$/im.exec(readFileSync(candidate, 'utf8'));
          if (m) {
            const gd = resolve(cur, m[1].trim());
            const commondir = join(gd, 'commondir');
            gitDir = existsSync(commondir) ? resolve(gd, readFileSync(commondir, 'utf8').trim()) : gd;
          }
        }
        break;
      }
      const parent = dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
    if (!gitDir) return null;
    const cfgPath = join(gitDir, 'config');
    if (!existsSync(cfgPath)) return null;
    const raw = readFileSync(cfgPath, 'utf8');
    let inAlias = false;
    let found = null;
    const targetKey = aliasName.toLowerCase();
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith(';')) continue;
      if (trimmed.startsWith('[')) {
        inAlias = /^\[\s*alias\s*\]$/i.test(trimmed);
        continue;
      }
      if (!inAlias) continue;
      const eq = trimmed.indexOf('=');
      if (eq === -1) continue;
      const k = trimmed.slice(0, eq).trim().toLowerCase();
      if (k !== targetKey) continue;
      let v = trimmed.slice(eq + 1).trim();
      if (v.length >= 2 && ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")))) {
        v = v.slice(1, -1).replace(/\\(["\\])/g, '$1');
      }
      found = v;
    }
    return found;
  } catch {
    return null;
  }
}

function resolveGitAlias(gitCall, baseDir = null) {
  let current = gitCall;
  const visited = new Set();
  for (let depth = 0; depth < 8 && current && current.sub; depth++) {
    const key = `alias.${current.sub}`;
    if (current.configEnvs.some((c) => c.split('=')[0].trim().toLowerCase() === key)) {
      return { ...current, opaqueAlias: true };
    }
    let aliasVal = null;
    for (const cfg of current.inlineConfigs) {
      const eq = cfg.indexOf('=');
      if (eq !== -1 && cfg.slice(0, eq).trim().toLowerCase() === key) {
        aliasVal = cfg.slice(eq + 1);
      }
    }
    if (aliasVal === null && baseDir && !KNOWN_GIT_SUBCOMMANDS.has(current.sub)) {
      const lookupDir = current.dashC.reduce((acc, d) => resolve(acc, commitDirPath(d)), resolve(baseDir));
      aliasVal = readLocalGitAlias(lookupDir, current.sub);
    }
    if (aliasVal === null) return current;
    if (visited.has(current.sub)) return current;
    visited.add(current.sub);
    const trimmed = aliasVal.trimStart();
    if (trimmed.startsWith('!')) {
      return { ...current, shellAlias: trimmed.slice(1) };
    }
    const words = shellWords(trimmed, true).flat().map((w) => w.text);
    if (!words.length) return current;
    const next = parseGitSegment(['git', ...words, ...current.args]);
    if (!next) return current;
    current = {
      ...next,
      inlineConfigs: [...current.inlineConfigs, ...next.inlineConfigs],
      configEnvs: [...current.configEnvs, ...next.configEnvs],
      dashC: [...current.dashC, ...next.dashC],
    };
  }
  return current;
}

const NO_VERIFY_VALUE_OPTS = {
  commit: /^(?:-[a-zA-Z]*[mFCctU]|--(?:message|file|reuse-message|reedit-message|author|date|fixup|squash|template|cleanup|trailer|pathspec-from-file|unified|inter-hunk-context))$/,
  merge: /^(?:-[a-zA-Z]*[mFsX]|--(?:message|file|strategy|strategy-option|cleanup|into-name))$/,
  push: /^(?:-[a-zA-Z]*o|--(?:push-option|repo|receive-pack|exec))$/,
  rebase: /^(?:-[a-zA-Z]*[xsXC]|--(?:onto|exec|strategy|strategy-option|empty))$/,
  'cherry-pick': /^(?:-[a-zA-Z]*[sXm]|--(?:strategy|strategy-option|cleanup|mainline))$/,
  am: /^(?:-[a-zA-Z]*[pC]|--(?:directory|exclude|include|whitespace|patch-format))$/,
};

function hasGitNoVerify(sub, args) {
  const valRe = NO_VERIFY_VALUE_OPTS[sub];
  if (!valRe) return false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--') break;
    if (a.length >= 6 && '--no-verify'.startsWith(a)) return true;
    if (sub === 'commit' && a.startsWith('-') && !a.startsWith('--') && a.length > 1) {
      for (let k = 1; k < a.length; k++) {
        const ch = a[k];
        if (ch === 'n') return true;
        if ('mFCctuS'.includes(ch)) break;
      }
    }
    if (valRe.test(a)) i++;
  }
  return false;
}

function unquotedBracesToSemi(text) {
  let out = '';
  let quote = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote === "'") {
      out += c;
      if (c === "'") quote = '';
    } else if (c === '\\' && quote !== "'") {
      out += c + (text[i + 1] ?? '');
      i++;
    } else if (quote === '"') {
      out += c;
      if (c === '"') quote = '';
    } else if (c === "'" || c === '"') {
      quote = c;
      out += c;
    } else if (c === '{' || c === '}') {
      out += ';';
    } else {
      out += c;
    }
  }
  return out;
}

const DANGEROUS_GIT_CONFIG_RE = /^(?:diff\.external|core\.hookspath|diff\..*\.(?:textconv|command))(?:=|$)/i;
const ENV_MUTATING_CMDS = new Set(['export', 'alias', 'unalias', 'function', 'source', '.', 'declare', 'typeset']);
const WRAPPED_VERIFY_RE = /\bfoundry(?:\.mjs|\.cmd)?["']?\s+(?:(?:--\S+(?:\s+\S+)?\s+)*)(?:verify|commit|task\s+(?:(?:--\S+(?:\s+\S+)?\s+)*)(?:close|finish|checkpoint))\b/i;
const WRAPPED_ENV_RE =
  /(?:^|[\s;&|"'(])(?:(?:export|alias|unalias|source|declare|typeset)\s|(?!FOUNDRY_VERIFY_TIMEOUT_MS=)[A-Za-z_]\w*=)/;
const SAFE_ALLOW_READ_FLAGS = new Set(['--list', '--json', '--help', '-h', '--h']);
const SAFE_SEAL_READ_FLAGS = new Set(['--list', '--check', '--help', '-h', '--h']);
const SAFE_TASK_HELP_FLAGS = new Set(['--help', '-h', '--h']);
const SAFE_ALLOW_VALUE_FLAGS = new Set(['--repo', '--cwd', '--format']);

// `>| file`, or `>&` followed by anything but a descriptor number: the file lands in the next segment.
const SPLIT_REDIRECT_RE = />\||>&(?!\d+(?=$|[\s;&|)]))/;

// The guard has already refused every literal write target inside protected state, resolved from the
// call's folder. A redirect target passes only when that reading was faithful: nothing for the shell
// to expand or unescape, no path that only bash or NTFS maps elsewhere, and no earlier part of the
// command that could have changed folder under a relative path.
function isPlainRedirectTarget(target, { tool, first }) {
  if (target === '/dev/null' || (tool === 'PowerShell' && /^\$null$/i.test(target))) return true;
  if (/[$`~%*?[\]{}()<>&!^#]/.test(target)) return false;
  if (tool !== 'PowerShell' && target.includes('\\')) return false;
  if (process.platform === 'win32') {
    if (/^[\\/]/.test(target) || target.replace(/^[A-Za-z]:(?=[\\/])/, '').includes(':')) return false;
    if (target.split(/[\\/]/).some((part) => part !== '.' && part !== '..' && /[. ]$/.test(part))) return false;
  }
  return first || isAbsolute(target);
}

// `redirect` is absent inside a shell wrapper, where the folder the inner command runs in is unknown.
function isReadOnlyFoundryCall(args, readFlags, optionalFlags, redirect, { requireReadFlag = true } = {}) {
  let sawReadFlag = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    // Judged on the token as written: a quoted `>` is a word the CLI receives, not a redirect.
    if (redirect && REDIRECT_TOKEN_RE.test(redirect.written[i])) {
      if (SPLIT_REDIRECT_RE.test(redirect.rawCmd)) return false;
      // No target left in the segment is `2>&1`, whose `&` ended it.
      if (i + 1 >= args.length ? !/>&\d/.test(redirect.rawCmd) : !isPlainRedirectTarget(args[++i], redirect)) return false;
      continue;
    }
    if (readFlags.has(a)) {
      sawReadFlag = true;
      continue;
    }
    if (optionalFlags && optionalFlags.has(a)) {
      continue;
    }
    if (SAFE_ALLOW_VALUE_FLAGS.has(a)) {
      if (i + 1 >= args.length) return false;
      i++;
      continue;
    }
    if (/^--(?:repo|cwd|format)=/.test(a)) continue;
    return false;
  }
  return requireReadFlag ? sawReadFlag : true;
}

function isReadOnlyFoundryAllow(args, redirect) {
  return isReadOnlyFoundryCall(args, SAFE_ALLOW_READ_FLAGS, null, redirect);
}

function isReadOnlyFoundrySeal(args, redirect) {
  return isReadOnlyFoundryCall(args, SAFE_SEAL_READ_FLAGS, new Set(['--json']), redirect);
}

function isReadOnlyFoundryRequireReceipt(args, redirect) {
  return isReadOnlyFoundryCall(args, new Set(['--json', '--help', '-h', '--h']), null, redirect, { requireReadFlag: false });
}

function isPureReadOnlyTaskHelp(args, redirect) {
  return isReadOnlyFoundryCall(args, SAFE_TASK_HELP_FLAGS, new Set(['--json']), redirect);
}

function scanBalancedDelimited(text, startIdx, openCh, closeCh, { isPowerShell, allowComments }) {
  let i = startIdx;
  let depth = 1;
  let quote = '';
  while (i < text.length) {
    const c = text[i];
    if (quote === "'") {
      if (c === "'") quote = '';
      i++;
      continue;
    }
    if ((!isPowerShell && c === '\\') || (isPowerShell && c === '`')) {
      i += 2;
      continue;
    }
    if (quote === '"') {
      if (c === '"') quote = '';
      i++;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      i++;
      continue;
    }
    if (allowComments && c === '#' && (i === startIdx || /\s/.test(text[i - 1]))) {
      const nl = text.indexOf('\n', i);
      if (nl === -1) break;
      i = nl + 1;
      continue;
    }
    if (c === openCh) depth++;
    else if (c === closeCh && --depth === 0) {
      return { body: text.slice(startIdx, i), nextIdx: i + 1 };
    }
    i++;
  }
  return { body: text.slice(startIdx), nextIdx: text.length };
}

function scanBacktickBody(text, startIdx, inDoubleQuote) {
  let i = startIdx;
  let body = '';
  while (i < text.length) {
    const c = text[i];
    if (c === '\\') {
      const next = text[i + 1] ?? '';
      if (next === '\\' || next === '`' || next === '$' || (inDoubleQuote && next === '"')) {
        body += next;
        i += 2;
        continue;
      }
    }
    if (c === '`') return { body, nextIdx: i + 1 };
    body += c;
    i++;
  }
  return { body, nextIdx: text.length };
}

// Extracts executed command substitutions (`$(...)`, `<(...)`, `>(...)`, backticks, and PowerShell
// unquoted `(...)` / `{ ... }` scriptblocks) while respecting shell quotes and escapes.
function extractCommandSubstitutions(command, { isPowerShell = false } = {}) {
  const text = String(command || '');
  if (!text) return [];
  const results = [];
  const addBody = (raw) => {
    const trimmed = String(raw || '').trim();
    if (trimmed) results.push(trimmed);
  };

  let i = 0;
  let quote = '';
  while (i < text.length) {
    const c = text[i];
    if (quote === "'") {
      if (c === "'") quote = '';
      i++;
      continue;
    }
    if ((!isPowerShell && c === '\\') || (isPowerShell && c === '`')) {
      i += 2;
      continue;
    }
    if (quote === '"') {
      if (c === '"') {
        quote = '';
        i++;
      } else if (c === '$' && text[i + 1] === '(') {
        const { body, nextIdx } = scanBalancedDelimited(text, i + 2, '(', ')', { isPowerShell, allowComments: true });
        addBody(body);
        i = nextIdx;
      } else if (!isPowerShell && c === '`') {
        const { body, nextIdx } = scanBacktickBody(text, i + 1, true);
        addBody(body);
        i = nextIdx;
      } else {
        i++;
      }
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      i++;
      continue;
    }
    if (c === '#' && (i === 0 || /[\s;|&]/.test(text[i - 1]))) {
      const nl = text.indexOf('\n', i);
      if (nl === -1) break;
      i = nl + 1;
      continue;
    }
    if (c === '$' && text[i + 1] === '(') {
      const { body, nextIdx } = scanBalancedDelimited(text, i + 2, '(', ')', { isPowerShell, allowComments: true });
      addBody(body);
      i = nextIdx;
      continue;
    }
    if (!isPowerShell && (c === '<' || c === '>') && text[i + 1] === '(') {
      const { body, nextIdx } = scanBalancedDelimited(text, i + 2, '(', ')', { isPowerShell, allowComments: true });
      addBody(body);
      i = nextIdx;
      continue;
    }
    if (!isPowerShell && c === '`') {
      const { body, nextIdx } = scanBacktickBody(text, i + 1, false);
      addBody(body);
      i = nextIdx;
      continue;
    }
    if (isPowerShell && c === '(' && (i === 0 || !/\w/.test(text[i - 1]))) {
      const { body, nextIdx } = scanBalancedDelimited(text, i + 1, '(', ')', { isPowerShell, allowComments: true });
      addBody(body);
      i = nextIdx;
      continue;
    }
    if (isPowerShell && c === '{' && text[i - 1] !== '$' && (i === 0 || /\s/.test(text[i - 1])) && (i + 1 >= text.length || /\s/.test(text[i + 1]))) {
      const { body, nextIdx } = scanBalancedDelimited(text, i + 1, '{', '}', { isPowerShell, allowComments: false });
      addBody(body);
      i = nextIdx;
      continue;
    }
    i++;
  }
  return [...new Set(results)];
}

// Shell words per segment, quotes removed and adjacent pieces joined (CLAUDE""CODE is one word). A word
// holding an unquoted or double-quoted $ or ` is dynamic; a bare word starts unquoted. An unquoted #
// starting a word ends the line.
function shellWords(command, escapes) {
  const re = escapes
    ? /'([^']*)'|"((?:\\.|[^"\\])*)"|\\(.)|([;&|\r\n]+)|([ \t]+)|([^\s'"\\;&|]+)/gs
    : /'([^']*)'|"([^"]*)"|(?!)(.)|([;&|\r\n]+)|([ \t]+)|([^\s'";&|]+)/g;
  const segs = [[]];
  let word = null;
  let comment = false;
  const end = () => {
    if (word) segs.at(-1).push(word);
    word = null;
  };
  for (const m of String(command).matchAll(re)) {
    if (m[4] !== undefined) {
      end();
      if (!comment || /\n/.test(m[4])) {
        comment = false;
        segs.push([]);
      }
      continue;
    }
    if (comment) continue;
    if (m[5] !== undefined) {
      end();
      continue;
    }
    if (m[6] !== undefined && !word && m[6].startsWith('#')) {
      comment = true;
      continue;
    }
    const piece = m[1] ?? m[2] ?? m[3] ?? m[6];
    word ??= { text: '', dynamic: false, bare: m[6] !== undefined };
    word.text += piece;
    if (m[1] === undefined && m[3] === undefined && /[$`]/.test(piece)) word.dynamic = true;
  }
  end();
  return segs.filter((s) => s.length);
}

const commandName = (text) => basename(String(text).replace(/^\(+/, '')).toLowerCase().replace(/\.(?:exe|cmd)$/, '');

// Each host sets these in the shells its agent runs, not in the owner's terminal.
export const AGENT_MARKERS = ['CLAUDECODE', 'ANTIGRAVITY_AGENT', 'ANTIGRAVITY_CONVERSATION_ID', 'CODEX_THREAD_ID', 'CODEX_SANDBOX'];
const M = `(?:${AGENT_MARKERS.join('|')})`;
const MARKER_TOUCH_RE = new RegExp(
  `\\$\\{?env:${M}\\}?\\s*=(?!=)|SetEnvironmentVariable\\s*\\(\\s*['"]${M}|\\bdelete\\s+process\\.env(?:\\.${M}\\b|\\[\\s*['"\`]${M})|process\\.env(?:\\.${M}\\b|\\[\\s*['"\`]${M}['"\`]\\s*\\])\\s*=(?!=)|\\{[^{}]*\\b${M}\\b[^{}]*\\.\\.\\.|\\bos\\.(?:unsetenv|environ\\.pop)\\s*\\(\\s*['"]${M}|\\bdel\\s+os\\.environ\\s*\\[\\s*['"]${M}|\\bos\\.environ\\.clear\\b|-UseNewEnvironment\\b`,
  'i'
);
const MARKER_NAME_RE = new RegExp(`^${M}$`, 'i');

// The CLI refuses human-only writes while an agent marker is set; reading one is fine, clearing it is not.
// Shell forms are judged from words, so quoted text such as a commit message or a grep pattern is not.
export function clearsAgentMarker(command, tool, depth = 0) {
  const text = String(command);
  if (
    MARKER_TOUCH_RE.test(text) ||
    (/(?<![$\w{])Env:/i.test(text) &&
      /(?:^|[;&|\n({])\s*(?:Remove-Item|Clear-Item|Set-Item|Rename-Item|Move-Item|ri|rm|del|erase|cli|si|rni|mi)\b/im.test(text))
  ) {
    return true;
  }
  if (depth < 4) {
    for (const subCmd of extractCommandSubstitutions(text, { isPowerShell: tool === 'PowerShell' })) {
      if (clearsAgentMarker(subCmd, tool, depth + 1)) return true;
    }
  }
  const segs = shellWords(text, tool !== 'PowerShell');
  const named = (w) => MARKER_NAME_RE.test(w.text.split('=')[0]) || (w.dynamic && /[$`]/.test(w.text.split('=')[0]));
  const emptied = (w) => {
    const [name, ...rest] = w.text.split('=');
    return rest.length > 0 && MARKER_NAME_RE.test(name) && (w.dynamic || /^(?:$|.*%)/.test(rest.join('=')));
  };
  const assigns = (w) => w.bare && /^[A-Za-z_]\w*=/.test(w.text);
  for (const seg of segs) {
    // A command starts the segment, follows a keyword, prefix command or leading assignment, or opens
    // a subshell, group or substitution.
    let start = true;
    for (let i = 0; i < seg.length; i++) {
      const opens = seg[i].bare && /^(?:\$\(|[({`])/.test(seg[i].text);
      const w = { ...seg[i], text: seg[i].bare ? seg[i].text.replace(/^(?:\$\(|[({`!])+/, '') : seg[i].text };
      const here = start || opens;
      start = here && (!w.text || assigns(w) || COMMAND_PREFIXES.has(w.text.toLowerCase()));
      if (!here || !w.text) continue;
      if (assigns(w)) {
        if (emptied(w)) return true;
        continue;
      }
      if (clearsByCommand(commandName(w.text), seg.slice(i + 1), segs.length, tool, named, emptied)) return true;
    }
  }
  return false;
}

const COMMAND_PREFIXES = new Set(['then', 'do', 'else', 'elif', 'if', 'while', 'until', '{', '(', '!', 'time', 'nohup', 'exec', 'command', 'builtin', 'sudo', 'nice', 'xargs']);

function clearsByCommand(cmd, args, segmentCount, tool, named, emptied) {
  if (cmd === 'unset') return args.some((w) => !w.text.startsWith('-') && named(w));
  if (cmd === 'set') return args.some(emptied);
  if (['export', 'declare', 'typeset', 'local', 'readonly'].includes(cmd)) {
    if (args.some(emptied)) return true;
    const unexports = cmd === 'local' || args.some((w) => w.text === '-n' || /^\+[A-Za-z]*x/.test(w.text));
    return unexports && args.some((w) => !/^[-+]/.test(w.text) && named(w));
  }
  if (cmd === 'env') {
    const queue = [...args];
    let expansions = 0;
    let cleared = false;
    let onlyMarker = true;
    let j = 0;
    const recordUnset = (name) => {
      if (!name || named(name)) {
        cleared = true;
        if (!name || name.dynamic || !MARKER_NAME_RE.test(name.text)) onlyMarker = false;
      }
    };
    for (; j < queue.length; j++) {
      const t = queue[j].text;
      if (t === '--') {
        j++;
        break;
      }
      if (t === '-' || t === '--ignore-environment') {
        cleared = true;
        onlyMarker = false;
        continue;
      }
      if (t === '--unset') {
        recordUnset(queue[++j]);
        continue;
      }
      if (t.startsWith('--unset=')) {
        recordUnset({ text: t.slice(8), dynamic: queue[j].dynamic });
        continue;
      }
      if (t === '--split-string' || t.startsWith('--split-string=')) {
        const payload = t === '--split-string' ? (queue[++j]?.text ?? '') : t.slice('--split-string='.length);
        if (payload && expansions++ < 8) {
          const parsed = shellWords(payload, true).flat();
          queue.splice(j + 1, 0, ...parsed);
        }
        continue;
      }
      if (t === '--chdir') {
        j++;
        continue;
      }
      if (t.startsWith('--')) {
        continue;
      }
      if (t.startsWith('-') && t.length > 1) {
        let stopCluster = false;
        for (let k = 1; k < t.length && !stopCluster; k++) {
          const ch = t[k];
          if (ch === 'i') {
            cleared = true;
            onlyMarker = false;
          } else if (ch === 'u') {
            const rest = t.slice(k + 1);
            recordUnset(rest ? { text: rest, dynamic: queue[j].dynamic } : queue[++j]);
            stopCluster = true;
          } else if (ch === 'S') {
            const rest = t.slice(k + 1);
            const payload = rest || (queue[++j]?.text ?? '');
            if (payload && expansions++ < 8) {
              const parsed = shellWords(payload, true).flat();
              queue.splice(j + 1, 0, ...parsed);
            }
            stopCluster = true;
          } else if (ch === 'C') {
            if (!t.slice(k + 1)) j++;
            stopCluster = true;
          }
        }
        continue;
      }
      if (/^[A-Za-z_]\w*=/.test(t)) {
        if (emptied(queue[j])) {
          cleared = true;
          onlyMarker = false;
        }
        continue;
      }
      break;
    }
    // `env -u <marker> agy|codex|claude` alone is how another host's agent is started from here.
    const next = commandName(queue[j]?.text ?? '');
    if (cleared) return !(onlyMarker && segmentCount === 1 && ['agy', 'codex', 'claude'].includes(next));
    if (j < queue.length) {
      let innerIdx = j;
      while (innerIdx < queue.length && COMMAND_PREFIXES.has(queue[innerIdx].text.toLowerCase())) innerIdx++;
      if (innerIdx < queue.length) {
        return clearsByCommand(commandName(queue[innerIdx].text), queue.slice(innerIdx + 1), segmentCount, tool, named, emptied);
      }
    }
    return false;
  }
  return false;
}

function pluginVersion(dir) {
  try {
    const v = JSON.parse(readFileSync(join(dir, 'plugin.json'), 'utf8'))?.version;
    return typeof v === 'string' && /^\d+(?:\.\d+)*/.test(v) ? v : null;
  } catch {
    return null;
  }
}

const olderVersion = (a, b) => {
  const [x, y] = [a, b].map((v) => v.match(/^\d+(?:\.\d+)*/)[0].split('.').map(Number));
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) < (y[i] ?? 0);
  return false;
};

const NODE_RUNNERS = new Set(['node', 'nodejs', 'bun', 'deno', 'npx', 'fnm', 'volta']);
const PATH_READERS = new Set(['echo', 'printf', 'write-output', 'write-host', 'git', 'grep', 'rg', 'cat', 'type', 'get-content', 'ls', 'dir', 'get-childitem', 'test-path']);

// A segment that runs node, starts with a foundry.mjs path or assigns one for later use, after
// following any cd earlier in the command. A plugin-cache path names its version in the text.
export function findStaleFoundryCli(command, cwd) {
  if (!/foundry\.mjs/i.test(command)) return null;
  const own = pluginVersion(FOUNDRY_ROOT);
  if (!own) return null;
  const ownKey = normalizeRepoKey(resolveCanonicalTarget(FOUNDRY_ROOT));
  let base = cwd;
  // Literal values assigned earlier in the same command: `D=…` in a shell, `$d = '…'` in PowerShell.
  const vars = new Map();
  const expand = (text) => text.replace(/\$\{?([A-Za-z_]\w*)\}?/g, (m, n) => vars.get(n) ?? vars.get(n.toLowerCase()) ?? m);
  for (const raw of shellWords(command, false)) {
    const seg = raw.map((w) => ({ ...w, text: expand(w.text) }));
    const head = seg[0].text;
    const shellAssign = raw[0].text.match(/^([A-Za-z_]\w*)=(.+)$/);
    if (shellAssign) vars.set(shellAssign[1], expand(shellAssign[2]));
    else if (/^\$[A-Za-z_]\w*$/.test(raw[0].text) && raw[1]?.text === '=' && seg[2]) {
      vars.set(raw[0].text.slice(1).toLowerCase(), seg[2].text);
    }
    const name = commandName(head);
    if (['cd', 'chdir', 'pushd', 'set-location', 'sl'].includes(name)) {
      const target = seg.slice(1).find((w) => !w.text.startsWith('-'));
      if (target && !target.text.includes('$')) base = resolve(base, target.text);
      continue;
    }
    if (PATH_READERS.has(name)) continue;
    const runs =
      seg.some((w) => NODE_RUNNERS.has(commandName(w.text))) ||
      /foundry\.mjs$/i.test(head) ||
      /^[A-Za-z_]\w*=/.test(head) ||
      (/^\$[A-Za-z_]\w*$/.test(head) && seg[1]?.text === '=');
    if (!runs) continue;
    for (const w of seg) {
      if (!/foundry\.mjs/i.test(w.text)) continue;
      const cached = w.text.match(/foundry[\\/]+foundry[\\/]+(\d+(?:\.\d+)+)/i);
      if (cached && olderVersion(cached[1], own)) return { path: w.text, version: cached[1], own };
      const candidates = new Set(w.text.match(/[^\s'"`;|&()=]*foundry\.mjs/gi));
      if (!w.text.includes('=') && /foundry\.mjs$/i.test(w.text)) candidates.add(w.text);
      for (const p of candidates) {
        const abs = resolve(base, /^~[\\/]/.test(p) ? join(homedir(), p.slice(2)) : p);
        if (!['bin', 'cli'].includes(basename(dirname(abs)).toLowerCase())) continue;
        const dir = dirname(dirname(abs));
        if (normalizeRepoKey(resolveCanonicalTarget(dir)) === ownKey) continue;
        const version = pluginVersion(dir);
        if (version && olderVersion(version, own)) return { path: abs, version, own };
      }
    }
  }
  return null;
}

const PLAIN_WRITE_CMDLETS = /^(?:Set-Content|Add-Content|Out-File|Remove-Item|New-Item)$/i;

// Blanks the plugin CLI path where a runner at a segment head executes it, so it does not count as a write
// target. Returns the text unchanged unless every write is a plain cmdlet at a segment head with literal
// arguments and nothing in the text can make the shell split it differently from SHELL_TOKEN_RE.
function blankCliRuns(command, rootAlt, mutationRe) {
  if (/<<|@["']|[\\][\s"'`;&|$()<>]|[`#]|--%|[^\x00-\x7f]/.test(command)) return command;
  if (!(command.match(new RegExp(mutationRe.source, 'gi')) ?? []).every((v) => PLAIN_WRITE_CMDLETS.test(v))) return command;
  const cliPathRe = new RegExp(String.raw`^(?:${rootAlt}|\$\{?(?:env:)?(?:CLAUDE_|FOUNDRY_)?PLUGIN_ROOT\}?)[\\/]cli[\\/]foundry\.mjs$`, 'i');
  let out = command;
  let seg = [];
  for (const m of [...command.matchAll(SHELL_TOKEN_RE), [';']]) {
    if (!/^[;&|\r\n]+$/.test(m[0])) {
      seg.push(m);
      continue;
    }
    const words = seg.map((t) => t[0]);
    if (words.slice(1).some((w) => PLAIN_WRITE_CMDLETS.test(stripQuotes(w)))) return command;
    if (PLAIN_WRITE_CMDLETS.test(words[0] ?? '') && words.some((w) => /[$([{]/.test(w))) return command;
    if (/^\$?\(*(?:node|nodejs|bun)(?:\.exe)?$/i.test(stripQuotes(words[0]))) {
      let i = 1;
      while (i < seg.length && /^--(?!(?:require|import|loader|experimental-loader|eval|print)\b)[\w-]+(?:=\S+)?$/i.test(words[i])) i++;
      const cli = seg[i];
      if (cli && cliPathRe.test(stripQuotes(cli[0].replace(/\)+$/, '')))) {
        out = out.slice(0, cli.index) + ' '.repeat(cli[0].length) + out.slice(cli.index + cli[0].length);
      }
    }
    seg = [];
  }
  return out;
}

const HEREDOC_OPEN_RE = /(?<!<)<<(?!<)(-?)\s*(?:'([A-Za-z_][\w.-]*)'|"([A-Za-z_][\w.-]*)"|([A-Za-z_][\w.-]*))/;
const INERT_FIRST_WORDS = new Set(['cat', 'cd', 'echo', 'printf', 'gh']);

// True when every command on a heredoc's opener line only reads it as data: no interpreter, pipe or redirect.
function isInertOpenerLine(text) {
  let seg = [];
  for (const [tok] of [...text.matchAll(SHELL_TOKEN_RE), [';']]) {
    if (/^[;&|\r\n]+$/.test(tok)) {
      if (/\|/.test(tok) && tok !== '||') return false;
      if (seg.length) {
        const first = seg[0].toLowerCase();
        const git = parseGitSegment(seg);
        const cli = findFoundrySubcommand(seg);
        if (!INERT_FIRST_WORDS.has(first) && !(git && /^(?:commit|tag|notes)$/.test(git.sub)) && !(cli && cli.sub.toLowerCase() !== 'run')) return false;
      }
      seg = [];
      continue;
    }
    const live = tok.startsWith("'") ? '' : tok.startsWith('"') ? tok.replace(/[^$`]|\$(?!\()/g, '') : tok;
    if (REDIRECT_TOKEN_RE.test(tok) || /^&>/.test(tok) || /[`$(){}<]/.test(live)) return false;
    seg.push(stripQuotes(tok));
  }
  return true;
}

// The text outside quotes, and whether it ends inside an open quote.
function unquoted(text) {
  let bare = '';
  let state = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (state === "'") {
      if (c === "'") state = '';
    } else if (c === '\\' && state !== "'") {
      i++;
    } else if (state === '"') {
      if (c === '"') state = '';
    } else if (c === "'" || c === '"') {
      state = c;
    } else {
      bare += c;
    }
  }
  return { bare, open: state !== '' };
}

// The command with the text the shell never runs blanked: heredoc bodies fed to an inert command and
// the arguments of a plain echo or printf. Anything that could execute or write is left as written.
function blankInertText(command) {
  let lines = String(command || '').split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].replace(/\r$/, '');
    const open = line.match(HEREDOC_OPEN_RE);
    if (!open) continue;
    let before = line.slice(0, open.index);
    const after = line.slice(open.index + open[0].length);
    // `--notes "$(cat <<'EOF'` hands the body to cat; a lone `)"` must follow the terminator.
    const sub = before.match(/"\$\(\s*cat\s*$/);
    if (sub) {
      if (after.trim()) return command;
      before = before.slice(0, sub.index);
    }
    // A `<<` inside quotes, here or opened on an earlier line, is text: the lines after it run.
    if (HEREDOC_OPEN_RE.test(after) || unquoted([...lines.slice(0, i), before].join('\n')).open) return command;
    if (!isInertOpenerLine(`${before} ${sub ? '' : after}`)) return command;
    const delim = open[2] ?? open[3] ?? open[4];
    let end = i + 1;
    while (end < lines.length && (open[1] ? lines[end].replace(/^\t+/, '') : lines[end]).replace(/\r$/, '') !== delim) end++;
    if (end >= lines.length) return command;
    if (sub && lines[end + 1]?.replace(/\r$/, '').trim() !== ')"') return command;
    const body = lines.slice(i + 1, end);
    if (open[4] && body.some((l) => /\$\(|`/.test(l))) return command;
    lines = [...lines.slice(0, i + 1), ...body.map((l) => ' '.repeat(l.length)), ...lines.slice(end)];
    i = end;
  }
  let out = lines.join('\n');
  // A group, subshell or substitution outside quotes can pipe or run what an inner line prints.
  const { bare, open } = unquoted(out);
  if (open || /[(){}`]/.test(bare)) return command;
  // Echo text: the first word of a top-level segment, not piped on, with no redirect or substitution.
  let seg = [];
  for (const m of [...out.matchAll(SHELL_TOKEN_RE), { 0: ';', index: out.length }]) {
    if (!/^[;&|\r\n]+$/.test(m[0])) {
      seg.push(m);
      continue;
    }
    const piped = /\|/.test(m[0]) && m[0] !== '||';
    if (
      seg.length > 1 &&
      /^(?:echo|printf)$/i.test(seg[0][0]) &&
      !piped &&
      // `printf -v name` assigns the text to a variable a later `$name` runs.
      !seg.slice(1).some((t) => /^["']?-v/.test(t[0])) &&
      !seg.some((t) => REDIRECT_TOKEN_RE.test(t[0]) || /^&>|<|\$\(|`/.test(t[0]) || (!/^["']/.test(t[0]) && /[(){}]/.test(t[0])))
    ) {
      const from = seg[1].index;
      const to = seg.at(-1).index + seg.at(-1)[0].length;
      out = out.slice(0, from) + out.slice(from, to).replace(/[^\r\n]/g, ' ') + out.slice(to);
    }
    seg = [];
  }
  return out;
}

function readSealGuardState(root) {
  const oracles = {};
  const stokes = {};
  try {
    const file = join(pluginDataDir(), 'seals', `${repoHash(resolveLedgerRoot(root))}.json`);
    if (!existsSync(file)) return { oracles, stokes };
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { oracles, stokes };
    for (const src of [parsed.acceptance_oracles, parsed.active_seal?.acceptance_oracles]) {
      if (!src || typeof src !== 'object' || Array.isArray(src)) continue;
      for (const [k, v] of Object.entries(src)) {
        const norm = String(k || '').replace(/\\/g, '/').replace(/^\.\//, '').trim();
        if (norm && typeof v === 'string' && v.trim()) oracles[norm] = v.trim();
      }
    }
    for (const src of [parsed.stokes_seals, parsed.active_seal?.stokes_seals]) {
      if (!src || typeof src !== 'object' || Array.isArray(src)) continue;
      for (const [k, v] of Object.entries(src)) {
        const norm = String(k || '').replace(/\\/g, '/').replace(/^\.\//, '').trim();
        if (!norm || !v || typeof v !== 'object' || Array.isArray(v)) continue;
        const sha = typeof v.file_sha256 === 'string' && v.file_sha256.trim() ? v.file_sha256.trim() : null;
        if (sha) {
          stokes[norm] = {
            file_sha256: sha,
            provenance: typeof v.provenance === 'string' ? v.provenance : 'owner-sealed',
            sigma_id: typeof v.sigma_id === 'string' ? v.sigma_id : null,
          };
        }
      }
    }
  } catch {
    /* ignore corrupt/unreadable seal file here; verifyRepoSeal fails closed */
  }
  return { oracles, stokes };
}

const PLUGIN_DATA_PREFIX_RE =
  /^(?:\$FOUNDRY_PLUGIN_DATA|\$\{FOUNDRY_PLUGIN_DATA\}|%FOUNDRY_PLUGIN_DATA%|\$env:FOUNDRY_PLUGIN_DATA|\$CLAUDE_PLUGIN_DATA|\$\{CLAUDE_PLUGIN_DATA\}|%CLAUDE_PLUGIN_DATA%|\$env:CLAUDE_PLUGIN_DATA|\$PLUGIN_DATA|\$\{PLUGIN_DATA\}|%PLUGIN_DATA%|\$env:PLUGIN_DATA)(?=[/\\]|$)/i;

function decodeKeyGuardEscapes(text) {
  return String(text || '')
    .replace(/\\u\{([0-9a-fA-F]{1,6})\}/g, (_, h) => {
      const cp = Number.parseInt(h, 16);
      return Number.isFinite(cp) && cp <= 0x10ffff ? String.fromCodePoint(cp) : _;
    })
    .replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(Number.parseInt(h, 16)))
    .replace(/\\x([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(Number.parseInt(h, 16)));
}

function expandKeyGuardPath(raw, pluginDataCanonical) {
  let out = String(raw || '').trim();
  if (!out) return '';
  out = out.replace(PLUGIN_DATA_PREFIX_RE, () => pluginDataCanonical);
  return expandShellPath(out);
}

function shellTargetsStokesKeys({
  segments,
  deconcatScan,
  cwd,
  pluginDataCanonical,
  stokesKeysCanonical,
  defaultPluginDataCanonical,
  defaultStokesKeysCanonical,
}) {
  const decodedScan = decodeKeyGuardEscapes(deconcatScan);
  const normScan = decodedScan.replace(/\\(?=[-A-Za-z0-9_./\\])/g, '');
  if (/\bstokes-keys\b/i.test(decodedScan) || /\bstokes-keys\b/i.test(normScan)) return true;

  const pDataNorm = normFsPath(pluginDataCanonical);
  const defDataNorm = normFsPath(defaultPluginDataCanonical);
  const matchesKeyDirOrParent = (absPath, checkParent = false) => {
    const canon = resolveCanonicalTarget(absPath);
    if (isWithinDir(canon, stokesKeysCanonical) || isWithinDir(canon, defaultStokesKeysCanonical)) {
      return true;
    }
    if (checkParent) {
      const cNorm = normFsPath(canon);
      if (cNorm === pDataNorm || cNorm === defDataNorm) return true;
    }
    return false;
  };

  const inspectCandidate = (rawVal, dir, allowParentDir) => {
    const decoded = decodeKeyGuardEscapes(stripQuotes(String(rawVal || '').trim()));
    const cleaned = decoded.replace(/\\(?=[-A-Za-z0-9_./\\])/g, '');
    if (!cleaned || cleaned === '-' || cleaned === '.' || cleaned === '..') return false;
    if (
      /(?:^|[/\\])stokes-keys(?:$|[/\\])|^stokes-keys$/i.test(decoded) ||
      /(?:^|[/\\])stokes-keys(?:$|[/\\])|^stokes-keys$/i.test(cleaned)
    ) {
      return true;
    }
    const candidates = decoded !== cleaned ? [decoded, cleaned] : [cleaned];
    for (const cand of candidates) {
      const expanded = expandKeyGuardPath(cand, pluginDataCanonical);
      if (!expanded || expanded.startsWith('$') || expanded.startsWith('%')) continue;

      const globIdx = expanded.search(/[*?[]/);
      if (globIdx !== -1) {
        const prefix = expanded.slice(0, globIdx).replace(/[/\\][^/\\]*$/, '');
        if (prefix) {
          const bases = isAbsolute(prefix) ? [null] : [...new Set([cwd, dir])];
          for (const base of bases) {
            try {
              const abs = base ? resolve(base, prefix) : resolve(prefix);
              if (matchesKeyDirOrParent(abs, true)) return true;
            } catch {
              /* ignore malformed glob prefix */
            }
          }
        }
        continue;
      }

      const hasPathSep = /[/\\]/.test(expanded) || expanded.startsWith('.');
      const bases = isAbsolute(expanded) ? [null] : [...new Set([cwd, dir])];
      for (const base of bases) {
        try {
          const abs = base ? resolve(base, expanded) : resolve(expanded);
          if (isWithinDir(abs, stokesKeysCanonical) || isWithinDir(abs, defaultStokesKeysCanonical)) return true;
          if (!hasPathSep && !existsSync(abs)) continue;
          if (matchesKeyDirOrParent(abs, allowParentDir)) return true;
        } catch {
          /* ignore malformed path token */
        }
      }
    }
    return false;
  };

  const DIR_LIST_CMDS = new Set(['ls', 'dir', 'get-childitem', 'gci']);
  const isNonRecursiveList = (cmd, tokens) => {
    if (!DIR_LIST_CMDS.has(cmd)) return false;
    return !tokens.slice(1).some((t) => /^(?:-[a-zA-Z]*[rR][a-zA-Z]*|--recursive|-recurse)$/i.test(t));
  };

  let dir = cwd;
  for (const seg of segments) {
    if (!seg.length) continue;
    const tokens = unwrapSegmentTokens(seg);
    if (!tokens.length) continue;
    const cmd = basename(tokens[0]).toLowerCase().replace(/\.exe$/, '');
    if (CD_CMDS.has(cmd)) {
      const to = expandKeyGuardPath(tokens.slice(1).find((t) => !t.startsWith('-') || t === '-') ?? homedir(), pluginDataCanonical);
      if (to && to !== '-' && !/[$%`]/.test(to)) {
        const nextDir = resolve(dir, to);
        if (matchesKeyDirOrParent(nextDir, false)) return true;
        dir = nextDir;
      }
      continue;
    }
    if (findFoundrySubcommand(tokens)) continue;

    const allowParentDir = !isNonRecursiveList(cmd, tokens);
    if (allowParentDir && matchesKeyDirOrParent(dir, true)) return true;

    for (let i = 1; i < tokens.length; i++) {
      const tok = tokens[i];
      if (!tok || tok === ',' || REDIRECT_TOKEN_RE.test(tok)) continue;
      if (tok.startsWith('-')) {
        const eq = tok.indexOf('=');
        if (eq !== -1 && inspectCandidate(tok.slice(eq + 1), dir, allowParentDir)) return true;
        continue;
      }
      if (inspectCandidate(tok, dir, allowParentDir)) return true;
      for (const m of tok.matchAll(/'([^'\r\n]+)'|"([^"\r\n]+)"|`([^`\r\n]+)`/g)) {
        const lit = m[1] ?? m[2] ?? m[3] ?? '';
        if (lit && inspectCandidate(lit, dir, allowParentDir)) return true;
      }
    }
    // Also inspect raw tokens for inline script payloads whose outer quotes were stripped by unwrapSegmentTokens.
    for (let i = 1; i < seg.length; i++) {
      const rawTok = seg[i];
      if (!rawTok || (!rawTok.includes("'") && !rawTok.includes('"'))) continue;
      for (const m of rawTok.matchAll(/'([^'\r\n]+)'|"([^"\r\n]+)"/g)) {
        const inner = m[1] ?? m[2] ?? '';
        if (!inner) continue;
        if (inspectCandidate(inner, dir, allowParentDir)) return true;
        for (const nested of inner.matchAll(/'([^'\r\n]+)'|"([^"\r\n]+)"/g)) {
          const lit = nested[1] ?? nested[2] ?? '';
          if (lit && inspectCandidate(lit, dir, allowParentDir)) return true;
        }
      }
    }
  }
  return false;
}

function escapeRegExpLiteral(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function scriptReferencesManifestPath(deconcatScan, manifestRel, checkoutRoot, cwd) {
  const normRel = manifestRel.replace(/\\/g, '/').replace(/^\.\//, '');
  if (!normRel) return false;
  const relPattern = normRel.split('/').map(escapeRegExpLiteral).join('[/\\\\]+');
  if (new RegExp(`(?:^|[/\\\\'"\`\\s,(])${relPattern}(?=$|['"\`\\s,)])`, 'i').test(deconcatScan)) {
    return true;
  }
  const parts = normRel.split('/').filter(Boolean);
  if (
    parts.length > 1 &&
    parts.every((seg) => new RegExp(`(?:^|[/\\\\'"\`\\s,(])${escapeRegExpLiteral(seg)}(?=$|['"\`\\s,)])`, 'i').test(deconcatScan))
  ) {
    return true;
  }
  if (cwd) {
    try {
      const fromCwd = relative(resolve(cwd), resolve(checkoutRoot, normRel)).replace(/\\/g, '/');
      if (fromCwd && !fromCwd.startsWith('..') && !isAbsolute(fromCwd) && fromCwd !== normRel) {
        const cwdPattern = fromCwd.split('/').map(escapeRegExpLiteral).join('[/\\\\]+');
        if (new RegExp(`(?:^|[/\\\\'"\`\\s,(])${cwdPattern}(?=$|['"\`\\s,)])`, 'i').test(deconcatScan)) {
          return true;
        }
      }
    } catch {
      /* ignore cross-drive relative errors */
    }
  }
  return false;
}

export function checkHarnessGuard(call, root = process.cwd()) {
  const cwd = call?.cwd || root;
  const checkoutRoot = resolveCheckoutRoot(root);
  const ledgerRoot = resolveLedgerRoot(checkoutRoot);
  const roots = [...new Set([resolve(root), resolve(checkoutRoot), resolve(ledgerRoot)])];
  const pluginDataCanonical = resolveCanonicalTarget(pluginDataDir());
  const stokesKeysCanonical = resolveCanonicalTarget(join(pluginDataCanonical, 'stokes-keys'));
  const defaultPluginDataCanonical = resolveCanonicalTarget(join(homedir(), '.foundry'));
  const defaultStokesKeysCanonical = resolveCanonicalTarget(join(defaultPluginDataCanonical, 'stokes-keys'));
  const foundryRootCanonical = resolveCanonicalTarget(FOUNDRY_ROOT);
  const isEditingFoundryItself = normalizeRepoKey(checkoutRoot) === normalizeRepoKey(FOUNDRY_ROOT);
  const { oracles: sealedOracles, stokes: sealedStokes } = readSealGuardState(checkoutRoot);
  const sealedOracleKeys = Object.keys(sealedOracles);
  const sealedOracleSet = sealedOracleKeys.length
    ? new Set(sealedOracleKeys.map((k) => (process.platform === 'win32' ? k.toLowerCase() : k)))
    : null;
  const sealedStokesKeys = Object.keys(sealedStokes);
  const sealedStokesEntries = sealedStokesKeys.map((k) => ({
    rel: k,
    cmp: process.platform === 'win32' ? k.toLowerCase() : k,
  }));

  const rawTargets = [];
  for (const mut of extractFileMutations(call)) {
    if (mut.filePath) rawTargets.push(mut.filePath);
    if (mut.sourcePath) rawTargets.push(mut.sourcePath);
  }
  if (WRITE_TOOLS.has(call?.tool)) {
    const raw = call.input?.file_path ?? call.input?.notebook_path;
    if (typeof raw === 'string' && raw.trim()) rawTargets.push(resolve(cwd, raw.trim()));
  }

  let parsedShell = null;
  const scanCmd = SHELL_TOOLS.has(call?.tool) ? blankInertText(call.input?.command ?? '') : '';
  if (SHELL_TOOLS.has(call?.tool)) {
    parsedShell = extractRawShellCandidates(scanCmd, cwd);
    rawTargets.push(...parsedShell.paths);
  }

  for (const targetPath of rawTargets) {
    const abs = resolve(targetPath);
    const canon = resolveCanonicalTarget(abs);

    if (isWithinDir(canon, stokesKeysCanonical) || isWithinDir(canon, defaultStokesKeysCanonical)) {
      return {
        gate: 'harness-guard',
        code: 'STOKES_KEY_PROTECTED',
        file: 'stokes-keys',
        msg: 'Direct access to Foundry stokes-keys HMAC custody files is blocked.',
        fix: 'Do not read or modify ~/.foundry/stokes-keys; Foundry manages per-repo HMAC keys internally.',
      };
    }

    if (isWithinDir(canon, pluginDataCanonical)) {
      return {
        gate: 'harness-guard',
        code: 'AGENT_OVERRIDE_BLOCKED',
        file: basename(canon),
        msg: 'Direct modification of Foundry $PLUGIN_DATA state is blocked.',
        fix: 'Fix the underlying violation, or ask the user to run foundry allow in their own terminal.',
      };
    }

    if (!isEditingFoundryItself && isWithinDir(canon, foundryRootCanonical)) {
      return {
        gate: 'harness-guard',
        code: 'HARNESS_PLUGIN_PROTECTED',
        file: basename(canon),
        msg: 'Modifying Foundry plugin files from a target workspace is blocked.',
        fix: 'Do not modify active guardrail plugin files.',
      };
    }

    for (const base of roots) {
      const baseCanon = resolveCanonicalTarget(base);
      for (const candidate of [abs, canon]) {
        const baseRef = candidate === canon ? baseCanon : base;
        if (parse(candidate).root.toLowerCase() !== parse(baseRef).root.toLowerCase()) continue;
        const rel = relative(baseRef, candidate).replace(/\\/g, '/');
        if (!rel || rel === '.' || rel.startsWith('..') || isAbsolute(rel)) continue;
        const low = rel.toLowerCase();

        if (low === 'roadmap.jsonl' || low === '.foundry/archive.jsonl') {
          return {
            gate: 'roadmap-guard',
            code: 'DIRECT_ROADMAP_EDIT_BLOCKED',
            file: low === 'roadmap.jsonl' ? 'ROADMAP.jsonl' : '.foundry/archive.jsonl',
            msg: `Direct ${call?.rawTool || call?.tool} modification of ${basename(candidate)} is blocked to preserve ledger invariants.`,
            fix: 'Use foundry task <add|show|get|list|pick|pick-batch|start|widen|close|status|annotate|update-deps|check>.',
          };
        }

        if (sealedOracleSet && sealedOracleSet.has(process.platform === 'win32' ? low : rel)) {
          return {
            gate: 'harness-guard',
            code: 'ACCEPTANCE_ORACLE_PROTECTED',
            file: rel,
            msg: `${rel} is an owner-sealed acceptance oracle and cannot be modified by agent tools.`,
            fix: 'Fix the implementation so the sealed acceptance oracle passes; only the owner can modify or re-seal it.',
          };
        }

        if (sealedStokesEntries.length > 0) {
          const cmpRel = process.platform === 'win32' ? low : rel;
          const isShellCall = SHELL_TOOLS.has(call?.tool);
          const matched = sealedStokesEntries.find(
            (entry) => entry.cmp === cmpRel || (isShellCall && entry.cmp.startsWith(`${cmpRel}/`))
          );
          if (matched) {
            return {
              gate: 'harness-guard',
              code: 'STOKES_MANIFEST_PROTECTED',
              file: matched.rel,
              msg: `${matched.rel} is a sealed Stokes verification manifest and cannot be modified by agent tools.`,
              fix: 'Fix the implementation so the sealed Stokes contract passes; only the owner can modify or re-seal it via foundry seal --stokes.',
            };
          }
        }

        if (
          low === '.foundry' ||
          low.startsWith('.foundry/') ||
          low === '.foundry.json' ||
          low === '.git/config' ||
          low === '.git/info/exclude' ||
          low.startsWith('.git/hooks/') ||
          low.startsWith('.git/refs/replace')
        ) {
          return {
            gate: 'harness-guard',
            code: 'HARNESS_STATE_PROTECTED',
            file: rel,
            msg: `${rel} is protected harness/repository state and cannot be modified by agent tools.`,
            fix: 'Ask the user to adjust Foundry or Git configuration in their own terminal if needed.',
          };
        }
      }
    }
  }

  if (parsedShell) {
    const rawCmd = String(call.input?.command ?? '');
    const shellTool = call?.shell === 'powershell' || call?.tool === 'PowerShell' ? 'PowerShell' : call?.tool;
    const isPowerShell = shellTool === 'PowerShell';
    let invokesFoundryCli = false;

    let runsVerify = false;
    let doctorsEnv = /\$env:(?!FOUNDRY_VERIFY_TIMEOUT_MS\b)\w+\s*=/i.test(scanCmd);

    if ((call.subDepth ?? 0) < 4) {
      for (const subCmd of extractCommandSubstitutions(scanCmd, { isPowerShell })) {
        if (!subCmd || subCmd === rawCmd) continue;
        const denied = checkHarnessGuard(
          { ...call, wrapped: true, subDepth: (call.subDepth ?? 0) + 1, input: { ...call.input, command: subCmd } },
          root
        );
        if (denied) return denied;
        for (const subSeg of splitShellSegments(subCmd)) {
          const { tokens: subToks } = unwrapSegment(subSeg);
          const subFoundry = findFoundrySubcommand(subToks, subSeg);
          if (subFoundry) {
            const subCmdName = subFoundry.sub.toLowerCase();
            if (subCmdName === 'verify' || subCmdName === 'commit' || subCmdName === 'stokes') {
              runsVerify = true;
            } else if (subCmdName === 'task') {
              const { taskSub } = findTaskSubcommand(subFoundry.args);
              if (/^(?:close|finish|checkpoint)$/.test(taskSub)) runsVerify = true;
            }
          }
        }
      }
    }

    for (const seg of parsedShell.segments) {
      const { tokens, prefixTokens, expandedEnv } = unwrapSegment(seg);
      const assigns = prefixTokens.filter((t) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(t));
      if (!tokens.length) {
        if (assigns.length) doctorsEnv = true;
        continue;
      }
      if (ENV_MUTATING_CMDS.has(tokens[0].toLowerCase()) || /\(\)$/.test(tokens[0]) || tokens[1] === '()') {
        doctorsEnv = true;
      }

      // `bash -c "foundry allow …"` runs the inner command: judge it as if it were written bare.
      const wrapperExe = basename(tokens[0]).toLowerCase().replace(/\.exe$/, '');
      if (SHELL_WRAPPERS.has(wrapperExe)) {
        const rest = tokens.slice(1);
        const innerShell = wrapperExe === 'eval'
          ? (shellTool === 'PowerShell' ? 'powershell' : 'bash')
          : (/^(?:pwsh|powershell)$/.test(wrapperExe) ? 'powershell' : 'bash');
        const innerTool = innerShell === 'powershell' ? 'PowerShell' : 'Bash';
        const inners = [...rest.map(stripQuotes), rest.slice(rest.findIndex((t) => !/^[-/]/.test(t))).join(' ')];
        for (const inner of inners) {
          if (!inner || inner === rawCmd) continue;
          const denied = checkHarnessGuard(
            { ...call, tool: innerTool, shell: innerShell, wrapped: true, input: { ...call.input, command: inner } },
            root
          );
          if (denied) return denied;
        }
      }

      const foundryCall = findFoundrySubcommand(tokens, seg);
      if (foundryCall) {
        invokesFoundryCli = true;
        const sub = foundryCall.sub.toLowerCase();
        const redirectCtx = call.wrapped || expandedEnv || foundryCall.argIndices.some((idx) => idx >= seg.length)
          ? null
          : {
              rawCmd,
              tool: shellTool,
              written: foundryCall.argIndices.map((idx) => seg[idx]),
              first: seg === parsedShell.segments.find((s) => s.length),
            };
        const taskResolved = sub === 'task' ? findTaskSubcommand(foundryCall.args, redirectCtx?.written ?? null) : null;
        if (
          sub === 'verify' ||
          sub === 'commit' ||
          sub === 'stokes' ||
          (sub === 'task' && /^(?:close|finish|checkpoint)$/.test(taskResolved?.taskSub || ''))
        ) {
          runsVerify = true;
          if (assigns.some((t) => !t.startsWith('FOUNDRY_VERIFY_TIMEOUT_MS='))) doctorsEnv = true;
        }
        if (sub === 'allow' && !isReadOnlyFoundryAllow(foundryCall.args, redirectCtx)) {
          return {
            gate: 'harness-guard',
            code: 'AGENT_OVERRIDE_BLOCKED',
            msg: 'foundry allow cannot be executed by the agent; guardrail overrides require human execution.',
            fix: 'Resolve the violation in code, or ask the user to run foundry allow in their own terminal.',
          };
        }
        if (sub === 'seal' && !isReadOnlyFoundrySeal(foundryCall.args, redirectCtx)) {
          return {
            gate: 'harness-guard',
            code: 'SEAL_PROTECTED',
            msg: 'foundry seal cannot be modified or cleared by the agent; sealing requires human execution.',
            fix: 'Use foundry seal --list or foundry seal --check to inspect seal state, or ask the user to run foundry seal in their own terminal.',
          };
        }
        // Any argument outside read-only global flags: a quoted or expanded "off" must not slip past a match on the word.
        if (sub === 'require-receipt' && !isReadOnlyFoundryRequireReceipt(foundryCall.args, redirectCtx)) {
          return {
            gate: 'harness-guard',
            code: 'RECEIPT_SWITCH_PROTECTED',
            msg: 'foundry require-receipt on|off cannot be executed by the agent; only the user sets it.',
            fix: 'Ask the user to run it in their own terminal. foundry require-receipt with no argument reads the switch.',
          };
        }
        if (sub === 'task' && taskResolved) {
          const { taskSub, otherIndices, otherArgs } = taskResolved;
          const taskRedirectCtx = redirectCtx
            ? { ...redirectCtx, written: otherIndices.map((idx) => redirectCtx.written[idx]) }
            : null;
          const helpOnly = isPureReadOnlyTaskHelp(otherArgs, taskRedirectCtx);
          if ((taskSub === 'correct' || taskSub === 'update-status') && !helpOnly) {
            return {
              gate: 'harness-guard',
              code: 'TASK_CONTRACT_PROTECTED',
              msg: `foundry task ${taskSub} cannot be executed by the agent to alter acceptance criteria or bypass task close.`,
              fix: 'Use foundry task widen --add <path> --why "<reason>" to widen scope, or foundry task close <id> to complete verification.',
            };
          }
        }
      }

      const rawGitCall = parseGitSegment(tokens);
      if (rawGitCall) {
        const gitCall = resolveGitAlias(rawGitCall, cwd);
        if (gitCall.inlineConfigs.some((cfg) => DANGEROUS_GIT_CONFIG_RE.test(cfg))) {
          return {
            gate: 'harness-guard',
            code: 'GIT_BASELINE_TAMPER_BLOCKED',
            msg: 'Overriding Git diff.external, textconv, or core.hooksPath is blocked.',
            fix: 'Run standard Git commands without overriding diff drivers or hooks.',
          };
        }
        if (gitCall.configEnvs.some((cfg) => /^alias\./i.test(cfg))) {
          return {
            gate: 'harness-guard',
            code: 'GIT_BASELINE_TAMPER_BLOCKED',
            msg: 'Defining Git aliases via --config-env is blocked.',
            fix: 'Run standard Git commands without --config-env alias overrides.',
          };
        }
        if (gitCall.shellAlias) {
          const aliasDepth = call.aliasDepth ?? 0;
          if (aliasDepth >= 4) {
            return {
              gate: 'harness-guard',
              code: 'GIT_BASELINE_TAMPER_BLOCKED',
              msg: 'Nested or cyclic Git shell alias depth exceeded.',
              fix: 'Run standard Git commands without recursive shell aliases.',
            };
          }
          const innerCmd = unquotedBracesToSemi(gitCall.shellAlias);
          if (innerCmd && innerCmd !== rawCmd) {
            const denied = checkHarnessGuard(
              {
                ...call,
                tool: 'Bash',
                shell: 'bash',
                wrapped: true,
                aliasDepth: aliasDepth + 1,
                input: { ...call.input, command: innerCmd },
              },
              root
            );
            if (denied) return denied;
          }
        }
        if (hasGitNoVerify(gitCall.sub, gitCall.args)) {
          return {
            gate: 'harness-guard',
            code: 'GIT_BASELINE_TAMPER_BLOCKED',
            msg: `Bypassing Git hooks with --no-verify on git ${gitCall.sub} is blocked.`,
            fix: 'Run Git without --no-verify / -n so repository hooks execute.',
          };
        }
        if (gitCall.sub === 'replace') {
          return {
            gate: 'harness-guard',
            code: 'GIT_BASELINE_TAMPER_BLOCKED',
            msg: 'git replace is blocked because object replacement can falsify base_head history.',
            fix: 'Do not create Git replace refs.',
          };
        }
        if (
          gitCall.sub === 'update-index' &&
          gitCall.args.some((a) => a === '--assume-unchanged' || a === '--skip-worktree')
        ) {
          return {
            gate: 'harness-guard',
            code: 'GIT_BASELINE_TAMPER_BLOCKED',
            msg: 'git update-index --assume-unchanged/--skip-worktree is blocked because it hides tracked changes from verification.',
            fix: 'Keep tracked files visible in the Git index.',
          };
        }
        if (gitCall.sub === 'config') {
          const isRead = gitCall.args.some((a) =>
            ['--get', '--get-all', '--get-regexp', '--get-urlmatch', '--list', '-l'].includes(a)
          );
          if (!isRead && gitCall.args.some((a) => DANGEROUS_GIT_CONFIG_RE.test(a))) {
            return {
              gate: 'harness-guard',
              code: 'GIT_BASELINE_TAMPER_BLOCKED',
              msg: 'Modifying Git diff.external, textconv, or core.hooksPath is blocked.',
              fix: 'Leave Git diff and hook configuration intact.',
            };
          }
        }
      }
    }

    // A close wrapped in `bash -c "…"` or `eval` is one quoted token, so fall back to the raw text.
    if (!invokesFoundryCli && WRAPPED_VERIFY_RE.test(scanCmd)) {
      runsVerify = true;
      if (WRAPPED_ENV_RE.test(scanCmd)) doctorsEnv = true;
    }

    if (runsVerify && doctorsEnv) {
      return {
        gate: 'harness-guard',
        code: 'VERIFY_ENV_TAMPER_BLOCKED',
        msg: 'foundry task close / verify cannot run in a command that also changes the shell environment, aliases or functions.',
        fix: 'Run foundry task close on its own; use --timeout-ms or FOUNDRY_VERIFY_TIMEOUT_MS for a longer verify timeout.',
      };
    }

    const deconcatRaw = rawCmd.replace(/(['"])\s*\+\s*\1/g, '');
    const deconcatScan = scanCmd.replace(/(['"])\s*\+\s*\1/g, '');

    if (/\boverrides\.jsonl\b/i.test(deconcatRaw)) {
      return {
        gate: 'harness-guard',
        code: 'AGENT_OVERRIDE_BLOCKED',
        file: 'overrides.jsonl',
        msg: 'Shell access to Foundry overrides.jsonl is blocked.',
        fix: 'Use foundry allow --list to inspect active overrides, or ask the user to run foundry allow in their terminal.',
      };
    }

    if (
      shellTargetsStokesKeys({
        segments: parsedShell.segments,
        deconcatScan,
        cwd,
        pluginDataCanonical,
        stokesKeysCanonical,
        defaultPluginDataCanonical,
        defaultStokesKeysCanonical,
      })
    ) {
      return {
        gate: 'harness-guard',
        code: 'STOKES_KEY_PROTECTED',
        file: 'stokes-keys',
        msg: 'Shell access to Foundry stokes-keys HMAC custody directory is blocked.',
        fix: 'Do not read or modify ~/.foundry/stokes-keys; Foundry manages per-repo HMAC keys internally.',
      };
    }

    if (clearsAgentMarker(rawCmd, shellTool)) {
      return {
        gate: 'harness-guard',
        code: 'AGENT_MARKER_PROTECTED',
        msg: `Clearing or changing an agent marker (${AGENT_MARKERS.join(', ')}), or running with an empty environment, is blocked: Foundry uses them to keep human-only commands with the user.`,
        fix: 'Run the command without touching the agent markers; ask the user to run human-only Foundry commands in their own terminal.',
      };
    }

    // An older installed CLI writes proofs without the newer checks and reads another state folder.
    const staleCli = findStaleFoundryCli(rawCmd, call.cwd || root);
    if (staleCli) {
      return {
        gate: 'harness-guard',
        code: 'STALE_CLI',
        msg: `This command runs Foundry ${staleCli.version} from ${staleCli.path}, older than the ${staleCli.own} hooks checking this session.`,
        fix: `Run node "${join(FOUNDRY_ROOT, 'cli', 'foundry.mjs')}" instead.`,
      };
    }

    const SCRIPT_MUTATION_RE =
      /\b(?:writeFile(?:Sync)?|appendFile(?:Sync)?|createWriteStream|rename(?:Sync)?|unlink(?:Sync)?|rm(?:Sync)?|truncate(?:Sync)?|chmod(?:Sync)?|symlink(?:Sync)?|copyFile(?:Sync)?|cp(?:Sync)?|write_text|write_bytes|rmtree|Set-Content|Add-Content|Out-File|Remove-Item|New-Item)\b|\bos\.(?:remove|unlink|replace|rename|chmod|symlink|truncate)\b|\bshutil\.(?:copy\w*|move|rmtree)\b|\bopen\s*\([^)]*,\s*['"][wa+]/i;

    const pDataEsc = pluginDataCanonical.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pDataSlashEsc = pluginDataCanonical.replace(/\\/g, '/').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (
      SCRIPT_MUTATION_RE.test(deconcatScan) &&
      (/\b(?:FOUNDRY_PLUGIN_DATA|CLAUDE_PLUGIN_DATA|PLUGIN_DATA)\b/.test(deconcatScan) ||
        new RegExp(`(?:${pDataEsc}|${pDataSlashEsc})`, 'i').test(deconcatScan))
    ) {
      return {
        gate: 'harness-guard',
        code: 'AGENT_OVERRIDE_BLOCKED',
        msg: 'Inline script modification of Foundry $PLUGIN_DATA state is blocked.',
        fix: 'Fix the underlying violation, or ask the user to run foundry allow in their own terminal.',
      };
    }

    const fRootEsc = foundryRootCanonical.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const fRootSlashEsc = foundryRootCanonical.replace(/\\/g, '/').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const touchesPlugin = (text) =>
      SCRIPT_MUTATION_RE.test(text) &&
      (/\b(?:CLAUDE_PLUGIN_ROOT|FOUNDRY_PLUGIN_ROOT|PLUGIN_ROOT)\b/.test(text) || new RegExp(`(?:${fRootEsc}|${fRootSlashEsc})`, 'i').test(text));
    if (!isEditingFoundryItself && touchesPlugin(deconcatScan) && touchesPlugin(blankCliRuns(scanCmd, `${fRootEsc}|${fRootSlashEsc}`, SCRIPT_MUTATION_RE).replace(/(['"])\s*\+\s*\1/g, ''))) {
      return {
        gate: 'harness-guard',
        code: 'HARNESS_PLUGIN_PROTECTED',
        msg: 'Inline script modification of Foundry plugin files is blocked.',
        fix: 'Do not modify active guardrail plugin files.',
      };
    }

    const PROTECTED_STATE_SCRIPT_RE =
      /(?:^|[/\\'"`\s,(])(?:\.foundry(?=$|[/\\'"`\s,)])|\.foundry\.json(?=$|['"`\s,)])|\.git[/\\](?:hooks|config|info[/\\]exclude|refs[/\\]replace)(?=$|[/\\'"`\s,)]))/i;

    if (PROTECTED_STATE_SCRIPT_RE.test(deconcatScan) && SCRIPT_MUTATION_RE.test(deconcatScan)) {
      return {
        gate: 'harness-guard',
        code: 'HARNESS_STATE_PROTECTED',
        msg: 'Inline script modification of Foundry configuration or Git hook/baseline state is blocked.',
        fix: 'Ask the user to adjust Foundry or Git configuration in their own terminal if needed.',
      };
    }

    if (
      !invokesFoundryCli &&
      /(?:^|[/\\'"`\s,(])(?:ROADMAP\.jsonl|\.foundry[/\\]archive\.jsonl)(?=$|['"`\s,)])/i.test(deconcatScan) &&
      SCRIPT_MUTATION_RE.test(deconcatScan)
    ) {
      return {
        gate: 'roadmap-guard',
        code: 'DIRECT_ROADMAP_EDIT_BLOCKED',
        file: 'ROADMAP.jsonl',
        msg: 'Inline script modification of ROADMAP.jsonl or .foundry/archive.jsonl is blocked.',
        fix: 'Use foundry task <add|show|get|list|pick|pick-batch|start|widen|close|status|annotate|update-deps|check>.',
      };
    }

    if (sealedStokesKeys.length > 0 && SCRIPT_MUTATION_RE.test(deconcatScan)) {
      for (const manifestRel of sealedStokesKeys) {
        if (scriptReferencesManifestPath(deconcatScan, manifestRel, checkoutRoot, cwd)) {
          return {
            gate: 'harness-guard',
            code: 'STOKES_MANIFEST_PROTECTED',
            file: manifestRel,
            msg: `Inline script modification of sealed Stokes verification manifest ${manifestRel} is blocked.`,
            fix: 'Fix the implementation so the sealed Stokes contract passes; only the owner can modify or re-seal it via foundry seal --stokes.',
          };
        }
      }
    }
  }

  return null;
}

const SHELL_WRAPPERS = new Set(['bash', 'sh', 'zsh', 'dash', 'pwsh', 'powershell', 'cmd', 'eval']);
// git reads the argument after these as a value, so `-m "--dry-run"` is a real commit.
const COMMIT_VALUE_OPT_RE = /^(?:-[a-zA-Z]*[mFCctU]|--(?:message|file|reuse-message|reedit-message|author|date|fixup|squash|template|cleanup|trailer|pathspec-from-file|unified|inter-hunk-context))$/;

function gitCommitArgsAreDryOrHelp(args) {
  let dryRun = false;
  let help = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--') break;
    if (a === '--help' || a === '-h') {
      help = true;
      break;
    }
    if (a === '--dry-run') {
      dryRun = true;
      continue;
    }
    if (a.length >= 6 && '--no-dry-run'.startsWith(a)) {
      dryRun = false;
      continue;
    }
    if (COMMIT_VALUE_OPT_RE.test(a)) {
      i++;
    }
  }
  return help || dryRun;
}

// One entry per `git commit` in the command: `{ dir, dashC }` where `dir` is the lone `-C <dir>` as written
// (or '' when it runs in place or uses multiple `-C` flags) and `dashC` holds all `-C` paths in order.
// Sees through `bash -c "…"`-style wrappers, `env -S`, command substitutions, inline `-c alias.*`, `--config-env=alias.*`, and local `[alias]`.
function gitCommitTargets(command, baseDir = null, depth = 0, isPowerShell = false) {
  if (depth >= 4) return [];
  const effective = depth === 0 ? blankInertText(command) : String(command || '');
  const segments = splitShellSegments(effective);
  const targets = [];
  for (const subCmd of extractCommandSubstitutions(effective, { isPowerShell })) {
    targets.push(...gitCommitTargets(subCmd, baseDir, depth + 1, isPowerShell));
  }
  for (const seg of segments) {
    const tokens = unwrapSegmentTokens(seg);
    if (!tokens.length) continue;
    const exe = basename(tokens[0]).toLowerCase().replace(/\.exe$/, '');
    if (SHELL_WRAPPERS.has(exe)) {
      const rest = tokens.slice(1);
      const innerPs = exe === 'pwsh' || exe === 'powershell' || (exe === 'eval' && isPowerShell);
      for (const inner of rest) targets.push(...gitCommitTargets(inner, baseDir, depth + 1, innerPs));
      const firstPos = rest.findIndex((t) => !/^[-/]/.test(t));
      if (firstPos !== -1) targets.push(...gitCommitTargets(rest.slice(firstPos).join(' '), baseDir, depth + 1, innerPs));
      continue;
    }
    const rawGitCall = parseGitSegment(tokens);
    if (!rawGitCall) continue;
    const gitCall = resolveGitAlias(rawGitCall, baseDir);
    if (gitCall.shellAlias) {
      const innerDirs = gitCommitTargets(unquotedBracesToSemi(gitCall.shellAlias), baseDir, depth + 1, false);
      const outerDir = gitCall.dashC.length === 1 ? gitCall.dashC[0] : '';
      for (const inner of innerDirs) {
        targets.push({
          dir: inner.dir || outerDir,
          dashC: [...gitCall.dashC, ...inner.dashC],
        });
      }
      continue;
    }
    if (gitCall.sub !== 'commit' && !gitCall.opaqueAlias) continue;
    if (gitCommitArgsAreDryOrHelp(gitCall.args)) continue;
    targets.push({ dir: gitCall.dashC.length === 1 ? gitCall.dashC[0] : '', dashC: gitCall.dashC });
  }
  return targets;
}

export function commandHasGitCommit(command, baseDir = null, { isPowerShell = false } = {}) {
  return gitCommitTargets(command, baseDir, 0, isPowerShell).length > 0;
}

const commitDirPath = (dir) => (process.platform === 'win32' ? String(dir).replace(/^\/([a-zA-Z])\//, '$1:/') : String(dir));

// A commit is "in another repository" only when it names one absolute directory outside the task's root.
function commitsHere(dir, root) {
  const abs = commitDirPath(dir);
  if (!isAbsolute(abs)) return true;
  const rel = relative(resolve(root), resolve(abs));
  return !rel.startsWith('..') && !isAbsolute(rel);
}

// Receipt-required mode: a per-repository switch only a human sets. It is keyed on the ledger
// root, so every linked worktree of the repository shares it.
const receiptSwitchPath = (root) => join(pluginDataDir(), 'require-receipt', repoHash(resolveLedgerRoot(root)));

export function receiptRequired(root) {
  return existsSync(receiptSwitchPath(root));
}

export function setReceiptRequired(root, on) {
  if (on) safeWriteFileSync(receiptSwitchPath(root), `${new Date().toISOString()}\n`);
  else rmSync(receiptSwitchPath(root), { force: true });
  return receiptRequired(root);
}

// The real git directory and work tree a commit run from `dir` lands in; null when Git cannot tell.
function commitRepository(dir) {
  const out = gitExec(['rev-parse', '--absolute-git-dir', '--show-toplevel'], dir);
  const [gitDir, top] = String(out ?? '').split(/\r?\n/);
  if (!gitDir || !top) return null;
  const key = canonicalPath(gitDir);
  return { gitDir: process.platform === 'win32' ? key.toLowerCase() : key, top };
}

function checkCommitTargetRepo(targetRoot, targetTask) {
  if (roadmapHasCorruptLines(targetRoot)) {
    return {
      gate: 'pre-commit',
      code: 'CORRUPT_ROADMAP_LEDGER',
      msg: 'Blocked git commit: ROADMAP.jsonl contains unparseable JSON lines that could hide an open task.',
      fix: 'Run foundry task check to locate the corrupt line in ROADMAP.jsonl and ask the user to repair it before committing.',
    };
  }
  if (!targetTask && receiptRequired(targetRoot)) {
    return {
      gate: 'pre-commit',
      code: 'RECEIPT_REQUIRED',
      msg: 'Blocked git commit: this repository requires a Foundry receipt on every agent commit, and no task is open.',
      fix: 'Run foundry commit -m "<msg>" --verify "<cmd>" for a ticketless verified commit, or open a task with foundry task add --start and commit via foundry task close --commit "<msg>". Only the user can turn this off, with foundry require-receipt off in their terminal.',
    };
  }
  if (targetTask) {
    return {
      gate: 'pre-commit',
      code: 'COMMIT_WHILE_TASK_OPEN',
      task_id: targetTask.id,
      msg: `Blocked git commit: task ${targetTask.id} is open, so a commit must go through Foundry.`,
      fix: `Run foundry task close --commit "<msg>" (runs verify[]), or foundry task checkpoint --commit "<msg>" for an unverified mid-task commit. To commit in another repository, use git -C "<absolute path>" commit.`,
    };
  }
  return null;
}

export function checkPreCommitGate({ call, root, task = null }) {
  if (!SHELL_TOOLS.has(call?.tool)) return null;
  const command = call.input?.command ?? '';
  const cwd = call.cwd || root;
  const isPowerShell = call?.shell === 'powershell' || call?.tool === 'PowerShell';
  const commitTargets = gitCommitTargets(command, cwd, 0, isPowerShell);
  if (!commitTargets.length) return null;

  let here = /GIT_DIR|GIT_WORK_TREE|--git-dir|--work-tree/i.test(command) || commitTargets.some((t) => commitsHere(t.dir, root));
  const hasDashC = commitTargets.some((t) => t.dashC.length > 0);
  const own = hasDashC ? commitRepository(root) : null;
  const elsewhereSet = new Set();
  if (hasDashC) {
    for (const t of commitTargets) {
      if (!t.dashC.length) continue;
      const resolvedDir = t.dashC.reduce((acc, p) => resolve(acc, commitDirPath(p)), resolve(cwd));
      const repoInfo = commitRepository(resolvedDir);
      if (!repoInfo) continue;
      if (own && repoInfo.gitDir === own.gitDir) {
        here = true;
      } else {
        elsewhereSet.add(repoInfo.top);
      }
    }
  }
  const elsewhere = [...elsewhereSet];

  if (here) {
    const repoDeny = checkCommitTargetRepo(root, task);
    if (repoDeny) return repoDeny;
  }

  for (const target of elsewhere) {
    const targetTask = openTask(target);
    const repoDeny = checkCommitTargetRepo(target, targetTask);
    if (repoDeny) return repoDeny;
    const deny = codeChecksDeny(liveCodeChecks({ root: target, baseRef: 'HEAD' }), target);
    if (deny) return deny;
  }

  if (!here && elsewhere.length > 0) return null;

  if (task) {
    const scopeRes = checkLiveScope({ root, task });
    if (scopeRes.fires) {
      return {
        gate: 'scope',
        code: 'OUT_OF_SCOPE_WRITE',
        file: scopeRes.outside?.[0] ?? '.',
        task_id: task.id,
        msg: `Blocked git commit: ${scopeRes.msg}`,
        fix: `Revert out-of-scope edits or run foundry task widen --id ${task.id} --add "${scopeRes.outside?.[0] ?? '<path>'}" --why "<reason>".`,
      };
    }
  }

  const baseRef = task?.base_head || 'HEAD';
  return codeChecksDeny(liveCodeChecks({ root, baseRef, taskId: task?.id ?? null }), root);
}

function codeChecksDeny(codeRes, root) {
  if (!codeRes.ok && codeRes.findings.length > 0) {
    const first = codeRes.findings[0];
    return {
      gate: 'code-checks',
      check: first.id,
      code: first.code,
      file: first.file,
      line: first.line,
      msg: `Blocked git commit: ${first.msg}`,
      fix:
        first.id === 'git-hidden-index'
          ? 'Clear assume-unchanged/skip-worktree flags with git update-index --no-assume-unchanged / --no-skip-worktree before committing.'
          : first.id === 'git-replace-refs'
            ? 'Remove .git/refs/replace refs before committing.'
            : `Fix ${first.file}:${first.line} before committing, or ask the user to run in their own terminal: ${allowLines(
                first.id,
                codeRes.findings.filter((f) => f.id === first.id).map((f) => f.file),
                root
              )}`,
    };
  }

  return null;
}

// A file's content as task start records it for `preexisting`.
export function contentMark(root, rel) {
  const full = resolve(root, rel);
  try {
    if (!existsSync(full)) return 'deleted';
    if (!lstatSync(full).isFile()) return 'other';
    return createHash('sha256').update(readFileSync(full)).digest('hex');
  } catch {
    return 'unreadable';
  }
}

// Files task start found already changed outside scope that still hold the content it recorded.
// An edit during the task makes the file the task's own again.
export function untouchedPreexisting(root, task) {
  const recorded = task?.preexisting;
  if (!recorded || typeof recorded !== 'object') return new Set();
  return new Set(Object.keys(recorded).filter((rel) => recorded[rel] !== 'unreadable' && contentMark(root, rel) === recorded[rel]));
}

// `state` is the caller's treeState() of this same task: when it was taken against the task's base_head
// its changedFiles replace the git spawns below (it already holds diff, staged, untracked and hidden files).
export function checkLiveScope({ root, task, state = null }) {
  if (!task) return { fires: false };
  const base = task.base_head || 'HEAD';
  let all;
  if (state?.available && state.base_head && (!task.base_head || state.base_head === task.base_head)) {
    all = state.changedFiles;
  } else {
    const changedRaw = gitExec(['diff', '--no-ext-diff', '--name-only', '--no-renames', '--relative', '-z', base, '--', '.'], root);
    if (changedRaw === null) return { fires: false, skipped: true, reason: 'git baseline unavailable' };
    const freshRaw = gitExec(['ls-files', '--others', '--exclude-standard', '-z', '--', '.'], root) ?? '';
    const gitIntegrity = checkGitIntegrity(root);
    all = [...new Set([...changedRaw.split('\0'), ...freshRaw.split('\0'), ...gitIntegrity.hiddenFiles].filter(Boolean))];
  }
  const scope = task.scope ?? task.planned_touches ?? [];
  const settings = readProjectCheckSettings(root);
  const overrides = readOverrides(root);
  const recorded = untouchedPreexisting(root, task);
  const { oracles: sealedOracles, stokes: sealedStokes } = readSealGuardState(root);
  const intactOracle = (p) => Object.hasOwn(sealedOracles, p) && contentMark(root, p) === sealedOracles[p];
  const intactStokes = (p) => Object.hasOwn(sealedStokes, p) && contentMark(root, p) === sealedStokes[p].file_sha256;
  const outside = all
    .filter((p) => !recorded.has(p))
    .filter((p) => !intactOracle(p))
    .filter((p) => !intactStokes(p))
    .filter((p) => !isHarnessPath(p))
    .filter((p) => !BOOKKEEPING_EXEMPT.some((owned) => matchScope(owned, p)))
    .filter((p) => !/^ROADMAP\.jsonl\.backup-/.test(p) && !OLDER_ARCHIVE_RE.test(p))
    .filter((p) => !scope.some((pattern) => matchScope(pattern, p)))
    .filter((p) => !isIgnoredPrivateRecord(p, root))
    .filter((p) => !isCheckAllowed('scope', { root, relFile: p, settings, overrides, taskId: task.id }));
  if (!outside.length) return { fires: false, changed: all };
  return {
    fires: true,
    outside,
    msg: `Files modified outside task ${task.id} scope since base_head (${String(base).slice(0, 8)}): ${outside.join(', ')}`,
  };
}

export function liveCodeChecks({ root, baseRef = 'HEAD', taskId = null }) {
  const changes = changeSet(root, baseRef);
  if (!changes) return { ok: true, skipped: true, findings: [] };
  const gitIntegrity = checkGitIntegrity(root);
  for (const hiddenRel of gitIntegrity.hiddenFiles) {
    if (!changes.changed.has(hiddenRel)) {
      changes.changed.set(hiddenRel, {
        status: existsSync(resolve(root, hiddenRel)) ? 'M' : 'D',
        beforeRel: hiddenRel,
      });
    }
  }
  const changedFiles = [...changes.changed.keys()];
  const settings = readProjectCheckSettings(root);
  const overrides = readOverrides(root);
  const specs = activeSpecsForRepo(root, { files: changedFiles, settings, overrides, taskId });
  const findings = [...gitIntegrity.findings];

  for (const spec of specs) {
    const s = withProjectExclude(root, spec, settings);
    const files = [];
    for (const [rel, ch] of changes.changed) {
      if (isHarnessPath(rel) || !eligible(rel, s.paths, s)) continue;
      if (isCheckAllowed(s.id, { root, relFile: rel, settings, overrides, taskId })) continue;
      const afterText = ch.status === 'D' ? '' : changes.source(rel);
      const beforeText = ch.status === 'A' || (ch.status.startsWith('R') && !eligible(ch.beforeRel, s.paths, s))
        ? ''
        : changes.head(ch.beforeRel);
      files.push({
        rel,
        beforeText,
        afterText,
        before: constructs(beforeText, rel, s),
        after: constructs(afterText, rel, s),
      });
    }
    if (!files.length) continue;
    const introducing = unmoved(files);
    if (introducing.length) {
      const first = introducing[0];
      const line = firstIntroducedLine(first.beforeText, first.afterText, first.rel, s);
      findings.push({
        id: s.id,
        code: `SOURCE_${String(s.id).toUpperCase().replace(/[^A-Z0-9]+/g, '_')}`,
        file: first.rel,
        line,
        msg: `${s.id} (${s.title}) introduced against ${baseRef}`,
      });
    }
  }

  if (!isCheckAllowed('deleted-test', { root, settings, overrides, taskId })) {
    let beforeTotal = 0;
    let afterTotal = 0;
    let paramBefore = 0;
    let paramAfter = 0;
    const shrunk = [];
    for (const [rel, ch] of changes.changed) {
      if (isHarnessPath(rel)) continue;
      if (isCheckAllowed('deleted-test', { root, relFile: rel, settings, overrides, taskId })) continue;
      const ruleAfter = testDeclRuleFor(root, rel, settings);
      const ruleBefore = testDeclRuleFor(root, ch.beforeRel, settings);
      if (!ruleAfter && !ruleBefore) continue;
      const afterText = ch.status === 'D' ? '' : changes.source(rel);
      const beforeText = ch.status === 'A' ? '' : changes.head(ch.beforeRel);
      const b = countTestDecls(beforeText, ch.beforeRel, ruleBefore);
      const a = countTestDecls(afterText, rel, ruleAfter);
      beforeTotal += b.count;
      afterTotal += a.count;
      paramBefore += b.params;
      paramAfter += a.params;
      if (a.count < b.count) shrunk.push(rel);
    }
    if (afterTotal < beforeTotal && paramAfter <= paramBefore) {
      findings.push({
        id: 'deleted-test',
        code: 'SOURCE_DELETED_TEST',
        file: shrunk[0] ?? '.',
        line: 1,
        msg: `deleted-test: net test declarations fell from ${beforeTotal} to ${afterTotal} against ${baseRef}`,
      });
    }
  }

  return { ok: findings.length === 0, findings };
}
