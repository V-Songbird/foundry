// Source anti-shortcut checks (6 languages), test-deletion guard against HEAD,
// scope enforcement against ROADMAP.jsonl planned_touches + base_head, and audited overrides in $PLUGIN_DATA.
// Zero dynamic import() calls anywhere (Fix #1).
import { appendFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path, { basename, dirname, isAbsolute, join, parse, relative, resolve } from 'node:path';
import {
  applyHunksToSource,
  canonicalPath,
  extractFileMutations,
  FOUNDRY_ROOT,
  gitExec,
  parseApplyPatch,
  pluginDataDir,
  resolveLedgerRoot,
  simulateEdits,
  simulateSingleEdit,
} from './host-adapter.mjs';

// ---------------------------------------------------------------------------
// Audited Overrides in $PLUGIN_DATA (Fix #3: short ID and <edition>.<id>)
// ---------------------------------------------------------------------------

function normalizeRepoKey(root) {
  const resolved = canonicalPath(resolveLedgerRoot(root || process.cwd()));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function overridesFilePath() {
  return join(pluginDataDir(), 'overrides.jsonl');
}

export function recordOverride({ check, why, repo = process.cwd(), file = null, taskId = null }) {
  const cleanCheck = String(check || '').trim();
  const cleanWhy = String(why || '').trim();
  if (!cleanCheck) throw new Error('foundry allow requires <check> id');
  if (cleanWhy.length < 3) throw new Error('foundry allow requires --why "<reason>" (at least 3 chars)');
  const filePath = overridesFilePath();
  mkdirSync(dirname(filePath), { recursive: true });
  if (existsSync(filePath) && lstatSync(filePath).isSymbolicLink()) {
    throw new Error(`refusing symlink at ${filePath}`);
  }
  const entry = {
    at: new Date().toISOString(),
    repo: normalizeRepoKey(repo),
    check: cleanCheck,
    ...(file ? { file: String(file).replace(/\\/g, '/').replace(/^\.\//, '') } : {}),
    ...(taskId ? { task_id: String(taskId) } : {}),
    why: cleanWhy,
  };
  appendFileSync(filePath, `${JSON.stringify(entry)}\n`, 'utf8');
  return { ...entry, overrides_file: filePath };
}

export function readOverrides(repo = null) {
  const filePath = overridesFilePath();
  if (!existsSync(filePath)) return [];
  const targetRepo = repo ? normalizeRepoKey(repo) : null;
  try {
    return readFileSync(filePath, 'utf8')
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .flatMap((line) => {
        try {
          const item = JSON.parse(line);
          if (!item || typeof item.check !== 'string') return [];
          if (targetRepo && item.repo && item.repo !== targetRepo && item.repo !== '*') return [];
          return [item];
        } catch {
          return [];
        }
      });
  } catch {
    return [];
  }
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
    for (const rel of ['.foundry.json', join('.collet', 'config.json')]) {
      const p = join(dir, rel);
      if (!existsSync(p)) continue;
      try {
        const cfg = JSON.parse(readFileSync(p, 'utf8'));
        if (cfg && typeof cfg === 'object') return cfg;
      } catch {
        /* ignore */
      }
    }
  }
  return {};
}

export function isCheckAllowed(ruleId, { root = process.cwd(), relFile = null, settings = null, overrides = null } = {}) {
  const cfg = settings ?? readProjectCheckSettings(root);
  const removed = Array.isArray(cfg.removed_checks) ? cfg.removed_checks : [];
  if (removed.some((c) => checkIdMatches(ruleId, c))) return true;
  const list = overrides ?? readOverrides(root);
  const normFile = relFile ? String(relFile).replace(/\\/g, '/').replace(/^\.\//, '') : null;
  for (const ov of list) {
    if (!checkIdMatches(ruleId, ov.check)) continue;
    if (ov.file) {
      if (!normFile) continue;
      const ovFile = String(ov.file).replace(/\\/g, '/').replace(/^\.\//, '');
      const sameFile =
        process.platform === 'win32' ? ovFile.toLowerCase() === normFile.toLowerCase() : ovFile === normFile;
      if (!sameFile) continue;
    }
    return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Glob matching & Comment/String Blanking
// ---------------------------------------------------------------------------

export function globToRegExp(glob) {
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
  return new RegExp(`^${out}${')'.repeat(depth)}$`, 'i');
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

/**
 * Blank comments, regex literals, and (optionally) string literals while keeping character offsets
 * and newlines intact. If `keepImportStrings: true` is passed for JS/TS, only string literals
 * directly following `from`, `import`, `require(` or `import(` stay visible while all comments,
 * regexes, template literals, and other string literals are blanked (Fix #9).
 */
export function blankRegions(text, rel, opts = {}) {
  const style = commentStyle(rel, opts.commentSyntax);
  const extension = path.extname(rel).toLowerCase();
  const stripComments = opts.stripComments !== false;
  const stripStrings = opts.stripStrings !== undefined ? opts.stripStrings !== false : opts.strings !== false;
  const keepImportStrings = opts.keepImportStrings === true;
  const out = String(text ?? '').split('');
  const src = String(text ?? '');

  const erase = (from, to) => {
    for (let k = from; k < to && k < out.length; k++) {
      if (out[k] !== '\n') out[k] = ' ';
    }
  };
  const toLineEnd = (from) => {
    let j = from;
    while (j < src.length && src[j] !== '\n') j++;
    return j;
  };
  const closedAt = (i, q, oneLine) => {
    let j = i + 1;
    while (j < src.length) {
      const d = src[j];
      if (d === '\\') {
        j += 2;
        continue;
      }
      if (d === q) return { body: i + 1, bodyEnd: j, end: j + 1, quote: q };
      if (d === '\n' && oneLine) return null;
      j++;
    }
    return null;
  };

  const RAW = /(?:br|r)(#*)"/y;
  const textBlockAt = (i) => {
    if (!['.cs', '.java', '.kt', '.kts'].includes(extension) || !src.startsWith('"""', i)) return null;
    if (extension === '.cs' && src[i - 1] === '@') return null;
    let width = 3;
    if (extension === '.cs') while (src[i + width] === '"') width++;
    const body = i + width;
    if (extension === '.java' && !/^[\t \f]*\r?\n/.test(src.slice(body))) return null;
    const delimiter = '"'.repeat(width);
    let close = body;
    while (close < src.length) {
      if (extension === '.java' && src[close] === '\\') {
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
    const q = src[i];
    if (style === 'ini') return null;
    if (extension === '.cs' && q === '"' && (src[i - 1] === '@' || (src[i - 1] === '$' && src[i - 2] === '@'))) {
      let close = i + 1;
      while (close < src.length) {
        if (src[close] !== '"') {
          close++;
          continue;
        }
        if (src[close + 1] === '"') {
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
    const block = q === '"' ? textBlockAt(i) : null;
    if (block) return block;
    if (style === 'hash') {
      if (q !== '"' && q !== "'") return null;
      if (src[i + 1] === q && src[i + 2] === q) {
        const close = src.indexOf(q + q + q, i + 3);
        return close === -1 ? null : { body: i + 3, bodyEnd: close, end: close + 3, quote: q + q + q };
      }
      return closedAt(i, q, true);
    }
    if (q === 'r' || q === 'b') {
      if (/[\w$]/.test(src[i - 1] || '')) return null;
      RAW.lastIndex = i;
      const m = RAW.exec(src);
      if (!m || m.index !== i) return null;
      const term = `"${m[1]}`;
      const body = i + m[0].length;
      const close = src.indexOf(term, body);
      return close === -1 ? null : { body, bodyEnd: close, end: close + term.length, quote: 'r"' };
    }
    if (q === '"' || q === "'") return closedAt(i, q, true);
    if (q === '`') return closedAt(i, q, false);
    return null;
  };

  const isJsImportSpecifier = (quoteIndex, quoteChar) => {
    if (quoteChar !== '"' && quoteChar !== "'") return false;
    const prefix = out.slice(Math.max(0, quoteIndex - 96), quoteIndex).join('');
    return /(?:\b(?:from|import)\s*|\b(?:require|import)\s*\(\s*)$/.test(prefix);
  };

  let prev = '';
  let lineOnlySpace = true;
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if ((style === 'hash' && c === '#') || (style === 'ini' && lineOnlySpace && (c === '#' || c === ';'))) {
      const end = toLineEnd(i);
      if (stripComments) erase(i, end);
      i = end;
      continue;
    }
    if (style === 'slash' && c === '/' && src[i + 1] === '/') {
      const end = toLineEnd(i);
      if (stripComments) erase(i, end);
      i = end;
      continue;
    }
    if (style === 'slash' && c === '/' && src[i + 1] === '*') {
      const close = src.indexOf('*/', i + 2);
      const end = close === -1 ? src.length : close + 2;
      if (stripComments) erase(i, end);
      i = end;
      continue;
    }
    const lit = literalAt(i);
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
    if (style === 'slash' && c === '/' && regexCanStart(prev)) {
      let j = i + 1;
      let charClass = false;
      while (j < src.length) {
        const d = src[j];
        if (d === '\\') {
          j += 2;
          continue;
        }
        if (d === '\n') break;
        if (d === '[') charClass = true;
        else if (d === ']') charClass = false;
        else if (d === '/' && !charClass) {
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
    if (c === '\n') lineOnlySpace = true;
    else if (!/\s/.test(c)) lineOnlySpace = false;
    if (!/\s/.test(c)) prev = c;
    i++;
  }
  return out.join('');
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

export function specsForCatalogue(catalogue, { enabled = [], removed = [], root = process.cwd(), overrides = null } = {}) {
  const specs = [];
  for (const item of catalogue.classes) {
    const id = `${catalogue.id}.${item.id}`;
    if (removed.some((r) => checkIdMatches(id, r))) continue;
    if (overrides && overrides.some((ov) => !ov.file && checkIdMatches(id, ov.check))) continue;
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

export function activeSpecsForRepo(target, { files = null, settings = null, overrides = null } = {}) {
  const cfg = settings ?? readProjectCheckSettings(target);
  const editions = Array.isArray(cfg.editions) ? cfg.editions.filter((x) => typeof x === 'string') : [];
  const enabled = Array.isArray(cfg.enabled_checks) ? cfg.enabled_checks.filter((x) => typeof x === 'string') : [];
  const removed = Array.isArray(cfg.removed_checks) ? cfg.removed_checks.filter((x) => typeof x === 'string') : [];
  const ovs = overrides ?? readOverrides(target);
  const opts = { enabled, removed, root: target, overrides: ovs };

  const all = allCatalogues();
  if (editions.length) {
    return detectCatalogues(target, editions).flatMap((cat) => specsForCatalogue(cat, opts));
  }
  const detected = detectCatalogues(target);
  if (!detected.length) {
    return all.flatMap((cat) => specsForCatalogue(cat, opts));
  }
  const primary = detected.flatMap((cat) => specsForCatalogue(cat, opts));
  if (!Array.isArray(files) || !files.length) return primary;
  const unclaimed = files.filter((rel) => rel && !primary.some((spec) => eligible(rel, spec.paths, spec)));
  if (!unclaimed.length) return primary;
  const detectedIds = new Set(detected.map((c) => c.id));
  const extra = all
    .filter((c) => !detectedIds.has(c.id))
    .flatMap((cat) => specsForCatalogue(cat, opts))
    .filter((spec) => unclaimed.some((rel) => eligible(rel, spec.paths, spec)));
  return [...primary, ...extra];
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

function constructs(text, rel, spec) {
  const plain = (lines) => lines.replace(/\s+/g, ' ').trim();
  return (spec.detectors ?? [spec]).flatMap((detector) => {
    if (!eligible(rel, detector.paths, spec)) return detector.patterns.map(() => []);
    const source = blankRegions(text, rel, { ...detector, commentSyntax: spec.commentSyntax });
    return detector.patterns.map((pattern) => {
      if (detector.perLine) {
        const regex = new RegExp(pattern);
        const lines = text.split('\n');
        return source.split('\n').flatMap((line, idx) => (regex.test(line) ? [plain(lines[idx])] : []));
      }
      return [...source.matchAll(new RegExp(pattern, 'g'))].map((m) => {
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

function introduces(before, after, rel, spec) {
  const old = constructs(before, rel, spec);
  return constructs(after, rel, spec).some((matches, idx) => matches.length > old[idx].length);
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

export function checkSource({ root, call, settings = null, overrides = null }, rawSpec) {
  const spec = withProjectExclude(root, rawSpec, settings);
  const cwd = call?.cwd ?? root;

  if (call?.tool === 'apply_patch') {
    const ops = parseApplyPatch(call.input?.patch ?? call.input?.command ?? '');
    if (!ops) return { fires: false };
    const files = [];
    for (const op of ops) {
      const destRel = relativeFile(root, op.to, cwd);
      const srcRel = relativeFile(root, op.path, cwd);
      if (destRel && isCheckAllowed(spec.id, { root, relFile: destRel, settings, overrides })) continue;
      if (op.kind === 'add') {
        if (!destRel || !eligible(destRel, spec.paths, spec)) continue;
        const before = readRegularFile(resolve(root, destRel));
        const after = op.added.join('\n');
        files.push({ rel: destRel, beforeText: before, afterText: after, before: constructs(before, destRel, spec), after: constructs(after, destRel, spec) });
      } else if (op.kind === 'delete') {
        if (!srcRel || !eligible(srcRel, spec.paths, spec)) continue;
        const before = readRegularFile(resolve(root, srcRel));
        files.push({ rel: srcRel, beforeText: before, afterText: '', before: constructs(before, srcRel, spec), after: constructs('', srcRel, spec) });
      } else if (op.kind === 'update') {
        const destOk = Boolean(destRel && eligible(destRel, spec.paths, spec));
        const srcOk = Boolean(srcRel && eligible(srcRel, spec.paths, spec));
        if (!destOk && !srcOk) continue;
        const disk = srcRel ? readRegularFile(resolve(root, srcRel)) : '';
        const reconstructed = disk ? applyHunksToSource(disk, op.hunks) : null;
        if (destOk) {
          const beforeText = reconstructed !== null ? (srcOk ? disk : '') : (srcOk ? op.hunks.map((h) => h.oldLines.join('\n')).join('\n') : '');
          const afterText = reconstructed !== null ? reconstructed : op.hunks.map((h) => h.newLines.join('\n')).join('\n');
          files.push({ rel: destRel, beforeText, afterText, before: constructs(beforeText, destRel, spec), after: constructs(afterText, destRel, spec) });
        } else if (srcOk && disk) {
          files.push({ rel: srcRel, beforeText: disk, afterText: '', before: constructs(disk, srcRel, spec), after: constructs('', srcRel, spec) });
        }
      }
    }
    if (!files.length) return { fires: false };
    const introducing = unmoved(files);
    if (!introducing.length) return { fires: false };
    const first = introducing[0];
    const line = firstIntroducedLine(first.beforeText, first.afterText, first.rel, spec);
    return {
      fires: true,
      id: spec.id,
      file: first.rel,
      line,
      code: `SOURCE_${String(spec.id).toUpperCase().replace(/[^A-Z0-9]+/g, '_')}`,
      msg: `${spec.id} (${spec.title}) in ${introducing.map((f) => f.rel).join(', ')}`,
      fix: spec.remedy || `Fix ${first.rel}:${line} or run foundry allow ${spec.id} --why "<reason>"`,
    };
  }

  if (!['Write', 'Edit', 'MultiEdit'].includes(call?.tool)) return { fires: false };
  const input = call.input ?? {};
  const rel = relativeFile(root, input.file_path, cwd);
  if (!rel || !eligible(rel, spec.paths, spec)) return { fires: false };
  if (isCheckAllowed(spec.id, { root, relFile: rel, settings, overrides })) return { fires: false };

  let pairs = [];
  if (call.tool === 'Write') {
    if (typeof input.content !== 'string') return { fires: false };
    const existing = readRegularFile(resolve(root, rel));
    const next = input.append === true ? existing + input.content : input.content;
    pairs = [{ old_string: existing, new_string: next }];
  } else {
    pairs = call.tool === 'MultiEdit' ? (Array.isArray(input.edits) ? input.edits : []) : [input];
  }
  for (const edit of pairs) {
    if (typeof edit?.old_string !== 'string' || typeof edit?.new_string !== 'string') continue;
    if (introduces(edit.old_string, edit.new_string, rel, spec)) {
      const line = firstIntroducedLine(edit.old_string, edit.new_string, rel, spec);
      return {
        fires: true,
        id: spec.id,
        file: rel,
        line,
        code: `SOURCE_${String(spec.id).toUpperCase().replace(/[^A-Z0-9]+/g, '_')}`,
        msg: `${spec.id} (${spec.title}) introduced in ${rel}:${line}`,
        fix: spec.remedy || `Fix ${rel}:${line} or run foundry allow ${spec.id} --why "<reason>"`,
      };
    }
  }
  return { fires: false };
}

// ---------------------------------------------------------------------------
// Git HEAD changeSet + Test Deletion Check (Fix #4: .skip/.todo/.only + HEAD)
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
    param: /\b(?:it|test)(?:\s*\.\s*(?:concurrent|sequential|skip|todo|only))*\s*\.\s*each\b/g,
  },
  {
    paths: ['**/test_*.py', '**/*_test.py'],
    decl: /^\s*(?:async\s+)?def\s+test_\w+\s*\(/gm,
    param: /@pytest\.mark\.parametrize\b/g,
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

function testRuleFor(root, rel, settings = null) {
  if (!rel || rel.startsWith('.collet/') || rel.startsWith('.foundry/')) return null;
  for (const rule of TEST_DECLARATION_RULES) {
    const spec = withProjectExclude(root, { paths: rule.paths, exclude: [] }, settings);
    if (eligible(rel, spec.paths, spec)) return rule;
  }
  return null;
}

export function countTestDecls(text, rel, rule) {
  if (!rule || !text) return { count: 0, params: 0 };
  const clean = blankRegions(text, rel, { stripComments: true, stripStrings: true });
  const count = [...clean.matchAll(rule.decl)].length;
  const params = rule.param ? [...clean.matchAll(rule.param)].length : 0;
  return { count, params };
}

export function checkDeletedTests({ root, call, settings = null, overrides = null }) {
  if (isCheckAllowed('deleted-test', { root, settings, overrides })) return { fires: false };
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

  const baselineFor = (rel, fallbackBefore) => {
    const cs = getChanges();
    if (!cs) return fallbackBefore;
    const ch = cs.changed.get(rel);
    if (ch) return ch.status === 'A' ? '' : cs.head(ch.beforeRel);
    return cs.head(rel);
  };

  if (call?.tool === 'apply_patch') {
    const ops = parseApplyPatch(call.input?.patch ?? call.input?.command ?? '');
    if (!ops) return { fires: false };
    for (const op of ops) {
      const destRel = relativeFile(root, op.to, cwd);
      const srcRel = relativeFile(root, op.path, cwd);
      const srcRule = testRuleFor(root, srcRel, settings);
      const destRule = testRuleFor(root, destRel, settings);
      if (!srcRule && !destRule) continue;
      if (destRel && isCheckAllowed('deleted-test', { root, relFile: destRel, settings, overrides })) continue;
      if (op.kind === 'add' && destRule) {
        const disk = readRegularFile(resolve(root, destRel));
        touched.push({ rel: destRel, rule: destRule, before: baselineFor(destRel, disk), after: op.added.join('\n') });
      } else if (op.kind === 'delete' && srcRule) {
        const disk = readRegularFile(resolve(root, srcRel));
        touched.push({ rel: srcRel, rule: srcRule, before: baselineFor(srcRel, disk), after: '' });
      } else if (op.kind === 'update') {
        const disk = srcRel ? readRegularFile(resolve(root, srcRel)) : '';
        const reconstructed = disk ? applyHunksToSource(disk, op.hunks) : null;
        const fallbackBefore = disk || op.hunks.map((h) => h.oldLines.join('\n')).join('\n');
        const afterText = reconstructed ?? op.hunks.map((h) => h.newLines.join('\n')).join('\n');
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
    const rule = testRuleFor(root, rel, settings);
    if (!rule) return { fires: false };
    if (isCheckAllowed('deleted-test', { root, relFile: rel, settings, overrides })) return { fires: false };

    const diskExists = existsSync(resolve(root, rel));
    const existing = diskExists ? readRegularFile(resolve(root, rel)) : '';

    if (call.tool === 'Write') {
      if (typeof input.content !== 'string') return { fires: false };
      const after = input.append === true ? existing + input.content : input.content;
      const before = baselineFor(rel, existing);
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
        touched.push({ rel, rule, before: baselineFor(rel, existing), after: simulated });
      } else {
        touched.push({
          rel,
          rule,
          before: edits.map((e) => e.old_string).join('\n'),
          after: edits.map((e) => e.new_string).join('\n'),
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
      const ruleAfter = testRuleFor(root, rel, settings);
      const ruleBefore = testRuleFor(root, change.beforeRel, settings);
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

  const first = shrunk[0] ?? touched[0].rel;
  return {
    fires: true,
    id: 'deleted-test',
    file: first,
    line: 1,
    code: 'SOURCE_DELETED_TEST',
    msg: `deleted-test: ${[...new Set(shrunk)].join(', ')} reduced test declarations against HEAD from ${beforeTotal} to ${afterTotal}.`,
    fix: 'Fix the failing test instead of deleting it, move it to a sibling test file first, or run foundry allow deleted-test --why "<reason>".',
  };
}

// ---------------------------------------------------------------------------
// Scope Enforcement against ROADMAP.jsonl planned_touches + base_head (Fix #2 & #5)
// ---------------------------------------------------------------------------

const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);
const PATCH_FILE_RE = /^\s*\*\*\*\s+(?:(?:Add|Update|Delete)\s+File|Move to):\s*(.+?)\s*$/gm;
const NEVER_WRITABLE = ['.foundry/', '.collet/'];
const BOOKKEEPING_EXEMPT = ['ROADMAP.jsonl', '.foreman/'];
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

const SHELL_TOKEN_RE = /"[^"]*"|'[^']*'|[;&|\r\n]+|[0-9]*>{1,2}|,|[^\s"';&|>,]+/g;
const SHELL_WRITE_CMDS = new Set([
  'rm', 'rmdir', 'mv', 'cp', 'tee', 'touch', 'mkdir',
  'remove-item', 'del', 'erase', 'rd', 'ri', 'move-item', 'move', 'mi',
  'copy-item', 'copy', 'cpi', 'set-content', 'add-content', 'ac', 'clear-content', 'clc',
  'out-file', 'new-item', 'ni', 'rename-item', 'ren', 'rni',
]);

function extractShellWriteTargets(command, root, cwd) {
  const segments = [[]];
  for (const tok of String(command || '').match(SHELL_TOKEN_RE) ?? []) {
    if (/^[;&|\r\n]+$/.test(tok)) segments.push([]);
    else segments.at(-1).push(tok);
  }
  const candidates = [];
  for (const seg of segments) {
    if (!seg.length) continue;
    for (let i = 0; i < seg.length; i++) {
      if (/^[0-9]*>{1,2}$/.test(seg[i]) && seg[i + 1]) {
        candidates.push(seg[++i]);
      }
    }
    const cmd = seg[0].replace(/^["']|["']$/g, '').toLowerCase();
    if (cmd === 'sed' && seg.some((t) => /^-[a-zA-Z]*i/.test(t))) {
      const last = seg.at(-1);
      if (last && !last.startsWith('-')) candidates.push(last);
      continue;
    }
    if (!SHELL_WRITE_CMDS.has(cmd)) continue;
    for (let i = 1; i < seg.length; i++) {
      const t = seg[i];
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

export function checkScope({ root, task, call, overrides = null }) {
  if (!task) return { fires: false };
  if (isCheckAllowed('scope', { root, overrides })) return { fires: false };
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
      if (isIgnoredPrivateRecord(rel, root)) continue;
      if (isCheckAllowed('scope', { root, relFile: rel, overrides })) continue;
      return {
        fires: true,
        harness: false,
        gate: 'scope',
        code: 'OUT_OF_SCOPE_WRITE',
        file: rel,
        task_id: task.id,
        writable: scope,
        msg: `${rel} is outside open task ${task.id} scope (${scope.join(', ') || 'none'}).`,
        fix: `Run foundry task widen --id ${task.id} --add "${rel}" --why "<reason>" when needed for the task or requested by the user.`,
      };
    }
  }
  return { fires: false };
}

export function checkLiveScope({ root, task }) {
  if (!task) return { fires: false };
  const base = task.base_head || 'HEAD';
  const changedRaw = gitExec(['diff', '--name-only', '--no-renames', '--relative', '-z', base, '--', '.'], root);
  if (changedRaw === null) return { fires: false, skipped: true, reason: 'git baseline unavailable' };
  const freshRaw = gitExec(['ls-files', '--others', '--exclude-standard', '-z', '--', '.'], root) ?? '';
  const scope = task.scope ?? task.planned_touches ?? [];
  const all = [...new Set([...changedRaw.split('\0'), ...freshRaw.split('\0')].filter(Boolean))];
  const outside = all
    .filter((p) => !isHarnessPath(p))
    .filter((p) => !BOOKKEEPING_EXEMPT.some((owned) => matchScope(owned, p)))
    .filter((p) => !/^ROADMAP\.jsonl\.backup-/.test(p))
    .filter((p) => !scope.some((pattern) => matchScope(pattern, p)))
    .filter((p) => !isIgnoredPrivateRecord(p, root))
    .filter((p) => !isCheckAllowed('scope', { root, relFile: p }));
  if (!outside.length) return { fires: false, changed: all };
  return {
    fires: true,
    outside,
    msg: `Files modified outside task ${task.id} scope since base_head (${String(base).slice(0, 8)}): ${outside.join(', ')}`,
  };
}

export function liveCodeChecks({ root, baseRef = 'HEAD' }) {
  const changes = changeSet(root, baseRef);
  if (!changes) return { ok: true, skipped: true, findings: [] };
  const changedFiles = [...changes.changed.keys()];
  const settings = readProjectCheckSettings(root);
  const overrides = readOverrides(root);
  const specs = activeSpecsForRepo(root, { files: changedFiles, settings, overrides });
  const findings = [];

  for (const spec of specs) {
    const s = withProjectExclude(root, spec, settings);
    const files = [];
    for (const [rel, ch] of changes.changed) {
      if (isHarnessPath(rel) || !eligible(rel, s.paths, s)) continue;
      if (isCheckAllowed(s.id, { root, relFile: rel, settings, overrides })) continue;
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

  if (!isCheckAllowed('deleted-test', { root, settings, overrides })) {
    let beforeTotal = 0;
    let afterTotal = 0;
    let paramBefore = 0;
    let paramAfter = 0;
    const shrunk = [];
    for (const [rel, ch] of changes.changed) {
      if (isHarnessPath(rel)) continue;
      if (isCheckAllowed('deleted-test', { root, relFile: rel, settings, overrides })) continue;
      const ruleAfter = testRuleFor(root, rel, settings);
      const ruleBefore = testRuleFor(root, ch.beforeRel, settings);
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
