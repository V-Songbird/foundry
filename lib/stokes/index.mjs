// Stokes Differential Verification Orchestrator & Dual law_code_digest + proof_token Emitter.
// Ties together Sigma contracts, CoW sandboxes, physical sensors, blankRegions concolic probes,
// closed-loop holonomy, and checkout-free diff hunk ablation.
// Roadmap-independent; zero external dependencies; zero dynamic import(); zero eval()/Function().
import { createHash, createHmac } from 'node:crypto';
import {
  extractObservable,
  measureStateDefect,
  runHolonomySuite,
  verifyHolonomyLoop,
} from './holonomy.mjs';
import {
  buildNodePermissionArgs,
  collectDiffHunks,
  execInAblationSandbox,
  extractConcolicConstants,
  extractRepoConcolicProbes,
  generateDomainProbes,
  prepareCleanAblationWorkspace,
  runDiffHunkAblation,
  STOKES_WORKTREE_PREFIX,
} from './jacobian.mjs';
import { installRuntimeHook, readHookConfigFromEnv, RUNTIME_HOOK_PATH, RUNTIME_HOOK_URL } from './runtime-hook.mjs';
import {
  computeCodeDigest,
  createCowSandbox,
  DEFAULT_IGNORE_DIRS,
  hashFileLFNormalized,
  isBinaryBuffer,
  isSqliteFile,
  normalizeTextLF,
  snapshotSeedDir,
} from './sandbox.mjs';
import {
  comparePngSensors,
  connectCdpWebSocket,
  decodePngBuffer,
  discoverChromiumBrowser,
  evaluateSensor,
  evaluateSensors,
  isUnsafeRegexPattern,
  killProcessTree,
  readCdpSensor,
  readPngSensor,
  readRegexSensor,
  readSqliteSensor,
  readWavSensor,
  resolveSensorPath,
  validateReadOnlySql,
} from './sensors.mjs';
import {
  canonicalizeJson,
  canonicalSigmaBytes,
  checkInlineEvalFlags,
  DEFAULT_STOKES_TIMEOUT_MS,
  formatSigmaCompact,
  hashSigma,
  hmacSigma,
  inferRuntimeFromArgv,
  normalizeSigma,
  parseDomainSpec,
  parseSigmaCompact,
  resolveTargetSources,
  sealSigma,
  SIGMA_HMAC_DOMAIN,
  SIGMA_SCHEMA_VERSION,
  SIGMA_SEAL_SCHEMA,
  STOKES_HMAC_ENV_KEY,
  stripStokesEnv,
  timingSafeEqualHex,
  tokenizeCommand,
  validateSigma,
  verifySigmaSeal,
} from './sigma.mjs';

export {
  buildNodePermissionArgs,
  canonicalizeJson,
  canonicalSigmaBytes,
  checkInlineEvalFlags,
  collectDiffHunks,
  comparePngSensors,
  computeCodeDigest,
  connectCdpWebSocket,
  createCowSandbox,
  decodePngBuffer,
  DEFAULT_IGNORE_DIRS,
  DEFAULT_STOKES_TIMEOUT_MS,
  discoverChromiumBrowser,
  evaluateSensor,
  evaluateSensors,
  execInAblationSandbox,
  extractConcolicConstants,
  extractObservable,
  extractRepoConcolicProbes,
  formatSigmaCompact,
  generateDomainProbes,
  hashFileLFNormalized,
  hashSigma,
  hmacSigma,
  inferRuntimeFromArgv,
  installRuntimeHook,
  isBinaryBuffer,
  isSqliteFile,
  isUnsafeRegexPattern,
  killProcessTree,
  measureStateDefect,
  normalizeSigma,
  normalizeTextLF,
  parseDomainSpec,
  parseSigmaCompact,
  prepareCleanAblationWorkspace,
  readCdpSensor,
  readHookConfigFromEnv,
  readPngSensor,
  readRegexSensor,
  readSqliteSensor,
  readWavSensor,
  resolveSensorPath,
  resolveTargetSources,
  runDiffHunkAblation,
  runHolonomySuite,
  RUNTIME_HOOK_PATH,
  RUNTIME_HOOK_URL,
  sealSigma,
  SIGMA_HMAC_DOMAIN,
  SIGMA_SCHEMA_VERSION,
  SIGMA_SEAL_SCHEMA,
  snapshotSeedDir,
  STOKES_HMAC_ENV_KEY,
  STOKES_WORKTREE_PREFIX,
  stripStokesEnv,
  timingSafeEqualHex,
  tokenizeCommand,
  validateReadOnlySql,
  validateSigma,
  verifyHolonomyLoop,
  verifySigmaSeal,
};

export const STOKES_LAW_CODE_DOMAIN = 'foundry-stokes-law-code-v1';
export const STOKES_PROOF_TOKEN_DOMAIN = 'foundry-stokes-proof-v1';
export const STOKES_PROOF_SCHEMA = 'foundry.stokes.proof.v1';

const HEX64_RE = /^[0-9a-f]{64}$/i;
const FORBIDDEN_PROPS = new Set(['__proto__', 'constructor', 'prototype']);

// ---------------------------------------------------------------------------
// 1. Dual law_code_digest + proof_token Emission & Parsing
// ---------------------------------------------------------------------------

export function computeLawCodeDigest({
  sigmaSha256,
  codeDigest,
  resolvedSources = [],
  seedDigest = null,
  provenance = 'owner-sealed',
} = {}) {
  if (!HEX64_RE.test(String(sigmaSha256 || ''))) {
    const err = new Error(`Invalid sigmaSha256 for law_code_digest: ${sigmaSha256}`);
    err.code = 'INVALID_DIGEST';
    throw err;
  }
  if (!HEX64_RE.test(String(codeDigest || ''))) {
    const err = new Error(`Invalid codeDigest for law_code_digest: ${codeDigest}`);
    err.code = 'INVALID_DIGEST';
    throw err;
  }
  const cleanSources = [...new Set((resolvedSources || []).map((s) => String(s).replace(/\\/g, '/').replace(/^\.\//, '')).filter(Boolean))].sort();
  const payload = {
    schema: 'foundry.stokes.law_code.v1',
    sigma_sha256: String(sigmaSha256).toLowerCase(),
    code_digest: String(codeDigest).toLowerCase(),
    resolved_sources: cleanSources,
    seed_digest: seedDigest ? String(seedDigest).toLowerCase() : null,
    provenance: String(provenance || 'owner-sealed'),
  };
  return createHash('sha256')
    .update(STOKES_LAW_CODE_DOMAIN, 'utf8')
    .update('\0', 'utf8')
    .update(canonicalizeJson(payload), 'utf8')
    .digest('hex');
}

export function classifyProofState({ ok = false, inconclusive = false, timedOut = false } = {}) {
  if (ok && !inconclusive && !timedOut) return 'proven';
  if (inconclusive || timedOut) return 'inconclusive';
  return 'failed';
}

export function emitProofToken({
  sigmaId,
  sigmaSha256,
  lawCodeDigest,
  codeDigest,
  seedDigest = null,
  provenance = 'owner-sealed',
  sealAlg = null,
  verdict = 'proven',
  lawsPassed = 0,
  lawsTotal = 0,
  holonomyPassed = 0,
  holonomyTotal = 0,
  holonomyDigest = null,
  ablationResult = 'skipped',
  ablationSensitive = 0,
  ablationEvaluated = 0,
  sensorsDigest = null,
  key = null,
} = {}) {
  const effectiveLawDigest =
    lawCodeDigest ||
    computeLawCodeDigest({
      sigmaSha256,
      codeDigest,
      seedDigest,
      provenance,
    });

  const payload = {
    version: 1,
    schema: STOKES_PROOF_SCHEMA,
    sigma_id: String(sigmaId || ''),
    sigma_sha256: String(sigmaSha256 || '').toLowerCase(),
    law_code_digest: String(effectiveLawDigest).toLowerCase(),
    code_digest: String(codeDigest || '').toLowerCase(),
    seed_digest: seedDigest ? String(seedDigest).toLowerCase() : null,
    provenance: String(provenance || 'owner-sealed'),
    seal_alg: sealAlg ? String(sealAlg) : null,
    verdict: String(verdict || 'failed'),
    laws_passed: Math.trunc(Number(lawsPassed) || 0),
    laws_total: Math.trunc(Number(lawsTotal) || 0),
    holonomy_passed: Math.trunc(Number(holonomyPassed) || 0),
    holonomy_total: Math.trunc(Number(holonomyTotal) || 0),
    holonomy_digest: holonomyDigest ? String(holonomyDigest).toLowerCase() : null,
    ablation_result: String(ablationResult || 'skipped'),
    ablation_sensitive: Math.trunc(Number(ablationSensitive) || 0),
    ablation_evaluated: Math.trunc(Number(ablationEvaluated) || 0),
    sensors_digest: sensorsDigest ? String(sensorsDigest).toLowerCase() : null,
  };

  const canonical = canonicalizeJson(payload);
  const sha = createHash('sha256')
    .update(STOKES_PROOF_TOKEN_DOMAIN, 'utf8')
    .update('\0', 'utf8')
    .update(canonical, 'utf8')
    .digest('hex');

  const hasKey = key !== null && key !== undefined && (Buffer.isBuffer(key) ? key.length > 0 : String(key).length > 0);
  const hmac = hasKey
    ? createHmac('sha256', key)
        .update(STOKES_PROOF_TOKEN_DOMAIN, 'utf8')
        .update('\0', 'utf8')
        .update(canonical, 'utf8')
        .digest('hex')
    : null;

  const digest = hmac || sha;
  const proofToken = `v1;state=${payload.verdict};law=${payload.law_code_digest.slice(0, 16)};proof=${digest.slice(0, 16)};provenance=${payload.provenance}`;

  return {
    schema: STOKES_PROOF_SCHEMA,
    proof_state: payload.verdict,
    law_code_digest: payload.law_code_digest,
    proof_token: proofToken,
    proof_token_digest: digest,
    proof_token_sha256: sha,
    ...(hmac ? { proof_token_hmac: hmac } : {}),
    alg: hmac ? 'hmac-sha256' : 'sha256',
    provenance: payload.provenance,
    payload,
  };
}

export function parseProofToken(tokenStr) {
  if (typeof tokenStr !== 'string' || !tokenStr.trim()) {
    return { ok: false, code: 'INVALID_PROOF_TOKEN', message: 'Proof token must be a non-empty string' };
  }
  const parts = tokenStr.trim().split(';');
  if (parts[0] !== 'v1') {
    return { ok: false, code: 'INVALID_PROOF_TOKEN', message: `Unsupported proof token version "${parts[0]}"` };
  }
  const kv = {};
  for (const part of parts.slice(1)) {
    const eq = part.indexOf('=');
    if (eq <= 0) {
      return { ok: false, code: 'INVALID_PROOF_TOKEN', message: `Malformed proof token segment "${part}"` };
    }
    kv[part.slice(0, eq).trim()] = part.slice(eq + 1).trim();
  }
  if (!['proven', 'failed', 'inconclusive'].includes(kv.state)) {
    return { ok: false, code: 'INVALID_PROOF_TOKEN', message: `Invalid proof state "${kv.state}"` };
  }
  if (!/^[0-9a-f]{16}$/i.test(kv.law || '') || !/^[0-9a-f]{16}$/i.test(kv.proof || '')) {
    return { ok: false, code: 'INVALID_PROOF_TOKEN', message: 'Proof token law/proof prefixes must be 16 hex chars' };
  }
  if (!['owner-sealed', 'agent-write-once'].includes(kv.provenance)) {
    return { ok: false, code: 'INVALID_PROOF_TOKEN', message: `Invalid provenance "${kv.provenance}"` };
  }
  return {
    ok: true,
    version: 1,
    state: kv.state,
    law_prefix: kv.law.toLowerCase(),
    proof_prefix: kv.proof.toLowerCase(),
    provenance: kv.provenance,
  };
}

// ---------------------------------------------------------------------------
// 2. Zero-Eval Safe Law Expression Parser & Evaluator
// ---------------------------------------------------------------------------

function tokenizeLawExpr(expr) {
  const src = String(expr || '');
  const tokens = [];
  let i = 0;
  const len = src.length;

  while (i < len) {
    const ch = src[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const q = ch;
      let j = i + 1;
      let val = '';
      while (j < len && src[j] !== q) {
        if (src[j] === '\\' && j + 1 < len) {
          val += src[j + 1];
          j += 2;
          continue;
        }
        val += src[j++];
      }
      if (j >= len) throw Object.assign(new Error('Unclosed string in law expression'), { code: 'LAW_SYNTAX_ERROR' });
      tokens.push({ type: 'str', value: val });
      i = j + 1;
      continue;
    }
    const numMatch = /^(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?/.exec(src.slice(i));
    if (numMatch) {
      const n = Number(numMatch[0]);
      if (!Number.isFinite(n)) throw Object.assign(new Error(`Non-finite literal "${numMatch[0]}"`), { code: 'NON_FINITE_OBSERVABLE' });
      tokens.push({ type: 'num', value: n });
      i += numMatch[0].length;
      continue;
    }
    const three = src.slice(i, i + 3);
    if (three === '===' || three === '!==') {
      tokens.push({ type: 'op', value: three });
      i += 3;
      continue;
    }
    const two = src.slice(i, i + 2);
    if (['==', '!=', '<=', '>=', '&&', '||', '=>'].includes(two)) {
      tokens.push({ type: 'op', value: two });
      i += 2;
      continue;
    }
    if ('+-*/%<>!().[],?:'.includes(ch)) {
      tokens.push({ type: 'punc', value: ch });
      i++;
      continue;
    }
    const idMatch = /^[A-Za-z_][A-Za-z0-9_]*/.exec(src.slice(i));
    if (idMatch) {
      const word = idMatch[0];
      if (word === 'true' || word === 'false') tokens.push({ type: 'bool', value: word === 'true' });
      else if (word === 'null') tokens.push({ type: 'null', value: null });
      else if (word === 'and') tokens.push({ type: 'op', value: '&&' });
      else if (word === 'or') tokens.push({ type: 'op', value: '||' });
      else if (word === 'not') tokens.push({ type: 'punc', value: '!' });
      else if (word === 'implies') tokens.push({ type: 'op', value: '=>' });
      else tokens.push({ type: 'id', value: word });
      i += word.length;
      continue;
    }
    throw Object.assign(new Error(`Unexpected token "${ch}" in law expression`), { code: 'LAW_SYNTAX_ERROR' });
  }
  return tokens;
}

function parseLawAst(expr) {
  const tokens = tokenizeLawExpr(expr);
  let pos = 0;
  const peek = () => tokens[pos] || null;
  const consume = () => tokens[pos++];
  const expect = (type, value = null) => {
    const t = consume();
    if (!t || t.type !== type || (value !== null && t.value !== value)) {
      throw Object.assign(new Error(`Expected ${value ?? type} in law expression`), { code: 'LAW_SYNTAX_ERROR' });
    }
    return t;
  };

  const parsePrimary = () => {
    const t = peek();
    if (!t) throw Object.assign(new Error('Unexpected end of law expression'), { code: 'LAW_SYNTAX_ERROR' });
    if (t.type === 'num' || t.type === 'str' || t.type === 'bool' || t.type === 'null') {
      consume();
      return { kind: 'lit', value: t.value };
    }
    if (t.type === 'id') {
      consume();
      return { kind: 'id', name: t.value };
    }
    if (t.type === 'punc' && t.value === '(') {
      consume();
      const inner = parseImplies();
      expect('punc', ')');
      return inner;
    }
    if (t.type === 'punc' && t.value === '[') {
      consume();
      const items = [];
      if (!(peek()?.type === 'punc' && peek().value === ']')) {
        for (;;) {
          items.push(parseImplies());
          if (peek()?.type === 'punc' && peek().value === ',') {
            consume();
            continue;
          }
          break;
        }
      }
      expect('punc', ']');
      return { kind: 'arr', items };
    }
    throw Object.assign(new Error(`Unexpected token "${t.value}" in law expression`), { code: 'LAW_SYNTAX_ERROR' });
  };

  const parsePostfix = () => {
    let node = parsePrimary();
    for (;;) {
      const t = peek();
      if (!t) break;
      if (t.type === 'punc' && t.value === '.') {
        consume();
        const prop = expect('id').value;
        node = { kind: 'member', object: node, property: prop };
        continue;
      }
      if (t.type === 'punc' && t.value === '[') {
        consume();
        const index = parseImplies();
        expect('punc', ']');
        node = { kind: 'index', object: node, index };
        continue;
      }
      if (t.type === 'punc' && t.value === '(') {
        consume();
        const args = [];
        if (!(peek()?.type === 'punc' && peek().value === ')')) {
          for (;;) {
            args.push(parseImplies());
            if (peek()?.type === 'punc' && peek().value === ',') {
              consume();
              continue;
            }
            break;
          }
        }
        expect('punc', ')');
        node = { kind: 'call', callee: node, args };
        continue;
      }
      break;
    }
    return node;
  };

  const parseUnary = () => {
    const t = peek();
    if (t && t.type === 'punc' && (t.value === '!' || t.value === '-' || t.value === '+')) {
      consume();
      return { kind: 'unary', op: t.value, arg: parseUnary() };
    }
    return parsePostfix();
  };

  const parseMul = () => {
    let left = parseUnary();
    while (peek()?.type === 'punc' && ['*', '/', '%'].includes(peek().value)) {
      const op = consume().value;
      left = { kind: 'bin', op, left, right: parseUnary() };
    }
    return left;
  };

  const parseAdd = () => {
    let left = parseMul();
    while (peek()?.type === 'punc' && ['+', '-'].includes(peek().value)) {
      const op = consume().value;
      left = { kind: 'bin', op, left, right: parseMul() };
    }
    return left;
  };

  const parseRel = () => {
    let left = parseAdd();
    while (
      (peek()?.type === 'punc' && ['<', '>'].includes(peek().value)) ||
      (peek()?.type === 'op' && ['<=', '>=', '==', '===', '!=', '!=='].includes(peek().value))
    ) {
      const op = consume().value;
      left = { kind: 'bin', op, left, right: parseAdd() };
    }
    return left;
  };

  const parseAnd = () => {
    let left = parseRel();
    while (peek()?.type === 'op' && peek().value === '&&') {
      consume();
      left = { kind: 'bin', op: '&&', left, right: parseRel() };
    }
    return left;
  };

  const parseOr = () => {
    let left = parseAnd();
    while (peek()?.type === 'op' && peek().value === '||') {
      consume();
      left = { kind: 'bin', op: '||', left, right: parseAnd() };
    }
    return left;
  };

  const parseTernary = () => {
    const test = parseOr();
    if (peek()?.type === 'punc' && peek().value === '?') {
      consume();
      const consequent = parseImplies();
      expect('punc', ':');
      const alternate = parseImplies();
      return { kind: 'cond', test, consequent, alternate };
    }
    return test;
  };

  const parseImplies = () => {
    let left = parseTernary();
    if (peek()?.type === 'op' && peek().value === '=>') {
      consume();
      left = { kind: 'bin', op: '=>', left, right: parseImplies() };
    }
    return left;
  };

  const ast = parseImplies();
  if (pos < tokens.length) {
    throw Object.assign(new Error(`Unexpected trailing token "${tokens[pos].value}" in law expression`), { code: 'LAW_SYNTAX_ERROR' });
  }
  return ast;
}

const PURE_LAW_BUILTINS = {
  abs: (x) => Math.abs(x),
  min: (...xs) => Math.min(...xs),
  max: (...xs) => Math.max(...xs),
  floor: (x) => Math.floor(x),
  ceil: (x) => Math.ceil(x),
  round: (x) => Math.round(x),
  len: (x) => (Array.isArray(x) || typeof x === 'string' ? x.length : x && typeof x === 'object' ? Object.keys(x).length : 0),
  length: (x) => (Array.isArray(x) || typeof x === 'string' ? x.length : 0),
  size: (x) => (Array.isArray(x) || typeof x === 'string' ? x.length : x && typeof x === 'object' ? Object.keys(x).length : 0),
  count: (x) => (Array.isArray(x) ? x.length : 0),
  sum: (arr) => (Array.isArray(arr) ? arr.reduce((a, b) => a + Number(b), 0) : Number(arr)),
  dist: (a, b) => Math.abs(Number(a) - Number(b)),
  norm: (arr) => (Array.isArray(arr) ? Math.sqrt(arr.reduce((a, b) => a + Number(b) ** 2, 0)) : Math.abs(Number(arr))),
  keys: (obj) => (obj && typeof obj === 'object' ? Object.keys(obj) : []),
  values: (obj) => (obj && typeof obj === 'object' ? Object.values(obj) : []),
  Number: (x) => Number(x),
  String: (x) => String(x),
  Boolean: (x) => Boolean(x),
};

const SAFE_MATH = {
  abs: Math.abs,
  min: Math.min,
  max: Math.max,
  floor: Math.floor,
  ceil: Math.ceil,
  round: Math.round,
  sqrt: Math.sqrt,
};

function assertFiniteValue(val) {
  if (typeof val === 'number' && !Number.isFinite(val)) {
    throw Object.assign(new Error(`Law evaluated to non-finite number: ${val}`), { code: 'NON_FINITE_OBSERVABLE' });
  }
  return val;
}

export async function evaluateLawExpression(expr, { vars = {}, callbacks = {}, tolerance = 0 } = {}) {
  const ast = parseLawAst(expr);
  const tol = Number.isFinite(Number(tolerance)) && Number(tolerance) >= 0 ? Number(tolerance) : 0;

  const evalNode = async (node) => {
    switch (node.kind) {
      case 'lit':
        return assertFiniteValue(node.value);
      case 'arr': {
        const out = [];
        for (const item of node.items) out.push(await evalNode(item));
        return out;
      }
      case 'id': {
        if (FORBIDDEN_PROPS.has(node.name)) {
          throw Object.assign(new Error(`Forbidden identifier "${node.name}"`), { code: 'LAW_EVAL_ERROR' });
        }
        if (node.name === 'Math') return SAFE_MATH;
        if (Object.hasOwn(vars, node.name)) return assertFiniteValue(vars[node.name]);
        if (Object.hasOwn(callbacks, node.name)) return callbacks[node.name];
        if (Object.hasOwn(PURE_LAW_BUILTINS, node.name)) return PURE_LAW_BUILTINS[node.name];
        throw Object.assign(new Error(`Unknown identifier "${node.name}" in law expression`), { code: 'LAW_UNKNOWN_IDENT' });
      }
      case 'member': {
        if (FORBIDDEN_PROPS.has(node.property)) {
          throw Object.assign(new Error(`Forbidden property "${node.property}"`), { code: 'LAW_EVAL_ERROR' });
        }
        const obj = await evalNode(node.object);
        if (obj === null || obj === undefined) {
          throw Object.assign(new Error(`Cannot read property "${node.property}" of ${obj}`), { code: 'OBSERVABLE_MISSING' });
        }
        if (node.property === 'length' && (typeof obj === 'string' || Array.isArray(obj))) return obj.length;
        if (typeof obj === 'object' && Object.hasOwn(obj, node.property)) {
          return assertFiniteValue(obj[node.property]);
        }
        throw Object.assign(new Error(`Missing property "${node.property}" on observable`), { code: 'OBSERVABLE_MISSING' });
      }
      case 'index': {
        const obj = await evalNode(node.object);
        const idx = await evalNode(node.index);
        if (typeof idx === 'string' && FORBIDDEN_PROPS.has(idx)) {
          throw Object.assign(new Error(`Forbidden index "${idx}"`), { code: 'LAW_EVAL_ERROR' });
        }
        if (obj === null || obj === undefined) {
          throw Object.assign(new Error(`Cannot index into ${obj}`), { code: 'OBSERVABLE_MISSING' });
        }
        return assertFiniteValue(obj[idx]);
      }
      case 'call': {
        const fn = await evalNode(node.callee);
        if (typeof fn !== 'function') {
          throw Object.assign(new Error('Attempted to call a non-function in law expression'), { code: 'LAW_EVAL_ERROR' });
        }
        const args = [];
        for (const a of node.args) args.push(await evalNode(a));
        return assertFiniteValue(await fn(...args));
      }
      case 'unary': {
        const v = await evalNode(node.arg);
        if (node.op === '!') return !v;
        if (node.op === '-') return assertFiniteValue(-Number(v));
        if (node.op === '+') return assertFiniteValue(+Number(v));
        throw Object.assign(new Error(`Unknown unary op ${node.op}`), { code: 'LAW_EVAL_ERROR' });
      }
      case 'cond': {
        const test = await evalNode(node.test);
        return test ? evalNode(node.consequent) : evalNode(node.alternate);
      }
      case 'bin': {
        if (node.op === '&&') return Boolean(await evalNode(node.left)) && Boolean(await evalNode(node.right));
        if (node.op === '||') return Boolean(await evalNode(node.left)) || Boolean(await evalNode(node.right));
        if (node.op === '=>') return !Boolean(await evalNode(node.left)) || Boolean(await evalNode(node.right));
        const l = await evalNode(node.left);
        const r = await evalNode(node.right);
        if (node.op === '+') {
          return typeof l === 'string' || typeof r === 'string' ? `${l}${r}` : assertFiniteValue(Number(l) + Number(r));
        }
        if (node.op === '-') return assertFiniteValue(Number(l) - Number(r));
        if (node.op === '*') return assertFiniteValue(Number(l) * Number(r));
        if (node.op === '/') {
          if (Number(r) === 0) throw Object.assign(new Error('Division by zero in law expression'), { code: 'NON_FINITE_OBSERVABLE' });
          return assertFiniteValue(Number(l) / Number(r));
        }
        if (node.op === '%') {
          if (Number(r) === 0) throw Object.assign(new Error('Modulo by zero in law expression'), { code: 'NON_FINITE_OBSERVABLE' });
          return assertFiniteValue(Number(l) % Number(r));
        }
        if (node.op === '==' || node.op === '===') {
          if (typeof l === 'number' && typeof r === 'number') return Math.abs(l - r) <= tol;
          return measureStateDefect(l, r, { tolerance: tol }).ok;
        }
        if (node.op === '!=' || node.op === '!==') {
          if (typeof l === 'number' && typeof r === 'number') return Math.abs(l - r) > tol;
          return !measureStateDefect(l, r, { tolerance: tol }).ok;
        }
        if (node.op === '<') return Number(l) < Number(r) + tol;
        if (node.op === '<=') return Number(l) <= Number(r) + tol;
        if (node.op === '>') return Number(l) > Number(r) - tol;
        if (node.op === '>=') return Number(l) >= Number(r) - tol;
        throw Object.assign(new Error(`Unknown binary operator "${node.op}"`), { code: 'LAW_EVAL_ERROR' });
      }
      default:
        throw Object.assign(new Error(`Unsupported AST node "${node.kind}"`), { code: 'LAW_EVAL_ERROR' });
    }
  };

  const value = await evalNode(ast);
  return { ok: Boolean(value), value };
}

// ---------------------------------------------------------------------------
// 3. Stokes Contract Verification Engine (`verifyStokesContract`)
// ---------------------------------------------------------------------------

function selectPrimaryObservation(sensorResults, runRes) {
  const vals = sensorResults?.values || {};
  const keys = Object.keys(vals);
  if (keys.length === 1) return vals[keys[0]];
  if (Object.hasOwn(vals, 'out')) return vals.out;
  if (keys.length > 0) return vals;
  const trimmed = String(runRes?.stdout ?? '').trim();
  if (/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(trimmed)) {
    const n = Number(trimmed);
    if (Number.isFinite(n)) return Object.is(n, -0) ? 0 : n;
  }
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return JSON.parse(trimmed);
    } catch {
      /* raw string */
    }
  }
  return trimmed;
}

function summarizeSensorsForDigest(readingsMap) {
  const out = {};
  for (const k of Object.keys(readingsMap || {}).sort()) {
    const r = readingsMap[k];
    if (!r || typeof r !== 'object') {
      out[k] = r;
      continue;
    }
    const { duration_ms: _d, elapsed_ms: _e, ...stable } = r;
    out[k] = stable;
  }
  return out;
}

async function executeLawsAndHolonomy(
  sigma,
  {
    repoRoot,
    resolvedSources,
    sigmaSha256,
    maxSamples = 8,
    timeoutMs = DEFAULT_STOKES_TIMEOUT_MS,
    stepMap = null,
    extraReadRoots = [],
    linkCaches = true,
    deterministicSeed = null,
    fixedTimeMs = null,
    allowLoopback = false,
    browserPath = null,
    wsUrl = null,
  }
) {
  const concolicRes = extractRepoConcolicProbes(repoRoot, resolvedSources, sigma.domain, {
    seed: sigmaSha256,
    maxSamples,
  });
  if (!concolicRes.ok) {
    return {
      ok: false,
      code: concolicRes.code,
      error: concolicRes.message,
      laws_passed: 0,
      laws_total: sigma.laws.length,
      holonomy_passed: 0,
      holonomy_total: sigma.holonomy.length,
      holonomy: null,
      concolic: null,
      law_results: [],
      sensor_snapshots: [],
    };
  }

  const effTimeout = Math.min(timeoutMs, sigma.target.timeout_ms || timeoutMs);
  const sbx = createCowSandbox({
    repoRoot,
    seedDir: sigma.target.seed_dir || null,
    linkCaches,
    allowNet: Boolean(sigma.target.allow_net),
    allowLoopback,
    extraReadRoots,
    deterministicSeed,
    fixedTimeMs,
  });

  const lawResults = [];
  const sensorSnapshots = [];
  let holonomyResult = null;
  let anyTimedOut = false;

  try {
    const evalSensorsOn = async (targetSbx, runRes = null) => {
      if (!Object.keys(sigma.sensors || {}).length) {
        return { ok: true, readings: {}, values: {} };
      }
      return evaluateSensors(sigma.sensors, {
        sandbox: targetSbx,
        workDir: targetSbx.workDir,
        seedDir: targetSbx.seedDir,
        run: runRes || { stdout: '', stderr: '', exit_code: 0 },
        allowNet: Boolean(sigma.target.allow_net),
        timeoutMs: effTimeout,
        browserPath,
        wsUrl,
      });
    };

    const runTargetWithArgs = async (targetSbx, argValues, probeEnv = {}) => {
      const cliArgs = [...sigma.target.cmd, ...argValues.map((a) => (typeof a === 'object' ? JSON.stringify(a) : String(a)))];
      const run = await targetSbx.exec(cliArgs, {
        cwd: sigma.target.cwd,
        env: {
          ...sigma.target.env,
          ...probeEnv,
          STOKES_ARGS_JSON: JSON.stringify(argValues),
        },
        timeoutMs: effTimeout,
      });
      if (run.timed_out) anyTimedOut = true;
      if (!run.ok) {
        const err = new Error(run.error || run.stderr || `Target command exited with ${run.exit_code}`);
        err.code = run.timed_out ? 'TARGET_TIMEOUT' : 'TARGET_FAILED';
        err.timed_out = Boolean(run.timed_out);
        throw err;
      }
      const sensors = await evalSensorsOn(targetSbx, run);
      if (!sensors.ok) {
        const err = new Error(sensors.error || 'Sensor evaluation failed');
        err.code = sensors.code || 'SENSOR_FAILED';
        throw err;
      }
      return { run, sensors, primary: selectPrimaryObservation(sensors, run) };
    };

    const vectors = concolicRes.vectors.length > 0 ? concolicRes.vectors : [{}];

    for (const law of sigma.laws) {
      const expr = law.expr;
      const usesRunCall = /\b(?:run|obs)\s*\(/.test(expr);
      const usesPrePost = /\b(?:pre|post|before|after)\b/.test(expr);
      let trialsPassed = 0;
      let failure = null;

      for (const vec of vectors) {
        const probeEnv = { STOKES_PROBE_JSON: JSON.stringify(vec) };
        for (const [k, v] of Object.entries(vec)) {
          probeEnv[`STOKES_VAR_${k.toUpperCase().replace(/[^A-Z0-9_]/g, '_')}`] = typeof v === 'object' ? JSON.stringify(v) : String(v);
        }

        const runCache = new Map();
        const callbacks = {
          run: async (...callArgs) => {
            const key = canonicalizeJson(callArgs);
            if (runCache.has(key)) return runCache.get(key);
            const trialSbx = sbx.fork();
            try {
              const res = await runTargetWithArgs(trialSbx, callArgs, probeEnv);
              runCache.set(key, res.primary);
              if (sensorSnapshots.length < 16) sensorSnapshots.push(summarizeSensorsForDigest(res.sensors.readings));
              return res.primary;
            } finally {
              trialSbx.dispose();
            }
          },
          obs: async (...callArgs) => {
            const trialSbx = sbx.fork();
            try {
              const res = await runTargetWithArgs(trialSbx, callArgs, probeEnv);
              if (sensorSnapshots.length < 16) sensorSnapshots.push(summarizeSensorsForDigest(res.sensors.readings));
              return res.sensors.values;
            } finally {
              trialSbx.dispose();
            }
          },
        };

        let vars = { ...vec };
        let trialSbx = null;
        try {
          if (usesPrePost || !usesRunCall) {
            trialSbx = sbx.fork();
            const preSensors = await evalSensorsOn(trialSbx, { stdout: '', stderr: '', exit_code: 0 });
            const argList = Object.keys(vec)
              .sort()
              .map((k) => vec[k]);
            const postRes = await runTargetWithArgs(trialSbx, argList, probeEnv);
            if (sensorSnapshots.length < 16) sensorSnapshots.push(summarizeSensorsForDigest(postRes.sensors.readings));
            vars = {
              ...vars,
              ...postRes.sensors.values,
              stdout: postRes.run.stdout,
              stderr: postRes.run.stderr,
              exit_code: postRes.run.exit_code,
              pre: preSensors.ok ? preSensors.values : {},
              before: preSensors.ok ? preSensors.values : {},
              post: postRes.sensors.values,
              after: postRes.sensors.values,
            };
          }

          const evalRes = await evaluateLawExpression(expr, {
            vars,
            callbacks,
            tolerance: law.tolerance ?? 0,
          });
          if (!evalRes.ok) {
            failure = {
              code: 'LAW_VIOLATED',
              probe: vec,
              message: `Law "${law.id}" (${law.kind}) falsified on probe ${JSON.stringify(vec)}: ${expr}`,
            };
            break;
          }
          trialsPassed++;
        } catch (err) {
          if (err?.timed_out) anyTimedOut = true;
          failure = {
            code: err?.code || 'LAW_EVAL_ERROR',
            probe: vec,
            timed_out: Boolean(err?.timed_out),
            message: `Law "${law.id}" failed on probe ${JSON.stringify(vec)}: ${err?.message || String(err)}`,
          };
          break;
        } finally {
          if (trialSbx) trialSbx.dispose();
        }
      }

      lawResults.push({
        id: law.id,
        kind: law.kind,
        ok: !failure,
        trials_passed: trialsPassed,
        trials_total: vectors.length,
        ...(failure ? { code: failure.code, error: failure.message, counterexample: failure.probe } : {}),
      });
    }

    if (sigma.holonomy.length > 0) {
      const defaultStepMap = {};
      if (stepMap && typeof stepMap === 'object') {
        Object.assign(defaultStepMap, stepMap);
      }
      const executeStep = async (step, targetSbx) => {
        if (typeof step === 'string' && Object.hasOwn(defaultStepMap, step)) {
          const mapped = defaultStepMap[step];
          if (typeof mapped === 'function') return mapped(targetSbx);
          return targetSbx.exec(mapped, { cwd: sigma.target.cwd, env: sigma.target.env, timeoutMs: effTimeout });
        }
        if (typeof step === 'string') {
          const stepTokens = tokenizeCommand(step);
          const cmd =
            stepTokens.ok && stepTokens.argv.length > 1
              ? stepTokens.argv
              : [...sigma.target.cmd, step];
          return targetSbx.exec(cmd, { cwd: sigma.target.cwd, env: sigma.target.env, timeoutMs: effTimeout });
        }
        return targetSbx.exec(step, { cwd: sigma.target.cwd, env: sigma.target.env, timeoutMs: effTimeout });
      };

      const observe = Object.keys(sigma.sensors || {}).length
        ? async (targetSbx, lastRun) => {
            const sensors = await evalSensorsOn(targetSbx, lastRun || { stdout: '', stderr: '', exit_code: 0 });
            if (!sensors.ok) {
              const err = new Error(sensors.error || 'Holonomy sensor observation failed');
              err.code = sensors.code || 'OBSERVE_FAILED';
              throw err;
            }
            return sensors.values;
          }
        : null;

      holonomyResult = await runHolonomySuite(sigma.holonomy, {
        sandbox: sbx,
        executeStep,
        ...(observe ? { observe } : {}),
      });
      if (holonomyResult.results?.some((r) => r.code === 'STEP_TIMEOUT')) anyTimedOut = true;
    }

    const lawsPassed = lawResults.filter((r) => r.ok).length;
    const lawsOk = lawsPassed === lawResults.length;
    const holonomyOk = !holonomyResult || holonomyResult.ok;
    const sensorsDigest = createHash('sha256')
      .update(canonicalizeJson(sensorSnapshots), 'utf8')
      .digest('hex');

    return {
      ok: lawsOk && holonomyOk,
      timed_out: anyTimedOut,
      ...(!lawsOk ? { code: lawResults.find((r) => !r.ok)?.code || 'LAW_VIOLATED', error: lawResults.find((r) => !r.ok)?.error } : {}),
      ...(lawsOk && !holonomyOk ? { code: holonomyResult.code || 'HOLONOMY_FAILED', error: holonomyResult.results?.find((r) => !r.ok)?.error } : {}),
      seed_digest: sbx.seedDigest,
      laws_passed: lawsPassed,
      laws_total: lawResults.length,
      holonomy_passed: holonomyResult ? holonomyResult.passed : 0,
      holonomy_total: holonomyResult ? holonomyResult.loops_checked : 0,
      holonomy: holonomyResult,
      concolic: {
        branch_sites: concolicRes.concolic.branch_sites,
        numbers: concolicRes.concolic.numbers,
        strings: concolicRes.concolic.strings,
        probe_vectors: vectors.length,
      },
      law_results: lawResults,
      sensors_digest: sensorsDigest,
    };
  } finally {
    sbx.dispose();
  }
}

export async function verifyStokesContract(
  contractInput,
  {
    repoRoot,
    key = null,
    requireSeal = false,
    requireHmac = false,
    provenance = null,
    maxSamples = 8,
    timeoutMs = DEFAULT_STOKES_TIMEOUT_MS,
    stepMap = null,
    ablate = false,
    baseRef = 'HEAD',
    changedFiles = null,
    maxHunks = 16,
    minSensitivity = null,
    extraReadRoots = [],
    linkCaches = true,
    deterministicSeed = null,
    fixedTimeMs = null,
    allowLoopback = false,
    browserPath = null,
    wsUrl = null,
  } = {}
) {
  const started = Date.now();
  if (!repoRoot) {
    return {
      ok: false,
      code: 'REPO_ROOT_REQUIRED',
      error: 'verifyStokesContract requires repoRoot',
      duration_ms: Date.now() - started,
    };
  }

  // 1. Validate or verify sealed manifest
  let sigma;
  let sigmaSha256;
  let resolvedSources = [];
  let sealInfo = null;
  let effectiveProvenance = provenance || 'owner-sealed';

  const isManifest =
    (contractInput && typeof contractInput === 'object' && contractInput.schema === SIGMA_SEAL_SCHEMA) ||
    (typeof contractInput === 'string' && contractInput.trim().startsWith('{') && contractInput.includes(SIGMA_SEAL_SCHEMA));

  if (isManifest || requireSeal || requireHmac) {
    const verified = verifySigmaSeal(contractInput, { key, requireHmac, repoRoot, requireSources: true });
    if (!verified.ok) {
      return {
        ok: false,
        code: verified.code,
        error: verified.errors?.[0]?.message || 'Sigma seal verification failed',
        errors: verified.errors,
        duration_ms: Date.now() - started,
      };
    }
    sigma = verified.sigma;
    sigmaSha256 = verified.sigma_sha256;
    resolvedSources = verified.resolved_sources;
    effectiveProvenance = verified.provenance;
    sealInfo = {
      alg: verified.alg,
      digest: verified.digest,
      provenance: verified.provenance,
      sealed_at: verified.sealed_at,
      sealed_pre_code: verified.sealed_pre_code,
    };
  } else {
    const validated = validateSigma(contractInput, { repoRoot, requireSources: true });
    if (!validated.ok) {
      return {
        ok: false,
        code: validated.code,
        error: validated.errors?.[0]?.message || 'Sigma validation failed',
        errors: validated.errors,
        duration_ms: Date.now() - started,
      };
    }
    sigma = validated.sigma;
    sigmaSha256 = hashSigma(sigma);
    resolvedSources = validated.resolved_sources;
  }

  // 2. Compute LF-normalized repo codeDigest
  const codeDigestInfo = computeCodeDigest(repoRoot);

  // 3. Execute laws & holonomy in isolated CoW sandbox
  const execRes = await executeLawsAndHolonomy(sigma, {
    repoRoot,
    resolvedSources,
    sigmaSha256,
    maxSamples,
    timeoutMs,
    stepMap,
    extraReadRoots,
    linkCaches,
    deterministicSeed,
    fixedTimeMs,
    allowLoopback,
    browserPath,
    wsUrl,
  });

  // 4. Optional checkout-free diff hunk ablation in `foundry-stokeswt-*/wt`
  let ablation = null;
  if (ablate && execRes.ok) {
    ablation = await runDiffHunkAblation(repoRoot, {
      baseRef,
      changedFiles,
      maxHunks,
      minSensitivity,
      timeoutMs,
      linkCaches,
      evaluate: async ({ wtDir, junctionRealpaths }) => {
        const sub = await executeLawsAndHolonomy(sigma, {
          repoRoot: wtDir,
          resolvedSources,
          sigmaSha256,
          maxSamples: Math.min(maxSamples, 6),
          timeoutMs,
          stepMap,
          extraReadRoots: [...extraReadRoots, ...junctionRealpaths],
          linkCaches,
          deterministicSeed,
          fixedTimeMs,
          allowLoopback,
          browserPath,
          wsUrl,
        });
        return {
          ok: sub.ok,
          timed_out: Boolean(sub.timed_out),
          error: sub.error || null,
        };
      },
    });
  }

  const ablationOk = !ablation || ablation.ok;
  const overallOk = execRes.ok && ablationOk;
  const inconclusive = Boolean(ablation?.inconclusive) || (!overallOk && Boolean(execRes.timed_out));
  const proofState = classifyProofState({ ok: overallOk, inconclusive, timedOut: Boolean(execRes.timed_out || ablation?.result === 'timed-out') });

  // 5. Dual deterministic `law_code_digest` + `proof_token` emission
  const lawCodeDigest = computeLawCodeDigest({
    sigmaSha256,
    codeDigest: codeDigestInfo.digest,
    resolvedSources,
    seedDigest: execRes.seed_digest ?? null,
    provenance: effectiveProvenance,
  });

  const tokenInfo = emitProofToken({
    sigmaId: sigma.id,
    sigmaSha256,
    lawCodeDigest,
    codeDigest: codeDigestInfo.digest,
    seedDigest: execRes.seed_digest ?? null,
    provenance: effectiveProvenance,
    sealAlg: sealInfo?.alg ?? null,
    verdict: proofState,
    lawsPassed: execRes.laws_passed,
    lawsTotal: execRes.laws_total,
    holonomyPassed: execRes.holonomy_passed,
    holonomyTotal: execRes.holonomy_total,
    holonomyDigest: execRes.holonomy?.holonomy_digest ?? null,
    ablationResult: ablation ? ablation.result : 'skipped',
    ablationSensitive: ablation ? ablation.sensitive : 0,
    ablationEvaluated: ablation ? ablation.evaluated : 0,
    sensorsDigest: execRes.sensors_digest ?? null,
    key,
  });

  const code = !execRes.ok ? execRes.code : !ablationOk ? ablation.code || 'ABLATION_FAILED' : null;
  const error = !execRes.ok ? execRes.error : !ablationOk ? ablation.error || 'Diff hunk ablation failed' : null;

  return {
    ok: overallOk,
    ...(code ? { code } : {}),
    ...(error ? { error } : {}),
    sigma_id: sigma.id,
    sigma_sha256: sigmaSha256,
    code_digest: codeDigestInfo.digest,
    seed_digest: execRes.seed_digest ?? null,
    resolved_sources: resolvedSources,
    provenance: effectiveProvenance,
    ...(sealInfo ? { seal: sealInfo } : {}),
    law_code_digest: tokenInfo.law_code_digest,
    proof_token: tokenInfo.proof_token,
    proof_token_digest: tokenInfo.proof_token_digest,
    proof_token_sha256: tokenInfo.proof_token_sha256,
    ...(tokenInfo.proof_token_hmac ? { proof_token_hmac: tokenInfo.proof_token_hmac } : {}),
    proof_state: proofState,
    inconclusive,
    laws: {
      passed: execRes.laws_passed,
      total: execRes.laws_total,
      results: execRes.law_results,
    },
    ...(execRes.holonomy ? { holonomy: execRes.holonomy } : {}),
    ...(execRes.concolic ? { concolic: execRes.concolic } : {}),
    ...(ablation ? { ablation } : {}),
    meter: {
      elapsed_ms: Date.now() - started,
      files_hashed: codeDigestInfo.file_count,
    },
  };
}
