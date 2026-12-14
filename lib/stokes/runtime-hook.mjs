// Node.js Runtime Hook for Stokes CoW Sandbox (`node --import lib/stokes/runtime-hook.mjs`).
// Provides defense-in-depth confinement (network blocking, FS write boundary, HMAC key scrubbing,
// spawn hygiene, deterministic PRNG/clock) and synchronous exit telemetry.
// Roadmap-independent; zero external dependencies; zero dynamic import().
import childProcess from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const RUNTIME_HOOK_PATH = fileURLToPath(import.meta.url);
export const RUNTIME_HOOK_URL = pathToFileURL(RUNTIME_HOOK_PATH).href;
const STOKES_HMAC_ENV_KEY = 'STOKES_SIGMA_HMAC_KEY';

// Capture authentic built-in references before any target code can monkey-patch them.
const nativeFs = {
  mkdirSync: fs.mkdirSync.bind(fs),
  writeFileSync: fs.writeFileSync.bind(fs),
  realpathSyncNative: fs.realpathSync.native.bind(fs.realpathSync),
};

function realOrResolve(targetPath) {
  const abs = resolve(String(targetPath));
  try {
    return nativeFs.realpathSyncNative(abs);
  } catch {
    let cur = abs;
    const tail = [];
    while (dirname(cur) !== cur) {
      const idx = Math.max(cur.lastIndexOf('/'), cur.lastIndexOf('\\'));
      tail.unshift(cur.slice(idx + 1));
      cur = dirname(cur);
      try {
        return resolve(nativeFs.realpathSyncNative(cur), ...tail);
      } catch {
        /* climb to existing ancestor */
      }
    }
    return abs;
  }
}

function isPathInsideAny(targetPath, roots) {
  if (!roots.length) return true;
  const normTarget = realOrResolve(targetPath);
  const cmpTarget = process.platform === 'win32' ? normTarget.toLowerCase() : normTarget;
  for (const root of roots) {
    const cmpRoot = process.platform === 'win32' ? root.toLowerCase() : root;
    const rel = relative(cmpRoot, cmpTarget);
    if (rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !rel.startsWith('../') && !isAbsolute(rel))) return true;
  }
  return false;
}

function isLoopbackHost(host) {
  const h = String(host || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h.startsWith('127.');
}

function isWriteFlag(flags) {
  if (typeof flags === 'number') {
    const acc = flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_APPEND);
    return acc !== 0;
  }
  const s = String(flags ?? 'r');
  return /[wa+]/.test(s);
}

function makeMulberry32(seed) {
  let a = seed >>> 0;
  return function nextRandom() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function sanitizeChildEnv(envObj) {
  if (!envObj || typeof envObj !== 'object') return envObj;
  const out = {};
  for (const [k, v] of Object.entries(envObj)) {
    if (k.toUpperCase() === STOKES_HMAC_ENV_KEY) continue;
    out[k] = v;
  }
  return out;
}

export function readHookConfigFromEnv(env = process.env) {
  if (!env || typeof env !== 'object') return null;
  if (env.STOKES_HOOK_CONFIG) {
    try {
      const parsed = JSON.parse(env.STOKES_HOOK_CONFIG);
      if (parsed && typeof parsed === 'object') return parsed;
    } catch {
      /* fall through to individual env vars */
    }
  }
  if (env.STOKES_RUNTIME_HOOK !== '1') return null;
  const writeRoots = [];
  if (env.STOKES_SANDBOX_ROOT) writeRoots.push(env.STOKES_SANDBOX_ROOT);
  if (env.STOKES_TMP_DIR) writeRoots.push(env.STOKES_TMP_DIR);
  if (env.STOKES_SEED_DIR) writeRoots.push(env.STOKES_SEED_DIR);
  return {
    allowNet: env.STOKES_ALLOW_NET === '1' || env.STOKES_ALLOW_NET === 'true',
    allowLoopback: env.STOKES_ALLOW_LOOPBACK === '1' || env.STOKES_ALLOW_LOOPBACK === 'true',
    blockSpawn: env.STOKES_BLOCK_SPAWN === '1' || env.STOKES_BLOCK_SPAWN === 'true',
    allowedWriteRoots: writeRoots,
    deterministicSeed:
      env.STOKES_DETERMINISTIC_SEED !== undefined && env.STOKES_DETERMINISTIC_SEED !== ''
        ? Number(env.STOKES_DETERMINISTIC_SEED)
        : null,
    fixedTimeMs:
      env.STOKES_FIXED_TIME_MS !== undefined && env.STOKES_FIXED_TIME_MS !== ''
        ? Number(env.STOKES_FIXED_TIME_MS)
        : null,
    hookLogPath: env.STOKES_HOOK_LOG || null,
  };
}

export function installRuntimeHook(config = {}) {
  const allowNet = Boolean(config.allowNet);
  const allowLoopback = Boolean(config.allowLoopback);
  const blockSpawn = Boolean(config.blockSpawn);
  const hookLogPath = config.hookLogPath ? resolve(String(config.hookLogPath)) : null;
  const rawRoots = Array.isArray(config.allowedWriteRoots) ? config.allowedWriteRoots : [];
  const allowedWriteRoots = [...new Set(rawRoots.filter(Boolean).map((r) => realOrResolve(r)))];
  const deterministicSeed =
    config.deterministicSeed !== null && config.deterministicSeed !== undefined && Number.isFinite(Number(config.deterministicSeed))
      ? (Number(config.deterministicSeed) >>> 0)
      : null;
  const fixedTimeMs =
    config.fixedTimeMs !== null && config.fixedTimeMs !== undefined && Number.isFinite(Number(config.fixedTimeMs))
      ? Math.trunc(Number(config.fixedTimeMs))
      : null;

  const telemetry = {
    hook_active: true,
    pid: process.pid,
    node_version: process.version,
    env_scrubbed: false,
    allow_net: allowNet,
    allow_loopback: allowLoopback,
    block_spawn: blockSpawn,
    deterministic_seed: deterministicSeed,
    fixed_time_ms: fixedTimeMs,
    blocked_net: [],
    blocked_fs: [],
    blocked_spawn: [],
  };

  // 1. Scrub STOKES_SIGMA_HMAC_KEY from process.env immediately (case-insensitive on Windows).
  for (const k of Object.keys(process.env)) {
    if (k.toUpperCase() === STOKES_HMAC_ENV_KEY) {
      delete process.env[k];
      telemetry.env_scrubbed = true;
    }
  }

  const restorers = [];
  const pushRestorer = (fn) => restorers.push(fn);

  // 2. Network confinement
  if (!allowNet) {
    const netBlockErr = (kind, target) => {
      if (telemetry.blocked_net.length < 64) {
        telemetry.blocked_net.push({ kind, target: String(target || ''), at: Date.now() });
      }
      const err = new Error(`Stokes sandbox blocked outbound ${kind} connection to ${target || 'unknown'}`);
      err.code = 'ERR_STOKES_NET_BLOCKED';
      return err;
    };

    const origConnect = net.Socket.prototype.connect;
    net.Socket.prototype.connect = function guardedConnect(...args) {
      let host = '';
      let port = '';
      if (args[0] && typeof args[0] === 'object') {
        const opts = Array.isArray(args[0]) ? args[0][0] : args[0];
        if (opts && typeof opts === 'object') {
          if (opts.path) return origConnect.apply(this, args); // local IPC pipe/socket
          host = opts.host || opts.hostname || 'localhost';
          port = opts.port ?? '';
        }
      } else if (typeof args[0] === 'string' && !/^\d+$/.test(args[0])) {
        // IPC path
        return origConnect.apply(this, args);
      } else {
        port = args[0] ?? '';
        host = typeof args[1] === 'string' ? args[1] : 'localhost';
      }
      if (allowLoopback && isLoopbackHost(host)) {
        return origConnect.apply(this, args);
      }
      throw netBlockErr('socket', `${host}:${port}`);
    };
    pushRestorer(() => {
      net.Socket.prototype.connect = origConnect;
    });

    const wrapHttpReq = (mod, label) => {
      const origReq = mod.request;
      const origGet = mod.get;
      mod.request = function guardedRequest(urlOrOpts, ...rest) {
        let host = 'localhost';
        let target = '';
        if (typeof urlOrOpts === 'string' || urlOrOpts instanceof URL) {
          try {
            const u = new URL(String(urlOrOpts));
            host = u.hostname;
            target = u.href;
          } catch {
            target = String(urlOrOpts);
          }
        } else if (urlOrOpts && typeof urlOrOpts === 'object') {
          if (urlOrOpts.socketPath) return origReq.call(this, urlOrOpts, ...rest);
          host = urlOrOpts.hostname || urlOrOpts.host || 'localhost';
          target = `${label}://${host}${urlOrOpts.path || '/'}`;
        }
        if (allowLoopback && isLoopbackHost(host)) {
          return origReq.call(this, urlOrOpts, ...rest);
        }
        throw netBlockErr(label, target);
      };
      mod.get = function guardedGet(urlOrOpts, ...rest) {
        const req = mod.request(urlOrOpts, ...rest);
        req.end();
        return req;
      };
      pushRestorer(() => {
        mod.request = origReq;
        mod.get = origGet;
      });
    };
    wrapHttpReq(http, 'http');
    wrapHttpReq(https, 'https');

    if (typeof globalThis.fetch === 'function') {
      const origFetch = globalThis.fetch;
      globalThis.fetch = function guardedFetch(input, init) {
        let href = '';
        let host = '';
        try {
          href = typeof input === 'string' ? input : input instanceof URL ? input.href : String(input?.url || '');
          const u = new URL(href);
          host = u.hostname;
        } catch {
          /* non-URL or relative */
        }
        if (allowLoopback && isLoopbackHost(host)) {
          return origFetch.call(this, input, init);
        }
        return Promise.reject(netBlockErr('fetch', href || String(input)));
      };
      pushRestorer(() => {
        globalThis.fetch = origFetch;
      });
    }
  }

  // 3. Filesystem write boundary guard (defense-in-depth alongside Node --permission)
  if (allowedWriteRoots.length > 0) {
    const checkWriteTarget = (op, rawPath) => {
      if (typeof rawPath === 'number') return; // fd already opened
      const targetStr =
        rawPath instanceof URL
          ? fileURLToPath(rawPath)
          : Buffer.isBuffer(rawPath)
            ? rawPath.toString('utf8')
            : String(rawPath);
      if (isPathInsideAny(targetStr, allowedWriteRoots)) return;
      if (telemetry.blocked_fs.length < 64) {
        telemetry.blocked_fs.push({ op, path: targetStr, at: Date.now() });
      }
      const err = new Error(`Stokes sandbox blocked filesystem write (${op}) outside sandbox: ${targetStr}`);
      err.code = 'ERR_STOKES_FS_WRITE_BLOCKED';
      throw err;
    };

    const wrapSync = (name, pathArgIndexes, cond = null) => {
      const orig = fs[name];
      if (typeof orig !== 'function') return;
      fs[name] = function guardedFsSync(...args) {
        if (!cond || cond(args)) {
          for (const idx of pathArgIndexes) checkWriteTarget(name, args[idx]);
        }
        return orig.apply(this, args);
      };
      pushRestorer(() => {
        fs[name] = orig;
      });
    };

    wrapSync('writeFileSync', [0]);
    wrapSync('appendFileSync', [0]);
    wrapSync('rmSync', [0]);
    wrapSync('unlinkSync', [0]);
    wrapSync('mkdirSync', [0]);
    wrapSync('renameSync', [0, 1]);
    wrapSync('copyFileSync', [1]);
    wrapSync('openSync', [0], (args) => isWriteFlag(args[1]));

    if (fs.promises) {
      const wrapPromise = (name, pathArgIndexes, cond = null) => {
        const orig = fs.promises[name];
        if (typeof orig !== 'function') return;
        fs.promises[name] = async function guardedFsPromise(...args) {
          if (!cond || cond(args)) {
            for (const idx of pathArgIndexes) checkWriteTarget(`promises.${name}`, args[idx]);
          }
          return orig.apply(this, args);
        };
        pushRestorer(() => {
          fs.promises[name] = orig;
        });
      };
      wrapPromise('writeFile', [0]);
      wrapPromise('appendFile', [0]);
      wrapPromise('rm', [0]);
      wrapPromise('unlink', [0]);
      wrapPromise('mkdir', [0]);
      wrapPromise('rename', [0, 1]);
      wrapPromise('copyFile', [1]);
      wrapPromise('open', [0], (args) => isWriteFlag(args[1]));
    }
  }

  // 4. Child process spawn guard & env hygiene
  const wrapSpawn = (name, optionsIndex) => {
    const orig = childProcess[name];
    if (typeof orig !== 'function') return;
    childProcess[name] = function guardedChildProcess(...args) {
      const cmd = String(args[0] ?? '');
      if (blockSpawn) {
        if (telemetry.blocked_spawn.length < 64) {
          telemetry.blocked_spawn.push({ op: name, command: cmd, at: Date.now() });
        }
        const err = new Error(`Stokes sandbox blocked child_process.${name}(${cmd})`);
        err.code = 'ERR_STOKES_SPAWN_BLOCKED';
        throw err;
      }
      // Sanitize explicit env objects passed by target code
      const optIdx = typeof optionsIndex === 'function' ? optionsIndex(args) : optionsIndex;
      if (optIdx >= 0 && args[optIdx] && typeof args[optIdx] === 'object' && args[optIdx].env) {
        args[optIdx] = { ...args[optIdx], env: sanitizeChildEnv(args[optIdx].env) };
      }
      return orig.apply(this, args);
    };
    pushRestorer(() => {
      childProcess[name] = orig;
    });
  };
  wrapSpawn('spawn', (a) => (Array.isArray(a[1]) ? 2 : 1));
  wrapSpawn('spawnSync', (a) => (Array.isArray(a[1]) ? 2 : 1));
  wrapSpawn('execFile', (a) => (Array.isArray(a[1]) ? 2 : 1));
  wrapSpawn('execFileSync', (a) => (Array.isArray(a[1]) ? 2 : 1));
  wrapSpawn('exec', 1);
  wrapSpawn('execSync', 1);
  wrapSpawn('fork', (a) => (Array.isArray(a[1]) ? 2 : 1));

  // 5. Optional deterministic PRNG & clock
  if (deterministicSeed !== null) {
    const origRandom = Math.random;
    Math.random = makeMulberry32(deterministicSeed);
    pushRestorer(() => {
      Math.random = origRandom;
    });
  }
  if (fixedTimeMs !== null) {
    const origNow = Date.now;
    Date.now = () => fixedTimeMs;
    pushRestorer(() => {
      Date.now = origNow;
    });
  }

  // Propagate monkey-patched built-in methods to named ESM imports (e.g. `import { writeFileSync } from 'node:fs'`).
  syncBuiltinESMExports();

  // 6. Synchronous exit telemetry flush
  const flushTelemetry = (exitCode = process.exitCode ?? 0) => {
    if (!hookLogPath) return;
    try {
      nativeFs.mkdirSync(dirname(hookLogPath), { recursive: true });
      nativeFs.writeFileSync(
        hookLogPath,
        JSON.stringify({ ...telemetry, exit_code: typeof exitCode === 'number' ? exitCode : 0 }),
        'utf8'
      );
    } catch {
      /* best-effort exit log */
    }
  };
  const onExit = (code) => flushTelemetry(code);
  if (hookLogPath) {
    process.on('exit', onExit);
    pushRestorer(() => {
      process.off('exit', onExit);
    });
  }

  return {
    telemetry,
    flushTelemetry,
    uninstall() {
      for (let i = restorers.length - 1; i >= 0; i--) {
        try {
          restorers[i]();
        } catch {
          /* ignore */
        }
      }
      restorers.length = 0;
      syncBuiltinESMExports();
    },
  };
}

// Auto-install when loaded via `node --import lib/stokes/runtime-hook.mjs` with env activation.
const envConfig = readHookConfigFromEnv(process.env);
if (envConfig) {
  installRuntimeHook(envConfig);
}
