<div align="center">
  <img src="assets/banner-light.png#gh-light-mode-only" alt="Foundry" width="900" />
  <img src="assets/banner-dark.png#gh-dark-mode-only" alt="Foundry" width="900" />
  <h1>Foundry 2.0</h1>
  <p><strong>Deterministic guardrails, single-ledger task orchestration, and context compression in one zero-dependency 3-host plugin.</strong></p>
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

Foundry 2.0 compiles five former standalone tools (`razor`, `collet`, `foreman`, `anneal`, and `hush`'s deterministic output compressor) into a single zero-dependency Node.js 22+ plugin (`name: "foundry"`, `v2.0.0`) and unified CLI (`bin/foundry.mjs`). Every hook event runs in one process with compact JSON diagnostics and zero cloud dependencies. UI customization for Claude Desktop now lives in its own standalone repository, [Mod Kit](https://github.com/V-Songbird/mod-kit).

## What Foundry enforces

- **Minimalism & dependency checkpoints:** Injects the 7-rung minimalism ladder at `SessionStart` (`1,370` chars / `~310–340` tokens; `728` chars / `~160–180` tokens on coding subagents, skipped for read-only `Explore`/`Plan`/`research` subagents) and gates undeclared imports, new manifest packages, shell installs, and turn file-creation bursts (`PreToolUse`: `~30 ms` in-process check time, `~67 ms` p50 subprocess on Windows including `~37 ms` Node startup). Monorepo ancestor manifests are unioned automatically, comments/strings/docstrings are blanked before import scanning, and conversation scratchpads stay exempt.
- **6-language anti-shortcut & test-deletion guards:** Blocks skipped tests, lowered assertions, widened types, and deleted tests against `HEAD` across JavaScript/TypeScript, Python, Go, Rust, JVM, and .NET—while allowing legitimate platform/short-mode guards (`skipIf`, `@DisabledOnOs`, `testing.Short()`, `Box<dyn Any>`). Static JSON catalogues execute with zero dynamic `import()` from target repositories.
- **Single-ledger `ROADMAP.jsonl` orchestration:** One file holds the project DAG, wave batches, and active task contract. Starting a task (`foundry task start <id>`) seals `base_head` to `HEAD`, restricts writes to `planned_touches`, records `verify[]` command runs via `PostToolUse` (unwrapping exit trailers and top-level exit codes), and seals a content-addressed `sha256` `tree_digest` integrity stamp on `foundry task close`.
- **Invisible-Unicode guard & deterministic output compression:** Blocks zero-width, bidi, and Unicode tag injections across `AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `*.local.md`, `*.override.md`, and `.github/copilot-instructions.md`. Compresses noisy tool outputs on Claude Code with 128-bit `sha256` secret-screened recovery sidecars while preserving chained `ls -la` tabular listings and prompt-cache sentinels across `--resume`.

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

Foundry 2.0 replaces the five former `@foundry` tools with a single `foundry@foundry` package, and moves UI customization to standalone [Mod Kit](https://github.com/V-Songbird/mod-kit) (`mod-kit@mod-kit`). Remove any 1.x plugins (`razor`, `collet`, `foreman`, `anneal`, `hush`, `mod-kit`) from `@foundry` before or after installing Foundry 2.0 so legacy hooks do not run twice:

- **Claude Code:** run `/plugin uninstall <name>@foundry` for each installed 1.x plugin, then `/plugin marketplace update foundry` and `/plugin install foundry@foundry`.
- **Codex:** run `codex plugin remove <name>@foundry` for each installed 1.x plugin, then `codex plugin marketplace upgrade` and `codex plugin add foundry@foundry`.
- **Antigravity:** run `agy plugin uninstall <name>` for each installed 1.x plugin, pull `<path-to-clone>`, and run `agy plugin install <path-to-clone>`.

## CLI reference

Run `node <foundry-root>/bin/foundry.mjs` (or `foundry` when linked on `PATH`). All commands emit compact single-line JSON:

| Command | Purpose |
| --- | --- |
| `foundry task pick [--wave <n>]` / `pick-batch` | Rank ready DAG tasks or select a disjoint-touch parallel wave batch |
| `foundry task add \| show \| get \| list \| search` | Manage `ROADMAP.jsonl` entries under an atomic bakery lock |
| `foundry task start <id>` | Mark `in_progress` and seal `base_head` to `HEAD` |
| `foundry task widen --add <path> --why "<reason>"` | Record an audited scope widening on the active task |
| `foundry task close [<id>] [--commit "<msg>"]` | Verify scope since `base_head`, 6-language checks, and `verify[]`, then seal `proof.tree_digest` |
| `foundry allow <check> --why "<reason>" [--file <rel\|glob>] [--once] [--permanent]` / `--revoke` | Persist or revoke an audited guardrail override in `$PLUGIN_DATA` (concrete ID only; 24h TTL unless task-scoped, `--once`, or `--permanent`) |
| `foundry doctor [--hooks] [--refs] [--unused-deps] [--sessions] [--release [--online]] [--json]` | Audit 3-host hook wiring, Markdown links/anchors, unused dependencies, Antigravity `transcript_full.jsonl` evidence, and pre-release readiness |
| `foundry verify` / `foundry impact <file>` | Run live anti-shortcut checks against `HEAD` or list direct callers and related tests |

## Development

Validate the test suite and all three host schemas from the repository root:

```shell
node --test
node bin/foundry.mjs doctor --hooks --json
node bin/foundry.mjs doctor --release --json
claude plugin validate --profile directory .
agy plugin validate .
```

See [AGENTS.md](AGENTS.md) for the repository layout and internal invariants.

## Security and license

Report security vulnerabilities privately per [SECURITY.md](SECURITY.md). Licensed under MIT — see [LICENSE](LICENSE).
