# Foundry Proof Receipt Specification (v1.1)

A Foundry proof receipt is a set of standard Git commit trailers (`Foundry-*`) written by `foundry commit` or `foundry task close --commit`, or a squash-attestation trailer set (`Foundry-Squash-*`) emitted by `foundry verify --range <base..head> --attest-squash`.

Receipts bind a commit's Git tree, normalized diff digest, verification command string, independent red/frozen/mutation/oracle verdicts, and optional physical verification (`Foundry-Stokes-*`) proofs directly into Git history so any reviewer or CI pipeline can re-verify them without access to a local task ledger (`ROADMAP.jsonl`).

Version `1.1` is strictly additive over `v1`: commits without `Foundry-Stokes-*` or `Foundry-Squash-Stokes` trailers produce and verify identically under both versions.

## Design principles

1. **Commit messages are untrusted claims, never executable scripts.** `foundry verify --commit` and `foundry verify --range` never execute text parsed from `Foundry-Verify`, `Foundry-Squash-Verify`, `Foundry-Stokes`, or `Foundry-Squash-Stokes`. Verification commands come only from the caller (`--verify "<cmd>"`) or a local ledger entry, and physical verification manifests run only when backed by an explicit caller trust anchor (`--stokes`, `--stokes-ancestor`, or `STOKES_SIGMA_HMAC_KEY`).
2. **Fail closed on inconclusive runs.** Timeouts, broken baselines (`base-fails`), unrunnable worktrees (`unavailable`), inconclusive physical runs (`inconclusive`), untrusted physical claims (`NO_STOKES_TRUST`), duplicate trailer keys, partial `Foundry-Stokes-*` trailer sets, and missing commands never silently pass verification.
3. **Honest separation of checked vs. claimed-only fields.** Every verification payload separates properties independently re-derived from Git history (`checked`) from properties that cannot be re-derived without a local ledger, owner attestation, or HMAC key (`claimed_only`).
4. **Zero-ledger portability.** Standard `Foundry-*`, `Foundry-Stokes-*`, and `Foundry-Squash-*` receipts work in any Git repository with no `ROADMAP.jsonl` file.

## Standard commit receipt trailers

Written as the final trailer paragraph of the commit message (or appended to an existing trailer paragraph such as `Co-Authored-By`). Multi-line free text in reasons or commands is collapsed to a single line (`/\s+/g` -> single space, trimmed) before emission so user text cannot inject forged trailers.

| Trailer | Required | Format | Meaning |
| --- | --- | --- | --- |
| `Foundry-Task` | Yes | `<task-id>` or `adhoc` | Task identifier from `ROADMAP.jsonl`, or `adhoc` for ticketless `foundry commit`. Unverified WIP commits from `foundry task checkpoint --commit` emit `Foundry-Task: <id> (unverified)` only (no receipt). |
| `Foundry-Base` | Yes | `<40-hex commit SHA>` | Ancestor commit (`base_head`) that red, frozen, mutation, and diff proofs were computed against. Must be an ancestor of the commit (`git merge-base --is-ancestor`). |
| `Foundry-Verify` | Yes | `<cmd1> && <cmd2> ...` | One-line normalized verification command sequence that produced the receipt. Compared verbatim against caller `--verify` (never executed). |
| `Foundry-Red` | Yes | `<verdict>[ <files>][ (<reason>)]` | Red-proof verdict proving tests fail on `Foundry-Base` without the change (see [Red-proof verdicts](#red-proof-verdicts)). |
| `Foundry-Frozen` | Yes | `<verdict>[ <files>][ (<reason>)][ [not run by verify[]: <files>]]` | Frozen-test verdict proving pre-existing tests still pass on the new code (see [Frozen-test verdicts](#frozen-test-verdicts)). |
| `Foundry-Overrides` | Yes | `<non-negative integer>` | Number of active or consumed `foundry allow` overrides in effect during verification. |
| `Foundry-Widened` | Yes | `<non-negative integer>` | Number of `foundry task widen` records on the task (`0` for `foundry commit`). |
| `Foundry-Mutation` | Optional | `<killed>/<decided>` \| `no-mutants` \| `none-declared` \| `timed-out` \| `unavailable` | Present when `--mutate` or `--strict` ran diff-scoped micro-mutation testing against changed executable lines. |
| `Foundry-Oracle` | Optional | `owner-sealed (<file1, file2, ...>)` | Present when one or more owner-authored acceptance tests were sealed via `foundry seal --accept <file>` before closing or committing. |
| `Foundry-Stokes` | Optional (all-or-nothing) | `<path1[, path2, ...]>` | Sorted, comma-separated repo-relative path(s) of sealed Stokes physical verification manifests proven against this commit. Requires `Foundry-Stokes-Digest` and `Foundry-Stokes-Token` (partial sets fail closed with `NO_RECEIPT`). |
| `Foundry-Stokes-Digest` | Optional (with `Foundry-Stokes`) | `<64-hex SHA-256>` | Canonical `law_code_digest` binding the sealed Sigma contract(s), LF-normalized code digest, resolved source paths, seed digest, and provenance (see [Digest algorithms](#digest-algorithms)). |
| `Foundry-Stokes-Token` | Optional (with `Foundry-Stokes`) | `v1;state=<verdict>;law=<16-hex>;proof=<16-hex>;provenance=<mode>` | Compact physical proof token binding proof state, 16-hex `law_code_digest` prefix, 16-hex proof digest prefix, and seal provenance (see [Physical verification verdicts](#physical-verification-verdicts)). |
| `Foundry-Tree` | Yes | `<40-hex git tree SHA>` | Exact Git tree hash (`commit^{tree}`) staged at commit time. Detects post-close `git commit --amend` edits even without a local ledger. |
| `Foundry-Diff` | Yes | `<64-hex SHA-256>` | Deterministic digest of all non-ledger tree changes between `Foundry-Base` and `Foundry-Tree` (see [Digest algorithms](#digest-algorithms)). |
| `Foundry-Proof` | Yes | `<64-hex SHA-256>` | `sha256(JSON.stringify(receipt))` over the canonical structured proof object recorded at close/commit time. |

### Example standard receipt

```text
fix: reject whitespace-only auth tokens

Foundry-Task: adhoc
Foundry-Base: de11dea7d3139cd47d3b761417ee048f670096f7
Foundry-Verify: node --test tests/auth.test.mjs
Foundry-Red: proven
Foundry-Frozen: held
Foundry-Overrides: 0
Foundry-Widened: 0
Foundry-Mutation: 6/8
Foundry-Stokes: contracts/auth.seal.json
Foundry-Stokes-Digest: 9b2c3d4e5f60718293a4b5c6d7e8f90123456789abcdef0123456789abcdef01
Foundry-Stokes-Token: v1;state=proven;law=9b2c3d4e5f607182;proof=4f8e1a2b3c4d5e6f;provenance=owner-sealed
Foundry-Tree: 4b825dc642cb6eb9a060e54bf8d69288fbee4904
Foundry-Diff: 7e8a9b1c2d3e4f5061728394a5b6c7d8e9f00112233445566778899aabbccdde
Foundry-Proof: 1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c5d6e7f809
```

### Red-proof verdicts

| Verdict | Emitted on passing commit? | Semantics |
| --- | --- | --- |
| `proven` | Yes | Overlaying the changed test files (and any changed files named in `verify[]` or active sealed oracles) onto `Foundry-Base` failed `verify[]`, while unmodified `Foundry-Base` (or an owner-sealed oracle control) passed in the same kind of proof worktree. |
| `proven-red-base` | Yes | No test file was added or edited, `verify[]` already failed on `Foundry-Base`, and `verify[]` passes on the commit's tree in the proof worktree. |
| `none-declared (<reason>)` | Yes (with waiver) | Red proof waived via `task add --no-red "<reason>"`, owner `task correct --no-red "<reason>"` (reason suffixed `[reclassified]`), or `foundry commit --no-red "<reason>"` (agent shells are limited to pure docs/assets; `--strict` forbids waivers). |
| `not-discriminating` | No (refused: `NOT_DISCRIMINATING`) | `verify[]` also passed on `Foundry-Base` with overlaid tests; the suite does not distinguish the change from no change. |
| `base-fails` | No (refused: `RED_PROOF_INCONCLUSIVE`) | Unmodified `Foundry-Base` failed in the proof worktree, so a red failure cannot be distinguished from missing dependencies or a broken baseline. |
| `timed-out` | No (refused: `RED_PROOF_INCONCLUSIVE`) | Proof command hit `--timeout-ms` against `Foundry-Base`. |
| `unavailable` | No (refused: `RED_PROOF_INCONCLUSIVE`) | Temporary worktree or baseline could not be constructed or executed. |

### Frozen-test verdicts

| Verdict | Emitted on passing commit? | Semantics |
| --- | --- | --- |
| `unchanged` | Yes | No test file that existed at `Foundry-Base` was modified. |
| `held` | Yes | All modified pre-existing test files restored to their `Foundry-Base` contents still pass `verify[]` against the new code. |
| `changed <files> (<reason>)` | Yes (with `--changed-behaviour`) | Pre-existing test expectations failed on the new code and the caller explicitly authorized the behaviour change with `--changed-behaviour "<reason>"`. |
| `unavailable <files> (<reason>)` | Yes (with `--changed-behaviour`) | Pre-existing test check could not complete (missing untracked dependencies or timeout) and `--changed-behaviour "<reason>"` was supplied. |
| `behaviour-changed` | No (refused: `BEHAVIOUR_CHANGED`) | Pre-existing test expectations failed (or could not be confirmed) without `--changed-behaviour "<reason>"`. |

If `verify[]` explicitly names one or more files and omits an edited pre-existing test file, Foundry appends `[not run by verify[]: <files>]` to `Foundry-Frozen`. Under `foundry commit --strict`, uncovered edited test files are refused (`STRICT_PROOF_REQUIRED`).

### Physical verification verdicts

When a commit or task verifies one or more sealed Stokes manifests (`--stokes <manifest>`), Foundry records the outcome in `Foundry-Stokes`, `Foundry-Stokes-Digest`, and `Foundry-Stokes-Token` per the [Foundry Stokes Physical Verification Specification](stokes-spec.md):

| Token field | Values | Semantics |
| --- | --- | --- |
| `state` | `proven` | Emitted on passing commits: every differential/metamorphic law, physical sensor check, and closed-loop holonomy check passed inside an isolated Copy-on-Write sandbox. |
| `state` | `failed` | Never emitted on a passing commit (refused: `STOKES_VERIFY_FAILED`): at least one law, sensor, holonomy loop, or ablation check failed. |
| `state` | `inconclusive` | Never emitted on a passing commit (refused: `STOKES_PROOF_INCONCLUSIVE`): execution timed out, a required sensor/browser/resource was unavailable, or a law produced a non-finite observable. |
| `provenance` | `owner-sealed` | Manifest was sealed from a human terminal via `foundry seal --stokes`. Owner may re-seal the manifest in place. |
| `provenance` | `agent-write-once` | Manifest was sealed via `foundry stokes seal` under write-once immutability guards (cannot overwrite or re-seal an existing path, `sigma.id`, or resolved target; verified anti-vacuous with at least one resolved repository source and no inline eval flags; records a pre-code digest snapshot). |

## Squash-surviving chain trailers

When a branch with multiple receipted commits is merged via squash merge, individual commit trailers are lost unless attested onto the squash commit. Running:

```shell
foundry verify --range <base..head> --verify "<cmd>" --attest-squash
```

verifies continuous receipt coverage across `<base..head>` and emits a compact trailer block to paste into the squash commit message:

| Trailer | Required | Format | Meaning |
| --- | --- | --- | --- |
| `Foundry-Squash-Tasks` | Optional | `<id1, id2, ...>` or `none` | Distinct task identifiers (or `adhoc`) from the verified proof chain in commit order. |
| `Foundry-Squash-Base` | Yes | `<40-hex commit SHA>` | Resolved base commit of the verified range; must be an ancestor of the squash commit. |
| `Foundry-Squash-Verify` | Optional | `<cmd1 && cmd2 ...>` | Combined normalized verification commands from the verified proof chain. |
| `Foundry-Squash-Stokes` | Optional | `<path1[, path2, ...]>` | Deduplicated, sorted repo-relative Stokes manifest path(s) from the verified proof chain. Omitted when no commit in the chain carried `Foundry-Stokes`. |
| `Foundry-Squash-Tree` | Yes | `<40-hex git tree SHA>` | Exact Git tree SHA of the branch head (`<head>^{tree}`) at attestation time; must match `<squash>^{tree}`. |
| `Foundry-Squash-Diff` | Yes | `<64-hex SHA-256>` | Tree-diff digest from `Foundry-Squash-Base` to `Foundry-Squash-Tree`. |
| `Foundry-Squash-Chain` | Yes | `<64-hex SHA-256>` | Binding digest over `{ tasks, base, verify, tree, diff[, stokes] }` (see [Digest algorithms](#digest-algorithms)). |

## Digest algorithms

All Git plumbing runs with `--no-replace-objects` and `--no-ext-diff` (`GIT_NO_REPLACE_OBJECTS=1`). Canonical JSON serialization (`canonicalJson`) recursively sorts object keys lexicographically (UTF-16 code-unit order) with no extra whitespace.

### `Foundry-Diff` and `Foundry-Squash-Diff`

1. Resolve `baseTree = git rev-parse <baseRef>^{tree}`.
2. Run `git diff-tree -r --no-renames -z <baseTree> <commitTree>`.
3. Parse NUL-delimited pairs `(meta, relPath)` and discard shared ledger paths (`ROADMAP.jsonl`, `.foundry`, `.foundry/*`, `ROADMAP.jsonl.backup-*`, and legacy task archive files).
4. Format each kept record as `${meta}\t${relPath}`, sort lexicographically (UTF-16 code-unit order), join with `\n`, and compute lowercase hex `SHA-256`.

### `Foundry-Squash-Chain`

Compute lowercase hex `SHA-256` over:

```js
JSON.stringify({
  tasks: String(tasks || '').trim(),
  base: String(base || '').trim(),
  verify: String(verify || '').trim(),
  tree: String(tree || '').trim(),
  diff: String(diff || '').trim(),
  ...(stokes ? { stokes: String(stokes).trim() } : {}),
})
```

Keys are serialized in the exact order `tasks`, `base`, `verify`, `tree`, `diff`, followed by `stokes` only when `Foundry-Squash-Stokes` is non-empty (preserving bit-for-bit `v1` digests when absent).

### `Foundry-Stokes-Digest` and `Foundry-Stokes-Token`

For a single sealed Stokes manifest:

1. Compute `law_code_digest` as lowercase hex `SHA-256` over `"foundry-stokes-law-code-v1\0"` concatenated with `canonicalJson({ schema: "foundry.stokes.law_code.v1", sigma_sha256, code_digest, resolved_sources, seed_digest, provenance })`.
2. Build the canonical `foundry.stokes.proof.v1` proof payload containing `version: 1`, `schema`, `sigma_id`, `sigma_sha256`, `law_code_digest`, `code_digest`, `seed_digest`, `provenance`, `seal_alg`, `verdict`, `laws_passed`, `laws_total`, `holonomy_passed`, `holonomy_total`, `holonomy_digest`, `ablation_result`, `ablation_sensitive`, `ablation_evaluated`, and `sensors_digest`.
3. Compute `proof_token_digest` over `"foundry-stokes-proof-v1\0"` concatenated with `canonicalJson(payload)` using `HMAC-SHA256` when an HMAC key is active (per-repo key or `STOKES_SIGMA_HMAC_KEY`), or `SHA-256` otherwise.
4. Emit `Foundry-Stokes-Token` as:

```text
v1;state=<verdict>;law=<law_code_digest[0..16]>;proof=<proof_token_digest[0..16]>;provenance=<provenance>
```

When multiple manifests are verified together, `Foundry-Stokes-Digest` hashes `"foundry-stokes-bundle-law-v1\0"` plus `canonicalJson(results.map(r => ({ path: r.path, law_code_digest: r.law_code_digest })))`, and `Foundry-Stokes-Token` computes the bundle proof digest over `"foundry-stokes-bundle-proof-v1\0"` plus per-manifest `{ path, proof_token_digest, proof_state, provenance }` using the same `v1;state=...;law=...;proof=...;provenance=...` token format.

### `Foundry-Proof`

Compute lowercase hex `SHA-256` over `JSON.stringify(receipt)` of the canonical proof object produced by `task close` or `foundry commit`.

## Verification algorithm

### Zero-RCE trust gate for `Foundry-Stokes`

Whenever a commit carries `Foundry-Stokes-*` or `Foundry-Squash-Stokes` trailers, `foundry verify` runs a trust gate **before** creating any temporary worktree or executing any contract:

1. **Explicit caller manifest (`--stokes <path[,path2]>`)**: trusts the caller-supplied manifest path(s) (repo-relative or external) and records `stokes-manifests` mismatch if the normalized list differs from the commit trailer.
2. **Trusted ancestor (`--stokes-ancestor [<ref>]`)**: rejects unsafe or escaping paths, resolves a strict ancestor commit of `<sha>` (the explicit `<ref>`, the caller's `rangeBase` under `--range`, or the first matching strict ancestor among `origin/HEAD`, `origin/main`, `origin/master`, `main`, `master` under `--commit` — **never** the commit's own untrusted `Foundry-Base`), and verifies every claimed manifest's Git blob SHA is identical in that trusted ancestor and `<sha>`.
3. **Caller HMAC key (`STOKES_SIGMA_HMAC_KEY`)**: reads every claimed manifest blob from `<sha>` and verifies its `HMAC-SHA256` seal against the caller's key before opening a worktree.
4. If none of the three anchors succeeds, verification fails closed immediately with `NO_STOKES_TRUST` without spawning any target process.

### Single commit (`foundry verify --commit <sha> --verify "<cmd>"`)

1. Resolve `<sha>^{commit}` (rejecting empty or `-`-prefixed refs) and parse all `Foundry-*` trailers via `git show -s --format=%(trailers:only,unfold) <sha>`. Any duplicate trailer key adds `duplicate-<key>` to `mismatches`. Commits that mix standard receipt trailers with `Foundry-Squash-*` trailers fail closed with `NO_RECEIPT`.
2. **Squash receipt path** (any `Foundry-Squash-*` trailer and no standard receipt trailers):
   - Require `Foundry-Squash-Base`, `Foundry-Squash-Tree`, `Foundry-Squash-Diff`, and `Foundry-Squash-Chain` (otherwise `NO_RECEIPT`).
   - Verify `Foundry-Squash-Base` is a strict 40-hex ancestor commit of `<sha>` (`base !== sha`, otherwise `BAD_BASE`).
   - Require caller `--verify` commands (otherwise `NO_COMMANDS`); compare normalized string to `Foundry-Squash-Verify` (`verify-commands`).
   - If `Foundry-Squash-Stokes` is present, evaluate the zero-RCE trust gate before creating a worktree (`NO_STOKES_TRUST` on failure).
   - Recompute `tree`, `diff`, and `chain` digests directly from Git (`tree`, `diff`, `chain`).
   - Check out `<sha>` into a temporary detached worktree, execute the caller's `--verify` commands (`verify`), and re-run trusted Stokes manifests if present (`stokes`, `stokes-manifests`). If the caller passed `--stokes` on a squash commit with no `Foundry-Squash-Stokes` trailer, record a `stokes` mismatch.
3. **Standard receipt path**:
   - Require `Foundry-Base`, `Foundry-Verify`, `Foundry-Red`, and `Foundry-Frozen` (otherwise `NO_RECEIPT`). If any of `Foundry-Stokes`, `Foundry-Stokes-Digest`, or `Foundry-Stokes-Token` is present, require all three (otherwise `NO_RECEIPT`).
   - Verify `Foundry-Base` is a strict 40-hex ancestor commit of `<sha>` (`base !== sha`, otherwise `BAD_BASE`).
   - Resolve commands from `--verify` (or local `ROADMAP.jsonl` entry if present; otherwise `NO_COMMANDS`). Compare normalized string to `Foundry-Verify` (`verify-commands`).
   - If `Foundry-Stokes-*` trailers are present, evaluate the zero-RCE trust gate before creating a worktree (`NO_STOKES_TRUST` on failure).
   - Check out `<sha>` into a temporary detached worktree and re-run `verify[]`, red proof (unless `Foundry-Red` is `none-declared`), frozen proof, diff micro-mutation proof (if `Foundry-Mutation` is present), and trusted Stokes verification (if present). Any inconclusive red result (`timed-out`, `base-fails`, `unavailable`) counts as a `red` mismatch, any inconclusive mutation result (`timed-out`, `unavailable`) counts as a `mutation` mismatch, and physical verification checks `stokes-manifests`, `stokes` (run `ok` and `state === 'proven'`), `stokes-digest`, `stokes-provenance`, and `stokes-token`. When a trusted manifest is verified without its HMAC key, live laws and `sigma_sha256` are checked while `claimed_only.stokes_hmac` records the unverified HMAC token. If the caller passed `--stokes` on a commit carrying no `Foundry-Stokes` trailers, record a `stokes` mismatch.
   - If `Foundry-Oracle: owner-sealed (<files>)` is present, verify every named file existed in `Foundry-Base` with an identical Git blob SHA in `<sha>` (`checked.oracle`); otherwise report it honestly under `claimed_only.oracle`.
   - Recompute `Foundry-Tree` (`<sha>^{tree}`) and `Foundry-Diff` (`computeTreeDiffDigest(base, tree)`).
   - If a matching local ledger entry exists, also check `Foundry-Proof`, `Foundry-Base`, and file-level `tree_digest`; otherwise report `proof` and `base` under `claimed_only`.
4. Return `ok: mismatches.length === 0`, `match: mismatches.length === 0`, `checked`, `claimed_only`, and `mismatches` (exit code `0` on match, `1` on mismatch or error).

### Branch range (`foundry verify --range <base..head>` or `<base...head>`)

1. Reject malformed or option-prefixed range specs (`USAGE_ERROR`). Resolve `rangeBase` (`<base>` for `..`, `git merge-base <base> <head>` for `...`) and `rangeHead`, verifying a common merge-base, ancestry, and successful `git rev-list --reverse <rangeBase>..<rangeHead>` (`INVALID_RANGE` on failure; `EMPTY_RANGE` if empty).
2. Inspect every commit in chronological order:
   - Plain commits and unverified checkpoints carrying only `Foundry-Task: <id> (unverified)` are recorded as `receipted: false`.
   - Any commit carrying partial or complete standard receipt trailers (other than `Foundry-Task` alone) or any `Foundry-Squash-*` trailer is recorded as `receipted: true` and verified with `verifyCommit` (so truncated or tampered receipts fail closed instead of appearing unreceipted). When `--stokes-ancestor` is passed without an explicit `<ref>`, it anchors strictly to `rangeBase` (never to a commit's `Foundry-Base`). When valid, every commit in `<recBase>..<sha>` is marked covered.
3. Walk backwards from `rangeHead` through valid receipts (`cursor = rec.base`) until reaching `rangeBase` or an ancestor of `rangeBase`.
4. If the caller supplied `--stokes`, require at least one commit in the continuous verified chain to carry matching `Foundry-Stokes` trailers (otherwise `RECEIPT_MISMATCH`).
5. `chain_continuous` is `true` if and only if the backward chain reached `rangeBase`, `uncovered_commits` is empty, `failed_receipts` is empty, and any caller `--stokes` requirement is satisfied. Otherwise the command exits `1` with `NO_COMMANDS` (when every failed receipt lacked verification commands), `NO_STOKES_TRUST` (when any failed receipt lacked physical trust), `RECEIPT_MISMATCH`, or `INCOMPLETE_PROOF_CHAIN`.
6. When `--attest-squash` is set and `ok === true`, emit the `squash_trailers` array with deduplicated task IDs, normalized verification steps, and deduplicated `Foundry-Squash-Stokes` manifest paths (when present) for the squash commit message.

## Machine-readable error codes

| Code | Trigger |
| --- | --- |
| `NO_RECEIPT` | Commit has no `Foundry-Base`/`Foundry-Verify`/`Foundry-Red`/`Foundry-Frozen`, partial `Foundry-Stokes-*` trailers, incomplete `Foundry-Squash-*` trailers, or conflicting standard and squash trailers. |
| `BAD_BASE` | `Foundry-Base` or `Foundry-Squash-Base` is malformed, equals the commit itself, or is not an ancestor of the commit. |
| `NO_COMMANDS` | No `--verify` flag supplied and no matching local `ROADMAP.jsonl` entry exists. |
| `NO_STOKES_TRUST` | Commit carries `Foundry-Stokes-*` or `Foundry-Squash-Stokes` trailers without a valid trust anchor (`--stokes`, `--stokes-ancestor [<ref>]`, or `STOKES_SIGMA_HMAC_KEY`), or the manifest drifted from the trusted ancestor or failed HMAC verification. |
| `STOKES_VERIFY_FAILED` | One or more differential laws, sensors, holonomy loops, or diff-hunk ablations in a sealed Stokes manifest failed. |
| `STOKES_PROOF_INCONCLUSIVE` | Physical verification timed out, lacked a required sensor/browser/resource, or produced a non-finite observable. |
| `STOKES_WRITE_ONCE_VIOLATION` | Agent `foundry stokes seal` attempted to overwrite or re-seal an already-sealed manifest path, `sigma.id`, or resolved target. |
| `SEAL_MANIFEST_INVALID` / `SEAL_MANIFEST_CORRUPT` | Supplied Stokes manifest is malformed JSON, missing the `foundry.stokes.seal.v1` envelope, or fails `sigma_sha256` / HMAC verification. |
| `INVALID_RANGE` | Range refs cannot be resolved, share no merge-base, `<base>` is not an ancestor of `<head>`, or Git cannot enumerate the range. |
| `EMPTY_RANGE` | Range contains zero commits. |
| `RECEIPT_MISMATCH` | One or more receipted commits in `--range` failed verification, or caller `--stokes` matched no verified commit in the chain. |
| `INCOMPLETE_PROOF_CHAIN` | Commits in `--range` are not continuously covered by valid receipts back to `<base>`. |

## CI integration

See [docs/ci/foundry-pr-check.yml](ci/foundry-pr-check.yml) for a ready-to-use GitHub Actions workflow that verifies pull request receipts in audit-summary mode by default and supports opt-in strict blocking (`strict: true`), squash-trailer generation (`attest_squash: true`), polyglot toolchain setup (`python_version`, `go_version`, `rust_toolchain` with isolated worktree `CARGO_TARGET_DIR`, `java_version`, `java_distribution`, `dotnet_version`, `setup_command`), and optional trusted physical verification inputs (`stokes_manifests`, `stokes_ancestor`, and optional `STOKES_SIGMA_HMAC_KEY` secret; see [stokes-spec.md](stokes-spec.md)). Callers must provide an explicit trusted `verify_command` (or repository `vars.FOUNDRY_VERIFY_COMMAND`) with no silent test-runner fallback. Both audit and strict modes fail closed on `MISSING_VERIFY_COMMAND`, CLI invocation errors, empty/unparseable output, `INVALID_RANGE`, `USAGE_ERROR`, `NO_COMMANDS`, `INVALID_STOKES_MANIFESTS`, `INVALID_STOKES_ANCESTOR`, and `NO_STOKES_TRUST`, while audit mode allows unreceipted commits and command-only (`verify-commands`) mismatches.
