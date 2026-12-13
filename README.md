<div align="center">
  <img src="assets/banner-light.png#gh-light-mode-only" alt="Foundry" width="900" />
  <img src="assets/banner-dark.png#gh-dark-mode-only" alt="Foundry" width="900" />
  <h1>Foundry</h1>
  <p><strong>Zero-config deterministic guardrails, context compression, and opt-in task orchestration in one zero-dependency 3-host plugin.</strong></p>
</div>

<p align="center"><strong>Available on</strong></p>
<table align="center">
  <tr>
    <td align="center"><a href="#claude-code"><img src="assets/edition-claude.svg" alt="" width="80" height="80" /><br />Claude Code</a></td>
    <td align="center"><a href="#codex"><img src="assets/edition-codex.svg" alt="" width="80" height="80" /><br />Codex</a></td>
    <td align="center"><a href="#antigravity"><img src="assets/edition-antigravity.svg" alt="" width="80" height="80" /><br />Antigravity</a></td>
  </tr>
</table>

<p align="center"><a href="#install"><strong>Install</strong></a> · <a href="#what-foundry-enforces">What Foundry enforces</a> · <a href="#cli-reference">CLI reference</a> · <a href="#development">Development</a> · <a href="#security-and-license">Security &amp; license</a></p>

Foundry is a single zero-dependency Node.js 22+ plugin (`name: "foundry"`, `v2.2.1`) with one CLI (`cli/foundry.mjs`). Install it and code normally with **zero setup or task files**—`ROADMAP.jsonl` activates only when you explicitly start a task. Every hook event runs in one local process with compact JSON diagnostics, zero telemetry, and zero runtime network calls. UI customization for Claude Desktop lives in standalone [Mod Kit](https://github.com/V-Songbird/mod-kit).

## Proof that the work is done

An AI coding agent will tell you a task is finished. Foundry checks it instead of taking its word. When the agent closes a task:

- **Foundry runs the tests itself.** A test run the agent made does not count.
- **A new test has to mean something.** Foundry runs it against the code as it was before the task, and it must fail there. A test that passes with or without the change proves nothing.
- **Nothing that worked before may break.** The tests that already existed must still pass on the new code, even if the agent edited them.
- **The saved change carries a receipt.** When the task is closed with `--commit`, the commit records what was checked and how it came out, and anyone can check it again later with one command.

You do not have to read the code or the tests to know whether the work was proven. The details are in the [CLI reference](#cli-reference).

### What the proof does not cover

Foundry proves what running the tests can prove. It cannot tell a good test from a weak one. Nor can it tell whether a test checks what you asked for: if the agent misunderstands the request, a new test written from that misunderstanding fails on the old code, passes on the new code, and counts as proof. The routes below are known, and each one is kept as a test case in [tests/cheat-corpus.test.mjs](tests/cheat-corpus.test.mjs) (search for `known open`):

- **A weak new test still counts unless `--mutate` is requested.** By default, a test that only checks that something exists fails on the old code and passes on the new code, so it is accepted as proof; passing `--mutate` to `task close` or `verify` runs up to 8 deterministic single-operator diff mutants and blocks hollow 0%-kill oracles (`HOLLOW_TEST_ORACLE`).
- **A test can tell where it runs unless `--in-place` is requested.** By default, Foundry runs the old code in a temporary copy of the project (linking `node_modules`, `.venv`/`venv`, `vendor`, `.gradle`, `target`, and workspace package caches); passing `--in-place` swaps only the task's delta files atomically at the canonical working directory and restores them afterward so `process.cwd()` is identical.
- **Expected results kept outside the test file can move unseen unless sealed with `foundry seal`.** When a test compares against a snapshot or a fixture file, an unsealed fixture change is not flagged; running `foundry seal <globs>` in your terminal records SHA-256 hashes of matching golden fixtures and control-plane files so `PostToolUse` and `task close` refuse unauthorized edits (`SEALED_STATE_TAMPERED`).
- **The agent can declare an exception.** A task can be added as changing no behaviour (`--no-red`) or closed as changing behaviour on purpose (`--changed-behaviour`). Foundry does not judge the reason; the receipt records it so a reader can.
- **When the old code gives no clean answer, the task still closes.** If the old code cannot be run or the run times out, the receipt says so (`unavailable`, `timed-out`) instead of `proven`.
- **Only plain commands are seen before execution, while sealed state is rechecked afterward.** Foundry reads the command an agent sends, not the contents of a script that command runs; however, `task start` and `foundry seal` record SHA-256 digests of `.foundry/*`, `ROADMAP.jsonl`, and `.git/{config,info/exclude,hooks,refs/replace}` so opaque scripts tampering with control-plane files trip `PostToolUse` and `task close` (`SEALED_STATE_TAMPERED`). While a task is open it stops `git commit`, but not `merge`, `cherry-pick`, `revert`, `rebase` or a Git alias. An agent with free rein over the machine is a job for an operating-system sandbox.
- **A receipt binds its commit tree and diff digest, while its starting base without a ledger remains a range claim.** `task close --commit` writes `Foundry-Tree` (`commit^{tree}`) and `Foundry-Diff` (`diff-tree` SHA-256) so standalone `verify --commit` catches post-close amendments even when `ROADMAP.jsonl` is absent; to check continuous base-to-head ancestry across a whole branch (or emit squash-surviving `Foundry-Squash-*` trailers before a squash merge), run `foundry verify --range <base..head> [--attest-squash]`.

## What Foundry enforces

### Always-on, zero-config (no `ROADMAP.jsonl` needed)

- **Minimalism & dependency checkpoints:** Injects a compact least-action ruleset at `SessionStart` (`1128` chars / `~282` tokens; `693` chars / `~173` tokens on coding subagents plus a short note on how to report back, skipped at `0` tokens for read-only `Explore`/`Plan`/`research` subagents) that batches reads, prefers existing code and built-in platform tools over new dependencies, keeps diffs small without sacrificing clarity or boundary safety, and verifies once. It also checkpoints undeclared imports (JavaScript/TypeScript and Python), new manifest packages, shell installs, and opt-in turn file-creation bursts (`FOUNDRY_FILE_BUDGET` / `.foundry.json`, automatically exempting `planned_touches`; `PreToolUse`: `~30 ms` in-process check time, `~67 ms` p50 subprocess on Windows including `~37 ms` Node startup). A dependency checkpoint stops each new package once per session and lets the retry through: it asks the agent to reconsider, it does not ban the package. Monorepo ancestor manifests are unioned automatically, comments/strings/docstrings are blanked before import scanning, and conversation scratchpads stay exempt.
- **6-language anti-shortcut, test-deletion & pre-commit guards:** Covers `Write`, `Edit`, `MultiEdit`, `apply_patch` and the code cells of Python notebooks (`NotebookEdit`). Blocks skipped tests, emptied test bodies, assertions swapped for ones that cannot fail (`expect(true).toBe(true)`), blanket lint and type-check suppressions, loosened test configuration, deleted tests against `HEAD`, and pre-commit `HEAD` laundering (a commit in another repository is checked against that repository) across JavaScript/TypeScript, Python, Go, Rust, JVM, and .NET—while allowing legitimate platform/short-mode guards (`skipIf`, `@DisabledOnOs`, `testing.Short()`). The rules differ by language (skipped tests and loosened test configuration are covered in all six) and match known shapes instead of judging intent: an assertion weakened to a looser check that can still fail passes. The TypeScript rule against widening a type to `any` is off until `.foundry.json` lists `javascript-typescript.type-widened-to-any` under `enabled_checks`. Static JSON catalogues execute with zero dynamic `import()` from target repositories.
- **Human-terminal overrides & Git baseline integrity:** Blocks agent-side `foundry allow` mutations at the tool-call boundary (`foundry allow --list` remains read-only). The CLI also refuses `allow`, `require-receipt on|off`, `task correct` and `task update-status` when it runs in a shell that Claude Code, Codex or Antigravity started for its agent, so a command that hides the CLI's path in a variable still stops; run them from your own terminal. The hosts mark their agent shells with environment variables, and the hooks refuse commands that clear them, except to start another host's agent. An older Foundry CLI, such as a previous version left in the plugin cache, has no such check and writes weaker proofs, so the hooks refuse any command that runs one (`STALE_CLI`) and name the current CLI's path. It also protects Foundry's state folder (`~/.foundry`), `.foundry/*`, and `.git` hooks/diff drivers (failing closed on malformed or harness-targeted errors while keeping ordinary checks fail-open), runs Git plumbing with `--no-replace-objects` and `--no-ext-diff`, and detects `assume-unchanged` / `skip-worktree` index hiding.
- **Invisible-Unicode guard & section-aware output compression:** Blocks zero-width characters, bidi overrides and isolates, and Unicode tag characters across `AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `*.local.md`, `*.override.md`, and `.github/copilot-instructions.md` on all three hosts (the single direction marks `U+200E`, `U+200F` and `U+061C` are not blocked). Compresses noisy tool outputs on Claude Code (`PostToolUse`) while preserving warning/error lines (the first and last 10 of them once an output is long enough to be cut to a digest), section boundaries (`===`, `##`, `---`), chained `ls -la` tabular listings, prompt-cache sentinels across `--resume`, and 128-bit `sha256` secret-screened recovery sidecars. To see one command's output uncut, start it with `FOUNDRY_RAW=1 ` (PowerShell: `$env:FOUNDRY_RAW=1; `); a Grep with context (`-C 0`) is never cut. `FOUNDRY_GREP_KEEP` (default `3` matches per file) and `FOUNDRY_CAP_PASS` (default `60` lines) widen the cut views for a whole session.

### Opt-in task orchestration (active only when a `ROADMAP.jsonl` task is `in_progress`)

- **Single-ledger `ROADMAP.jsonl` scope & verification:** Repositories without `ROADMAP.jsonl` (or with no `in_progress` task) impose zero file-scope restrictions. Starting a task (`foundry task start <id>`) seals `base_head` to `HEAD`, restricts writes to `planned_touches` (expandable via audited `foundry task widen`), refuses a raw `git commit` while the task is open, and requires `foundry task close` to re-verify scope, 6-language checks and Git index/replace integrity, and to run `verify[]` itself before sealing `proof.tree_digest`: on the task's code, on the code at `base_head` (where a new or changed test must fail), and with the tests that existed before the task (which must still pass). A run of `verify[]` made by the agent does not count.

## Less code, same safeguards

Writing less code is not the goal on its own. A shorter answer that drops an input check, or no longer reports a failed request, is worse, not leaner. Foundry's rules say what to cut and what to keep. They cut packages the project does not need, options and abstractions nobody asked for, and hand-written copies of something the platform already provides. They keep checks on untrusted input, HTTP status handling and errors that fail loudly.

We measured it on 13 small coding tasks, each run 3 times on Claude Sonnet 5.5 and Claude Opus 5.5, with and without Foundry:

- **About 27% less code on both models**, counted in code tokens, so comments and formatting do not count.
- **Every task passed our checks on both models.** Without Foundry, one task failed every time on both models, because the agent added a package the project did not need.
- **Cost per session:** 8% lower on Opus and 8% higher on Sonnet.

Two tasks show where the savings come from:

- **Fetching JSON when the request mentions an HTTP library in passing.** The project does not have that library. Without Foundry, the agent added it as a new package in all 6 runs. With Foundry, it used Node's built-in `fetch` in all 6 runs, added no package, and checked the HTTP status, so a failed request raises a clear error instead of passing bad data along.
- **Loading a `.env` file.** Without Foundry, the agent wrote its own parser every time. With Foundry, it used Node's built-in `util.parseEnv` in every run on both models, with about a quarter of the code.

These are small tasks, each confined to one file and run 3 times. Differences of a few percent are within run-to-run noise. Both examples above held in every run.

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

### Upgrading from Foundry 1.x

Foundry 2 is one package, `foundry@foundry`. UI customization lives in standalone [Mod Kit](https://github.com/V-Songbird/mod-kit) (`mod-kit@mod-kit`). Uninstall every other plugin you installed from `@foundry` under 1.x, before or after installing Foundry 2, so old hooks do not run twice:

- **Claude Code:** run `/plugin uninstall <name>@foundry` for each one, then `/plugin marketplace update foundry` and `/plugin install foundry@foundry`.
- **Codex:** run `codex plugin remove <name>@foundry` for each one, then `codex plugin marketplace upgrade` and `codex plugin add foundry@foundry`.
- **Antigravity:** run `agy plugin uninstall <name>` for each one, pull `<path-to-clone>`, and run `agy plugin install <path-to-clone>`.

Settings made for 1.x plugins are not read. Use `FOUNDRY_*` environment variables and `.foundry.json`. Delete or git-ignore any folders those plugins left in your project: a task will not close while untracked files sit outside its scope. An older task archive is the one exception, and its entries are copied into `.foundry/archive.jsonl` the next time you run `foundry task archive`.

## CLI reference

Run `node <foundry-root>/cli/foundry.mjs`. All commands emit compact single-line JSON. Each answer, and each refusal from the hooks, also says which Foundry gave it (`identity`: its version, the command that runs it, its state folder and the project it read), and a suggested `foundry allow` comes as one line per file that can be pasted as is:

| Command | Purpose |
| --- | --- |
| `foundry task pick [--wave <n>]` / `pick-batch` | Rank ready DAG tasks or select a disjoint-touch parallel wave batch |
| `foundry task add \| show \| get \| list \| search` | Manage `ROADMAP.jsonl` entries under an atomic bakery lock |
| `foundry task start <id>` | Mark `in_progress` and seal `base_head` to `HEAD` |
| `foundry task widen --add <path> --why "<reason>"` | Record an audited scope widening on the active task |
| `foundry task close [<id>] [--mutate] [--in-place] [--commit "<msg>"]` | Check scope since `base_head` and the 6-language rules, then run `verify[]`: it must pass on the task's code, fail on the code at `base_head` (`NOT_DISCRIMINATING` otherwise, unless the task was added with `--no-red "<why>"`), and the tests that existed before must still pass (`BEHAVIOUR_CHANGED` otherwise, unless closed with `--changed-behaviour "<why>"`). `--mutate` checks diff micro-mutants; `--in-place` runs proofs at the canonical working directory. With `--commit`, commit and write the receipt as `Foundry-*` trailers |
| `foundry task checkpoint --commit "<msg>"` | Commit in-scope work in the middle of a task, marked unverified. A raw `git commit` is refused while a task is open |
| `foundry allow <check> --why "<reason>" [--file <rel\|glob>] [--once] [--permanent]` / `--revoke` / `--list` | Human-terminal-only guardrail override, stored in `~/.foundry` (blocked from agent tool calls; `--list` is read-only; 24h TTL unless task-scoped, `--once`, or `--permanent`) |
| `foundry require-receipt [on\|off]` | Human-terminal-only switch, off by default and set per repository: when on, an agent `git commit` with no open task is refused, so commits go through `foundry task close --commit`. It does not cover `merge`, `cherry-pick` or `rebase`, and `task checkpoint --commit` still writes a commit marked unverified |
| `foundry seal [<globs...>] [--list] [--check] [--clear]` | Human-terminal-only cryptographic seal for golden fixtures (`expected.txt`, `tests/fixtures/**`) and control-plane files (`.foundry/*`, `ROADMAP.jsonl`, `.git/*`); `--list` and `--check` are read-only |
| `foundry doctor [--hooks] [--refs] [--unused-deps] [--sessions] [--release [--online]] [--json]` | Audit 3-host hook wiring, Markdown links/anchors & reachable public `docs/{knowledge,apis}/` guides, unused dependencies, Antigravity `transcript_full.jsonl` evidence, and pre-release readiness |
| `foundry verify --commit <sha> [--verify "<cmd>"]` / `foundry verify --range <base..head> [--attest-squash]` | Recheck the receipt (including `Foundry-Tree` and `Foundry-Diff`) a commit carries, or verify continuous receipt coverage across `<base..head>` (`<base...head>`). With `--attest-squash`, emit `Foundry-Squash-*` trailers that remain checkable via `foundry verify --commit <squashSha> --verify "<cmd>"` after a squash merge |
| `foundry verify [--mutate] [--in-place]` / `foundry impact <file> [--map]` | Run live anti-shortcut, Git integrity & optional diff micro-mutation or in-place baseline checks against `HEAD`, or map direct callers and related tests via a blob-SHA index |

## Development

Validate the test suite and all three host schemas from the repository root:

```shell
node --test
node cli/foundry.mjs doctor --hooks --json
node cli/foundry.mjs doctor --refs --json
node cli/foundry.mjs doctor --release --json
claude plugin validate --profile directory .
agy plugin validate .
```

See [AGENTS.md](AGENTS.md) for the repository layout and internal invariants.

## Security and license

Report security vulnerabilities privately per [SECURITY.md](SECURITY.md). Licensed under MIT — see [LICENSE](LICENSE).
