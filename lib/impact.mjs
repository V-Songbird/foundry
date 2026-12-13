// Pull-Only Blob-SHA-Cached Blast-Radius / Symbol Impact & Compact Symbol Map (`foundry impact [--map]`)
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path, { basename, extname, isAbsolute, join, posix, relative, resolve } from 'node:path';
import { blankRegions, globToRegExp, matchScope } from './code-checks.mjs';
import { SKIP_DIRS } from './doctor-refs.mjs';
import { gitExec, pluginDataDir, repoHash, safeWriteFileSync } from './host-adapter.mjs';
import { withoutHidden } from './unicode-guard.mjs';

const WINDOWS = process.platform === 'win32';
const SOURCE_EXT_RE = /\.(?:js|mjs|cjs|jsx|ts|tsx|mts|cts|py|rs|go|java|kt|kts|cs)$/i;
const OUTLINE_EXT_RE = /\.(?:js|mjs|cjs|jsx|ts|tsx|mts|cts|py|rs|go|java|kt|kts|cs|md)$/i;
const CALLERS_EXT_RE = /\.(?:js|mjs|cjs|jsx|ts|tsx|mts|cts|py|rs|go)$/i;
const JVM_NET_EXT_RE = /\.(?:java|kt|kts|cs)$/i;
const TEST_FILE_RE = /(?:^|\/)(?:tests?|__tests__)\/|[._](?:test|spec)\.|(?:^|\/)test_[^/]+\.py$|_test\.(?:py|go)$|(?:^|\/)tests\/.*\.rs$/i;
const IMPACT_INDEX_VERSION = 4;

// JVM (.java, .kt, .kts) and .NET (.cs) declarations; methods may be indented inside types and namespaces.
const JVM_MODIFIER =
  '(?:public|protected|private|internal|static|final|abstract|sealed|partial|open|data|inline|value|enum|annotation|' +
  'inner|companion|override|virtual|readonly|unsafe|extern|async|suspend|synchronized|native|default|file|ref|' +
  'expect|actual|operator|infix|tailrec|external|const|lateinit|strictfp|non-sealed)';
const JVM_TYPE_RE = new RegExp(
  `^((?:${JVM_MODIFIER}\\s+)*)(?:class|interface|enum|record|struct|object|@interface)\\s+([A-Za-z_]\\w*)`
);
const KOTLIN_FUN_RE = new RegExp(
  `^((?:${JVM_MODIFIER}\\s+)*)fun\\s+(?:<[^>]*>\\s*)?(?:[\\w.<>?]+\\.)?([A-Za-z_]\\w*)\\s*\\(`
);
const JVM_METHOD_RE = new RegExp(
  `^((?:${JVM_MODIFIER}\\s+)+)(?:<[^>]*>\\s*)?(?:[\\w.?\\[\\]]+(?:<[^()]*?>)?[?\\[\\]]*\\s+)?([A-Za-z_]\\w*)\\s*(?:<[^>]*>)?\\s*\\(`
);

// `noise`, when given, marks comment-only lines so span ends skip them.
function jvmDeclarations(rel, rawLines, noise = null) {
  const isKotlin = /\.kts?$/i.test(rel);
  const decls = [];
  let inBlockComment = false;
  for (let i = 0; i < rawLines.length; i++) {
    let line = rawLines[i];
    if (inBlockComment) {
      const end = line.indexOf('*/');
      if (end === -1) {
        if (noise) noise[i] = true;
        continue;
      }
      inBlockComment = false;
      line = line.slice(end + 2);
      if (noise && !line.trim()) noise[i] = true;
    }
    const trimmed = line.trim().replace(/^(?:@[\w.]+(?:\([^)]*\))?\s+)+/, '');
    if (!trimmed) continue;
    if (trimmed.startsWith('//') || trimmed.startsWith('*')) {
      if (noise) noise[i] = true;
      continue;
    }
    if (trimmed.startsWith('/*')) {
      if (noise) noise[i] = true;
      if (!trimmed.includes('*/')) inBlockComment = true;
      continue;
    }
    const m = JVM_TYPE_RE.exec(trimmed) || (isKotlin ? KOTLIN_FUN_RE.exec(trimmed) : JVM_METHOD_RE.exec(trimmed));
    if (m) {
      const mods = m[1] || '';
      const exported = isKotlin ? !/\b(?:private|internal|protected)\s/.test(mods) : /\bpublic\s/.test(mods);
      decls.push({ name: m[2], line: i + 1, exported });
    }
    if (line.includes('/*') && !line.slice(line.lastIndexOf('/*')).includes('*/')) inBlockComment = true;
  }
  return decls;
}

function walkCodeFiles(root, relDir = '', out = []) {
  let entries;
  try {
    entries = readdirSync(join(root, relDir), { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const rel = relDir ? `${relDir}/${e.name}` : e.name;
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name) && e.name !== '.private') walkCodeFiles(root, rel, out);
    } else if (e.isFile() && SOURCE_EXT_RE.test(e.name)) {
      out.push(rel);
    }
  }
  return out;
}

function gitBlobShaForBuffer(buf) {
  return createHash('sha1').update(`blob ${buf.length}\0`).update(buf).digest('hex');
}

function impactCachePath(root) {
  return join(pluginDataDir(), 'impact', `${repoHash(root)}.json`);
}

function extractLocalSpecifiers(rel, text) {
  if (/\.py$/i.test(rel)) {
    const clean = blankRegions(text, rel, { stripComments: true, stripStrings: true });
    const specs = [];
    for (const line of clean.split(/\r?\n/)) {
      const fm = /^\s*from\s+(\.+[A-Za-z0-9_.]*|[A-Za-z_][A-Za-z0-9_.]*)\s+import\b/.exec(line);
      if (fm) specs.push(`py:${fm[1]}`);
      const im = /^\s*import\s+([A-Za-z_][A-Za-z0-9_.,\s]*)/.exec(line);
      if (im) {
        for (const part of im[1].split(',')) {
          const mod = part.trim().split(/\s+as\s+/)[0].trim();
          if (mod) specs.push(`py:${mod}`);
        }
      }
    }
    return [...new Set(specs)];
  }
  if (/\.rs$/i.test(rel)) {
    const clean = blankRegions(text, rel, { stripComments: true, stripStrings: true });
    const specs = [];
    // Braces opened by inline `mod name {` blocks: inside them `super`/`self` are relative to the inline module.
    const braceIsMod = [];
    let modDepth = 0;
    const tokenRe =
      /\buse\s+([^;]+);|\bmod\s+([A-Za-z_][A-Za-z0-9_]*)\s*(;|\{)|[{}]/g;
    for (const m of clean.matchAll(tokenRe)) {
      if (m[0] === '{') {
        braceIsMod.push(false);
      } else if (m[0] === '}') {
        if (braceIsMod.pop()) modDepth--;
      } else if (m[2]) {
        if (m[3] === '{') {
          braceIsMod.push(true);
          modDepth++;
        } else if (modDepth === 0) {
          specs.push(`rs:mod:${m[2]}`);
        }
      } else {
        const tree = m[1].replace(/\s+as\s+[A-Za-z_]\w*/g, '').replace(/\s+/g, '');
        for (const usePath of expandRustUseTree('', tree)) {
          const fileRelative = rustPathFromFile(usePath, modDepth);
          if (fileRelative) specs.push(`rs:${fileRelative}`);
        }
      }
    }
    return [...new Set(specs)];
  }
  if (/\.go$/i.test(rel)) {
    const clean = blankRegions(text, rel, { stripComments: true, stripStrings: false });
    const specs = [];
    for (const m of clean.matchAll(/\bimport\s*(?:\(([^)]*)\)|(?:[A-Za-z_.][\w]*\s+)?"([^"\n]+)")/g)) {
      if (m[2]) specs.push(`go:${m[2]}`);
      else for (const s of m[1].matchAll(/"([^"\n]+)"/g)) specs.push(`go:${s[1]}`);
    }
    if (/_test\.go$/i.test(rel)) specs.push('go-samedir:');
    return [...new Set(specs)];
  }
  if (JVM_NET_EXT_RE.test(rel)) return [];
  const clean = blankRegions(text, rel, { stripComments: true, stripStrings: true, keepImportStrings: true });
  const specs = [
    ...clean.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|\bimport\s+)['"](\.[^'"\n]+)['"]/g),
  ].map((m) => m[1]);
  return [...new Set(specs)];
}

function splitTopLevel(body) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < body.length; i++) {
    if (body[i] === '{') depth++;
    else if (body[i] === '}') depth--;
    else if (body[i] === ',' && depth === 0) {
      parts.push(body.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(body.slice(start));
  return parts.filter(Boolean);
}

// Expands a whitespace-free Rust use tree (`crate::{a::{b,c},d}`) into flat `::` paths.
function expandRustUseTree(prefix, tree, depth = 0) {
  if (depth > 8) return [];
  const open = tree.indexOf('{');
  if (open === -1) {
    const leaf = `${prefix}${tree}`.replace(/::\*$/, '').replace(/::self$/, '');
    return leaf ? [leaf] : [];
  }
  const close = tree.lastIndexOf('}');
  if (close < open) return [];
  const head = `${prefix}${tree.slice(0, open)}`;
  return splitTopLevel(tree.slice(open + 1, close)).flatMap((part) => expandRustUseTree(head, part, depth + 1));
}

// Rewrites a `use` path written `depth` inline modules deep so it is relative to the file's own module.
// Returns null for std/external crates and for items of the inline module itself.
function rustPathFromFile(usePath, depth) {
  const segs = usePath.split('::').filter(Boolean);
  if (segs[0] === 'crate') return segs.length > 1 ? usePath : null;
  if (segs[0] !== 'super' && segs[0] !== 'self') return null;
  if (depth === 0) return segs[0] === 'super' || segs.length > 1 ? usePath : null;
  if (segs[0] === 'self') return null;
  let supers = 0;
  while (segs[supers] === 'super') supers++;
  if (supers < depth) return null;
  const rest = segs.slice(supers);
  if (supers === depth) return rest.length ? ['self', ...rest].join('::') : null;
  return [...Array(supers - depth).fill('super'), ...rest].join('::');
}

function extractExportedSymbols(rel, text) {
  const symbols = new Set();
  if (JVM_NET_EXT_RE.test(rel)) {
    const clean = blankRegions(text, rel, { stripComments: true, stripStrings: true });
    for (const d of jvmDeclarations(rel, clean.split(/\r?\n/))) {
      if (d.exported) symbols.add(d.name);
    }
    return [...symbols].sort();
  }
  if (/\.py$/i.test(rel)) {
    const clean = blankRegions(text, rel, { stripComments: true, stripStrings: true });
    for (const m of clean.matchAll(/^(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(|^class\s+([A-Za-z_][A-Za-z0-9_]*)\b/gm)) {
      const name = m[1] || m[2];
      if (name && !name.startsWith('_')) symbols.add(name);
    }
    return [...symbols].sort();
  }
  if (/\.rs$/i.test(rel)) {
    const clean = blankRegions(text, rel, { stripComments: true, stripStrings: true });
    for (const m of clean.matchAll(/^pub(?:\([^)]*\))?\s+(?:async\s+)?(?:unsafe\s+)?(?:const\s+)?(?:fn|struct|enum|trait|mod|type)\s+([A-Za-z_][A-Za-z0-9_]*)\b/gm)) {
      if (m[1]) symbols.add(m[1]);
    }
    return [...symbols].sort();
  }
  if (/\.go$/i.test(rel)) {
    const clean = blankRegions(text, rel, { stripComments: true, stripStrings: true });
    for (const m of clean.matchAll(/^func\s+(?:\([^)]+\)\s*)?([A-Z][A-Za-z0-9_]*)\s*\(|^type\s+([A-Z][A-Za-z0-9_]*)\b/gm)) {
      const name = m[1] || m[2];
      if (name) symbols.add(name);
    }
    return [...symbols].sort();
  }
  const clean = blankRegions(text, rel, { stripComments: true, stripStrings: true });
  for (const m of clean.matchAll(/\bexport\s+(?:async\s+)?(?:function\*?|class|const|let|var|type|interface|enum)\s+([A-Za-z_$][\w$]*)/g)) {
    symbols.add(m[1]);
  }
  for (const m of clean.matchAll(/\bexport\s*\{([^}]+)\}/g)) {
    for (const part of m[1].split(',')) {
      const tok = part.trim().replace(/^type\s+/, '');
      if (!tok) continue;
      const alias = tok.split(/\s+as\s+/).map((s) => s.trim()).filter(Boolean);
      const exported = alias.at(-1);
      if (exported && /^[A-Za-z_$][\w$]*$/.test(exported)) symbols.add(exported);
    }
  }
  if (/\bexport\s+default\b/.test(clean)) symbols.add('default');
  return [...symbols].sort();
}

function compactLabel(raw, maxLen = 40) {
  const s = String(raw ?? '').replace(/\s+/g, ' ').trim();
  return s.length > maxLen ? `${s.slice(0, maxLen - 1)}…` : s;
}

function selectSpreadEntries(entries, maxEntries) {
  if (entries.length <= maxEntries) return entries;
  if (maxEntries <= 1) return entries.slice(0, maxEntries);
  const picked = [];
  const last = entries.length - 1;
  for (let i = 0; i < maxEntries; i++) {
    const idx = Math.round((i * last) / (maxEntries - 1));
    picked.push(entries[idx]);
  }
  return picked;
}

// End lines for code entries in one forward pass: an entry stays open until a content line sits at a
// shallower indent, or at its own indent without starting with a brace or closing bracket. Its end is the last
// content line before that. Blank lines and `noise` (comment-only) lines never open, extend or close one.
function spanEntries(rawLines, items, noise) {
  const stack = [];
  let k = 0;
  let last = 0;
  for (let i = 0; i < rawLines.length; i++) {
    const starts = k < items.length && items[k].start === i + 1;
    const trimmed = rawLines[i].trimStart();
    if (!starts && (!trimmed || noise[i])) continue;
    const indent = rawLines[i].length - trimmed.length;
    while (stack.length) {
      const top = stack.at(-1);
      if (indent > top.indent || (indent === top.indent && /^[{})\]]/.test(trimmed))) break;
      stack.pop().end = last;
    }
    while (k < items.length && items[k].start === i + 1) stack.push(Object.assign(items[k++], { indent }));
    last = i + 1;
  }
  for (const item of stack) item.end = last;
  return items.map((item) => `${item.label}:${item.start}-${item.end ?? item.start}`);
}

export function extractOutline(rel, text) {
  const src = String(text ?? '');
  if (!src) return { lines: 0, entries: [] };
  const rawLines = src.split(/\r?\n/);
  const lines = rawLines.length;
  const items = [];
  const noise = new Array(lines).fill(false);

  if (/\.md$/i.test(rel)) {
    // A heading's section ends at the last non-blank line before the next heading of the same or higher level.
    const open = [];
    const entries = [];
    let fence = null;
    let last = 0;
    for (let i = 0; i < rawLines.length; i++) {
      const line = rawLines[i];
      if (!line.trim()) continue;
      const fm = /^\s*(`{3,}|~{3,})/.exec(line);
      const hm = !fm && !fence ? /^(#{1,3})\s+(.+?)\s*#*$/.exec(line) : null;
      if (fm) {
        if (!fence) fence = fm[1][0];
        else if (fm[1][0] === fence) fence = null;
      } else if (hm) {
        const level = hm[1].length;
        while (open.length && open.at(-1).level >= level) open.pop().end = last;
        const item = { label: compactLabel(hm[2], 44), start: i + 1, level };
        open.push(item);
        entries.push(item);
      }
      last = i + 1;
    }
    for (const item of open) item.end = last;
    return { lines, entries: entries.map((e) => `${e.label}:${e.start}-${e.end}`) };
  }

  if (/\.py$/i.test(rel)) {
    let triple = null;
    for (let i = 0; i < rawLines.length; i++) {
      const line = rawLines[i];
      if (triple) noise[i] = true;
      const tq = line.match(/"""|'''/g);
      if (tq) {
        for (const tok of tq) {
          if (!triple) triple = tok;
          else if (triple === tok) triple = null;
        }
        continue;
      }
      if (triple) continue;
      if (/^\s*#/.test(line)) {
        noise[i] = true;
        continue;
      }
      const m = /^(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(|^class\s+([A-Za-z_][A-Za-z0-9_]*)\b/.exec(line);
      if (m) items.push({ label: m[1] || m[2], start: i + 1 });
    }
    return { lines, entries: spanEntries(rawLines, items, noise) };
  }

  if (JVM_NET_EXT_RE.test(rel)) {
    for (const d of jvmDeclarations(rel, rawLines, noise)) items.push({ label: d.name, start: d.line });
    return { lines, entries: spanEntries(rawLines, items, noise) };
  }

  // Fast single-pass line scanner tracking /* ... */ block comments (avoids O(chars) array allocation on hot hooks)
  const isRs = /\.rs$/i.test(rel);
  const isGo = /\.go$/i.test(rel);
  const isTest = TEST_FILE_RE.test(rel);
  const constFallback = [];
  let inBlockComment = false;

  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i];
    if (inBlockComment) {
      noise[i] = true;
      if (line.includes('*/')) inBlockComment = false;
      continue;
    }
    const trimmed = line.trimStart();
    if (trimmed.startsWith('/*')) {
      noise[i] = true;
      if (!trimmed.includes('*/')) inBlockComment = true;
      continue;
    }
    if (trimmed.startsWith('//')) noise[i] = true;
    if (trimmed.startsWith('//') || !line || line[0] === ' ' || line[0] === '\t') {
      if (line.includes('/*') && !line.includes('*/') && !trimmed.startsWith('//')) inBlockComment = true;
      continue;
    }

    if (isRs) {
      const m =
        /^(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?(?:const\s+)?(?:extern\s+(?:"[^"]*"\s+)?)?(?:fn|struct|enum|trait|mod)\s+([A-Za-z_][A-Za-z0-9_]*)\b/.exec(
          line
        );
      if (m) {
        items.push({ label: m[1], start: i + 1 });
        continue;
      }
      const im = /^impl(?:<[^>]*>)?\s+([A-Za-z_][\w:<>]*(?:\s+for\s+[A-Za-z_][\w:<>]*)?)/.exec(line);
      if (im) items.push({ label: `impl ${compactLabel(im[1], 32)}`, start: i + 1 });
      continue;
    }

    if (isGo) {
      const m = /^func\s+(?:\([^)]+\)\s*)?([A-Za-z_][A-Za-z0-9_]*)\s*\(|^type\s+([A-Za-z_][A-Za-z0-9_]*)\s+(?:struct|interface)\b/.exec(
        line
      );
      if (m) items.push({ label: m[1] || m[2], start: i + 1 });
      continue;
    }

    const m =
      /^(?:export\s+(?:default\s+)?)?(?:async\s+)?function\*?\s+([A-Za-z_$][\w$]*)\s*\(/.exec(line) ||
      /^(?:export\s+(?:default\s+)?)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)\b/.exec(line) ||
      /^(?:export\s+)?(?:type|interface|enum)\s+([A-Za-z_$][\w$]*)\b/.exec(line) ||
      /^(?:export\s+)?(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/.exec(line);
    if (m) {
      items.push({ label: m[1], start: i + 1 });
      continue;
    }
    if (isTest && /^(?:describe|test|it)\s*\(/.test(line)) {
      const tm = /^(?:describe|test|it)\s*\(\s*(['"`])([^'"`]+)\1/.exec(line);
      if (tm) {
        items.push({ label: compactLabel(tm[2], 36), start: i + 1 });
        continue;
      }
    }
    const cm = /^export\s+(?:const|let|var)\s+([A-Za-z_$][\w$]*)\b/.exec(line);
    if (cm) constFallback.push({ label: cm[1], start: i + 1 });
  }

  const picked = items.length < 4 && constFallback.length
    ? [...items, ...constFallback].sort((a, b) => a.start - b.start)
    : items;
  return { lines, entries: spanEntries(rawLines, picked, noise) };
}

const RUST_ROOT_FILES = new Set(['mod.rs', 'lib.rs', 'main.rs']);
const RUST_ROOT_DIRS = new Set(['tests', 'bin', 'examples', 'benches']);

function joinRel(...parts) {
  const joined = parts.filter((p) => p && p !== '.').join('/');
  return joined ? posix.normalize(joined) : '';
}

function relDirname(rel) {
  const d = posix.dirname(rel);
  return d === '.' ? '' : d;
}

// Nearest ancestor directory (repo-relative, '' for the root) holding `marker`, memoized per directory.
function findMarkerDir(ctx, startDir, marker) {
  const memo = (ctx.markerDirs[marker] ??= new Map());
  const walked = [];
  let dir = startDir;
  let found = null;
  for (;;) {
    if (memo.has(dir)) {
      found = memo.get(dir);
      break;
    }
    walked.push(dir);
    if (existsSync(join(ctx.root, dir, marker))) {
      found = dir;
      break;
    }
    if (!dir) break;
    dir = relDirname(dir);
  }
  for (const d of walked) memo.set(d, found);
  return found;
}

// Directory where a Rust file's child modules live (`src/foo.rs` -> `src/foo`, `src/lib.rs` -> `src`).
function isRustCrateRootDir(ctx, dir) {
  const name = posix.basename(dir);
  if (!RUST_ROOT_DIRS.has(name)) return false;
  const parent = relDirname(dir);
  if (name === 'bin') return posix.basename(parent) === 'src';
  return findMarkerDir(ctx, parent, 'Cargo.toml') === parent;
}

function rustModuleDir(rel, ctx) {
  const dir = relDirname(rel);
  const base = posix.basename(rel);
  if (RUST_ROOT_FILES.has(base) || isRustCrateRootDir(ctx, dir)) return dir;
  return joinRel(dir, base.replace(/\.rs$/i, ''));
}

function rustModuleFile(dir, srcRoot, visibleSet) {
  const cands = [`${dir}.rs`, joinRel(dir, 'mod.rs')];
  if (dir === srcRoot) cands.push(joinRel(dir, 'lib.rs'), joinRel(dir, 'main.rs'));
  return cands.find((c) => visibleSet.has(c)) ?? null;
}

function resolveRustSpecifier(fromRel, spec, visibleSet, ctx) {
  if (spec.startsWith('mod:')) {
    const dir = rustModuleDir(fromRel, ctx);
    const name = spec.slice(4);
    return [joinRel(dir, `${name}.rs`), joinRel(dir, name, 'mod.rs')].find((c) => visibleSet.has(c)) ?? null;
  }
  const segs = spec.split('::').filter(Boolean);
  const cargoDir = findMarkerDir(ctx, relDirname(fromRel), 'Cargo.toml');
  const srcRoot = cargoDir !== null ? joinRel(cargoDir, 'src') : (/^(.*?\bsrc)(?:\/|$)/.exec(fromRel)?.[1] ?? relDirname(fromRel));
  // Files directly in tests/, examples/, benches/ or src/bin/ are crate roots of their own: crate:: is that file.
  const ownCrateRoot = isRustCrateRootDir(ctx, relDirname(fromRel));
  let baseDir;
  let i = 0;
  if (segs[0] === 'crate') {
    baseDir = ownCrateRoot ? relDirname(fromRel) : srcRoot;
    i = 1;
  } else {
    baseDir = rustModuleDir(fromRel, ctx);
    if (segs[0] === 'self') i = 1;
    while (segs[i] === 'super') {
      baseDir = relDirname(baseDir);
      i++;
    }
  }
  const rest = segs.slice(i);
  for (let k = rest.length; k >= 1; k--) {
    const stem = joinRel(baseDir, ...rest.slice(0, k));
    const hit = [`${stem}.rs`, joinRel(stem, 'mod.rs')].find((c) => visibleSet.has(c));
    if (hit) return hit;
  }
  if ((segs[0] === 'self' && i === 1) || (segs[0] === 'crate' && ownCrateRoot)) return fromRel;
  return rustModuleFile(baseDir, srcRoot, visibleSet);
}

function goPackageFiles(ctx, dir) {
  return (ctx.goFilesByDir.get(dir) ?? []).filter((f) => !/_test\.go$/i.test(f));
}

function resolveGoSpecifier(fromRel, spec, ctx) {
  const fromDir = relDirname(fromRel);
  if (spec === 'go-samedir:') return goPackageFiles(ctx, fromDir);
  const importPath = spec.slice(3);
  const modDir = findMarkerDir(ctx, fromDir, 'go.mod');
  if (modDir === null) return null;
  let modulePath = ctx.goModules.get(modDir);
  if (modulePath === undefined) {
    try {
      modulePath = /^\s*module\s+("?)([^\s"]+)\1/m.exec(readFileSync(join(ctx.root, modDir, 'go.mod'), 'utf8'))?.[2] ?? null;
    } catch {
      modulePath = null;
    }
    ctx.goModules.set(modDir, modulePath);
  }
  if (!modulePath) return null;
  if (importPath !== modulePath && !importPath.startsWith(`${modulePath}/`)) return null;
  const pkgDir = joinRel(modDir, importPath.slice(modulePath.length + 1));
  if (pkgDir.startsWith('..')) return null;
  return goPackageFiles(ctx, pkgDir);
}

function resolveSpecifierInVisibleSet(fromRel, spec, visibleSet, ctx) {
  if (spec.startsWith('rs:')) return resolveRustSpecifier(fromRel, spec.slice(3), visibleSet, ctx);
  if (spec.startsWith('go:') || spec === 'go-samedir:') return resolveGoSpecifier(fromRel, spec, ctx);
  if (spec.startsWith('py:')) {
    const pyMod = spec.slice(3);
    const fromDir = posix.dirname(fromRel);
    if (pyMod.startsWith('.')) {
      let dots = 0;
      while (pyMod[dots] === '.') dots++;
      let baseDir = fromDir === '.' ? '' : fromDir;
      for (let i = 1; i < dots; i++) {
        baseDir = baseDir.includes('/') ? posix.dirname(baseDir) : '';
      }
      const rest = pyMod.slice(dots).replace(/\./g, '/');
      const prefix = [baseDir, rest].filter(Boolean).join('/');
      for (const cand of [`${prefix}.py`, `${prefix}/__init__.py`]) {
        if (visibleSet.has(cand)) return cand;
      }
      return null;
    }
    const relPath = pyMod.replace(/\./g, '/');
    for (const cand of [`${relPath}.py`, `${relPath}/__init__.py`, `src/${relPath}.py`, `src/${relPath}/__init__.py`]) {
      if (visibleSet.has(cand)) return cand;
    }
    return null;
  }

  const fromDir = posix.dirname(fromRel);
  const joined = posix.normalize(fromDir === '.' ? spec : `${fromDir}/${spec}`);
  if (joined.startsWith('..')) return null;
  const candidates = [
    joined,
    `${joined}.mjs`,
    `${joined}.js`,
    `${joined}.ts`,
    `${joined}.tsx`,
    `${joined}.mts`,
    `${joined}.cjs`,
    `${joined}.cts`,
    `${joined}.jsx`,
    `${joined}/index.mjs`,
    `${joined}/index.js`,
    `${joined}/index.ts`,
    `${joined}/index.tsx`,
  ];
  // TypeScript ESM projects frequently import './foo.js' or './foo.mjs' for './foo.ts' / './foo.mts'
  if (/\.(?:m?js|cjs)$/i.test(joined)) {
    const stem = joined.replace(/\.(?:m?js|cjs)$/i, '');
    candidates.push(`${stem}.ts`, `${stem}.tsx`, `${stem}.mts`, `${stem}.cts`);
  }
  for (const c of candidates) {
    if (visibleSet.has(c)) return c;
  }
  return null;
}

function resolveGitIndexStat(root) {
  try {
    const dotGit = join(resolve(root), '.git');
    if (!existsSync(dotGit)) return null;
    let gitDir = dotGit;
    if (statSync(dotGit).isFile()) {
      const m = /^gitdir:\s*(.+)$/im.exec(readFileSync(dotGit, 'utf8'));
      if (m) gitDir = resolve(root, m[1].trim());
    }
    const idxSt = statSync(join(gitDir, 'index'));
    return { mtime: idxSt.mtimeMs, size: idxSt.size };
  } catch {
    return null;
  }
}

export function loadAndRefreshImpactIndex(root) {
  const cacheFile = impactCachePath(root);
  let prevFiles = {};
  let cachedIndexMtime = null;
  let cachedIndexSize = null;
  if (existsSync(cacheFile)) {
    try {
      const parsed = JSON.parse(readFileSync(cacheFile, 'utf8'));
      if (parsed?.version === IMPACT_INDEX_VERSION && parsed.files && typeof parsed.files === 'object') {
        prevFiles = parsed.files;
        cachedIndexMtime = parsed.git_index_mtime ?? null;
        cachedIndexSize = parsed.git_index_size ?? null;
      }
    } catch {
      prevFiles = {};
    }
  }

  const idxStat = resolveGitIndexStat(root);
  if (
    idxStat &&
    cachedIndexMtime === idxStat.mtime &&
    cachedIndexSize === idxStat.size &&
    Object.keys(prevFiles).length > 0
  ) {
    const statusRaw = gitExec(['status', '--porcelain=v1', '-z', '--untracked-files=normal'], root);
    if (statusRaw === '') {
      const keys = Object.keys(prevFiles).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      const allValid = keys.every((rel) => {
        const c = prevFiles[rel];
        return (
          SOURCE_EXT_RE.test(rel) &&
          c &&
          typeof c.blob_sha === 'string' &&
          Array.isArray(c.specifiers) &&
          Array.isArray(c.symbols) &&
          Array.isArray(c.outline) &&
          Number.isInteger(c.lines)
        );
      });
      if (allValid) {
        return {
          visibleFiles: keys,
          files: prevFiles,
          cache: {
            hits: keys.length,
            misses: 0,
            total_files: keys.length,
            cache_file: cacheFile,
          },
        };
      }
    }
  }

  const lsStageRaw = gitExec(['ls-files', '-s', '-z'], root);
  const indexBlobs = new Map();
  let visibleFiles = [];
  const diskBuffers = new Map();

  if (lsStageRaw !== null) {
    for (const rec of lsStageRaw.split('\0').filter(Boolean)) {
      const tab = rec.indexOf('\t');
      if (tab === -1) continue;
      const meta = rec.slice(0, tab).trim().split(/\s+/);
      const rel = rec.slice(tab + 1);
      if (meta[1] && rel) indexBlobs.set(rel, meta[1]);
    }
    const dirtyRaw = gitExec(['diff-files', '--name-only', '-z'], root) ?? '';
    const dirtySet = new Set(dirtyRaw.split('\0').filter(Boolean));
    const untrackedRaw = gitExec(['ls-files', '--others', '--exclude-standard', '-z'], root) ?? '';
    const allCandidates = [...new Set([...indexBlobs.keys(), ...untrackedRaw.split('\0').filter(Boolean)])];
    visibleFiles = allCandidates
      .filter((rel) => SOURCE_EXT_RE.test(rel) && existsSync(join(root, rel)))
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

    for (const rel of visibleFiles) {
      if (dirtySet.has(rel) || !indexBlobs.has(rel)) {
        try {
          const buf = readFileSync(join(root, rel));
          diskBuffers.set(rel, buf);
          indexBlobs.set(rel, gitBlobShaForBuffer(buf));
        } catch {
          /* unreadable */
        }
      }
    }
  } else {
    visibleFiles = walkCodeFiles(root).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (const rel of visibleFiles) {
      try {
        const buf = readFileSync(join(root, rel));
        diskBuffers.set(rel, buf);
        indexBlobs.set(rel, gitBlobShaForBuffer(buf));
      } catch {
        /* unreadable */
      }
    }
  }

  const nextFiles = {};
  let hits = 0;
  let misses = 0;

  for (const rel of visibleFiles) {
    const blobSha = indexBlobs.get(rel);
    if (!blobSha) continue;
    const cached = prevFiles[rel];
    if (
      cached &&
      cached.blob_sha === blobSha &&
      Array.isArray(cached.specifiers) &&
      Array.isArray(cached.symbols) &&
      Array.isArray(cached.outline) &&
      Number.isInteger(cached.lines)
    ) {
      nextFiles[rel] = cached;
      hits++;
      continue;
    }
    let text;
    try {
      const buf = diskBuffers.get(rel) ?? readFileSync(join(root, rel));
      text = buf.toString('utf8');
    } catch {
      continue;
    }
    const outline = extractOutline(rel, text);
    nextFiles[rel] = {
      blob_sha: blobSha,
      specifiers: extractLocalSpecifiers(rel, text),
      symbols: extractExportedSymbols(rel, text),
      lines: outline.lines,
      outline: outline.entries,
    };
    misses++;
  }

  const nextIdxStat = resolveGitIndexStat(root);
  if (
    misses > 0 ||
    Object.keys(prevFiles).length !== Object.keys(nextFiles).length ||
    !existsSync(cacheFile) ||
    (nextIdxStat && (cachedIndexMtime !== nextIdxStat.mtime || cachedIndexSize !== nextIdxStat.size))
  ) {
    safeWriteFileSync(
      cacheFile,
      JSON.stringify({
        version: IMPACT_INDEX_VERSION,
        updated_at: new Date().toISOString(),
        ...(nextIdxStat ? { git_index_mtime: nextIdxStat.mtime, git_index_size: nextIdxStat.size } : {}),
        files: nextFiles,
      })
    );
  }

  return {
    visibleFiles,
    files: nextFiles,
    cache: {
      hits,
      misses,
      total_files: visibleFiles.length,
      cache_file: cacheFile,
    },
  };
}

export function computeImpact(projectDir, targetFileOrFiles, { cwd = projectDir } = {}) {
  const root = resolve(projectDir);
  const baseCwd = resolve(cwd || root);
  const rawList = Array.isArray(targetFileOrFiles)
    ? targetFileOrFiles
    : String(targetFileOrFiles ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);

  const missing = [];
  const outside = [];
  const prelimTargets = [];
  const rootDrive = path.parse(root).root.toLowerCase();

  for (const rawTarget of rawList) {
    const abs = resolve(baseCwd, rawTarget);
    let isFile = false;
    try {
      isFile = existsSync(abs) && statSync(abs).isFile();
    } catch {
      isFile = false;
    }
    if (!isFile) {
      missing.push(rawTarget);
      continue;
    }
    if (path.parse(abs).root.toLowerCase() !== rootDrive) {
      outside.push(rawTarget);
      continue;
    }
    const alignedAbs =
      WINDOWS && /^[A-Za-z]:/.test(abs) && /^[A-Za-z]:/.test(root) ? `${root[0]}${abs.slice(1)}` : abs;
    const rel = relative(root, alignedAbs).replace(/\\/g, '/');
    if (!rel || rel === '..' || rel.startsWith('../') || isAbsolute(rel)) {
      outside.push(rawTarget);
      continue;
    }
    prelimTargets.push(rel);
  }

  if (missing.length || outside.length) {
    const code = missing.length ? 'TARGET_NOT_FOUND' : 'TARGET_OUTSIDE_REPO';
    const parts = [];
    if (missing.length) parts.push(`Target file not found: ${missing.join(', ')}`);
    if (outside.length) parts.push(`Target file outside repository root: ${outside.join(', ')}`);
    return {
      ok: false,
      code,
      ...(missing.length ? { missing } : {}),
      ...(outside.length ? { outside } : {}),
      error: parts.join('; '),
    };
  }

  const { visibleFiles, files, cache } = loadAndRefreshImpactIndex(root);
  const visibleSet = new Set(visibleFiles);
  const targets = [
    ...new Set(
      prelimTargets.map((rel) =>
        visibleSet.has(rel)
          ? rel
          : WINDOWS
            ? (visibleFiles.find((v) => v.toLowerCase() === rel.toLowerCase()) ?? rel)
            : rel
      )
    ),
  ];
  const resolvedImportsByFile = new Map();
  const goFilesByDir = new Map();
  for (const rel of visibleFiles) {
    if (!/\.go$/i.test(rel)) continue;
    const dir = relDirname(rel);
    if (!goFilesByDir.has(dir)) goFilesByDir.set(dir, []);
    goFilesByDir.get(dir).push(rel);
  }
  const ctx = { root, goFilesByDir, goModules: new Map(), markerDirs: {} };

  for (const rel of visibleFiles) {
    const entry = files[rel];
    if (!entry) continue;
    const resolved = entry.specifiers
      .flatMap((spec) => resolveSpecifierInVisibleSet(rel, spec, visibleSet, ctx) ?? [])
      .filter(Boolean);
    resolvedImportsByFile.set(rel, resolved);
  }

  const unionCallers = new Set();
  const unionTests = new Set();
  const perTarget = [];

  for (const targetRel of targets) {
    const directCallers = [];
    const relatedTests = [];
    for (const rel of visibleFiles) {
      if (rel === targetRel) continue;
      const imports = resolvedImportsByFile.get(rel) || [];
      if (imports.includes(targetRel)) {
        directCallers.push(rel);
        unionCallers.add(rel);
        if (TEST_FILE_RE.test(rel)) {
          relatedTests.push(rel);
          unionTests.add(rel);
        }
      }
    }
    const stem = basename(targetRel, extname(targetRel)).replace(/\.(?:test|spec)$/, '').replace(/^test_/, '');
    for (const rel of visibleFiles) {
      if (TEST_FILE_RE.test(rel) && (basename(rel).startsWith(stem) || basename(rel).includes(stem)) && !relatedTests.includes(rel)) {
        relatedTests.push(rel);
        unionTests.add(rel);
      }
    }
    perTarget.push({
      target: targetRel,
      blob_sha: files[targetRel]?.blob_sha ?? null,
      exported_symbols: files[targetRel]?.symbols ?? [],
      callers_supported:
        CALLERS_EXT_RE.test(targetRel) &&
        (!/\.go$/i.test(targetRel) || findMarkerDir(ctx, relDirname(targetRel), 'go.mod') !== null),
      direct_callers: directCallers.sort(),
      related_tests: relatedTests.sort(),
    });
  }

  return {
    ok: true,
    target: targets[0] ?? null,
    targets,
    exported_symbols:
      perTarget.length === 1
        ? perTarget[0].exported_symbols
        : Object.fromEntries(perTarget.map((p) => [p.target, p.exported_symbols])),
    callers_supported:
      perTarget.length === 1
        ? perTarget[0].callers_supported
        : Object.fromEntries(perTarget.map((p) => [p.target, p.callers_supported])),
    direct_callers: [...unionCallers].sort(),
    related_tests: [...unionTests].sort(),
    ...(perTarget.length > 1 ? { per_target: perTarget } : {}),
    cache,
  };
}

function normalizeMapPattern(raw, root, baseCwd) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return null;
  if (/[*?[\]{}]/.test(trimmed)) {
    return trimmed.replace(/\\/g, '/').replace(/^\.\//, '');
  }
  const abs = isAbsolute(trimmed) ? resolve(trimmed) : resolve(baseCwd, trimmed);
  if (path.parse(abs).root.toLowerCase() === path.parse(root).root.toLowerCase()) {
    const alignedAbs =
      WINDOWS && /^[A-Za-z]:/.test(abs) && /^[A-Za-z]:/.test(root) ? `${root[0]}${abs.slice(1)}` : abs;
    const rel = relative(root, alignedAbs).replace(/\\/g, '/');
    if (rel && rel !== '.' && rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel)) {
      return rel.replace(/\/+$/, '');
    }
  }
  return trimmed.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
}

/**
 * Pull-only compact symbol map (`foundry impact --map [files|globs]`) and bounded mini-map
 * for `foundry task start` `planned_touches`. Expands globs safely against the repo's visible
 * source index with strict file, symbol, and character caps.
 */
export function computeImpactMap(
  projectDir,
  targetsOrGlobs = [],
  { cwd = projectDir, maxFiles = 40, maxSymbolsPerFile = 12, maxChars = 4000 } = {}
) {
  const root = resolve(projectDir);
  const baseCwd = resolve(cwd || root);
  const rawList = (Array.isArray(targetsOrGlobs) ? targetsOrGlobs : String(targetsOrGlobs ?? '').split(','))
    .map((s) => String(s ?? '').trim())
    .filter(Boolean);

  const { visibleFiles, files, cache } = loadAndRefreshImpactIndex(root);
  let matched = visibleFiles;

  if (rawList.length > 0) {
    const patterns = rawList.map((raw) => normalizeMapPattern(raw, root, baseCwd)).filter(Boolean);
    const matchedSet = new Set();
    for (const pat of patterns) {
      const isGlob = /[*?[\]{}]/.test(pat);
      const re = isGlob ? globToRegExp(pat) : null;
      for (const rel of visibleFiles) {
        if (isGlob ? (re.test(rel) || matchScope(pat, rel)) : matchScope(pat, rel)) {
          matchedSet.add(rel);
        }
      }
    }
    matched = [...matchedSet].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  }

  const symbolMap = {};
  const outlineMap = {};
  let included = 0;
  let usedChars = 2;
  let truncated = false;

  for (const rel of matched) {
    if (included >= maxFiles) {
      truncated = true;
      break;
    }
    const allSyms = files[rel]?.symbols ?? [];
    const clippedSyms = allSyms.slice(0, maxSymbolsPerFile);
    if (allSyms.length > maxSymbolsPerFile) truncated = true;
    const entryCost = rel.length + 6 + clippedSyms.reduce((acc, s) => acc + s.length + 3, 0);
    if (included > 0 && usedChars + entryCost > maxChars) {
      truncated = true;
      break;
    }
    symbolMap[rel] = clippedSyms;
    const allOut = files[rel]?.outline ?? [];
    outlineMap[rel] = {
      lines: files[rel]?.lines ?? 0,
      entries: allOut.slice(0, maxSymbolsPerFile),
      ...(allOut.length > maxSymbolsPerFile ? { total_entries: allOut.length } : {}),
    };
    usedChars += entryCost;
    included++;
  }

  return {
    ok: true,
    total_matched: matched.length,
    included,
    truncated,
    files: symbolMap,
    outlines: outlineMap,
    cache,
  };
}

export function buildPlannedTouchesMiniMap(projectDir, plannedTouches = []) {
  const patterns = Array.isArray(plannedTouches) ? plannedTouches.filter((p) => typeof p === 'string' && p.trim()) : [];
  if (!patterns.length) return null;
  const res = computeImpactMap(projectDir, patterns, {
    cwd: projectDir,
    maxFiles: 12,
    maxSymbolsPerFile: 10,
    maxChars: 1500,
  });
  if (res.included === 0) return null;
  return {
    total_matched: res.total_matched,
    included: res.included,
    truncated: res.truncated,
    files: res.files,
  };
}

/**
 * Zero-subprocess bounded line-indexed outline for concrete planned_touches files exceeding minLines.
 * Used by SessionStart, PreCompact, and task start/widen so frontier agents jump directly to Read offset/limit.
 */
export function buildScopeOutlines(
  projectDir,
  plannedTouches = [],
  { minLines = 150, maxFiles = 6, maxEntriesPerFile = 15, maxChars = 1200, maxFileBytes = 1048576 } = {}
) {
  const patterns = Array.isArray(plannedTouches) ? plannedTouches.filter((p) => typeof p === 'string' && p.trim()) : [];
  if (!patterns.length) return [];
  const root = resolve(projectDir);
  const rootDrive = path.parse(root).root.toLowerCase();
  const seen = new Set();
  const out = [];
  let usedChars = 0;

  for (const raw of patterns) {
    if (out.length >= maxFiles) break;
    const trimmed = raw.trim().replace(/\\/g, '/').replace(/^\.\//, '');
    if (!trimmed || /[*?[\]{}]/.test(trimmed) || !OUTLINE_EXT_RE.test(trimmed)) continue;
    const abs = resolve(root, trimmed);
    if (path.parse(abs).root.toLowerCase() !== rootDrive) continue;
    const alignedAbs =
      WINDOWS && /^[A-Za-z]:/.test(abs) && /^[A-Za-z]:/.test(root) ? `${root[0]}${abs.slice(1)}` : abs;
    const rel = relative(root, alignedAbs).replace(/\\/g, '/');
    if (!rel || rel === '..' || rel.startsWith('../') || isAbsolute(rel)) continue;
    const key = WINDOWS ? rel.toLowerCase() : rel;
    if (seen.has(key)) continue;
    seen.add(key);

    let st;
    try {
      st = statSync(abs);
    } catch {
      continue;
    }
    if (!st.isFile() || st.size <= 0 || st.size > maxFileBytes) continue;

    let text;
    try {
      text = readFileSync(abs, 'utf8');
    } catch {
      continue;
    }
    const { lines, entries } = extractOutline(rel, text);
    if (lines <= minLines || entries.length === 0) continue;

    // Cost is the formatted row plus its newline; sample fewer entries until the row fits the budget.
    let clipped = [];
    let lineCost = 0;
    for (let take = Math.min(entries.length, maxEntriesPerFile); take > 0; take--) {
      const sample = selectSpreadEntries(entries, take);
      const more = entries.length - take;
      const cost = `- ${rel} (${lines}L): ${sample.join(', ')}${more > 0 ? ` (+${more} more)` : ''}`.length + 1;
      if (usedChars + cost <= maxChars) {
        clipped = sample;
        lineCost = cost;
        break;
      }
    }
    if (!clipped.length) break;
    out.push({ file: rel, lines, entries: clipped, total_entries: entries.length });
    usedChars += lineCost;
  }
  return out;
}

export function formatScopeOutlineBlock(projectDir, plannedTouches = [], opts = {}) {
  const maxChars = opts.maxChars ?? 1200;
  const header = 'Scope outlines (name:start-end, jump with Read offset/limit):';
  const items = buildScopeOutlines(projectDir, plannedTouches, { ...opts, maxChars: maxChars - header.length });
  if (!items.length) return '';
  const clean = withoutHidden();
  const lines = [header];
  let totalLen = lines[0].length;
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const rel = clean(`outline[${i}].file`, item.file);
    const syms = item.entries.map((e, j) => clean(`outline[${i}].entry[${j}]`, e));
    const more = item.total_entries > item.entries.length ? ` (+${item.total_entries - item.entries.length} more)` : '';
    const row = `- ${rel} (${item.lines}L): ${syms.join(', ')}${more}`;
    if (totalLen + row.length + 1 > maxChars) break;
    lines.push(row);
    totalLen += row.length + 1;
  }
  return lines.length > 1 ? lines.join('\n') : '';
}
