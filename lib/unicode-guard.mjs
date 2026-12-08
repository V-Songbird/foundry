// Standalone invisible-Unicode and instruction-file guard (anneal + collet unified).
// Covers AGENTS.md, CLAUDE.md, GEMINI.md, *.local.md, *.override.md,
// .github/copilot-instructions.md, and .agents/.claude/.cursor/rules/.gemini/*.md(c).
import { existsSync } from 'node:fs';
import path, { dirname, join, resolve } from 'node:path';
import { extractFileMutations } from './host-adapter.mjs';

export const HIDDEN_CHARACTERS =
  /(?<!\p{Extended_Pictographic}\uFE0F?|[\u{1F3FB}-\u{1F3FF}])\u200D|(?<!\p{Extended_Pictographic}|[#*0-9](?=\uFE0F\u20E3))[\uFE0E\uFE0F]|(?<![\u1820-\u1878\u1880-\u18AA])[\u180B-\u180D\u180F]|(?<![\u1820-\u1878\u1880-\u18AA][\u180B-\u180D\u180F]?)\u180E|[\u200B\u200C\u2060\uFEFF\u202A-\u202E\u2066-\u2069\uFE00-\uFE0D\u{E0100}-\u{E01EF}]|(?<!\u{1F3F4}(?=(?:[\u{E0061}-\u{E007A}]{2}|[\u{E0030}-\u{E0039}]{3})[\u{E0030}-\u{E0039}\u{E0061}-\u{E007A}]{1,4}\u{E007F})[\u{E0030}-\u{E0039}\u{E0061}-\u{E007A}]*)[\u{E0000}-\u{E007F}]/gu;

export function hiddenIn(text) {
  return [...String(text ?? '').matchAll(HIDDEN_CHARACTERS)].map(([ch]) => ch.codePointAt(0));
}

export function nameHidden(codes) {
  const isTag = (c) => c >= 0xe0000 && c <= 0xe007f;
  const tags = codes.filter(isTag).length;
  const named = [...new Set(codes.filter((c) => !isTag(c)))].map(
    (c) => `U+${c.toString(16).toUpperCase().padStart(4, '0')}`
  );
  if (tags) named.push(`${tags} Unicode tag character${tags === 1 ? '' : 's'}`);
  return named.join(', ');
}

export const HIDDEN_REPORT = 'Hidden characters omitted: ';

export function withoutHidden() {
  const hidden = new Map();
  const visible = (field, text) => {
    if (typeof text !== 'string') return text;
    const found = hiddenIn(text);
    if (!found.length) return text;
    hidden.set(field, [...(hidden.get(field) ?? []), ...found]);
    return text.replace(HIDDEN_CHARACTERS, '');
  };
  visible.report = () => {
    if (!hidden.size) return null;
    const parts = [...hidden].map(([field, codes]) => `${field} (${nameHidden(codes)})`);
    return `${HIDDEN_REPORT}${parts.join('; ')}.`;
  };
  return visible;
}

const INSTRUCTION_BASENAMES = new Set(['agents.md', 'claude.md', 'gemini.md']);
const INSTRUCTION_DIRS = ['.agents/', '.claude/', '.cursor/rules/', '.gemini/', '.github/instructions/'];

function repoRel(file, cwd) {
  const abs = resolve(cwd, file);
  let dir = dirname(abs);
  while (!existsSync(join(dir, '.git')) && dirname(dir) !== dir) dir = dirname(dir);
  const root = existsSync(join(dir, '.git')) ? dir : resolve(cwd);
  const rel = path.relative(root, abs);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return rel.split(path.sep).join('/');
}

export function isInstructionFile(file, cwd = process.cwd()) {
  if (typeof file !== 'string' || !file) return false;
  const norm = file.replace(/\\/g, '/');
  const base = path.posix.basename(norm).toLowerCase();
  if (INSTRUCTION_BASENAMES.has(base)) return true;
  if (/\.(?:local|override)\.md$/i.test(base)) return true;
  const rel = repoRel(file, cwd)?.toLowerCase() ?? norm.toLowerCase();
  if (rel === '.github/copilot-instructions.md' || rel.endsWith('/.github/copilot-instructions.md')) {
    return true;
  }
  return INSTRUCTION_DIRS.some((dir) => rel.startsWith(dir) || rel.includes(`/${dir}`)) && /\.(?:md|mdc)$/i.test(rel);
}

const withoutLeadingBom = (text) => (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);

export function checkUnicodeGuard(call, root = process.cwd(), isAllowedFile = null) {
  const cwd = call?.cwd || root;
  const violations = [];
  for (const mut of extractFileMutations(call)) {
    if (mut.kind === 'delete' || !mut.filePath) continue;
    if (!isInstructionFile(mut.filePath, cwd)) continue;
    const inspected = mut.kind === 'write' && !mut.append ? withoutLeadingBom(mut.addedText) : mut.addedText;
    const codes = hiddenIn(inspected);
    if (!codes.length) continue;
    const display = repoRel(mut.filePath, cwd) ?? mut.filePath.replace(/\\/g, '/');
    violations.push({ display, codes });
  }
  if (!violations.length) return null;
  if (typeof isAllowedFile === 'function') {
    const unallowed = violations.filter((v) => !isAllowedFile(v.display, { consume: false }));
    if (!unallowed.length) {
      for (const v of violations) isAllowedFile(v.display, { consume: true });
      return null;
    }
    const first = unallowed[0];
    return {
      gate: 'unicode-guard',
      code: 'INSTRUCTION_HIDDEN_UNICODE',
      file: first.display,
      codes: nameHidden(first.codes),
      msg: `${first.display} is an agent instruction file and contains invisible Unicode (${nameHidden(first.codes)}).`,
      fix: 'Remove invisible characters or spell code points literally as U+XXXX.',
    };
  }
  const first = violations[0];
  return {
    gate: 'unicode-guard',
    code: 'INSTRUCTION_HIDDEN_UNICODE',
    file: first.display,
    codes: nameHidden(first.codes),
    msg: `${first.display} is an agent instruction file and contains invisible Unicode (${nameHidden(first.codes)}).`,
    fix: 'Remove invisible characters or spell code points literally as U+XXXX.',
  };
}
