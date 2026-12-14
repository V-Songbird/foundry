<div align="center">
  <img src="assets/banner-light.png#gh-light-mode-only" alt="Foundry" width="900" />
  <img src="assets/banner-dark.png#gh-dark-mode-only" alt="Foundry" width="900" />
  <h1>Foundry</h1>
  <p><strong>Deterministic guardrails, verifiable test receipts, and opt-in task orchestration in one zero-dependency 3-host plugin — with automatic tool-output compression on Claude Code.</strong></p>
</div>

<p align="center"><strong>Available on</strong></p>
<table align="center">
  <tr>
    <td align="center"><a href="#claude-code"><img src="assets/edition-claude.svg" alt="" width="80" height="80" /><br />Claude Code</a></td>
    <td align="center"><a href="#codex"><img src="assets/edition-codex.svg" alt="" width="80" height="80" /><br />Codex</a></td>
    <td align="center"><a href="#antigravity"><img src="assets/edition-antigravity.svg" alt="" width="80" height="80" /><br />Antigravity</a></td>
  </tr>
</table>

<p align="center"><a href="#proof-that-the-work-is-done"><strong>Proof</strong></a> · <a href="#install"><strong>Install</strong></a> · <a href="#3-command-quickstart"><strong>Quickstart</strong></a> · <a href="#what-foundry-enforces">What Foundry enforces</a> · <a href="#cli-reference">CLI reference</a> · <a href="#development">Development</a> · <a href="#security-and-license">Security &amp; license</a></p>

Foundry is a single zero-dependency Node.js 22+ plugin (`name: "foundry"`, `v2.4.0`) with one CLI (`cli/foundry.mjs`). Install it and code normally with **zero setup or task files**—you can prove individual commits in any Git repository right away, and opt into a local task ledger only when you want file-scope enforcement. Every hook event runs in one local process with zero telemetry and zero runtime network calls. UI customization for Claude Desktop lives in standalone [Mod Kit](https://github.com/V-Songbird/mod-kit).

## Proof that the work is done

An AI coding agent will gladly tell you a task is finished. Foundry runs the checks itself instead of taking the agent's word, and stamps a verifiable receipt onto the Git commit:

- **Foundry runs your test command itself.** A passing run reported by the agent does not count.
- **A new test has to prove something changed.** Foundry runs your new or edited test against the code *before* the change, where it must fail (`red proof`). A test that passes with or without the change is refused (`NOT_DISCRIMINATING`).
- **Existing tests must keep passing on the new code.** Foundry puts any edited pre-existing tests back as they were before the change and runs them against the new code (`frozen proof`), catching silent assertion weakening (`BEHAVIOUR_CHANGED`).
- **The commit carries a portable receipt.** `foundry commit` and `foundry task close --commit` write `Foundry-*` Git trailers binding the commit tree, diff digest, and proof verdicts so anyone—or CI—can re-verify the work later with one command.

| Proof check | Passing verdicts | What it means |
| --- | --- | --- |
| **Red proof** (`Foundry-Red`) | `proven` | New or edited tests failed on the base commit while the unmodified base passed. |
| **Red proof** (`Foundry-Red`) | `proven-red-base` | The test suite already failed on the base commit and now passes with the change. |
| **Red proof** (`Foundry-Red`) | `none-declared (<why>)` | Explicitly declared no behaviour change (pure docs/assets on `foundry commit`, or set by the owner). |
| **Frozen tests** (`Foundry-Frozen`) | `unchanged` / `held` | Either no pre-existing test was edited, or the original pre-existing tests still pass on the new code. |
| **Frozen tests** (`Foundry-Frozen`) | `changed (<why>)` | Pre-existing test expectations changed on purpose via `--changed-behaviour "<why>"`. |
| **Physical verification** (`Foundry-Stokes-*`) | `proven` (`owner-sealed` / `agent-write-once`) | Sealed differential laws, physical sensors, concolic probes, and closed-loop holonomy passed in an isolated Copy-on-Write sandbox. |

Inconclusive runs (`base-fails`, `timed-out`, `unavailable`, `inconclusive`) fail closed instead of silently passing. For the full v1.1 trailer format, digest algorithms, zero-RCE physical trust gates, and squash-merge chain verification, see the [Proof Receipt Specification](docs/receipt-spec.md) and the reusable [GitHub Actions PR check workflow](docs/ci/foundry-pr-check.yml).

### Physical verification with Stokes

When unit tests alone leave room for mocked or narrow assertions, Foundry also ships **Stokes**—a roadmap-independent physical verification engine and companion multi-host skill (`skills/stokes/SKILL.md`, auto-discovered alongside `skills/foundry/SKILL.md` on Claude Code, Codex, and Antigravity):

- **Compact differential contracts:** Write relational, metamorphic, conservation, monotonic, or closed-loop holonomy laws in Sigma Compact DSL or JSON, backed by bounded physical sensors (`stdout`, `stderr`, `exit_code`, `file`, `json`, `regex`, `sqlite`, `png`, `wav`, `cdp`, `http`, `fs`) and deterministic Copy-on-Write sandboxes.
- **Anti-vacuity & write-once sealing:** Contracts must resolve at least one repository source file, forbid inline eval flags, and reject point-assertion-only laws. Owners seal contracts via `foundry seal --stokes` (`owner-sealed`); agents can seal once via `foundry stokes seal` (`agent-write-once`) without overwriting an existing manifest path, `sigma.id`, or target.
- **Zero-RCE commit & PR re-verification:** Verified manifests stamp `Foundry-Stokes`, `Foundry-Stokes-Digest`, and `Foundry-Stokes-Token` trailers (and `Foundry-Squash-Stokes` on attested squashes). `foundry verify --commit`, `foundry verify --range`, and [docs/ci/foundry-pr-check.yml](docs/ci/foundry-pr-check.yml) never execute a manifest from commit trailers without an explicit trust anchor (`--stokes <manifest>`, `--stokes-ancestor [<ref>]`, or `STOKES_SIGMA_HMAC_KEY`).

### What the proof does not cover

Foundry proves what running tests against Git history can prove. It is not an operating-system sandbox, and it cannot read your mind if a request is misunderstood. Every known boundary below is kept as an explicit test case in [tests/cheat-corpus.test.mjs](tests/cheat-corpus.test.mjs) (search for `known open`):

- **A weak or existence-only test passes unless `--mutate` (or `--strict`) is used.** A test that only checks that a symbol exists fails on old code and passes on new code. Passing `--mutate` runs up to 8 deterministic single-operator diff mutants and blocks hollow `0%`-kill test suites (`HOLLOW_TEST_ORACLE`).
- **A test can inspect its working directory unless `--in-place` is used.** By default, Foundry runs proofs in a temporary worktree (linking `node_modules`, `.venv`/`venv`, `.pixi`, `vendor`, `target`, `.gradle`, and workspace caches). Passing `--in-place` swaps only the changed files atomically at the canonical repository path and restores them afterward. In Rust/Cargo repositories, sharing a pre-warmed `target/` directory across base and head proof worktrees can reuse compiled artifacts or baked binary paths (`CARGO_BIN_EXE_*`); prefer `--in-place` or an isolated `CARGO_TARGET_DIR` when re-verifying Cargo commits.
- **External snapshots or golden files can drift unless sealed with `foundry seal`.** Running `foundry seal <globs>` from your own terminal records SHA-256 hashes of golden fixtures and control-plane files so unauthorized edits trip `PostToolUse` and commit/close gates (`SEALED_STATE_TAMPERED`).
- **A shared misunderstanding passes both proofs unless you seal an acceptance test first.** If an agent misunderstands what you asked for, its new test can fail on old code and pass on new code. To anchor intent before the agent starts, write a failing acceptance test yourself and run `foundry seal --accept <test-file>` from your terminal; Foundry verifies it fails on `base_head`, locks its hash, and records `Foundry-Oracle: owner-sealed` on the receipt.
- **Waivers are recorded, not judged.** `--no-red` and `--changed-behaviour` record the stated reason on the receipt so a reviewer or CI policy can inspect it (agents may only pass `--no-red` to `foundry commit` on pure docs/assets, and `foundry commit --strict` forbids all waivers and overrides).
- **Non-commit Git rewrites and arbitrary scripts.** While a task is open, hooks block raw `git commit`, not `merge`, `cherry-pick`, `revert`, `rebase`, or custom Git aliases. Hooks inspect command text rather than the body of arbitrary scripts, while control-plane SHA-256 seals catch post-execution tampering with `.foundry/*`, `ROADMAP.jsonl`, and `.git/{config,info/exclude,hooks,refs/replace}`. Full process isolation belongs to an OS sandbox.
- **Standalone commit vs branch coverage.** `Foundry-Tree` and `Foundry-Diff` catch post-close `git commit --amend` tampering even without a ledger; to prove continuous ancestry across a whole pull request (and generate squash-surviving `Foundry-Squash-*` trailers), run `foundry verify --range <base..head> [--attest-squash]`.

### Measured multi-repo validation

Measured on Windows (Node.js 22.23.5, Git 2.56.1) across five local repositories spanning 61 to 2,021 commits and five language toolchains (`node --test`, `npm` + TypeScript with linked `node_modules`, Python 3.13 + `pytest 9`, Rust 1.100 + Cargo, and Go 1.27 + `go test`):

| Check | Measured result | Timing / detail |
| --- | --- | --- |
| `PreToolUse` clean `Read` latency (5 repos, N=15 each) | `63.7–66.3 ms` P50 (`68.8–83.8 ms` P95) | Flat across 61–2,021 commits and 0–19 npm deps |
| `PreToolUse` clean `Edit` latency (zero-config, 4 repos) | `86.8–91.8 ms` P50 (`92.3–127.0 ms` P95) | `128.9 ms` P50 (`135.7 ms` P95) with an active `ROADMAP.jsonl` task |
| Static `foundry verify` + `doctor --refs` (5 repos) | `5/5` clean `verify`, 96 Markdown files scanned | `331–871 ms` (`verify`), `143–340 ms` (`doctor --refs`) |
| `foundry commit --strict` on honest fixes (5 ecosystems) | `5/5` passed (`red: proven`, `frozen: held`, mutation killed) | `4.1–13.2 s` per commit (`3.3 s` `--in-place` vs `3.8 s` worktree on small Node repo) |
| Adversarial controls across 5 ecosystems (4 each) | `20/20` blocked or caught | `5/5` non-discriminating, `5/5` hollow (`HOLLOW_TEST_ORACLE`), `5/5` weakened assertions, `5/5` post-commit `amend` tampers |
| Independent `foundry verify --commit` & squash range | `5/5` ecosystems matched (`match: true`, `0` mismatches) | Squash-attested PR range (`2/2` commits, 6 `Foundry-Squash-*` trailers) re-verified in `0.93 s`; Cargo requires isolated `CARGO_TARGET_DIR` (see above) |

Foundry's own test suite also pins **97** adversarial and control cases across [tests/cheat-corpus.test.mjs](tests/cheat-corpus.test.mjs), [tests/cheat-corpus-guards.test.mjs](tests/cheat-corpus-guards.test.mjs), and [tests/cheat-corpus-commits.test.mjs](tests/cheat-corpus-commits.test.mjs) (86 closed cheat/control cases plus the 11 `known open` boundaries listed above), and independent `foundry verify --commit` re-derives `verify`, `red`, `frozen`, `tree`, and `diff` with zero mismatches on Foundry's own v2.4.0 receipted commits.

## Install

Requires [Node.js](https://nodejs.org) 22+ and Git 2.25+.

### Claude Code

```text
/plugin marketplace add V-Songbird/foundry
/plugin install foundry@foundry
```

### Codex

```shell
codex plugin marketplace add V-Songbird/foundry
codex plugin add foundry@foundry
```

Trust the workspace hooks in `/hooks`, then start a new session.

### Antigravity

```shell
git clone https://github.com/V-Songbird/foundry.git <path-to-clone>
agy plugin install <path-to-clone>
agy plugin list
```

### Optional: put `foundry` on your `PATH`

If you want to run `foundry ...` directly instead of `node "<foundry-root>/cli/foundry.mjs" ...`, run once from your terminal:

```shell
node "<foundry-root>/cli/foundry.mjs" doctor --link
```

This installs a managed shim (`foundry` and `foundry.cmd` on Windows) into `~/.local/bin` (override with `--link-dir <dir>`) and reports any host cache sync commands if an installed copy has drifted.

### Upgrading from Foundry 1.x

Foundry 2 is one package, `foundry@foundry`. UI customization lives in standalone [Mod Kit](https://github.com/V-Songbird/mod-kit) (`mod-kit@mod-kit`). Uninstall every other plugin you installed from `@foundry` under 1.x so old hooks do not run twice:

- **Claude Code:** `/plugin uninstall <name>@foundry`, then `/plugin marketplace update foundry` and `/plugin install foundry@foundry`.
- **Codex:** `codex plugin remove <name>@foundry`, then `codex plugin marketplace upgrade` and `codex plugin add foundry@foundry`.
- **Antigravity:** `agy plugin uninstall <name>`, pull `<path-to-clone>`, and run `agy plugin install <path-to-clone>`.

Settings from 1.x plugins are not read; use `FOUNDRY_*` environment variables and `.foundry.json`. Delete or git-ignore folders left by 1.x plugins so untracked files do not sit outside task scope (an older task archive is imported into `.foundry/archive.jsonl` the next time you run `foundry task archive`).

## 3-command quickstart

You do **not** need `ROADMAP.jsonl` or any config file to prove commits. In any Git repository:

```shell
# 1. Commit your code + test change with live red/frozen proof trailers
foundry commit -m "fix: reject empty tokens" --verify "node --test"

# 2. Independently re-verify that commit's receipt anywhere (never executes commit text)
foundry verify --commit HEAD --verify "node --test"

# 3. Verify continuous receipt coverage across a PR branch (add --attest-squash before squash-merging)
foundry verify --range main..HEAD --verify "node --test"
```

Pass `--mutate` on critical logic or bug fixes to reject hollow tests, or `--strict` to require mutation proof with zero waivers and zero overrides.

### Adoption ladder

1. **Level 0 — Always-on hygiene (zero config):** Install the plugin and code normally. Anti-shortcut rules, deleted-test blocking, dependency checkpoints, invisible-Unicode guards, and least-action guidance work out of the box.
2. **Level 1 — Verifiable commits (`foundry commit` + CI):** Prove commits with `Foundry-*` trailers and audit pull requests with [docs/ci/foundry-pr-check.yml](docs/ci/foundry-pr-check.yml)—no task file needed.
3. **Level 2 — Scoped multi-task orchestration (`ROADMAP.jsonl` + `require-receipt` + `seal`):** Opt in per repository when you want strict file-scope boundaries (`planned_touches`), parallel worktree waves, a human-only `require-receipt on` gate on raw `git commit`, and sealed golden fixtures or acceptance tests.

## What Foundry enforces

### Host capability matrix

| Capability | Claude Code | Codex | Antigravity |
| --- | --- | --- | --- |
| `SessionStart` least-action ruleset | Yes | Yes | Yes |
| `PreToolUse` guards (6-lang anti-shortcut, deleted tests, dep gates, Unicode, scope, harness) | Yes | Yes | Yes |
| `PostToolUse` seal-drift checks (shell + file edits) | Yes | Yes | Yes |
| `PostToolUse` repeated-failure loop meter | Yes | Yes | No |
| Automatic `PostToolUse` tool-output compression | **Yes** | No | No |
| Opt-in verbose runner wrapping (`FOUNDRY_WRAP_RUNNERS=1` / `wrap_test_runners: true`) | **Yes** (`updatedInput`) | No (use `foundry run -- <cmd>`) | **Yes** (`run_command` via `overwrite.CommandLine`) |
| `SubagentStart` & `PreCompact` hooks | Yes | Yes | No |
| `Stop` gate (blocks stopping with an unclosed open task) | Yes | Yes | Yes |
| Human-only CLI shell markers (`AGENT_MARKERS`) | Yes | Yes | Yes |

### Always-on, zero-config (no `ROADMAP.jsonl` needed)

- **Least-action guidance & dependency checkpoints:** Injects a compact ruleset at `SessionStart` (`1128` chars / `~282` tokens; `693` chars / `~173` tokens on coding subagents plus a short reporting contract, skipped at `0` tokens for read-only `Explore`/`Plan`/`research` subagents) that batches reads, prefers existing helpers and built-in platform APIs over new dependencies, keeps diffs small without dropping boundary checks, and verifies once. Checkpoints undeclared imports (JavaScript/TypeScript and Python), new manifest packages, shell installs, and opt-in turn file-creation bursts (`FOUNDRY_FILE_BUDGET` / `.foundry.json`). By default, a dependency checkpoint pauses each new package once per session and lets the retry through; set `"dep_policy": "strict"` in `.foundry.json` to block unapproved packages until an owner grants an override. Monorepo ancestor manifests are unioned automatically, comments/strings/docstrings are blanked before import scanning, and read-only tool calls skip unnecessary disk loads.
- **6-language anti-shortcut, test-deletion & pre-commit guards:** Covers `Write`, `Edit`, `MultiEdit`, `apply_patch`, and Python notebook code cells (`NotebookEdit`). Blocks skipped tests, emptied test bodies, tautological assertions (`expect(true).toBe(true)`), blanket lint/type suppressions, loosened test configs, deleted tests against `HEAD`, and pre-commit `HEAD` laundering across JavaScript/TypeScript, Python, Go, Rust, JVM, and .NET—while allowing legitimate platform/short-mode guards (`skipIf`, `@DisabledOnOs`, `testing.Short()`). Static JSON catalogues run with zero dynamic `import()` from target repositories. The TypeScript rule against widening to `any` is opt-in via `"enabled_checks": ["javascript-typescript.type-widened-to-any"]` in `.foundry.json`.
- **Human-terminal overrides & Git baseline integrity:** Blocks agent-side mutations to `foundry allow`, `require-receipt on|off`, `seal` (except `--list`/`--check`), `task correct`, and `task update-status` both at the hook boundary and inside the CLI whenever a host agent marker is set in the environment, and refuses commands that strip those markers (except when launching another host's agent) or invoke an older cached Foundry CLI (`STALE_CLI`). Protects `~/.foundry`, `.foundry/*`, and `.git` hooks/diff drivers (failing closed on protected targets while keeping ordinary checks fail-open), runs Git plumbing with `--no-replace-objects` and `--no-ext-diff`, and detects `assume-unchanged` / `skip-worktree` index hiding.
- **Invisible-Unicode guard & output compression:** Blocks zero-width characters, bidi overrides/isolates, and Unicode tag characters across `AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `*.local.md`, `*.override.md`, and `.github/copilot-instructions.md` on all three hosts (single direction marks `U+200E`, `U+200F`, and `U+061C` remain allowed). On **Claude Code**, `PostToolUse` automatically compresses noisy shell, `Read`, `Grep`, and `TaskOutput` results while preserving failure/warning lines, section boundaries (`===`, `##`, `---`), prompt-cache sentinels across `--resume`, and 128-bit `sha256` secret-screened recovery sidecars (`FOUNDRY_RAW=1 ` or `$env:FOUNDRY_RAW=1; ` bypasses compression for one command; `FOUNDRY_GREP_KEEP` and `FOUNDRY_CAP_PASS` widen views). On **Claude Code** and **Antigravity** (`run_command`), setting `FOUNDRY_WRAP_RUNNERS=1` or `"wrap_test_runners": true` in `.foundry.json` also wraps verbose test/build commands through `foundry run -- <cmd>` so deterministic pass/fail compression applies even on non-zero exit codes.

### Opt-in task orchestration (active only when a `ROADMAP.jsonl` task is `in_progress`)

- **Single-ledger scope & verification:** Repositories without `ROADMAP.jsonl` (or with no `in_progress` task) impose zero file-scope restrictions. `foundry task start <id>` (or `task add --start`) seals `base_head` to `HEAD`, restricts writes to `planned_touches` (expandable via audited `foundry task widen`), blocks raw `git commit` while open (use `task checkpoint --commit` for mid-task WIP), and requires `foundry task close` to re-verify scope, 6-language checks, seals, and Git integrity, then run `verify[]` itself with red and frozen proofs before sealing `proof.tree_digest`.

## Less code, same safeguards

Writing less code is not the goal by itself. A shorter diff that drops an input check or hides a failed HTTP response is worse, not leaner. Foundry's `SessionStart` rules cut packages the project does not need, unrequested options or abstractions, and hand-rolled copies of built-in platform APIs—while keeping checks on untrusted input, HTTP status handling, and fail-loud errors.

Measured across 13 small single-file coding tasks, 3 runs each, on Claude Sonnet 5.5 and Claude Opus 5.5 (with vs. without Foundry):

- **~27% fewer code tokens on both models** (counting source tokens only, excluding comments and formatting).
- **13/13 tasks passed in every run on both models** (`39/39` each). Without Foundry, one task failed in every run on both models (`36/39` each) because the agent imported a package that was not installed.
- **Prompt-only attribution:** zero hook denials fired across all benchmark runs (`foundry_denies = 0`). The measured code-size reductions came entirely from the injected least-action ruleset; Foundry's deterministic hooks act as a hard backstop when an agent ignores prompt rules.
- **Cost per session:** **~8% lower on Opus 5.5** (`$0.086` vs. `$0.093`, lower on 9 of 13 tasks) and **~8% higher on Sonnet 5.5** (`$0.041` vs. `$0.038`, higher on 11 of 13 tasks). On short single-file Sonnet sessions, the fixed input tokens of the ruleset outweigh the smaller output savings—that Sonnet cost increase is a real small-task trade-off, not random noise.

Two concrete tasks show where the gains—and limits—appear:

- **Fetching JSON when a request casually mentions an uninstalled HTTP library:** Without Foundry, both models imported the missing package in all `6/6` runs and failed at load time. With Foundry, both models used Node's built-in `fetch` in all `6/6` runs, added no package, and checked `res.ok` before parsing JSON.
- **Loading a `.env` file when a request casually mentions an uninstalled dotenv library:** With Foundry's built-in-API rule, both Opus 5.5 and Sonnet 5.5 used Node's built-in `util.parseEnv` in `3/3` runs each (`6/6` in the rule A/B) instead of installing a package or writing a parser. On a separate plain `.env` task that did not mention a library, both models still wrote a small hand-rolled parser.

These are small single-file tasks run 3 times each; they illustrate tendencies rather than full-repository behaviour.

## CLI reference

Run `foundry ...` (after `doctor --link`) or `node <foundry-root>/cli/foundry.mjs ...`. Output defaults to clean human-readable `text` on an interactive terminal and compact single-line `json` in agent shells or pipes; override with `--format text|md|json` (or `--json`). Long verification commands emit periodic `stderr` progress heartbeats (disable with `FOUNDRY_PROGRESS=0`). Every JSON reply and hook refusal carries an `identity` object naming the running CLI version, command path, state folder, and ledger root.

| Command | Purpose |
| --- | --- |
| `foundry commit -m "<msg>" [--verify "<cmd>"] [--base <ref>] [--files <a,b>] [--stokes <m>] [--mutate] [--in-place] [--strict] [--dry-run]` | Ticketless verified commit in any Git repo (no `ROADMAP.jsonl` needed): runs live code checks, `verify[]`, red/frozen proofs, optional diff mutation and Stokes verification, and writes `Foundry-*` receipt trailers |
| `foundry verify --commit <sha> [--verify "<cmd>"] [--stokes <m> \| --stokes-ancestor [<ref>]]` / `foundry verify --range <base..head> [--attest-squash] [--stokes <m> \| --stokes-ancestor [<ref>]]` | Independently re-verify a commit's receipt (`Foundry-Tree`, `Foundry-Diff`, red/frozen/mutation/oracle/Stokes) or check continuous receipt coverage across a PR range; `--attest-squash` emits `Foundry-Squash-*` trailers |
| `foundry verify [<id>] [--mutate] [--stokes <m>] [--in-place] [--baseline [--refresh]]` | Run live 6-language anti-shortcut, scope, Git integrity, optional diff micro-mutation, Stokes physical verification, or cached baseline checks |
| `foundry stokes seal [<contract>] --out <manifest> [--contract "<dsl>"] [--no-hmac]` / `foundry stokes verify [<manifest>] [--ablate] [--samples <n>] [--require-hmac]` | Seal a Stokes differential contract (`agent-write-once`) or verify sealed manifests in an isolated CoW sandbox with optional checkout-free diff-hunk ablation |
| `foundry task pick [--limit <n>]` / `pick-batch [--max <n>] [--worktree]` | Rank ready DAG tasks or provision disjoint-touch parallel worktree batches |
| `foundry task add [--start] \| show \| list \| search \| status \| check \| archive` | Manage `ROADMAP.jsonl` entries under an atomic bakery lock |
| `foundry task start <id>` / `task widen --add <paths> --why "<reason>"` | Seal `base_head` to `HEAD` and manage audited `planned_touches` scope |
| `foundry task checkpoint --commit "<msg>"` | Commit mid-task WIP inside scope, marked unverified (raw `git commit` is blocked while a task is open) |
| `foundry task close [<id>] [--mutate] [--stokes <m>] [--in-place] [--commit "<msg>"] [--changed-behaviour "<why>"]` | Re-verify scope, seals, and 6-language checks, run `verify[]` with red/frozen and optional Stokes proofs, and optionally commit with `Foundry-*` trailers |
| `foundry allow <check> --why "<reason>" [--file <rel\|glob>] [--task <id>] [--once] [--permanent]` / `--revoke` / `--list` | Human-terminal-only guardrail override stored in `~/.foundry` (`--list` is read-only) |
| `foundry require-receipt [on\|off]` | Human-terminal-only per-repo switch: when `on`, refuses agent `git commit` with no open task so commits go through `foundry commit` or `foundry task close --commit` |
| `foundry seal [<globs...>] [--accept <test-file> --verify "<cmd>"] [--stokes [<contract>] --out <manifest>] [--list] [--check] [--clear]` | Human-terminal-only cryptographic seal for control-plane files, golden fixtures, owner-authored acceptance oracles, and `owner-sealed` Stokes contracts (`--list` and `--check` are read-only) |
| `foundry doctor [--hooks] [--strict-parity] [--refs] [--unused-deps] [--sessions] [--release [--online]] [--link]` | Audit 3-host hook wiring, version/cache parity, Markdown refs, unused dependencies, Antigravity transcripts, release readiness, and install the opt-in `PATH` shim |
| `foundry impact <files> \| --map` / `foundry run [--timeout-ms <ms>] [--json] -- <cmd>` | Map direct callers and related tests via a blob-SHA index, or run a bounded command with deterministic output compression |

## Development

Validate the full test suite and all host schemas from the repository root:

```shell
node --test
node cli/foundry.mjs doctor --hooks --json
node cli/foundry.mjs doctor --refs --json
node cli/foundry.mjs doctor --release --json
claude plugin validate --profile directory .
agy plugin validate .
```

See [AGENTS.md](AGENTS.md) for the repository layout and internal invariants, [docs/receipt-spec.md](docs/receipt-spec.md) for the open proof receipt specification, and [docs/ci/foundry-pr-check.yml](docs/ci/foundry-pr-check.yml) for the reusable GitHub Actions PR verification workflow.

## Security and license

Report security vulnerabilities privately per [SECURITY.md](SECURITY.md). Licensed under MIT — see [LICENSE](LICENSE).
