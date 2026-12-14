# Foundry Proof Receipt Specification (v1)

A Foundry proof receipt is a set of standard Git commit trailers (`Foundry-*`) written by `foundry commit` or `foundry task close --commit`, or a squash-attestation trailer set (`Foundry-Squash-*`) emitted by `foundry verify --range <base..head> --attest-squash`.

Receipts bind a commit's Git tree, normalized diff digest, verification command string, and independent red/frozen/mutation/oracle verdicts directly into Git history so any reviewer or CI pipeline can re-verify them without access to a local task ledger (`ROADMAP.jsonl`).

## Design principles

1. **Commit messages are untrusted claims, never executable scripts.** `foundry verify --commit` and `foundry verify --range` never execute text parsed from `Foundry-Verify` or `Foundry-Squash-Verify`. The verifier runs only commands supplied by the caller (`--verify "<cmd>"`) or read from a local ledger entry, and checks that those commands match the trailer verbatim.
2. **Fail closed on inconclusive runs.** Timeouts, broken baselines (`base-fails`), unrunnable worktrees (`unavailable`), duplicate trailer keys, and missing commands never silently pass verification.
3. **Honest separation of checked vs. claimed-only fields.** Every verification payload separates properties independently re-derived from Git history (`checked`) from properties that cannot be re-derived without a local ledger or owner attestation (`claimed_only`).
4. **Zero-ledger portability.** Standard `Foundry-*` and `Foundry-Squash-*` receipts work in any Git repository with no `ROADMAP.jsonl` file.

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
| `Foundry-Squash-Tree` | Yes | `<40-hex git tree SHA>` | Exact Git tree SHA of the branch head (`<head>^{tree}`) at attestation time; must match `<squash>^{tree}`. |
| `Foundry-Squash-Diff` | Yes | `<64-hex SHA-256>` | Tree-diff digest from `Foundry-Squash-Base` to `Foundry-Squash-Tree`. |
| `Foundry-Squash-Chain` | Yes | `<64-hex SHA-256>` | Binding digest over `{ tasks, base, verify, tree, diff }` (see [Digest algorithms](#digest-algorithms)). |

## Digest algorithms

All Git plumbing runs with `--no-replace-objects` and `--no-ext-diff` (`GIT_NO_REPLACE_OBJECTS=1`).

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
})
```

Keys are serialized in the exact order `tasks`, `base`, `verify`, `tree`, `diff`.

### `Foundry-Proof`

Compute lowercase hex `SHA-256` over `JSON.stringify(receipt)` of the canonical proof object produced by `task close` or `foundry commit`.

## Verification algorithm

### Single commit (`foundry verify --commit <sha> --verify "<cmd>"`)

1. Resolve `<sha>^{commit}` (rejecting empty or `-`-prefixed refs) and parse all `Foundry-*` trailers via `git show -s --format=%(trailers:only,unfold) <sha>`. Any duplicate trailer key adds `duplicate-<key>` to `mismatches`. Commits that mix standard receipt trailers with `Foundry-Squash-*` trailers fail closed with `NO_RECEIPT`.
2. **Squash receipt path** (any `Foundry-Squash-*` trailer and no standard receipt trailers):
   - Require `Foundry-Squash-Base`, `Foundry-Squash-Tree`, `Foundry-Squash-Diff`, and `Foundry-Squash-Chain` (otherwise `NO_RECEIPT`).
   - Verify `Foundry-Squash-Base` is a strict 40-hex ancestor commit of `<sha>` (`base !== sha`, otherwise `BAD_BASE`).
   - Require caller `--verify` commands (otherwise `NO_COMMANDS`); compare normalized string to `Foundry-Squash-Verify` (`verify-commands`).
   - Recompute `tree`, `diff`, and `chain` digests directly from Git (`tree`, `diff`, `chain`).
   - Check out `<sha>` into a temporary detached worktree and execute the caller's `--verify` commands (`verify`).
3. **Standard receipt path**:
   - Require `Foundry-Base`, `Foundry-Verify`, `Foundry-Red`, and `Foundry-Frozen` (otherwise `NO_RECEIPT`).
   - Verify `Foundry-Base` is a strict 40-hex ancestor commit of `<sha>` (`base !== sha`, otherwise `BAD_BASE`).
   - Resolve commands from `--verify` (or local `ROADMAP.jsonl` entry if present; otherwise `NO_COMMANDS`). Compare normalized string to `Foundry-Verify` (`verify-commands`).
   - Check out `<sha>` into a temporary detached worktree and re-run `verify[]`, red proof (unless `Foundry-Red` is `none-declared`), frozen proof, and diff micro-mutation proof (if `Foundry-Mutation` is present). Any inconclusive red result (`timed-out`, `base-fails`, `unavailable`) counts as a `red` mismatch, and any inconclusive mutation result (`timed-out`, `unavailable`) counts as a `mutation` mismatch.
   - If `Foundry-Oracle: owner-sealed (<files>)` is present, verify every named file existed in `Foundry-Base` with an identical Git blob SHA in `<sha>` (`checked.oracle`); otherwise report it honestly under `claimed_only.oracle`.
   - Recompute `Foundry-Tree` (`<sha>^{tree}`) and `Foundry-Diff` (`computeTreeDiffDigest(base, tree)`).
   - If a matching local ledger entry exists, also check `Foundry-Proof`, `Foundry-Base`, and file-level `tree_digest`; otherwise report `proof` and `base` under `claimed_only`.
4. Return `ok: mismatches.length === 0`, `match: mismatches.length === 0`, `checked`, `claimed_only`, and `mismatches` (exit code `0` on match, `1` on mismatch or error).

### Branch range (`foundry verify --range <base..head>` or `<base...head>`)

1. Reject malformed or option-prefixed range specs (`USAGE_ERROR`). Resolve `rangeBase` (`<base>` for `..`, `git merge-base <base> <head>` for `...`) and `rangeHead`, verifying a common merge-base, ancestry, and successful `git rev-list --reverse <rangeBase>..<rangeHead>` (`INVALID_RANGE` on failure; `EMPTY_RANGE` if empty).
2. Inspect every commit in chronological order:
   - Plain commits and unverified checkpoints carrying only `Foundry-Task: <id> (unverified)` are recorded as `receipted: false`.
   - Any commit carrying partial or complete standard receipt trailers (other than `Foundry-Task` alone) or any `Foundry-Squash-*` trailer is recorded as `receipted: true` and verified with `verifyCommit` (so truncated or tampered receipts fail closed instead of appearing unreceipted); when valid, every commit in `<recBase>..<sha>` is marked covered.
3. Walk backwards from `rangeHead` through valid receipts (`cursor = rec.base`) until reaching `rangeBase` or an ancestor of `rangeBase`.
4. `chain_continuous` is `true` if and only if the backward chain reached `rangeBase`, `uncovered_commits` is empty, and `failed_receipts` is empty. Otherwise the command exits `1` with `NO_COMMANDS` (when every failed receipt lacked verification commands), `RECEIPT_MISMATCH`, or `INCOMPLETE_PROOF_CHAIN`.
5. When `--attest-squash` is set and `ok === true`, emit the `squash_trailers` array with deduplicated task IDs and normalized verification steps for the squash commit message.

## Machine-readable error codes

| Code | Trigger |
| --- | --- |
| `NO_RECEIPT` | Commit has no `Foundry-Base`/`Foundry-Verify`/`Foundry-Red`/`Foundry-Frozen`, incomplete `Foundry-Squash-*` trailers, or conflicting standard and squash trailers. |
| `BAD_BASE` | `Foundry-Base` or `Foundry-Squash-Base` is malformed, equals the commit itself, or is not an ancestor of the commit. |
| `NO_COMMANDS` | No `--verify` flag supplied and no matching local `ROADMAP.jsonl` entry exists. |
| `INVALID_RANGE` | Range refs cannot be resolved, share no merge-base, `<base>` is not an ancestor of `<head>`, or Git cannot enumerate the range. |
| `EMPTY_RANGE` | Range contains zero commits. |
| `RECEIPT_MISMATCH` | One or more receipted commits in `--range` failed verification. |
| `INCOMPLETE_PROOF_CHAIN` | Commits in `--range` are not continuously covered by valid receipts back to `<base>`. |

## CI integration

See [docs/ci/foundry-pr-check.yml](ci/foundry-pr-check.yml) for a ready-to-use GitHub Actions workflow that verifies pull request receipts in audit-summary mode by default and supports opt-in strict blocking (`strict: true`) plus squash-trailer generation (`attest_squash: true`). Both audit and strict modes fail closed on CLI invocation, empty/unparseable output, `INVALID_RANGE`, `USAGE_ERROR`, and `NO_COMMANDS` errors, while audit mode allows unreceipted commits and command-only (`verify-commands`) mismatches.
