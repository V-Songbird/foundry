import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';

import {
  blankCodeRegions,
  blankCsInterpolatedLiterals,
  collectFileMutants,
  parseUnifiedDiffHunks,
  revertUnifiedHunk,
} from '../lib/mutator.mjs';
import {
  classifyProofState,
  comparePngSensors,
  computeLawCodeDigest,
  discoverChromiumBrowser,
  emitProofToken,
  evaluateLawExpression,
  evaluateSensors,
  execInAblationSandbox,
  extractConcolicConstants,
  extractRepoConcolicProbes,
  formatSigmaCompact,
  generateDomainProbes,
  installRuntimeHook,
  isUnsafeRegexPattern,
  killProcessTree,
  parseProofToken,
  parseSigmaCompact,
  readCdpSensor,
  readHttpSensor,
  readPngSensor,
  readRegexSensor,
  readSqliteSensor,
  readWavSensor,
  runDiffHunkAblation,
  sealSigma,
  STOKES_HMAC_ENV_KEY,
  STOKES_WORKTREE_PREFIX,
  validateReadOnlySql,
  validateSigma,
  verifyStokesContract,
} from '../lib/stokes/index.mjs';
import { isStrictLoopbackHost } from '../lib/stokes/runtime-hook.mjs';
import { runStokesSync, STOKES_RUNNER_PATH } from '../lib/stokes/runner.mjs';

const requireBuiltin = createRequire(import.meta.url);
const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

function withTempDir(fn, prefix = 'stokes-sensors-test-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const cleanup = () => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  try {
    const out = fn(dir);
    if (out && typeof out.then === 'function') return out.finally(cleanup);
    cleanup();
    return out;
  } catch (err) {
    cleanup();
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Deterministic Synthetic PNG & WAV Encoders (Reference Oracles for Tests)
// ---------------------------------------------------------------------------

const CRC32_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([typeBuf, data]);
  let c = 0xffffffff;
  for (let i = 0; i < body.length; i++) c = CRC32_TABLE[(c ^ body[i]) & 0xff] ^ (c >>> 8);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE((c ^ 0xffffffff) >>> 0, 0);
  return Buffer.concat([lenBuf, body, crcBuf]);
}

function encodeTestPng(width, height, rgbaPixels, { colorType = 6, filterType = 0, palette = null } = {}) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bitDepth
  ihdr[9] = colorType;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const bpp = colorType === 6 ? 4 : colorType === 2 ? 3 : 1;
  const stride = width * bpp;
  const rawPixels = Buffer.alloc(height * stride);
  for (let p = 0; p < width * height; p++) {
    if (colorType === 6) {
      rgbaPixels.copy(rawPixels, p * 4, p * 4, p * 4 + 4);
    } else if (colorType === 2) {
      rawPixels[p * 3] = rgbaPixels[p * 4];
      rawPixels[p * 3 + 1] = rgbaPixels[p * 4 + 1];
      rawPixels[p * 3 + 2] = rgbaPixels[p * 4 + 2];
    } else {
      rawPixels[p] = rgbaPixels[p * 4];
    }
  }

  const paeth = (a, b, c) => {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  };

  const scanlines = Buffer.alloc(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    const srcOff = y * stride;
    const dstOff = y * (stride + 1);
    scanlines[dstOff] = filterType;
    for (let x = 0; x < stride; x++) {
      const cur = rawPixels[srcOff + x];
      const a = x >= bpp ? rawPixels[srcOff + x - bpp] : 0;
      const b = y > 0 ? rawPixels[srcOff - stride + x] : 0;
      const c = x >= bpp && y > 0 ? rawPixels[srcOff - stride + x - bpp] : 0;
      let enc = cur;
      if (filterType === 1) enc = (cur - a) & 0xff;
      else if (filterType === 2) enc = (cur - b) & 0xff;
      else if (filterType === 3) enc = (cur - ((a + b) >>> 1)) & 0xff;
      else if (filterType === 4) enc = (cur - paeth(a, b, c)) & 0xff;
      scanlines[dstOff + 1 + x] = enc;
    }
  }

  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const chunks = [sig, pngChunk('IHDR', ihdr)];
  if (palette) chunks.push(pngChunk('PLTE', palette));
  chunks.push(pngChunk('IDAT', deflateSync(scanlines)));
  chunks.push(pngChunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(chunks);
}

function encodeTestWav({ sampleRate = 8000, channels = 1, bitsPerSample = 16, audioFormat = 1, samples = [] } = {}) {
  const bytesPerSample = bitsPerSample / 8;
  const dataBuf = Buffer.alloc(samples.length * bytesPerSample);
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i];
    const off = i * bytesPerSample;
    if (audioFormat === 3 && bitsPerSample === 32) {
      dataBuf.writeFloatLE(s, off);
    } else if (bitsPerSample === 8) {
      dataBuf[off] = Math.max(0, Math.min(255, Math.round(s * 128 + 128)));
    } else if (bitsPerSample === 16) {
      dataBuf.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(s * 32767))), off);
    } else if (bitsPerSample === 24) {
      const v = Math.max(-8388608, Math.min(8388607, Math.round(s * 8388607)));
      dataBuf[off] = v & 0xff;
      dataBuf[off + 1] = (v >> 8) & 0xff;
      dataBuf[off + 2] = (v >> 16) & 0xff;
    }
  }
  const fmtBuf = Buffer.alloc(16);
  fmtBuf.writeUInt16LE(audioFormat, 0);
  fmtBuf.writeUInt16LE(channels, 2);
  fmtBuf.writeUInt32LE(sampleRate, 4);
  fmtBuf.writeUInt32LE(sampleRate * channels * bytesPerSample, 8);
  fmtBuf.writeUInt16LE(channels * bytesPerSample, 12);
  fmtBuf.writeUInt16LE(bitsPerSample, 14);

  const riff = Buffer.alloc(12);
  riff.write('RIFF', 0, 'ascii');
  riff.writeUInt32LE(4 + (8 + fmtBuf.length) + (8 + dataBuf.length), 4);
  riff.write('WAVE', 8, 'ascii');
  const fmtHdr = Buffer.alloc(8);
  fmtHdr.write('fmt ', 0, 'ascii');
  fmtHdr.writeUInt32LE(fmtBuf.length, 4);
  const dataHdr = Buffer.alloc(8);
  dataHdr.write('data', 0, 'ascii');
  dataHdr.writeUInt32LE(dataBuf.length, 4);
  return Buffer.concat([riff, fmtHdr, fmtBuf, dataHdr, dataBuf]);
}

// Minimal RFC 6455 loopback server for deterministic CDP protocol tests (zero deps).
function startMockCdpServer(handlers) {
  const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
  const sendWsText = (socket, obj) => {
    const payload = Buffer.from(JSON.stringify(obj), 'utf8');
    let hdr;
    if (payload.length < 126) {
      hdr = Buffer.from([0x81, payload.length]);
    } else if (payload.length < 65536) {
      hdr = Buffer.alloc(4);
      hdr[0] = 0x81;
      hdr[1] = 126;
      hdr.writeUInt16BE(payload.length, 2);
    } else {
      hdr = Buffer.alloc(10);
      hdr[0] = 0x81;
      hdr[1] = 127;
      hdr.writeBigUInt64BE(BigInt(payload.length), 2);
    }
    socket.write(Buffer.concat([hdr, payload]));
  };

  return new Promise((resolveServer, rejectServer) => {
    const sockets = new Set();
    const server = http.createServer((_req, res) => {
      res.writeHead(404);
      res.end();
    });
    server.on('upgrade', (req, socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      const key = req.headers['sec-websocket-key'];
      const accept = createHash('sha1').update(`${key}${WS_GUID}`, 'ascii').digest('base64');
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
          'Upgrade: websocket\r\n' +
          'Connection: Upgrade\r\n' +
          `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
      );
      let buf = Buffer.alloc(0);
      socket.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        while (buf.length >= 2) {
          const opcode = buf[0] & 0x0f;
          const masked = (buf[1] & 0x80) !== 0;
          let len = buf[1] & 0x7f;
          let off = 2;
          if (len === 126) {
            if (buf.length < 4) return;
            len = buf.readUInt16BE(2);
            off = 4;
          } else if (len === 127) {
            if (buf.length < 10) return;
            len = Number(buf.readBigUInt64BE(2));
            off = 10;
          }
          const maskLen = masked ? 4 : 0;
          if (buf.length < off + maskLen + len) return;
          const payload = Buffer.from(buf.subarray(off + maskLen, off + maskLen + len));
          if (masked) {
            const mask = buf.subarray(off, off + 4);
            for (let i = 0; i < len; i++) payload[i] ^= mask[i & 3];
          }
          buf = buf.subarray(off + maskLen + len);
          if (opcode === 0x8) {
            socket.end();
            return;
          }
          if (opcode === 0x1) {
            const msg = JSON.parse(payload.toString('utf8'));
            handlers(msg, (out) => sendWsText(socket, out));
          }
        }
      });
    });
    server.on('error', rejectServer);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolveServer({
        wsUrl: `ws://127.0.0.1:${port}/devtools/page/test-1`,
        browserWsUrl: `ws://127.0.0.1:${port}/devtools/browser/test-b1`,
        close: () =>
          new Promise((done) => {
            for (const s of sockets) s.destroy();
            server.close(() => done());
          }),
      });
    });
  });
}

// ---------------------------------------------------------------------------
// 1. Architectural Invariants
// ---------------------------------------------------------------------------

describe('Stokes wave-2 modules architectural invariants', () => {
  test('sensors, jacobian, index, and runner are roadmap-independent with zero dynamic import() or eval()', () => {
    const files = [
      'lib/stokes/sensors.mjs',
      'lib/stokes/jacobian.mjs',
      'lib/stokes/index.mjs',
      'lib/stokes/runner.mjs',
    ];
    for (const rel of files) {
      const src = readFileSync(join(REPO_ROOT, rel), 'utf8');
      const codeOnly = blankCodeRegions(src, rel, { stripComments: true, stripStrings: true });
      assert.doesNotMatch(codeOnly, /\bimport\s*\(/, `${rel} must not call dynamic import()`);
      assert.doesNotMatch(codeOnly, /\beval\s*\(|\bnew\s+Function\s*\(/, `${rel} must not use eval/Function`);
      assert.doesNotMatch(
        src,
        /from\s+['"][^'"]*(?:ledger|roadmap-reader)\.mjs['"]/,
        `${rel} must remain roadmap-independent`
      );
    }
  });
});

// ---------------------------------------------------------------------------
// 2. Bounded SQLite & Regex Sensors
// ---------------------------------------------------------------------------

describe('Bounded SQLite and Regex sensors', () => {
  test('SQLite sensor enforces read-only single statements, bounds rows/bytes, and reads WAL databases safely', () => {
    // Reject mutating, multi-statement, and PRAGMA queries fail-closed
    for (const [badSql, expectedCode] of [
      ['DELETE FROM accounts', 'SQLITE_MUTATING_QUERY'],
      ['INSERT INTO accounts VALUES (1)', 'SQLITE_MUTATING_QUERY'],
      ['PRAGMA user_version = 9', 'SQLITE_MUTATING_QUERY'],
      ['SELECT 1; DROP TABLE accounts', 'SQLITE_MULTI_STATEMENT'],
      ['/* trick */ UPDATE accounts SET bal = 0', 'SQLITE_MUTATING_QUERY'],
      ['SELECT * FROM t WHERE a = 1; -- ok\n; DELETE FROM t', 'SQLITE_MULTI_STATEMENT'],
      ['WITH x AS (SELECT 1) DELETE FROM t', 'SQLITE_MUTATING_QUERY'],
    ]) {
      const check = validateReadOnlySql(badSql);
      assert.equal(check.ok, false, `expected rejection for ${badSql}`);
      assert.equal(check.code, expectedCode);
    }

    withTempDir((dir) => {
      const { DatabaseSync } = requireBuiltin('node:sqlite');
      const dbPath = join(dir, 'ledger.db');
      const db = new DatabaseSync(dbPath);
      try {
        db.exec('PRAGMA journal_mode=WAL; CREATE TABLE items(id INTEGER PRIMARY KEY, val INTEGER);');
        for (let i = 1; i <= 10; i++) db.exec(`INSERT INTO items VALUES (${i}, ${i * 10});`);

        const scalar = readSqliteSensor('ledger.db', 'SELECT sum(val) AS total FROM items', { workDir: dir });
        assert.equal(scalar.ok, true);
        assert.equal(scalar.value, 550);
        assert.equal(scalar.row_count, 1);
        assert.match(scalar.digest, /^[0-9a-f]{64}$/);

        const bounded = readSqliteSensor('ledger.db', 'SELECT id, val FROM items ORDER BY id', {
          workDir: dir,
          maxRows: 3,
        });
        assert.equal(bounded.ok, true);
        assert.equal(bounded.row_count, 3);
        assert.equal(bounded.truncated, true);

        const strictBounded = readSqliteSensor('ledger.db', 'SELECT id, val FROM items ORDER BY id', {
          workDir: dir,
          maxRows: 3,
          strictLimit: true,
        });
        assert.equal(strictBounded.ok, false);
        assert.equal(strictBounded.code, 'SQLITE_RESULT_TRUNCATED');

        // Path traversal fails closed
        const escapeRes = readSqliteSensor('../ledger.db', 'SELECT 1', { workDir: dir });
        assert.equal(escapeRes.ok, false);
        assert.equal(escapeRes.code, 'PATH_ESCAPE');
      } finally {
        db.close();
      }
    });
  });

  test('Regex sensor extracts bounded matches/numbers and blocks ReDoS nested quantifiers', () => {
    for (const unsafe of ['(a+)+$', '(.+)*x', '(a|aa)+$', '(\\w+){2,}']) {
      assert.equal(isUnsafeRegexPattern(unsafe), true, `expected ReDoS block on ${unsafe}`);
      const r = readRegexSensor('aaaaaaaaaaaaaaaaaaaaaaaa!', unsafe);
      assert.equal(r.ok, false);
      assert.equal(r.code, 'REGEX_UNSAFE_PATTERN');
    }

    const r = readRegexSensor('score=12.5\nscore=99\nscore=104\n', '/score=([0-9.]+)/', { maxMatches: 2 });
    assert.equal(r.ok, true);
    assert.equal(r.matched, true);
    assert.equal(r.count, 2);
    assert.equal(r.truncated, true);
    assert.equal(r.numeric_value, 12.5);
    assert.equal(r.value, 12.5);

    // Zero-length match pattern terminates cleanly without infinite loop
    const zeroLen = readRegexSensor('abc', '^', { flags: 'm', maxMatches: 5 });
    assert.equal(zeroLen.ok, true);
    assert.equal(zeroLen.count, 1);
  });
});

// ---------------------------------------------------------------------------
// 3. Bounded PNG & WAV Physical Media Sensors
// ---------------------------------------------------------------------------

describe('Bounded PNG and WAV physical sensors', () => {
  test('PNG sensor unfilters all 5 filter types identically, computes pixel telemetry/diff, and rejects corrupt/oversized PNGs', () => {
    // 4x4 RGBA test pattern with varying colors and alpha
    const w = 4;
    const h = 4;
    const pixels = Buffer.alloc(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const o = (y * w + x) * 4;
        pixels[o] = x * 60;
        pixels[o + 1] = y * 60;
        pixels[o + 2] = (x + y) * 30;
        pixels[o + 3] = x === 0 && y === 0 ? 0 : 255;
      }
    }

    // All 5 PNG scanline filters (0=None, 1=Sub, 2=Up, 3=Avg, 4=Paeth) must yield identical pixel_sha256!
    const baseline = readPngSensor(encodeTestPng(w, h, pixels, { filterType: 0 }));
    assert.equal(baseline.ok, true, JSON.stringify(baseline));
    assert.equal(baseline.width, 4);
    assert.equal(baseline.height, 4);
    assert.equal(baseline.pixel_count, 16);
    assert.equal(baseline.has_alpha, true);
    assert.equal(baseline.opaque_ratio, 15 / 16);
    assert.equal(baseline.unique_color_count, 16);

    for (const ft of [1, 2, 3, 4]) {
      const res = readPngSensor(encodeTestPng(w, h, pixels, { filterType: ft }));
      assert.equal(res.ok, true, `filter ${ft} failed: ${res.message}`);
      assert.equal(res.pixel_sha256, baseline.pixel_sha256, `filter ${ft} pixel hash drifted`);
      assert.deepEqual(res.mean_rgb, baseline.mean_rgb);
      assert.equal(res.mean_luma, baseline.mean_luma);
    }

    // Indexed palette PNG (colorType 3)
    const palette = Buffer.from([255, 0, 0, 0, 255, 0]);
    const idxPx = Buffer.from([0, 0, 0, 255, 1, 0, 0, 255]);
    const idxPng = encodeTestPng(2, 1, idxPx, { colorType: 3, palette });
    const idxRes = readPngSensor(idxPng);
    assert.equal(idxRes.ok, true);
    assert.deepEqual(idxRes.mean_rgb, [127.5, 127.5, 0]);

    // Compare identical vs shifted PNG
    const pngA = encodeTestPng(w, h, pixels, { filterType: 0 });
    const pixelsB = Buffer.from(pixels);
    pixelsB[4] = Math.min(255, pixelsB[4] + 40);
    const pngB = encodeTestPng(w, h, pixelsB, { filterType: 4 });
    const diffSame = comparePngSensors(pngA, encodeTestPng(w, h, pixels, { filterType: 4 }));
    assert.equal(diffSame.ok, true);
    assert.equal(diffSame.identical, true);
    assert.equal(diffSame.mae, 0);

    const diffMod = comparePngSensors(pngA, pngB);
    assert.equal(diffMod.ok, true);
    assert.equal(diffMod.identical, false);
    assert.equal(diffMod.changed_pixels, 1);
    assert.equal(diffMod.max_channel_delta, 40);
    assert.ok(diffMod.rmse > 0);

    // Corrupt CRC fails closed
    const badCrc = Buffer.from(pngA);
    badCrc[badCrc.length - 1] ^= 0xff;
    assert.equal(readPngSensor(badCrc).code, 'PNG_CORRUPT_CRC');

    // Invalid signature & pixel budget cap fail closed
    assert.equal(readPngSensor(Buffer.from('not-a-png')).code, 'PNG_INVALID_SIGNATURE');
    assert.equal(readPngSensor(pngA, { maxPixels: 8 }).code, 'PNG_TOO_LARGE');
  });

  test('WAV sensor measures sine peak/RMS/ZCR/clipping/silence and rejects NaN floats or corrupt headers', () => {
    const sr = 8000;
    const freq = 400; // 400 Hz -> ~800 zero crossings/sec
    const n = 4000; // 0.5 s
    const sine = Array.from({ length: n }, (_, i) => 0.5 * Math.sin((2 * Math.PI * freq * i) / sr));
    const wav16 = encodeTestWav({ sampleRate: sr, channels: 1, bitsPerSample: 16, audioFormat: 1, samples: sine });
    const r16 = readWavSensor(wav16);
    assert.equal(r16.ok, true, JSON.stringify(r16));
    assert.equal(r16.sample_rate, 8000);
    assert.equal(r16.channels, 1);
    assert.equal(r16.bits_per_sample, 16);
    assert.equal(r16.duration_sec, 0.5);
    assert.ok(Math.abs(r16.peak_amplitude - 0.5) < 0.002);
    assert.ok(Math.abs(r16.rms - 0.5 / Math.SQRT2) < 0.005);
    assert.ok(Math.abs(r16.zero_crossing_rate - 800) < 10);
    assert.equal(r16.silent, false);
    assert.equal(r16.clipped_samples, 0);

    // Digital silence
    const silentWav = encodeTestWav({ sampleRate: 8000, bitsPerSample: 16, samples: new Array(200).fill(0) });
    const rSilent = readWavSensor(silentWav);
    assert.equal(rSilent.ok, true);
    assert.equal(rSilent.silent, true);
    assert.equal(rSilent.peak_dbfs, null);

    // 24-bit clipped audio
    const clippedWav = encodeTestWav({ sampleRate: 8000, bitsPerSample: 24, samples: [1.0, -1.0, 0.25, -0.25] });
    const rClip = readWavSensor(clippedWav);
    assert.equal(rClip.ok, true);
    assert.equal(rClip.clipped_samples, 2);

    // IEEE float32 with NaN fails closed
    const nanWav = encodeTestWav({ sampleRate: 8000, bitsPerSample: 32, audioFormat: 3, samples: [0.1, Number.NaN, 0.2] });
    const rNan = readWavSensor(nanWav);
    assert.equal(rNan.ok, false);
    assert.equal(rNan.code, 'NON_FINITE_AUDIO_SAMPLE');

    // Oversized sample cap & bad signature fail closed
    assert.equal(readWavSensor(wav16, { maxSamples: 100 }).code, 'WAV_TOO_MANY_SAMPLES');
    assert.equal(readWavSensor(Buffer.alloc(64)).code, 'WAV_INVALID_SIGNATURE');
  });
});

// ---------------------------------------------------------------------------
// 4. CDP Sensor, Cross-OS Browser Discovery, and Process-Tree Teardown
// ---------------------------------------------------------------------------

describe('Bounded CDP sensor, cross-OS discovery, and process-tree teardown', () => {
  test('discoverChromiumBrowser resolves platform-specific binaries across win32, darwin, and linux', () => {
    const winEdge = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
    const winChrome = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
    const foundWin = discoverChromiumBrowser({
      platform: 'win32',
      env: { 'ProgramFiles(x86)': 'C:\\Program Files (x86)', ProgramFiles: 'C:\\Program Files' },
      exists: (p) => p === winEdge || p === winChrome,
    });
    assert.equal(foundWin.found, true);
    assert.equal(foundWin.browser, 'edge');
    assert.equal(foundWin.path, winEdge);

    const macChrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
    const foundMac = discoverChromiumBrowser({
      platform: 'darwin',
      env: {},
      exists: (p) => p === macChrome,
    });
    assert.equal(foundMac.found, true);
    assert.equal(foundMac.browser, 'chrome');

    const foundLinux = discoverChromiumBrowser({
      platform: 'linux',
      env: { PATH: '/opt/custom/bin' },
      exists: (p) => p.replace(/\\/g, '/') === '/opt/custom/bin/chromium',
    });
    assert.equal(foundLinux.found, true);
    assert.equal(foundLinux.source, 'path');

    const envOverride = discoverChromiumBrowser({
      platform: 'linux',
      env: { STOKES_BROWSER_PATH: '/custom/browser' },
      exists: (p) => p === '/custom/browser',
    });
    assert.equal(envOverride.found, true);
    assert.equal(envOverride.source, 'env:STOKES_BROWSER_PATH');

    const none = discoverChromiumBrowser({ platform: 'linux', env: {}, exists: () => false });
    assert.equal(none.found, false);
  });

  test('readCdpSensor executes bounded CDP navigate/eval/screenshot pipeline and blocks non-loopback targets', async () => {
    // 2x2 solid red PNG for mock screenshot
    const redPx = Buffer.from([255, 0, 0, 255, 255, 0, 0, 255, 255, 0, 0, 255, 255, 0, 0, 255]);
    const redPngB64 = encodeTestPng(2, 2, redPx).toString('base64');

    const mock = await startMockCdpServer((msg, send) => {
      if (msg.method === 'Target.createTarget') {
        send({ id: msg.id, result: { targetId: 't-1' } });
      } else if (msg.method === 'Target.attachToTarget') {
        send({ id: msg.id, result: { sessionId: 's-1' } });
      } else if (msg.method === 'Page.enable' || msg.method === 'Runtime.enable') {
        send({ id: msg.id, result: {} });
      } else if (msg.method === 'Page.navigate') {
        send({ id: msg.id, result: { frameId: 'f-1' } });
        setTimeout(() => send({ method: 'Page.loadEventFired', params: { timestamp: 1 } }), 10);
      } else if (msg.method === 'Runtime.evaluate') {
        send({ id: msg.id, result: { result: { type: 'number', value: 42 } } });
      } else if (msg.method === 'Page.captureScreenshot') {
        send({ id: msg.id, result: { data: redPngB64 } });
      } else {
        send({ id: msg.id, result: {} });
      }
    });

    try {
      const res = await readCdpSensor(
        {
          url: 'http://127.0.0.1:8080/index.html',
          expression: 'document.querySelectorAll("li").length',
          screenshot: true,
        },
        { wsUrl: mock.browserWsUrl, timeoutMs: 5000 }
      );
      assert.equal(res.ok, true, JSON.stringify(res));
      assert.equal(res.value, 42);
      assert.equal(res.screenshot.ok, true);
      assert.equal(res.screenshot.width, 2);
      assert.deepEqual(res.screenshot.mean_rgb, [255, 0, 0]);

      // Non-loopback URL blocked when allowNet=false
      const blockedUrl = await readCdpSensor({ url: 'https://example.com/' }, { wsUrl: mock.wsUrl, allowNet: false });
      assert.equal(blockedUrl.ok, false);
      assert.equal(blockedUrl.code, 'CDP_URL_BLOCKED');

      // Non-loopback WebSocket host blocked when allowNet=false
      const blockedWs = await readCdpSensor({ url: 'about:blank' }, { wsUrl: 'ws://198.51.100.1:9222/devtools/page/1', allowNet: false });
      assert.equal(blockedWs.ok, false);
      assert.equal(blockedWs.code, 'CDP_HOST_BLOCKED');
    } finally {
      await mock.close();
    }
  });

  test('killProcessTree terminates a spawned parent+child process tree cleanly', async () => {
    await withTempDir(async (dir) => {
      const pidFile = join(dir, 'child.pid');
      const parentScript = join(dir, 'parent.mjs');
      writeFileSync(
        parentScript,
        `
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
setInterval(() => {}, 1000);
`.trimStart()
      );

      const parent = spawn(process.execPath, [parentScript], {
        detached: process.platform !== 'win32',
        windowsHide: true,
        stdio: 'ignore',
      });
      const exitPromise = new Promise((res) => parent.on('exit', () => res(true)));

      // Wait for grandchild PID file
      const deadline = Date.now() + 5000;
      while (!existsSync(pidFile) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 30));
      }
      assert.equal(existsSync(pidFile), true, 'expected grandchild PID file');
      const childPid = Number(readFileSync(pidFile, 'utf8').trim());
      assert.ok(Number.isInteger(childPid) && childPid > 0);

      killProcessTree(parent.pid);
      await exitPromise;

      // Confirm grandchild is also dead within brief grace period
      let alive = true;
      for (let i = 0; i < 20; i++) {
        try {
          process.kill(childPid, 0);
          await new Promise((r) => setTimeout(r, 50));
        } catch {
          alive = false;
          break;
        }
      }
      assert.equal(alive, false, `grandchild PID ${childPid} must not survive killProcessTree`);
    });
  });
});

// ---------------------------------------------------------------------------
// 5. C# Interpolated Literal Blanking & blankRegions Concolic Extraction
// ---------------------------------------------------------------------------

describe('C# interpolated literal blanking and blankRegions-backed concolic extraction', () => {
  test('blankCsInterpolatedLiterals blanks literal text & escaped braces while preserving {expr} holes for mutator and concolic extraction', () => {
    const csSrc = [
      'public class Pricing {',
      '  // fake comment x == 999',
      '  public string Format(int amount, string tier) {',
      '    var msg = $"fake == 888 {(amount >= 500 ? 1 : 0):N2} {{escaped == 777}}";',
      '    var verb = $@"multiline != 666',
      '      still literal < 555 {tier == "vip"}";',
      '    var raw = $$"""raw <= 444 {notHole == 333} {{amount == 120}}""";',
      '    return msg + verb + raw;',
      '  }',
      '}',
    ].join('\n');

    const blanked = blankCsInterpolatedLiterals(csSrc);
    assert.equal(blanked.length, csSrc.length);
    assert.equal(blanked.split('\n').length, csSrc.split('\n').length);
    for (const fake of ['999', '888', '777', '666', '555', '444', '333', 'N2']) {
      assert.equal(blanked.includes(fake), false, `literal/comment token ${fake} must be blanked`);
    }
    assert.equal(blanked.includes('amount >= 500'), true, 'expression inside $"..." must remain visible');
    assert.equal(blanked.includes('tier =='), true, 'expression inside $@"..." must remain visible');
    assert.equal(blanked.includes('amount == 120'), true, 'expression inside $$"""...""" must remain visible');

    // Mutator must only emit mutants on executable holes, NEVER inside literal text!
    const mutants = collectFileMutants(csSrc, 'src/Pricing.cs');
    assert.ok(mutants.length >= 3);
    const fakeOffsets = ['999', '888', '777', '666', '555', '444', '333'].map((tok) => csSrc.indexOf(tok));
    for (const m of mutants) {
      assert.ok(m.line !== 2, 'must not mutate comment line');
      assert.equal(blanked.slice(m.start, m.end), m.from, 'mutant span must lie in unblanked executable hole');
      for (const fOff of fakeOffsets) {
        assert.ok(Math.abs(m.start - fOff) > 4, `mutated operator adjacent to blanked fake literal at ${fOff}`);
      }
    }

    // Concolic extractor must pick up 500, 120, "vip" and NEVER fake numbers 999..333!
    const concolic = extractConcolicConstants(csSrc, 'src/Pricing.cs');
    assert.equal(concolic.ok, true);
    assert.ok(concolic.numbers.includes(500));
    assert.ok(concolic.numbers.includes(120));
    assert.ok(concolic.boundary_neighbors.includes(499));
    assert.ok(concolic.boundary_neighbors.includes(501));
    assert.ok(concolic.strings.includes('vip'));
    for (const fake of [999, 888, 777, 666, 555, 444, 333]) {
      assert.equal(concolic.numbers.includes(fake), false, `must not extract blanked literal ${fake}`);
    }

    // Concolic constants prioritize boundary probes in generateDomainProbes
    const intProbes = generateDomainProbes({ kind: 'int', min: 0, max: 1000 }, concolic, { seed: 42, maxSamples: 14 });
    assert.ok(intProbes.includes(499) && intProbes.includes(500) && intProbes.includes(501));
    assert.ok(intProbes.includes(120));

    const strProbes = generateDomainProbes({ kind: 'str', minLen: 1, maxLen: 16 }, concolic, { seed: 42, maxSamples: 6 });
    assert.ok(strProbes.includes('vip'));
  });

  test('parseUnifiedDiffHunks and revertUnifiedHunk revert a single hunk cleanly without touching sibling hunks', () => {
    const newText = ['line1', 'changedA', 'line3', 'line4', 'changedB', 'line6', ''].join('\n');
    const diff = [
      '@@ -2 +2 @@',
      '-origA',
      '+changedA',
      '@@ -5 +5 @@',
      '-origB',
      '+changedB',
    ].join('\n');
    const hunks = parseUnifiedDiffHunks(diff);
    assert.equal(hunks.length, 2);

    const rev0 = revertUnifiedHunk(newText, hunks[0]);
    assert.equal(rev0.ok, true);
    assert.equal(rev0.text, ['line1', 'origA', 'line3', 'line4', 'changedB', 'line6', ''].join('\n'));

    const rev1 = revertUnifiedHunk(newText, hunks[1]);
    assert.equal(rev1.ok, true);
    assert.equal(rev1.text, ['line1', 'changedA', 'line3', 'line4', 'origB', 'line6', ''].join('\n'));
  });
});

// ---------------------------------------------------------------------------
// 6. Checkout-Free Diff Hunk Ablation in foundry-stokeswt-*/wt
// ---------------------------------------------------------------------------

describe('Checkout-free diff hunk ablation in foundry-stokeswt-*/wt', () => {
  function initAblationRepo(repo) {
    execFileSync('git', ['init', '-q'], { cwd: repo });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
    execFileSync('git', ['config', 'user.name', 'Stokes Test'], { cwd: repo });

    mkdirSync(join(repo, 'node_modules', 'fee-lib'), { recursive: true });
    writeFileSync(
      join(repo, 'node_modules', 'fee-lib', 'package.json'),
      JSON.stringify({ name: 'fee-lib', type: 'module', main: 'index.mjs' })
    );
    writeFileSync(join(repo, 'node_modules', 'fee-lib', 'index.mjs'), 'export const BASE_FEE = 5;\n');
    writeFileSync(join(repo, '.gitignore'), 'node_modules/\nROADMAP.jsonl\n');

    writeFileSync(
      join(repo, 'pricing.mjs'),
      [
        "import { BASE_FEE } from 'fee-lib';",
        'export function computeTotal(x) {',
        '  // hunk 1: broken baseline returns 0',
        '  return 0;',
        '}',
        '',
        'export function unusedHelper() {',
        '  return 1;',
        '}',
        '',
        'if (process.argv[2] !== undefined) {',
        '  console.log(computeTotal(Number(process.argv[2])) + BASE_FEE * 0);',
        '}',
        '',
      ].join('\n')
    );
    execFileSync('git', ['add', '.'], { cwd: repo });
    execFileSync('git', ['commit', '-q', '-m', 'seed'], { cwd: repo });

    // Edit TWO separate hunks: hunk 1 fixes computeTotal (causally coupled), hunk 2 changes unusedHelper (dead/insensitive)
    writeFileSync(
      join(repo, 'pricing.mjs'),
      [
        "import { BASE_FEE } from 'fee-lib';",
        'export function computeTotal(x) {',
        '  // hunk 1: monotonic with BASE_FEE',
        '  return x * 2 + BASE_FEE;',
        '}',
        '',
        'export function unusedHelper() {',
        '  return 2;',
        '}',
        '',
        'if (process.argv[2] !== undefined) {',
        '  console.log(computeTotal(Number(process.argv[2])));',
        '}',
        '',
      ].join('\n')
    );
  }

  test('runs inside foundry-stokeswt-*/wt with junction realpaths for Node --permission, mandatory control baseline, and zero host mutation', async () => {
    await withTempDir(async (repo) => {
      initAblationRepo(repo);
      const beforeSrc = readFileSync(join(repo, 'pricing.mjs'), 'utf8');
      const realNm = realpathSync.native(join(repo, 'node_modules'));
      const seenWtDirs = [];
      const tmpBefore = new Set(readdirSync(tmpdir()).filter((n) => n.startsWith(STOKES_WORKTREE_PREFIX)));

      const ablation = await runDiffHunkAblation(repo, {
        baseRef: 'HEAD',
        evaluate: async ({ wtDir, junctionRealpaths }) => {
          seenWtDirs.push(wtDir);
          const r1 = await execInAblationSandbox(wtDir, junctionRealpaths, ['node', 'pricing.mjs', '10']);
          const r2 = await execInAblationSandbox(wtDir, junctionRealpaths, ['node', 'pricing.mjs', '11']);
          if (!r1.ok || !r2.ok) return { ok: false, error: r1.stderr || r2.stderr };
          const v1 = Number(r1.stdout.trim());
          const v2 = Number(r2.stdout.trim());
          return { ok: v2 > v1 && v1 >= 25 };
        },
      });

      assert.equal(ablation.ok, true, JSON.stringify(ablation, null, 2));
      assert.equal(ablation.result, 'proven');
      assert.equal(ablation.control_passed, true);
      assert.equal(ablation.worktree_prefix, 'foundry-stokeswt-');
      assert.ok(ablation.junction_realpaths.some((p) => p.toLowerCase() === realNm.toLowerCase()));
      assert.equal(ablation.evaluated, 3); // hunk 1 (computeTotal), hunk 2 (unusedHelper), hunk 3 (cli print)
      assert.ok(ablation.sensitive >= 1);
      assert.ok(ablation.insensitive >= 1);

      // Every evaluation ran inside `<tmpdir>/foundry-stokeswt-*/wt`
      assert.ok(seenWtDirs.length >= 2);
      for (const dir of seenWtDirs) {
        assert.equal(basename(dir), 'wt');
        assert.ok(dir.includes('foundry-stokeswt-'), `expected foundry-stokeswt- prefix in ${dir}`);
      }

      // Host file & real node_modules untouched; zero leftover foundry-stokeswt-* directories
      assert.equal(readFileSync(join(repo, 'pricing.mjs'), 'utf8'), beforeSrc);
      assert.equal(existsSync(join(repo, 'node_modules', 'fee-lib', 'index.mjs')), true);
      const tmpAfter = readdirSync(tmpdir()).filter((n) => n.startsWith(STOKES_WORKTREE_PREFIX) && !tmpBefore.has(n));
      assert.deepEqual(tmpAfter, []);

      // Mandatory control baseline fails closed as `unavailable` (NOT false score 1.0!)
      const badControl = await runDiffHunkAblation(repo, {
        baseRef: 'HEAD',
        evaluate: async () => ({ ok: false, error: 'broken env' }),
      });
      assert.equal(badControl.ok, false);
      assert.equal(badControl.result, 'unavailable');
      assert.equal(badControl.reason, 'control-failed');
      assert.equal(badControl.inconclusive, true);
      assert.equal(badControl.score, null);
      assert.equal(badControl.evaluated, 0);

      // Hollow contract (always passes regardless of hunk ablation) -> HOLLOW_STOKES_CONTRACT
      const hollow = await runDiffHunkAblation(repo, {
        baseRef: 'HEAD',
        evaluate: async () => ({ ok: true }),
      });
      assert.equal(hollow.ok, false);
      assert.equal(hollow.result, 'insensitive');
      assert.equal(hollow.code, 'HOLLOW_STOKES_CONTRACT');
      assert.equal(hollow.sensitive, 0);
    });
  });
});

// ---------------------------------------------------------------------------
// 7. Unified verifyStokesContract, Dual Tokens, and --no-warnings Sync Runner
// ---------------------------------------------------------------------------

describe('Dual law_code_digest + proof_token emission and --no-warnings sync child runner', () => {
  function setupContractRepo(repo, { crlf = false, buggy = false } = {}) {
    const eol = crlf ? '\r\n' : '\n';
    execFileSync('git', ['init', '-q'], { cwd: repo });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
    execFileSync('git', ['config', 'user.name', 'Stokes Test'], { cwd: repo });

    mkdirSync(join(repo, 'src'), { recursive: true });
    writeFileSync(
      join(repo, 'src', 'meter.mjs'),
      [
        'const n = Number(process.argv[2]);',
        'console.log(0);',
      ].join(eol) + eol
    );
    execFileSync('git', ['add', '.'], { cwd: repo });
    execFileSync('git', ['commit', '-q', '-m', 'seed'], { cwd: repo });

    // Working-tree change with branch threshold at 50
    writeFileSync(
      join(repo, 'src', 'meter.mjs'),
      [
        'const n = Number(process.argv[2]);',
        buggy
          ? 'const out = n >= 50 ? 10 : n * 2;'
          : 'const out = n >= 50 ? n * 2 + 10 : n * 2;',
        'console.log(out);',
      ].join(eol) + eol
    );

    return [
      'sigma v1 meter-monotonic',
      'target node src/meter.mjs',
      'sources src/meter.mjs',
      'domain amount: int(0..100)',
      'sensor out: stdout',
      'law monotone [monotonic]: run(amount + 1) > run(amount)',
    ].join(eol) + eol;
  }

  test('verifyStokesContract emits deterministic dual law_code_digest + proof_token across CRLF/LF and catches threshold bugs via concolic probes', async () => {
    await withTempDir(async (base) => {
      const repoLF = join(base, 'repo-lf');
      const repoCRLF = join(base, 'repo-crlf');
      const repoBuggy = join(base, 'repo-buggy');
      mkdirSync(repoLF, { recursive: true });
      mkdirSync(repoCRLF, { recursive: true });
      mkdirSync(repoBuggy, { recursive: true });

      const dslLF = setupContractRepo(repoLF, { crlf: false });
      const dslCRLF = setupContractRepo(repoCRLF, { crlf: true });
      const dslBuggy = setupContractRepo(repoBuggy, { crlf: false, buggy: true });

      const key = 'test-hmac-secret-key-32-bytes-ok';
      const sealLF = sealSigma(dslLF, { key, provenance: 'owner-sealed', repoRoot: repoLF });
      const sealCRLF = sealSigma(dslCRLF, { key, provenance: 'owner-sealed', repoRoot: repoCRLF });
      assert.equal(sealLF.ok, true);
      assert.equal(sealCRLF.ok, true);

      const resLF = await verifyStokesContract(sealLF.manifest, {
        repoRoot: repoLF,
        key,
        requireHmac: true,
        ablate: true,
        baseRef: 'HEAD',
      });
      const resCRLF = await verifyStokesContract(sealCRLF.manifest, {
        repoRoot: repoCRLF,
        key,
        requireHmac: true,
        ablate: true,
        baseRef: 'HEAD',
      });

      assert.equal(resLF.ok, true, JSON.stringify(resLF, null, 2));
      assert.equal(resCRLF.ok, true, JSON.stringify(resCRLF, null, 2));
      assert.equal(resLF.proof_state, 'proven');
      assert.match(resLF.law_code_digest, /^[0-9a-f]{64}$/);
      assert.match(resLF.proof_token_digest, /^[0-9a-f]{64}$/);
      assert.equal(resLF.law_code_digest, resCRLF.law_code_digest, 'law_code_digest must be CRLF/LF-deterministic');
      assert.equal(resLF.proof_token, resCRLF.proof_token, 'proof_token must be CRLF/LF-deterministic');
      assert.equal(resLF.ablation.result, 'proven');
      assert.ok(resLF.concolic.numbers.includes(50), 'concolic extractor must discover threshold 50');

      const parsedTok = parseProofToken(resLF.proof_token);
      assert.equal(parsedTok.ok, true);
      assert.equal(parsedTok.state, 'proven');
      assert.equal(parsedTok.provenance, 'owner-sealed');
      assert.equal(parsedTok.law_prefix, resLF.law_code_digest.slice(0, 16));
      assert.equal(parsedTok.proof_prefix, resLF.proof_token_digest.slice(0, 16));

      // Concolic probe hits threshold 50 (49 -> 98 vs 50 -> 10) and falsifies the buggy implementation!
      const buggyRes = await verifyStokesContract(dslBuggy, { repoRoot: repoBuggy, maxSamples: 10 });
      assert.equal(buggyRes.ok, false);
      assert.equal(buggyRes.code, 'LAW_VIOLATED');
      assert.equal(buggyRes.proof_state, 'failed');
      assert.equal(parseProofToken(buggyRes.proof_token).state, 'failed');

      // Direct helpers check
      assert.equal(classifyProofState({ ok: false, inconclusive: true }), 'inconclusive');
      assert.equal(parseProofToken('bad-token').ok, false);
      const directDigest = computeLawCodeDigest({
        sigmaSha256: resLF.sigma_sha256,
        codeDigest: resLF.code_digest,
        resolvedSources: resLF.resolved_sources,
        provenance: 'owner-sealed',
      });
      assert.equal(directDigest, resLF.law_code_digest);
      const directTok = emitProofToken({
        sigmaId: 'meter-monotonic',
        sigmaSha256: resLF.sigma_sha256,
        lawCodeDigest: directDigest,
        codeDigest: resLF.code_digest,
        verdict: 'proven',
        provenance: 'agent-write-once',
      });
      assert.equal(parseProofToken(directTok.proof_token).provenance, 'agent-write-once');
    });
  });

  test('runStokesSync runs cleanly with --no-warnings, emits zero experimental warnings, and fails closed on invalid input', () => {
    withTempDir((repo) => {
      const dsl = setupContractRepo(repo, { crlf: false });
      const key = 'sync-runner-hmac-key';
      const sealed = sealSigma(dsl, { key, provenance: 'agent-write-once', repoRoot: repo });
      assert.equal(sealed.ok, true);

      // Direct child spawn with --no-warnings confirms zero ExperimentalWarning on stderr!
      const rawSpawn = spawnSync(process.execPath, ['--no-warnings', STOKES_RUNNER_PATH], {
        input: JSON.stringify({
          action: 'verify',
          contract: sealed.manifest,
          repoRoot: repo,
          key,
          options: { requireHmac: true },
        }),
        encoding: 'utf8',
        env: { ...process.env, [STOKES_HMAC_ENV_KEY]: 'must-not-leak' },
        windowsHide: true,
      });
      assert.equal(rawSpawn.status, 0, rawSpawn.stderr || rawSpawn.stdout);
      assert.doesNotMatch(rawSpawn.stderr, /ExperimentalWarning/i, 'must suppress ExperimentalWarning via --no-warnings');
      const parsedRaw = JSON.parse(rawSpawn.stdout);
      assert.equal(parsedRaw.ok, true);
      assert.equal(parsedRaw.provenance, 'agent-write-once');
      assert.match(parsedRaw.proof_token, /provenance=agent-write-once$/);

      // runStokesSync wrapper returns matching deterministic dual digests
      const syncRes = runStokesSync({
        action: 'verify',
        contract: sealed.manifest,
        repoRoot: repo,
        key,
        options: { requireHmac: true },
      });
      assert.equal(syncRes.ok, true);
      assert.equal(syncRes.law_code_digest, parsedRaw.law_code_digest);
      assert.equal(syncRes.proof_token, parsedRaw.proof_token);

      // Fail closed on empty stdin, malformed JSON, and unknown action
      const emptyChild = spawnSync(process.execPath, ['--no-warnings', STOKES_RUNNER_PATH], {
        input: '',
        encoding: 'utf8',
        windowsHide: true,
      });
      assert.equal(emptyChild.status, 1);
      assert.equal(JSON.parse(emptyChild.stdout).code, 'EMPTY_RUNNER_INPUT');

      const badJsonChild = spawnSync(process.execPath, ['--no-warnings', STOKES_RUNNER_PATH], {
        input: '{broken',
        encoding: 'utf8',
        windowsHide: true,
      });
      assert.equal(badJsonChild.status, 1);
      assert.equal(JSON.parse(badJsonChild.stdout).code, 'INVALID_RUNNER_JSON');

      const badAction = runStokesSync({ action: 'nonexistent-action' });
      assert.equal(badAction.ok, false);
      assert.equal(badAction.code, 'UNKNOWN_RUNNER_ACTION');
    });
  });

  test('evaluateLawExpression rejects non-finite division by zero and forbidden prototype access fail-closed', async () => {
    const okExpr = await evaluateLawExpression('(a + 1) * 2 >= a * 2 && abs(-5) == 5', { vars: { a: 7 } });
    assert.equal(okExpr.ok, true);

    await assert.rejects(() => evaluateLawExpression('10 / 0 == 0'), { code: 'NON_FINITE_OBSERVABLE' });
    await assert.rejects(() => evaluateLawExpression('obj.__proto__ == null', { vars: { obj: {} } }), {
      code: 'LAW_EVAL_ERROR',
    });

    // evaluateSensors reports structured failure when any sensor is missing
    const missingSensor = await evaluateSensors({ f: { kind: 'file', path: 'nope.txt' } }, { workDir: REPO_ROOT });
    assert.equal(missingSensor.ok, false);
    assert.equal(missingSensor.code, 'SENSOR_FILE_MISSING');
  });

  test('hardens CDP sensor isolation (file:// confinement, 127.evil.com loopback check, forbidden spec overrides, Fetch blocking, target cleanup)', async () => {
    await withTempDir(async (base) => {
      const workDir = join(base, 'work');
      const outside = join(base, 'outside');
      mkdirSync(workDir, { recursive: true });
      mkdirSync(outside, { recursive: true });
      writeFileSync(join(workDir, 'index.html'), '<h1>ok</h1>\n');
      writeFileSync(join(outside, 'secret.txt'), 'top-secret\n');

      // 1. Strict loopback check blocks 127.evil.com on both target URL and wsUrl
      const spoofedHost = await readCdpSensor({ url: 'http://127.evil.com/' }, { wsUrl: 'ws://127.0.0.1:9222/devtools/page/1', allowNet: false });
      assert.equal(spoofedHost.ok, false);
      assert.equal(spoofedHost.code, 'CDP_URL_BLOCKED');

      const spoofedWs = await readCdpSensor({ url: 'about:blank' }, { wsUrl: 'ws://127.evil.com:9222/devtools/page/1', allowNet: false });
      assert.equal(spoofedWs.ok, false);
      assert.equal(spoofedWs.code, 'CDP_HOST_BLOCKED');

      // 2. file:// URLs outside workDir (or without workDir) fail closed
      const outsideFileUrl = new URL(`file:///${join(outside, 'secret.txt').replace(/\\/g, '/').replace(/^\/+/, '')}`).href;
      const escapedFile = await readCdpSensor({ url: outsideFileUrl }, { workDir, wsUrl: 'ws://127.0.0.1:9222/devtools/page/1' });
      assert.equal(escapedFile.ok, false);
      assert.equal(escapedFile.code, 'PATH_ESCAPE');

      const noWorkDirFile = await readCdpSensor({ url: outsideFileUrl }, { wsUrl: 'ws://127.0.0.1:9222/devtools/page/1' });
      assert.equal(noWorkDirFile.ok, false);
      assert.equal(noWorkDirFile.code, 'CDP_URL_BLOCKED');

      // 3. Untrusted contract sensor specs cannot override browser_path, ws_url, or escalate allow_net
      for (const badSpec of [
        { kind: 'cdp', url: 'about:blank', browser_path: '/bin/sh' },
        { kind: 'cdp', url: 'about:blank', ws_url: 'ws://127.0.0.1:9222/devtools/page/1' },
        { kind: 'cdp', url: 'about:blank', allow_net: true },
      ]) {
        const res = await evaluateSensors({ page: badSpec }, { workDir, allowNet: false });
        assert.equal(res.ok, false);
        assert.equal(res.code, 'FORBIDDEN_SENSOR_OPTION');
      }

      // 4. CDP Fetch interception blocks external/escaping subresources, allows in-sandbox files, and cleans up created targets/contexts
      const actions = [];
      const mock = await startMockCdpServer((msg, send) => {
        actions.push({ method: msg.method, params: msg.params });
        if (msg.method === 'Target.createBrowserContext') {
          send({ id: msg.id, result: { browserContextId: 'ctx-1' } });
        } else if (msg.method === 'Target.createTarget') {
          send({ id: msg.id, result: { targetId: 't-iso' } });
        } else if (msg.method === 'Target.attachToTarget') {
          send({ id: msg.id, result: { sessionId: 's-iso' } });
        } else if (msg.method === 'Page.navigate') {
          send({ id: msg.id, result: { frameId: 'f-1' } });
          // Simulate page triggering both an allowed loopback request and two forbidden requests (external + file escape)
          send({ method: 'Fetch.requestPaused', params: { requestId: 'r-ok', request: { url: 'http://127.0.0.1:8080/app.js' }, resourceType: 'Script' } });
          send({ method: 'Fetch.requestPaused', params: { requestId: 'r-ext', request: { url: 'https://127.evil.com/exfil' }, resourceType: 'XHR' } });
          send({ method: 'Fetch.requestPaused', params: { requestId: 'r-file', request: { url: outsideFileUrl }, resourceType: 'Fetch' } });
          setTimeout(() => send({ method: 'Page.loadEventFired', params: { timestamp: 1 } }), 40);
        } else if (msg.method === 'Runtime.evaluate') {
          send({ id: msg.id, result: { result: { type: 'string', value: 'ok' } } });
        } else {
          send({ id: msg.id, result: {} });
        }
      });

      try {
        const insideFileUrl = new URL(`file:///${join(workDir, 'index.html').replace(/\\/g, '/').replace(/^\/+/, '')}`).href;
        const res = await readCdpSensor(
          { url: insideFileUrl, expression: 'document.body.textContent.trim()' },
          { workDir, wsUrl: mock.browserWsUrl, allowNet: false, timeoutMs: 5000 }
        );
        assert.equal(res.ok, true, JSON.stringify(res));
        assert.equal(res.value, 'ok');
        assert.equal(res.blocked_requests.length, 2);
        assert.equal(actions.some((a) => a.method === 'Fetch.continueRequest' && a.params.requestId === 'r-ok'), true);
        assert.equal(actions.some((a) => a.method === 'Fetch.failRequest' && a.params.requestId === 'r-ext'), true);
        assert.equal(actions.some((a) => a.method === 'Fetch.failRequest' && a.params.requestId === 'r-file'), true);
        assert.equal(actions.some((a) => a.method === 'Target.closeTarget' && a.params.targetId === 't-iso'), true);
        assert.equal(actions.some((a) => a.method === 'Target.disposeBrowserContext' && a.params.browserContextId === 'ctx-1'), true);
      } finally {
        await mock.close();
      }
    });
  });

  test('hardens law evaluator against prototype-chain RCE, non-callable/non-boolean bypasses, precedence bugs, type coercion, and vacuous execution', async () => {
    // 1. Prototype-chain RCE via array-coerced index (`obj[['constructor']]`) and prototype properties fail closed
    await assert.rejects(
      () => evaluateLawExpression("obj[['constructor']][['constructor']]('return 1')() == 1", { vars: { obj: {} } }),
      { code: 'LAW_EVAL_ERROR' }
    );
    await assert.rejects(() => evaluateLawExpression("obj['toString'] == null", { vars: { obj: {} } }), {
      code: 'OBSERVABLE_MISSING',
    });
    await assert.rejects(() => evaluateLawExpression('fn() == 1', { vars: { fn: () => 1 } }), {
      code: 'LAW_EVAL_ERROR',
    });

    // 2. Non-boolean law outputs and silent null/string numeric coercions fail closed
    await assert.rejects(() => evaluateLawExpression('"error-string"'), { code: 'LAW_NON_BOOLEAN' });
    await assert.rejects(() => evaluateLawExpression('42'), { code: 'LAW_NON_BOOLEAN' });
    await assert.rejects(() => evaluateLawExpression('val >= 0', { vars: { val: null } }), { code: 'LAW_TYPE_ERROR' });
    await assert.rejects(() => evaluateLawExpression('!(val < 0)', { vars: { val: 'not-a-number' } }), {
      code: 'LAW_TYPE_ERROR',
    });
    await assert.rejects(() => evaluateLawExpression('abs(val) == 0', { vars: { val: null } }), {
      code: 'LAW_TYPE_ERROR',
    });

    // 3. Relational vs equality precedence (`a < b == c < d`) and strict `<`/`>` with tolerance
    const prec = await evaluateLawExpression('1 < 2 == 3 < 4');
    assert.equal(prec.ok, true);
    const strictLt = await evaluateLawExpression('5 < 5', { tolerance: 0.5 });
    assert.equal(strictLt.ok, false);
    const tolLe = await evaluateLawExpression('5 <= 5.05', { tolerance: 0.1 });
    assert.equal(tolLe.ok, true);

    // 4. Deeply nested expression fails closed with LAW_SYNTAX_ERROR instead of stack overflow
    const deepExpr = `${'('.repeat(80)}1 == 1${')'.repeat(80)}`;
    await assert.rejects(() => evaluateLawExpression(deepExpr), { code: 'LAW_SYNTAX_ERROR' });

    // 5. Runtime anti-vacuity: law whose implication never executes run() on any probe fails with VACUOUS_LAW_EXECUTION,
    //    and non-deterministic function fails `run(x) == run(x + 0)` (no runCache masking)
    await withTempDir(async (repo) => {
      writeFileSync(join(repo, 'app.mjs'), 'console.log(Number(process.argv[2]) * 2);\n');
      const vacuousContract = {
        id: 'vacuous.implication',
        target: { cmd: ['node', 'app.mjs'], sources: ['app.mjs'] },
        domain: { x: 'int(0..5)' },
        laws: [{ id: 'never_runs', kind: 'invariant', expr: 'x > 100 => run(x) == 0' }],
      };
      const vacRes = await verifyStokesContract(vacuousContract, { repoRoot: repo, maxSamples: 4 });
      assert.equal(vacRes.ok, false);
      assert.equal(vacRes.code, 'VACUOUS_LAW_EXECUTION');

      // Non-deterministic script (using Date.now()/hrtime) must NOT be masked by runCache
      writeFileSync(join(repo, 'nondet.mjs'), 'console.log(Number(process.hrtime.bigint() % 1000000000n));\n');
      const detContract = {
        id: 'determinism.check',
        target: { cmd: ['node', 'nondet.mjs'], sources: ['nondet.mjs'] },
        domain: { x: 'int(1..5)' },
        laws: [{ id: 'det', kind: 'invariant', expr: 'run(x) == run(x + 0)' }],
      };
      const detRes = await verifyStokesContract(detContract, { repoRoot: repo, maxSamples: 3 });
      assert.equal(detRes.ok, false);
      assert.equal(detRes.code, 'LAW_VIOLATED');
    });
  });
});

// ---------------------------------------------------------------------------
// 8. Runtime Loopback SSRF Hardening & Bounded Loopback HTTP Sensor
// ---------------------------------------------------------------------------

describe('Runtime loopback SSRF hardening and bounded loopback HTTP sensor', () => {
  function startLoopbackTestServer() {
    return new Promise((resolveServer, rejectServer) => {
      const server = http.createServer((req, res) => {
        const u = new URL(req.url, 'http://127.0.0.1');
        if (u.pathname === '/json') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, metrics: { total: 42 }, auth: req.headers.authorization || null }));
          return;
        }
        if (u.pathname === '/num') {
          res.writeHead(200, { 'content-type': 'text/plain' });
          res.end('123.5\n');
          return;
        }
        if (u.pathname === '/echo') {
          const chunks = [];
          req.on('data', (c) => chunks.push(c));
          req.on('end', () => {
            res.writeHead(201, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ method: req.method, body: Buffer.concat(chunks).toString('utf8') }));
          });
          return;
        }
        if (u.pathname === '/redir-loopback') {
          res.writeHead(302, { location: '/json' });
          res.end();
          return;
        }
        if (u.pathname === '/redir-evil') {
          res.writeHead(302, { location: 'http://127.evil.com/exfil' });
          res.end();
          return;
        }
        if (u.pathname === '/redir-external') {
          res.writeHead(302, { location: 'https://example.com/secret' });
          res.end();
          return;
        }
        if (u.pathname === '/redir-loop') {
          res.writeHead(302, { location: '/redir-loop' });
          res.end();
          return;
        }
        if (u.pathname === '/large') {
          res.writeHead(200, { 'content-type': 'text/plain' });
          res.end('A'.repeat(2048));
          return;
        }
        if (u.pathname === '/slow') {
          setTimeout(() => {
            if (!res.writableEnded) {
              res.writeHead(200, { 'content-type': 'text/plain' });
              res.end('late');
            }
          }, 500).unref();
          return;
        }
        res.writeHead(404, { 'content-type': 'text/plain' });
        res.end('not found');
      });
      server.on('error', rejectServer);
      server.listen(0, '127.0.0.1', () => {
        const { port } = server.address();
        resolveServer({
          port,
          baseUrl: `http://127.0.0.1:${port}`,
          close: () => new Promise((done) => server.close(() => done())),
        });
      });
    });
  }

  test('runtime-hook blocks 127.evil.com, 2-arg host override, custom DNS lookup SSRF, and external fetch redirects while permitting strict loopback', async () => {
    for (const good of ['localhost', '127.0.0.1', '127.255.0.1', '::1', '[::1]', '::ffff:127.0.0.1', '::ffff:7f00:1']) {
      assert.equal(isStrictLoopbackHost(good), true, `expected strict loopback for ${good}`);
    }
    for (const bad of ['127.evil.com', '127.0.0.1.attacker.com', '127.999.0.1', 'localhost.evil.com', '0.0.0.0', '::', '169.254.169.254', '']) {
      assert.equal(isStrictLoopbackHost(bad), false, `expected rejection for ${bad}`);
    }

    const srv = await startLoopbackTestServer();
    const hook = installRuntimeHook({ allowNet: false, allowLoopback: true });
    try {
      // 1. Spoofed 127.evil.com blocked across fetch, http.request, and net.Socket.prototype.connect
      await assert.rejects(() => fetch('http://127.evil.com/'), { code: 'ERR_STOKES_NET_BLOCKED' });
      await assert.rejects(() => fetch('http://127.0.0.1.attacker.com/'), { code: 'ERR_STOKES_NET_BLOCKED' });
      assert.throws(() => http.request('http://127.evil.com/'), { code: 'ERR_STOKES_NET_BLOCKED' });
      assert.throws(() => http.request({ host: '127.evil.com:80', path: '/' }), { code: 'ERR_STOKES_NET_BLOCKED' });
      assert.throws(() => http.request('not-a-valid-url'), { code: 'ERR_STOKES_NET_BLOCKED' });
      assert.throws(
        () => http.request(`${srv.baseUrl}/json`, { hostname: '127.evil.com' }),
        { code: 'ERR_STOKES_NET_BLOCKED' }
      );
      assert.throws(
        () => {
          const s = new net.Socket();
          s.connect({ host: '127.evil.com', port: 80 });
        },
        { code: 'ERR_STOKES_NET_BLOCKED' }
      );

      // 2. Custom lookup SSRF (resolving localhost -> 169.254.169.254) fails closed
      await assert.rejects(
        () =>
          new Promise((res, rej) => {
            const req = http.request(
              {
                hostname: 'localhost',
                port: srv.port,
                path: '/json',
                lookup: (_h, _o, cb) => cb(null, '169.254.169.254', 4),
              },
              (r) => res(r.statusCode)
            );
            req.on('error', rej);
            req.end();
          }),
        { code: 'ERR_STOKES_NET_BLOCKED' }
      );

      // 3. Loopback -> external / 127.evil.com fetch redirect SSRF fails closed
      await assert.rejects(() => fetch(`${srv.baseUrl}/redir-evil`), { code: 'ERR_STOKES_NET_BLOCKED' });
      await assert.rejects(() => fetch(`${srv.baseUrl}/redir-external`), { code: 'ERR_STOKES_NET_BLOCKED' });

      // 4. Legitimate loopback fetch, loopback->loopback redirect, and http.request with host:port succeed
      const okFetch = await fetch(`${srv.baseUrl}/redir-loopback`);
      assert.equal(okFetch.status, 200);
      assert.equal((await okFetch.json()).metrics.total, 42);

      const okHttp = await new Promise((res, rej) => {
        const req = http.get({ host: '127.0.0.1', port: srv.port, path: '/num' }, (r) => {
          let buf = '';
          r.on('data', (d) => { buf += d; });
          r.on('end', () => res({ status: r.statusCode, text: buf.trim() }));
        });
        req.on('error', rej);
      });
      assert.equal(okHttp.status, 200);
      assert.equal(okHttp.text, '123.5');
    } finally {
      hook.uninstall();
      await srv.close();
    }
  });

  test('readHttpSensor, evaluateSensors, and Sigma DSL enforce strict loopback, redirect/byte/timeout caps, and end-to-end contract evaluation', async () => {
    const srv = await startLoopbackTestServer();
    try {
      // 1. JSON + query extraction, plain numeric parsing, POST body, and loopback redirect
      const jsonRes = await readHttpSensor({ url: `${srv.baseUrl}/json`, query: '$.metrics.total', expect_status: 200 });
      assert.equal(jsonRes.ok, true, JSON.stringify(jsonRes));
      assert.equal(jsonRes.kind, 'http');
      assert.equal(jsonRes.status, 200);
      assert.equal(jsonRes.value, 42);
      assert.match(jsonRes.sha256, /^[0-9a-f]{64}$/);

      const numRes = await readHttpSensor(`${srv.baseUrl}/num`);
      assert.equal(numRes.ok, true);
      assert.equal(numRes.value, 123.5);

      const postRes = await readHttpSensor({
        url: `${srv.baseUrl}/echo`,
        method: 'POST',
        body: { ping: 7 },
        expect_status: [200, 201],
        query: '$.method',
      });
      assert.equal(postRes.ok, true, JSON.stringify(postRes));
      assert.equal(postRes.status, 201);
      assert.equal(postRes.value, 'POST');

      const redirOk = await readHttpSensor({ url: `${srv.baseUrl}/redir-loopback`, query: '$.metrics.total' });
      assert.equal(redirOk.ok, true, JSON.stringify(redirOk));
      assert.equal(redirOk.redirects, 1);
      assert.equal(redirOk.value, 42);

      // 2. Fail-closed SSRF, escalation, scheme, redirect-loop, status, body-cap, missing-path, and timeout checks
      assert.equal((await readHttpSensor('https://example.com/')).code, 'HTTP_URL_BLOCKED');
      assert.equal((await readHttpSensor('http://127.evil.com/')).code, 'HTTP_URL_BLOCKED');
      assert.equal((await readHttpSensor('file:///etc/passwd')).code, 'HTTP_INVALID_URL');
      assert.equal((await readHttpSensor({ url: `${srv.baseUrl}/json`, allow_net: true })).code, 'FORBIDDEN_SENSOR_OPTION');
      assert.equal((await readHttpSensor(`${srv.baseUrl}/redir-evil`)).code, 'HTTP_URL_BLOCKED');
      assert.equal((await readHttpSensor(`${srv.baseUrl}/redir-external`)).code, 'HTTP_URL_BLOCKED');
      assert.equal((await readHttpSensor({ url: `${srv.baseUrl}/redir-loop`, max_redirects: 2 })).code, 'HTTP_TOO_MANY_REDIRECTS');
      assert.equal((await readHttpSensor({ url: `${srv.baseUrl}/large`, max_bytes: 128 })).code, 'HTTP_BODY_TOO_LARGE');
      assert.equal((await readHttpSensor({ url: `${srv.baseUrl}/slow`, timeout_ms: 120 })).code, 'HTTP_TIMEOUT');
      assert.equal((await readHttpSensor({ url: `${srv.baseUrl}/json`, expect_status: 201 })).code, 'HTTP_UNEXPECTED_STATUS');
      assert.equal((await readHttpSensor({ url: `${srv.baseUrl}/json`, query: '$.missing.key' })).code, 'OBSERVABLE_MISSING');

      // 3. Compact DSL round-trip and Sigma validation policy for HTTP sensors
      const dsl = [
        'sigma v1 http-contract',
        'target node app.mjs',
        'domain x: int(1..5)',
        `sensor api: http("${srv.baseUrl}/json", "$.metrics.total")`,
        `sensor post_ep: http("POST", "${srv.baseUrl}/echo", "$.method")`,
        'law check_api [invariant]: obs(x).api == 42 && run(x) >= 0',
      ].join('\n');
      const parsed = parseSigmaCompact(dsl);
      assert.equal(parsed.ok, true, JSON.stringify(parsed));
      const formatted = formatSigmaCompact(parsed.sigma);
      const reparsed = parseSigmaCompact(formatted);
      assert.equal(reparsed.ok, true, JSON.stringify(reparsed));
      assert.deepEqual(reparsed.sigma.sensors, parsed.sigma.sensors);

      // Sigma validator rejects non-loopback HTTP sensor when allow_net is false and rejects allow_net inside sensor spec
      const badHostSigma = validateSigma({
        id: 'bad-http-host',
        target: { cmd: ['node', 'app.mjs'], allow_net: false },
        domain: { x: 'int(1..3)' },
        sensors: { api: { kind: 'http', url: 'http://127.evil.com/leak' } },
        laws: [{ id: 'l1', kind: 'invariant', expr: 'obs(x).api == 1' }],
      });
      assert.equal(badHostSigma.ok, false);
      assert.equal(badHostSigma.code, 'HTTP_URL_BLOCKED');

      const badEscalation = validateSigma({
        id: 'bad-http-esc',
        target: { cmd: ['node', 'app.mjs'], allow_net: false },
        domain: { x: 'int(1..3)' },
        sensors: { api: { kind: 'http', url: `${srv.baseUrl}/json`, allow_net: true } },
        laws: [{ id: 'l1', kind: 'invariant', expr: 'obs(x).api == 1' }],
      });
      assert.equal(badEscalation.ok, false);
      assert.equal(badEscalation.code, 'FORBIDDEN_SENSOR_OPTION');

      // 4. End-to-end evaluateSensors + verifyStokesContract with loopback HTTP sensor
      await withTempDir(async (repo) => {
        writeFileSync(join(repo, 'app.mjs'), 'console.log(Number(process.argv[2] ?? 0) * 2);\n');
        const evalRes = await evaluateSensors(
          { api: { kind: 'http', url: `${srv.baseUrl}/json`, query: '$.metrics.total' } },
          { workDir: repo, allowNet: false }
        );
        assert.equal(evalRes.ok, true, JSON.stringify(evalRes));
        assert.equal(evalRes.values.api, 42);

        const contractRes = await verifyStokesContract(
          {
            id: 'http.loopback.e2e',
            target: { cmd: ['node', 'app.mjs'], sources: ['app.mjs'] },
            domain: { x: 'int(1..4)' },
            sensors: {
              out: { kind: 'stdout' },
              api: { kind: 'http', url: `${srv.baseUrl}/json`, query: '$.metrics.total' },
            },
            laws: [{ id: 'comb', kind: 'invariant', expr: 'obs(x).api == 42 && obs(x).out == x * 2' }],
          },
          { repoRoot: repo, maxSamples: 3 }
        );
        assert.equal(contractRes.ok, true, JSON.stringify(contractRes));
        assert.equal(contractRes.proof_state, 'proven');
      });
    } finally {
      await srv.close();
    }
  });
});
