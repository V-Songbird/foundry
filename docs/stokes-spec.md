# Foundry Stokes Physical Verification Specification (v1)

Stokes is Foundry's roadmap-independent physical and differential verification engine. Rather than trusting point assertions over mocked units, Stokes executes target programs inside isolated Copy-on-Write (CoW) sandboxes, checks multi-point relational laws and closed-loop state holonomy over bounded physical sensors, mines boundary inputs concolically from source code, optionally runs checkout-free diff-hunk ablation to prove causal sensitivity, and binds the result into cryptographic `Foundry-Stokes-*` Git commit receipt trailers.

Stokes has zero external runtime dependencies, performs zero dynamic `import()` calls, and evaluates law expressions using a bounded AST interpreter with zero `eval()` or `new Function()`. See [Foundry Proof Receipt Specification (v1.1)](receipt-spec.md) for commit trailer encoding and verification, [docs/ci/foundry-pr-check.yml](ci/foundry-pr-check.yml) for CI verification, and [skills/stokes/SKILL.md](../skills/stokes/SKILL.md) for the compact host skill.

## Design principles

1. **Multi-point relational laws only.** Single-point equality checks, constant tautologies (`true`, `X == X`), weak existence checks (`typeof x !== "undefined"`, `exit_code >= 0`), and ungrounded expressions referencing no execution observable are rejected before sealing (`POINT_ASSERTION_FORBIDDEN`, `TAUTOLOGICAL_LAW`, `VACUOUS_LAW`, `UNGROUNDED_LAW`).
2. **Write-once immutability for agents.** Agent sealing via `foundry stokes seal` produces `agent-write-once` manifests and fails closed (`STOKES_WRITE_ONCE_VIOLATION`) if an existing manifest path, `sigma.id`, or resolved target fingerprint already exists. Only a human terminal can create or update `owner-sealed` manifests via `foundry seal --stokes`.
3. **Fail-closed confinement and scrubbing.** Target runs execute in ephemeral CoW sandboxes scoped to Git-tracked and non-ignored files, with `STOKES_SIGMA_HMAC_KEY` always scrubbed from target environments (`stripStokesEnv`), inline interpreter evaluation flags forbidden (`INLINE_EVAL_FORBIDDEN`), and non-loopback network access blocked by default.
4. **Zero-RCE receipt verification.** `foundry verify --commit` and `foundry verify --range` never execute untrusted `Foundry-Stokes` trailers without a caller trust anchor (`--stokes`, `--stokes-ancestor`, or `STOKES_SIGMA_HMAC_KEY`).

## Sigma Compact DSL and schema

Contracts may be authored in **Sigma Compact DSL** (`sigma v1 <id>`) or normalized JSON (`version: 1`). Identifiers must match `^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$` for contract IDs and `^[A-Za-z_][A-Za-z0-9_.-]{0,63}$` for domains, sensors, laws, and holonomy entries (excluding `__proto__`, `constructor`, and `prototype`).

### Example contract

```text
sigma v1 calc.linearity
desc Verify linear scaling and roundtrip state closure
target node src/app.mjs
sources src/app.mjs
seed fixtures/seed
timeout 10000
domain x: int(-50..50)
domain y: int(-50..50)
sensor out: stdout
sensor db: sqlite(seed/state.db, "SELECT count(*) FROM items")
law additive [metamorphic]: run(x + y) == run(x) + run(y)
law monotone [monotonic]: run(x + 1) >= run(x)
holonomy cycle: add -> undo == id
```

### Compact DSL directives

| Directive | Required | Format & defaults |
| --- | --- | --- |
| `sigma` | Yes | `sigma v1 <contract-id>` |
| `desc` / `description` | No | Free-text summary stored in `sigma.description` |
| `target` | Yes | `target <cmd...>` (`string` or argv; infers `runtime`: `auto`, `node`, `python`, `go`, `rust`, `shell`) |
| `cwd` | No | Repo-relative working directory (default `.`) |
| `runtime` | No | Explicit runtime override: `auto`, `node`, `python`, `go`, `rust`, `shell` |
| `seed` / `seed_dir` | No | Repo-relative seed workspace directory snapshotted into sandbox `seed/` |
| `sources` | Recommended | Comma- or whitespace-separated repo-relative files; at least one repo source file must resolve from `sources` or `target` (`NO_RESOLVED_SOURCE`) |
| `timeout` / `timeout_ms` | No | Integer milliseconds in `1000..600000` (default `30000`) |
| `allow_net` | No | `true` or `false` (default `false`) |
| `env` | No | `env KEY=VALUE` (rejects sensitive/loader keys such as `STOKES_SIGMA_HMAC_KEY`, `PATH`, `HOME`, `NODE_*`, `PYTHON*`, `GIT_*`, `CARGO_*`, `LD_*`, `DYLD_*`, `*_PROXY`) |
| `domain` | Conditional | `domain <name>: <spec>` (required when laws bind domain variables) |
| `sensor` | No | `sensor <name>: <spec>` |
| `law` | Conditional | `law <id> [<kind>]: <expr>` (at least one `law` or `holonomy` entry is required) |
| `holonomy` | Conditional | `holonomy <id> [<kind>]: <expr>` |

### Domain specifications

Every domain must have cardinality `>= 2` (degenerate ranges and `< 2` distinct `oneof` elements fail with `DEGENERATE_DOMAIN`; `NaN`/`Infinity` bounds fail with `NON_FINITE_BOUND`; nesting caps at `8` levels):

| Domain | Syntax | Semantics |
| --- | --- | --- |
| Integer range | `int(min..max)` | Finite integers with `min < max` |
| Numeric range | `num(min..max)` / `float(min..max)` | Finite real numbers with `min < max` |
| Enumeration | `oneof(v1, v2, ...)` / `enum(...)` | Deduplicated list of at least `2` finite scalar values |
| String | `str(minLen..maxLen[, charset])` | Strings of length `0 <= minLen <= maxLen <= 1000000` (`maxLen >= 1`, default `ascii`) |
| Boolean | `bool` / `boolean` | `{ false, true }` |
| List | `list(<itemDomain>, minLen..maxLen)` | Arrays of `itemDomain` elements bounded by `minLen..maxLen` |
| Perturbation | `delta(<baseDomain>, step)` | Base domain paired with non-zero finite step `step` |

### Differential law expressions and anti-vacuity rules

Supported `law` kinds are `differential` (default), `metamorphic`, `conservation`, `monotonic`, `idempotent`, `roundtrip`, `invariant`, `holonomy`, `boundary`, and `order`. Point-assertion kinds (`point`, `equals`, `equal`, `literal`, `constant`, `single`, `point_assertion`, `point-assertion`) are forbidden.

Law expressions are parsed by a zero-eval AST evaluator (caps: `4096` chars, `512` tokens, `64` AST depth) supporting arithmetic (`+`, `-`, `*`, `/`, `%`), comparisons (`==`, `===`, `!=`, `!==`, `<`, `<=`, `>`, `>=`), boolean connectives (`&&`/`and`, `||`/`or`, `!`/`not`, `=>`/`implies`, ternary `?:`), property/index lookup, and safe built-ins (`run(...)`, `obs(...)`, `pre`/`before`, `post`/`after`, `abs`, `min`, `max`, `floor`, `ceil`, `round`, `len`, `length`, `size`, `count`, `sum`, `dist`, `norm`, `keys`, `values`, `Math.sqrt`, `Number`, `String`, `Boolean`).

Before sealing or running, `validateSigma` and `executeLawsAndHolonomy` reject:

- Disabled/skipped laws (`LAW_DISABLED`).
- Constant tautologies/contradictions (`true`, `false`, `true || ...`, `false => ...`, `X == X`, `X - X == 0`).
- Weak existence/type checks (`typeof x !== ""`, `x !== undefined`, `exit_code >= 0`, `/.*$/`).
- Point assertions lacking a domain variable or differential state (`pre`/`post`/`left`/`right`/`before`/`after`/`delta`).
- Ungrounded laws touching no execution observable or sensor (`UNGROUNDED_LAW`).
- Short-circuited `run()`/`obs()` laws that never invoke the target (`VACUOUS_LAW_EXECUTION`), non-boolean outcomes (`LAW_NON_BOOLEAN`), and non-finite observables (`NON_FINITE_OBSERVABLE`).

### Closed-loop holonomy and conservation

The holonomy engine (`lib/stokes/holonomy.mjs`) verifies structural state invariants across isolated forked CoW sandboxes using `measureStateDefect`:

| Kind | Compact DSL syntax | Semantics & anti-vacuity guard |
| --- | --- | --- |
| `loop` | `holonomy <id>: s1 -> s2 == id [tol=<n>]` | Executes `>= 2` non-noop steps (`VACUOUS_HOLONOMY`), verifies intermediate state actually displaced from `S0` (`VACUOUS_NOOP_LOOP`), and verifies final state matches `S0` within `tol`. |
| `diamond` | `holonomy <id> [diamond]: a -> b == b -> a [tol=<n>]` | Rejects identical paths (`TAUTOLOGICAL_HOLONOMY`), runs `pathA` and `pathB` in separate forked sandboxes from identical `S0`, requires state displacement (`VACUOUS_NOOP_DIAMOND`), and asserts zero divergence (`HOLONOMY_PATH_DIVERGENCE`). |
| `idempotent` | `holonomy <id> [idempotent]: op -> op == op [tol=<n>]` | Verifies applying the step sequence twice produces identical state to applying it once (`HOLONOMY_NOT_IDEMPOTENT`). |
| `conserve` | `holonomy <id>: conserve(<obs>) across s1 -> s2 [tol=<n>]` | Extracts `<obs>` before and after every step, failing on missing/non-finite values or drift beyond `tol` (`HOLONOMY_CONSERVATION_VIOLATION`). |

## Bounded physical sensors

| Sensor | Compact DSL syntax | Bounds & safety guarantees |
| --- | --- | --- |
| `stdout` | `stdout` | LF-normalized stdout text; parses finite numeric scalar when purely numeric (`value`). |
| `stderr` | `stderr` | LF-normalized trimmed stderr text. |
| `exit_code` | `exit_code` | Integer child exit status. |
| `file` | `file(<relpath>)` | Confined to sandbox `workDir` or `seed:` (`PATH_ESCAPE` on traversal/symlinks); `2 MiB` default cap; LF-normalized text + raw `sha256`. |
| `json` | `json(<relpath>[, <query>])` | Confined JSON file (`2 MiB` cap) with optional selector (`$.field.sub[0]`). |
| `regex` | `regex(<source>, <pattern>)` | Scans `stdout`, `stderr`, or confined file (`256 KiB` input cap, `512` char pattern cap, `256` match cap); `isUnsafeRegexPattern` rejects nested quantifiers (`REGEX_UNSAFE_PATTERN`). |
| `sqlite` | `sqlite(<dbPath>, "<sql>")` | Single read-only `SELECT`/`WITH` query (`4096` char cap, rejects `INSERT`/`UPDATE`/`DELETE`/`PRAGMA`/`ATTACH` and multi-statements); WAL-safe `VACUUM INTO` / sidecar staging; caps at `1000` rows (hard `10000`) and `1 MiB`. |
| `png` | `png(<relpath>)` | Pure-Node PNG decoder verifying CRC-32 chunks, non-interlaced IHDR, `16 MiB` file cap, `16,777,216` pixel cap (`4096x4096`), zlib decompression-bomb guard, luma/alpha/unique-color telemetry, and `pixel_sha256`. |
| `wav` | `wav(<relpath>)` | Pure-Node RIFF/WAVE parser (PCM 8/16/24/32-bit and IEEE float 32/64-bit), `32 MiB` cap, `10,000,000` sample cap; rejects `NaN`/`Infinity` (`NON_FINITE_AUDIO_SAMPLE`); computes peak/RMS/dBFS, DC offset, clipping, ZCR, and `pcm_sha256`. |
| `cdp` | `cdp` (JSON/object spec) | Pure-Node RFC 6455 loopback WebSocket client with cross-OS Edge/Chrome/Chromium discovery (`STOKES_BROWSER_PATH`, `EDGE_PATH`, `CHROME_PATH`, `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH`), `15s` timeout, `16 MiB` frame cap, `Fetch` subresource confinement, and process-tree teardown. Contracts cannot set `browser_path`, `ws_url`, or escalate `allow_net`. |
| `http` | `http([<method>, ]<url>[, <query>])` | Strict loopback-only HTTP/HTTPS (`isStrictLoopbackHost` with post-DNS re-check when `allow_net` is `false`), `10s` timeout, `1 MiB` response cap, `5` redirects max (hard `10`), strips `Authorization`/`Cookie` on cross-origin redirects, optional JSON selector and `expect_status`. |
| `fs` | `fs` / `fs(<relpath>)` | Confined file SHA-256 or deterministic sorted directory tree digest (up to `2048` entries, ignoring `.git` and `node_modules`). |

## Sandbox confinement and runtime guards

1. **Inline eval and wrapper prohibition:** `checkInlineEvalFlags` and `checkNodeSandboxFlags` reject inline code execution (`node -e/-p`, `python -c`, `sh -c`, `pwsh -c`, `deno eval`, `awk` without `-f`, `env -S`), stdin execution (`-`), remote preload URLs, inspector flags, and `--allow-fs-*` / `--no-permission` flags inside `target.cmd` (`INLINE_EVAL_FORBIDDEN`, `SANDBOX_FLAG_FORBIDDEN`, `SANDBOX_WRAPPER_FORBIDDEN`).
2. **Git-scoped CoW sandboxes:** `createCowSandbox` populates `<tmpdir>/foundry-stokes-sbx-*/work` strictly from `git ls-files --cached --others --exclude-standard` when inside a Git checkout (keeping `.gitignore`d secrets and build caches out of `codeDigest`), links existing ecosystem dependency caches (`node_modules`, `.venv`, `venv`, `.pixi`, `vendor`, plus `target` / `.gradle`) via directory junctions/symlinks, snapshots `seed_dir` via WAL-safe SQLite `VACUUM INTO`, and restores mutated files between trials via `deltaRestore()`.
3. **Node confinement (`--permission` + `runtime-hook.mjs`):** When the target executes under Node.js, Stokes injects `--permission` (`--allow-fs-read` / `--allow-fs-write` restricted to sandbox `workDir`, `tmpDir`, `seedDir`, and linked dependency realpaths) together with `--import lib/stokes/runtime-hook.mjs`, which enforces write boundaries, blocks non-loopback network/DNS, scrubs `STOKES_SIGMA_HMAC_KEY`, and optionally pins deterministic PRNG/clock values.

## Concolic probing and diff-hunk ablation

- **Concolic probe extraction (`extractRepoConcolicProbes`):** Using language-aware blanking (`blankCodeRegions`), Stokes extracts numeric comparison constants, `c - 1`/`c`/`c + 1` boundary neighbors, switch cases, modulo divisors, and string literals from executable branches (up to `256` constants per file, `2 MiB` file cap) in `resolved_sources`, merging them deterministically with PRNG domain samples seeded by `sigma_sha256` (`--samples <n>`, default `8`).
- **Checkout-free diff-hunk ablation (`foundry stokes verify --ablate`):**
  1. Reconstructs changed files against `--base` (`base_head` or `HEAD`) in pooled ephemeral workspaces (`<tmpdir>/foundry-stokeswt-*/wt`) without touching the host checkout.
  2. Runs a mandatory unablated control pass inside the ablation workspace; if the control fails, ablation fails closed as `inconclusive` (`ABLATION_CONTROL_FAILED`).
  3. Reverts up to `16` individual diff hunks one at a time and re-evaluates the contract. If zero hunks (or fewer than `minSensitivity`) cause a failure, the contract is rejected as hollow (`HOLLOW_STOKES_CONTRACT`).

## Cryptographic sealing and write-once custody

Running `foundry stokes seal` (`agent-write-once`) or human-only `foundry seal --stokes` (`owner-sealed`) emits a canonical `foundry.stokes.seal.v1` JSON manifest:

```json
{
  "schema": "foundry.stokes.seal.v1",
  "sigma": { "...": "normalized contract" },
  "sigma_sha256": "<64-hex SHA-256 of canonicalJson(sigma)>",
  "seal": {
    "alg": "hmac-sha256",
    "digest": "<64-hex HMAC-SHA256(foundry-stokes-sigma-v1\\0 + canonicalSigmaBytes)>",
    "key_id": "<16-hex key identifier>",
    "provenance": "owner-sealed",
    "sealed_at": "2026-12-14T12:00:00.000Z",
    "sealed_pre_code": "<optional 64-hex pre-edit LF-normalized codeDigest>",
    "resolved_sources": ["src/app.mjs"],
    "metadata_hmac": "<64-hex HMAC-SHA256(foundry-stokes-seal-meta-v1\\0 + canonicalJson(envelope))>"
  }
}
```

- **Per-repo HMAC key custody:** Unless `--no-hmac` is passed to `foundry stokes seal`, `resolveStokesKey` checks `STOKES_SIGMA_HMAC_KEY` or creates/reads `~/.foundry/stokes-keys/<repoHash>.key` (`32` random bytes hex-encoded, `0o700` directory). Both `seal.digest` and `seal.metadata_hmac` bind under HMAC-SHA256 so neither contract content nor `provenance` / `resolved_sources` metadata can be rewritten without the key.
- **5 write-once guards (`agent-write-once`):** (1) refuses overwriting protected harness/oracle paths; (2) refuses overwriting an existing manifest file, sealed `sigma.id`, or resolved target (`STOKES_WRITE_ONCE_VIOLATION`); (3) verifies anti-vacuity, `>= 1` resolved repo source, and no inline eval flags; (4) records `sealed_pre_code` snapshot before writing; (5) records the manifest hash in repo seal state so tampering before commit fails closed (`SEALED_STATE_TAMPERED`).

## Law-code digests and proof tokens

Every verification run emits two cryptographic bindings:

1. **`law_code_digest` (`Foundry-Stokes-Digest`):**
   `SHA-256("foundry-stokes-law-code-v1\0" + canonicalJson({ schema: "foundry.stokes.law_code.v1", sigma_sha256, code_digest, resolved_sources, seed_digest, provenance }))` where `code_digest` hashes all LF-normalized Git-tracked/non-ignored workspace files (`F\0<rel>\0<binary>\0<sha256>\n`).
2. **`proof_token` (`Foundry-Stokes-Token`):**
   `v1;state=<proven|failed|inconclusive>;law=<law_code_digest[0..16]>;proof=<proof_token_digest[0..16]>;provenance=<owner-sealed|agent-write-once>`
   where `proof_token_digest` is computed over `"foundry-stokes-proof-v1\0" + canonicalJson(payload)` (`foundry.stokes.proof.v1`) via `HMAC-SHA256` when a key is active or `SHA-256` otherwise.

When multiple manifests are verified together, Foundry hashes `"foundry-stokes-bundle-law-v1\0"` and `"foundry-stokes-bundle-proof-v1\0"` across the sorted manifest results and emits the same `Foundry-Stokes*` trailers per [docs/receipt-spec.md](receipt-spec.md#digest-algorithms).

## Machine-readable error codes

| Code | Trigger |
| --- | --- |
| `STOKES_WRITE_ONCE_VIOLATION` | Agent `foundry stokes seal` attempted to overwrite or re-seal an existing path, `sigma.id`, or resolved target. |
| `POINT_ASSERTION_FORBIDDEN` / `TAUTOLOGICAL_LAW` / `CONTRADICTORY_LAW` / `VACUOUS_LAW` / `UNGROUNDED_LAW` / `VACUOUS_CONTRACT` | Contract contains point assertions, tautologies, contradictions, weak existence checks, ungrounded laws, or zero laws/holonomy checks. |
| `INLINE_EVAL_FORBIDDEN` / `SANDBOX_FLAG_FORBIDDEN` / `SANDBOX_WRAPPER_FORBIDDEN` | `target.cmd` attempts inline code evaluation, stdin script execution, `--allow-fs-*` widening, or wrapper launching inside sandbox. |
| `NO_RESOLVED_SOURCE` / `SOURCE_NOT_FOUND` / `PATH_ESCAPE` | Contract resolves zero repo source files or references a path/symlink escaping the repository or sandbox root. |
| `SEAL_MANIFEST_INVALID` / `SEAL_MANIFEST_CORRUPT` / `SIGMA_HASH_MISMATCH` / `HMAC_MISMATCH` / `HMAC_REQUIRED` / `STOKES_KEY_CORRUPT` | Manifest is malformed, fails `sigma_sha256` or `metadata_hmac` / `seal.digest` verification, lacks required HMAC seal, or key file is corrupt. |
| `LAW_VIOLATED` / `VACUOUS_LAW_EXECUTION` / `NON_FINITE_OBSERVABLE` | Differential law falsified on probe, short-circuited without calling target, or produced `NaN`/`Infinity`. |
| `HOLONOMY_DEFECT` / `HOLONOMY_PATH_DIVERGENCE` / `HOLONOMY_NOT_IDEMPOTENT` / `HOLONOMY_CONSERVATION_VIOLATION` / `VACUOUS_NOOP_LOOP` / `VACUOUS_NOOP_DIAMOND` | Holonomy loop, commuting diamond, idempotence, or conservation invariant failed or never displaced state. |
| `REGEX_UNSAFE_PATTERN` / `SQLITE_MUTATING_QUERY` / `HTTP_URL_BLOCKED` / `CDP_URL_BLOCKED` / `BROWSER_NOT_FOUND` | Bounded sensor rejected ReDoS pattern, mutating SQL, non-loopback network target, or missing Chromium binary. |
| `HOLLOW_STOKES_CONTRACT` / `ABLATION_CONTROL_FAILED` / `ABLATION_TIMED_OUT` | Diff-hunk ablation found zero/insufficient causal sensitivity (`sensitive === 0`), failed unablated control, or timed out. |
| `STOKES_VERIFY_FAILED` / `STOKES_PROOF_INCONCLUSIVE` / `NO_STOKES_TRUST` | Commit/CLI verification failed, timed out/errored inconclusively, or trailers lacked a trusted `--stokes`, `--stokes-ancestor`, or `STOKES_SIGMA_HMAC_KEY` anchor. |
