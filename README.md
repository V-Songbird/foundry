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

<p align="center"><a href="#start-in-60-seconds"><strong>Start in 60s</strong></a> · <a href="#adoption-ladder"><strong>Adoption ladder</strong></a> · <a href="#how-foundry-proves-work"><strong>Proof</strong></a> · <a href="#what-foundry-enforces">Guards</a> · <a href="#evidence-from-real-repos">Evidence</a> · <a href="#cli-reference">CLI</a> · <a href="#development">Development</a> · <a href="#security-and-license">Security &amp; license</a></p>

An AI coding agent will gladly report that your tests pass. Foundry runs the checks itself, proves new tests actually fail before your change and old tests still hold afterward, and stamps a portable `Foundry-*` receipt onto the Git commit. It runs as a single zero-dependency Node.js 22+ plugin (`v2.4.0`, `cli/foundry.mjs`) across Claude Code, Codex, and Antigravity with one local process per hook event, zero telemetry, and zero setup files required. UI customization for Claude Desktop lives in standalone [Mod Kit](https://github.com/V-Songbird/mod-kit).

## Start in 60 seconds

Requires [Node.js](https://nodejs.org) 22+ and Git 2.25+.

### 1. Install on your host

#### Claude Code

```text
/plugin marketplace add V-Songbird/foundry
/plugin install foundry@foundry
```

#### Codex

```shell
codex plugin marketplace add V-Songbird/foundry
codex plugin add foundry@foundry
```

Ensure your repository has `trust_level = "trusted"` in your Codex project configuration (or trust hooks in `/hooks`), then start a new session.

#### Antigravity

```shell
git clone https://github.com/V-Songbird/foundry.git <path-to-clone>
agy plugin install <path-to-clone>
agy plugin list
```

### 2. Optional: put `foundry` on `PATH` and check hooks

```shell
node "<foundry-root>/cli/foundry.mjs" doctor --link
node "<foundry-root>/cli/foundry.mjs" doctor --hooks
```

`doctor --link` writes a managed shim into `~/.local/bin` (override with `--link-dir <dir>`) so you can run `foundry ...` directly instead of calling `cli/foundry.mjs` by path. `doctor --hooks` checks 3-host cache sync, Codex trust settings, and stale or prunable `foundry-*` temp worktrees.

### 3. Prove a commit in 3 commands (no `ROADMAP.jsonl` needed)

```shell
# Commit code + tests with live red/frozen proof trailers
foundry commit -m "fix: reject empty tokens" --verify "node --test"

# Re-verify that commit's receipt anywhere (never executes commit text)
foundry verify --commit HEAD --verify "node --test"

# Audit continuous receipt coverage across a PR branch (add --attest-squash before squash-merging)
foundry verify --range main..HEAD --verify "node --test"
```

Add `--mutate` on critical fixes to catch hollow tests, or `--strict` to require mutation proof with zero waivers or overrides. In GitHub Actions, [docs/ci/foundry-pr-check.yml](docs/ci/foundry-pr-check.yml) verifies PR ranges fail-closed across Node.js, Python, Go, Rust (isolated `CARGO_TARGET_DIR`), Java, and .NET using an explicit trusted `verify_command` (or `vars.FOUNDRY_VERIFY_COMMAND`).

### Adoption ladder

| Stage | Setup needed | What you gain |
| --- | --- | --- |
| **Level 0 — Always-on hygiene** | Install plugin only | Anti-shortcut guards in 6 languages, deleted-test blocking, dependency checkpoints, Unicode protection, least-action rules, `doctor`/`impact`/`run` |
| **Level 1 — Verifiable commits** | None (any Git repo) | `foundry commit`, `foundry verify --commit`/`--range`, reusable [PR CI workflow](docs/ci/foundry-pr-check.yml), and optional [Stokes](#physical-verification-with-stokes) differential contracts |
| **Level 2 — Scoped tasks & locks** | Opt-in `ROADMAP.jsonl` / `seal` | File-scope boundaries (`planned_touches`), parallel worktree batches, human-only `require-receipt on`, and sealed golden fixtures or acceptance tests |

<details>
<summary>Upgrading from Foundry 1.x</summary>

Foundry 2 is one package, `foundry@foundry` (Claude Desktop UI customization moved to [Mod Kit](https://github.com/V-Songbird/mod-kit)). Uninstall earlier `@foundry` plugins so old hooks do not run twice:

- **Claude Code:** `/plugin uninstall <name>@foundry`, then `/plugin marketplace update foundry` and `/plugin install foundry@foundry`.
- **Codex:** `codex plugin remove <name>@foundry`, then `codex plugin marketplace upgrade` and `codex plugin add foundry@foundry`.
- **Antigravity:** `agy plugin uninstall <name>`, pull `<path-to-clone>`, and run `agy plugin install <path-to-clone>`.

1.x settings are ignored; use `FOUNDRY_*` environment variables and `.foundry.json`. Delete or git-ignore leftover 1.x folders so untracked files stay outside task scope (older task archives import into `.foundry/archive.jsonl` on `foundry task archive`).

</details>

## How Foundry proves work

- **Foundry executes your verify command itself.** Agent-reported passes are ignored.
- **Red proof catches non-discriminating tests.** Foundry overlays new or edited tests onto the base commit; if they still pass there, the commit is refused (`NOT_DISCRIMINATING`).
- **Frozen proof catches weakened assertions.** Pre-existing tests are restored onto the new code and re-run so silent test edits fail closed (`BEHAVIOUR_CHANGED`).
- **Receipts travel inside Git history.** `Foundry-*` trailers bind tree hash, normalized diff digest, and verdicts for offline or CI re-verification.

| Proof check | Passing verdicts | Meaning |
| --- | --- | --- |
| **Red proof** (`Foundry-Red`) | `proven` | New or edited tests fail on base while unmodified base passes. |
| **Red proof** (`Foundry-Red`) | `proven-red-base` | Suite already failed on base and now passes with the change. |
| **Red proof** (`Foundry-Red`) | `none-declared (<why>)` | Explicitly declared no behaviour change (docs/assets only for agents, or set by owner). |
| **Frozen tests** (`Foundry-Frozen`) | `unchanged` / `held` | No pre-existing test changed, or original tests still pass on the new code. |
| **Frozen tests** (`Foundry-Frozen`) | `changed (<why>)` | Pre-existing test expectations updated intentionally via `--changed-behaviour "<why>"`. |
| **Physical verification** (`Foundry-Stokes-*`) | `proven` (`owner-sealed` / `agent-write-once`) | Differential laws, sensors, concolic probes, and closed-loop holonomy passed inside an isolated Copy-on-Write sandbox. |

Inconclusive runs (`base-fails`, `timed-out`, `unavailable`, `inconclusive`) fail closed. See [docs/receipt-spec.md](docs/receipt-spec.md) for the full v1.1 specification.

### Physical verification with Stokes

When unit tests alone leave room for narrow mocks, Foundry ships **Stokes** alongside the companion multi-host skill `skills/stokes/SKILL.md` (full contract: [docs/stokes-spec.md](docs/stokes-spec.md)):

- **Sigma Compact DSL & physical sensors:** Write relational, metamorphic, conservation, monotonic, or holonomy laws over 12 bounded sensors (`stdout`, `stderr`, `exit_code`, `file`, `json`, `regex`, `sqlite`, `png`, `wav`, `cdp`, `http`, `fs`) executed in deterministic Copy-on-Write sandboxes.
- **Anti-vacuity & write-once custody:** Contracts require at least one resolved repo source file, forbid inline eval flags, and reject point-only laws. Owners seal via `foundry seal --stokes` (`owner-sealed`); agents seal once via `foundry stokes seal` (`agent-write-once`) without overwriting an existing manifest path, `sigma.id`, or target.
- **Zero-RCE verification:** `foundry verify --commit`, `foundry verify --range`, and [docs/ci/foundry-pr-check.yml](docs/ci/foundry-pr-check.yml) never run `Foundry-Stokes` trailers without a caller trust anchor (`--stokes <manifest>`, `--stokes-ancestor [<ref>]`, or `STOKES_SIGMA_HMAC_KEY`).

### What the proof does not cover

Foundry proves what Git-history test runs can establish—not OS-level process isolation. Every boundary below is pinned in [tests/cheat-corpus.test.mjs](tests/cheat-corpus.test.mjs) (`known open`):

- **Hollow existence tests** pass unless `--mutate` or `--strict` runs diff-scoped micro-mutants (`HOLLOW_TEST_ORACLE`).
- **A test can inspect its working directory unless `--in-place` is used.** By default, Foundry runs proofs in a temporary worktree (linking `node_modules`, `.venv`/`venv`, `.pixi`, `vendor`, `target`, `.gradle`, and workspace caches); pass `--in-place` to swap changed files atomically at the canonical directory (for Rust/Cargo repos whose `target/` cache embeds binary paths like `CARGO_BIN_EXE_*`, prefer `--in-place` or an isolated `CARGO_TARGET_DIR`).
- **Golden snapshots & misunderstood intent** require owner sealing first: `foundry seal <globs>` locks fixtures and `foundry seal --accept <test-file>` verifies and locks a failing acceptance test on `base_head` (`Foundry-Oracle: owner-sealed`).
- **Waivers (`--no-red`, `--changed-behaviour`)** record reasons for review rather than judging them (`--strict` bans all waivers and overrides).
- **Non-commit Git rewrites & script bodies:** Open tasks block raw `git commit`, not `merge`, `rebase`, `revert`, `cherry-pick`, or arbitrary script internals; control-plane SHA-256 seals catch post-exec tampering on `.foundry/*`, `ROADMAP.jsonl`, and `.git/{config,info/exclude,hooks,refs/replace}`.
- **Branch-wide continuity:** `Foundry-Tree` and `Foundry-Diff` catch post-close `--amend`; run `foundry verify --range <base..head> [--attest-squash]` to verify whole PR branches.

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

### Always-on guards & ergonomics

- **Least-action ruleset:** Injects a compact ruleset at `SessionStart` (`1128` chars / `~282` tokens; `693` chars / `~173` tokens on coding subagents plus a short reporting contract, skipped at `0` tokens for read-only `Explore`/`Plan`/`research` subagents) that batches reads, prefers existing helpers and built-in platform APIs over new packages, and preserves input, HTTP status, and error checks.
- **Dependency & import checkpoints:** Intercepts undeclared JS/TS/Python imports, new manifest packages, shell installs, and opt-in file-creation bursts (`FOUNDRY_FILE_BUDGET` / `.foundry.json`). Pauses each new package once per session by default, or blocks when `"dep_policy": "strict"` is set. Monorepo ancestor manifests union automatically, and comments, strings, and docstrings are blanked before scanning imports.
- **6-language anti-shortcut & test-deletion guards:** Covers JS/TS, Python, Go, Rust, JVM, and .NET across `Write`, `Edit`, `MultiEdit`, `apply_patch`, and `NotebookEdit`. Blocks skipped/emptied tests, tautologies, blanket suppressions, loosened configs, deleted tests against `HEAD`, and pre-commit `HEAD` laundering while allowing real platform/short guards (`skipIf`, `@DisabledOnOs`, `testing.Short()`). TypeScript `any`-widening is opt-in via `"enabled_checks": ["javascript-typescript.type-widened-to-any"]`.
- **Human-terminal authority & Git baseline:** Refuses agent-shell writes to `allow`, `require-receipt on|off`, `seal` (except `--list`/`--check`), `task correct`, and `task update-status`, blocks marker stripping and stale cached CLIs (`STALE_CLI`), runs Git plumbing with `--no-replace-objects` / `--no-ext-diff`, and detects `assume-unchanged` / `skip-worktree` hiding.
- **Unicode protection & output compression:** Blocks zero-width, bidi override, and tag characters across instruction files (`AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `*.local.md`, `*.override.md`, `.github/copilot-instructions.md`; keeps single marks `U+200E`, `U+200F`, `U+061C`). On Claude Code, `PostToolUse` compresses noisy shell, `Read`, `Grep`, and `TaskOutput` results while keeping errors, headings, `--resume` sentinels, and 128-bit `sha256` secret-screened sidecars (`FOUNDRY_RAW=1 ` or `$env:FOUNDRY_RAW=1; ` bypasses); `FOUNDRY_WRAP_RUNNERS=1` or `"wrap_test_runners": true` wraps verbose runners through `foundry run -- <cmd>` on Claude Code and Antigravity.

### Opt-in task orchestration (`ROADMAP.jsonl`)

Without `ROADMAP.jsonl` (or an `in_progress` task), Foundry imposes zero file-scope restrictions. When a task is started (`foundry task start <id>`), `base_head` is sealed to `HEAD`, edits outside `planned_touches` require `foundry task widen`, raw `git commit` is blocked in favor of `task checkpoint --commit`, and `foundry task close` runs `verify[]` with red/frozen proofs before sealing `proof.tree_digest`.

## Evidence from real repos

### Multi-repo receipts & hook latency

Measured on Windows (Node.js 22.23.5, Git 2.56.1) across five local repositories spanning 61 to 2,021 commits and five toolchains (`node --test`, `npm` + TypeScript, Python 3.13 + `pytest 9`, Rust 1.100 + Cargo, Go 1.27 + `go test`):

| Check | Measured result | Timing / detail |
| --- | --- | --- |
| `PreToolUse` clean `Read` latency (5 repos, N=15 each) | `63.7–66.3 ms` P50 (`68.8–83.8 ms` P95) | Flat across 61–2,021 commits and 0–19 npm deps |
| `PreToolUse` clean `Edit` latency (zero-config, 4 repos) | `86.8–91.8 ms` P50 (`92.3–127.0 ms` P95) | `128.9 ms` P50 (`135.7 ms` P95) with active `ROADMAP.jsonl` task |
| Static `foundry verify` + `doctor --refs` (5 repos) | `5/5` clean `verify`, 96 Markdown files scanned | `331–871 ms` (`verify`), `143–340 ms` (`doctor --refs`) |
| `foundry commit --strict` on honest fixes | `5/5` ecosystems passed (`red: proven`, `frozen: held`, mutation killed) | `4.1–13.2 s` per commit (`3.3 s` `--in-place` vs `3.8 s` worktree on small Node repo) |
| Adversarial controls (4 per ecosystem) | `20/20` blocked or caught | `5/5` non-discriminating, `5/5` hollow (`HOLLOW_TEST_ORACLE`), `5/5` weakened assertions, `5/5` post-commit `amend` |
| Independent `foundry verify --commit` & squash range | `5/5` ecosystems matched (`match: true`, `0` mismatches) | Squash PR range (`2/2` commits, 6 `Foundry-Squash-*` trailers) in `0.93 s`; Cargo needs isolated `CARGO_TARGET_DIR` |

Foundry's suite also pins **97** adversarial and control cases across [tests/cheat-corpus.test.mjs](tests/cheat-corpus.test.mjs), [tests/cheat-corpus-guards.test.mjs](tests/cheat-corpus-guards.test.mjs), and [tests/cheat-corpus-commits.test.mjs](tests/cheat-corpus-commits.test.mjs) (86 closed + 11 `known open`), and `foundry verify --commit` re-derives `verify`, `red`, `frozen`, `tree`, and `diff` with zero mismatches on Foundry's v2.4.0 commits.

### Code size & API hygiene (13-task A/B)

Measured across 13 small single-file coding tasks (3 runs each) on Claude Sonnet 5.5 and Claude Opus 5.5, with vs. without Foundry:

- **~27% fewer code tokens on both models** (source tokens only, excluding comments/formatting).
- **13/13 tasks passed in every run (`39/39` each).** Without Foundry, one task failed in `6/6` runs (`36/39` each) because both models imported an uninstalled HTTP package instead of Node's built-in `fetch`; with Foundry, both used `fetch` and checked `res.ok`.
- **Prompt-only attribution:** `foundry_denies = 0` across every benchmark run; gains came from the injected ruleset while hooks served as the deterministic backstop.
- **Session cost trade-off:** **~8% lower on Opus 5.5** (`$0.086` vs. `$0.093`, lower on 9/13 tasks) and **~8% higher on Sonnet 5.5** (`$0.041` vs. `$0.038`, higher on 11/13 tasks) due to fixed ruleset input tokens on short single-file runs.
- **Built-in `.env` parsing:** When prompts named an uninstalled dotenv library, both models used `util.parseEnv` in `6/6` runs; on plain `.env` prompts naming no library, both still wrote a small hand-rolled parser.

These are small single-file tasks run 3 times each; they illustrate tendencies rather than full-repository behaviour.

## CLI reference

Run `foundry ...` (after `doctor --link`) or `node "<foundry-root>/cli/foundry.mjs" ...`, ordered by adoption stage (`foundry --help`). Output defaults to `text` on interactive TTYs and single-line `json` in agent shells or pipes (`--format text|md|json` or `--json`). Long verifications emit `stderr` progress heartbeats (`FOUNDRY_PROGRESS=0` disables), and every JSON reply carries an `identity` object.

| Command | Purpose |
| --- | --- |
| `foundry commit -m "<msg>" [--verify "<cmd>"] [--base <ref>] [--files <a,b>] [--stokes <m>] [--mutate] [--in-place] [--strict] [--dry-run]` | Ticketless verified commit in any Git repo (no `ROADMAP.jsonl` needed) |
| `foundry verify --commit <sha> [--verify "<cmd>"] [--stokes <m> \| --stokes-ancestor [<ref>]]` / `--range <a..b> [--attest-squash]` | Independently re-verify a commit receipt or PR range; `--attest-squash` emits `Foundry-Squash-*` trailers |
| `foundry verify [<id>] [--mutate] [--stokes <m>] [--in-place] [--baseline [--refresh]]` | Run live 6-language anti-shortcut, scope, Git integrity, mutation, Stokes, or cached baseline checks |
| `foundry doctor [--hooks] [--strict-parity] [--refs] [--unused-deps] [--sessions] [--release [--online]] [--link]` | Audit 3-host hooks, parity, doc refs, unused deps, sessions, release readiness, and install the `PATH` shim |
| `foundry impact <files> \| --map` / `foundry run [--timeout-ms <ms>] [--json] -- <cmd>` | Map callers/tests via blob-SHA index, or run a bounded command with compressed output |
| `foundry stokes seal [<contract>] --out <m> [--contract "<dsl>"] [--no-hmac]` / `foundry stokes verify [<m>] [--ablate] [--samples <n>] [--require-hmac]` | Seal an `agent-write-once` Stokes contract or verify manifests in an isolated CoW sandbox |
| `foundry task pick [--limit <n>]` / `pick-batch [--max <n>] [--worktree]` | Rank ready DAG tasks or create disjoint-touch worktrees (`ROADMAP.jsonl`) |
| `foundry task add [--start] \| show \| list \| search \| status \| check \| archive` | Manage `ROADMAP.jsonl` entries under an atomic bakery lock |
| `foundry task start <id>` / `task widen --add <paths> --why "<reason>"` / `task checkpoint --commit "<msg>"` | Seal `base_head`, widen `planned_touches`, or commit unverified mid-task WIP |
| `foundry task close [<id>] [--mutate] [--stokes <m>] [--in-place] [--commit "<msg>"] [--changed-behaviour "<why>"]` | Re-verify scope, seals, and code checks, run `verify[]` + red/frozen/Stokes proofs, and commit with receipts |
| `foundry seal [<globs...>] [--accept <test-file> --verify "<cmd>"] [--stokes [<contract>] --out <m>] [--list] [--check] [--clear]` | Human-terminal-only seals for control-plane files, fixtures, acceptance oracles, and owner Stokes contracts |
| `foundry require-receipt [on\|off]` | Human-terminal-only per-repo switch refusing unreceipted agent `git commit` |
| `foundry allow <check> --why "<reason>" [--file <rel\|glob>] [--task <id>] [--once] [--permanent]` / `--revoke` / `--list` | Human-terminal-only guardrail override stored in `~/.foundry` (`--list` is read-only) |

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

See [AGENTS.md](AGENTS.md) for invariants, [docs/receipt-spec.md](docs/receipt-spec.md) for the v1.1 receipt specification, [docs/stokes-spec.md](docs/stokes-spec.md) for the Stokes physical verification specification, and [docs/ci/foundry-pr-check.yml](docs/ci/foundry-pr-check.yml) for the reusable GitHub Actions PR workflow.

## Security and license

Report security vulnerabilities privately per [SECURITY.md](SECURITY.md). Licensed under MIT — see [LICENSE](LICENSE).
