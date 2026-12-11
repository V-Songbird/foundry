# Foundry

Foundry is a single zero-dependency Node.js 22+ plugin (`name: "foundry"`) and CLI (`cli/foundry.mjs`) serving Claude Code, Codex, and Antigravity from one root repository with zero submodules.

## Architecture & Layout

| Path | Responsibility |
| --- | --- |
| `.claude-plugin/plugin.json`, `.claude-plugin/marketplace.json` | Claude Code plugin manifest and self-hosted directory catalog (`"source": "./"`) |
| `.codex-plugin/plugin.json`, `.agents/plugins/marketplace.json` | Codex plugin manifest and local directory catalog (`{"source": "local", "path": "./"}`) |
| `plugin.json`, `hooks.json` | Antigravity root plugin manifest and hook wiring |
| `hooks/hooks.json`, `hooks/codex-hooks.json` | Claude Code and Codex hook wiring (one Node process per lifecycle event) |
| `hooks/*.mjs` | Unified lifecycle entrypoints: `session-start.mjs`, `subagent-start.mjs`, `pre-tool.mjs`, `post-tool.mjs`, `pre-compact.mjs`, `stop.mjs` |
| `lib/host-adapter.mjs` | 3-host stdin/stdout normalizer (`claude`, `codex`, `antigravity`), `RULESET` / `SUBAGENT_RULESET`, `apply_patch` & `MultiEdit` simulator, state folder `~/.foundry` (`FOUNDRY_PLUGIN_DATA` overrides it) |
| `lib/unicode-guard.mjs` | Invisible-Unicode guard across `AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `*.local.md`, `*.override.md`, `.github/copilot-instructions.md`, and host rule directories |
| `lib/code-checks.mjs`, `catalogue/*.json` | Static 6-language anti-shortcut checks (`0` dynamic `import()`), `blankRegions`, `checkDeletedTests` against `HEAD`, scope guard, pre-commit gate, human-only guard, and overrides and the `require-receipt` switch in `~/.foundry` |
| `lib/dep-gates.mjs` | Monorepo-unioned `installedDeps`, `dep-guard`, `manifest-guard`, `blankRegions`-backed `import-guard`, `file-meter`, and `auditUnusedDeps` |
| `lib/compressor.mjs` | Claude Code `PostToolUse` output compressor, `PostToolUse` / `PostToolUseFailure` outcome unwrapping (wrapped exit marker, `event.exit_code`), 128-bit `sha256` secret-screened sidecars, `PreCompact` summary |
| `lib/roadmap-reader.mjs` | Lightweight read-only `ROADMAP.jsonl` reader (`openTask`, `checkRoadmapGuard`, worktree bindings) for hot-path hooks |
| `lib/ledger.mjs`, `lib/proof-runner.mjs`, `lib/verify-runner.mjs` | Single-ledger `ROADMAP.jsonl` engine: bakery lock, `base_head` sealing, `treeState`, `verify[]` run by `task close` with red and frozen proofs against `base_head` (at the timeout each command's process tree is killed on Windows, and in proof jobs on every OS; proof jobs run at once from 4 cores, `FOUNDRY_PROOF_JOBS=<n>` sets how many and `1` runs them one by one), receipt trailers and `verifyCommit`, factual `loop-meter`, DAG/wave `pick-batch --worktree`, `safeCommitTask` |
| `lib/doctor.mjs`, `lib/doctor-*.mjs`, `lib/impact.mjs` | Modular `foundry doctor` facade (`doctor-hooks`, `doctor-refs`, `doctor-sessions`, `doctor-release`) and `foundry impact [--map]` blob-SHA index |
| `cli/foundry.mjs` | Unified CLI entrypoint (`task`, `allow`, `require-receipt`, `doctor`, `verify`, `impact`) emitting single-line compact JSON |
| `skills/foundry/SKILL.md` | Compact `<2 KB` CLI skill shared by Claude Code, Codex, and Antigravity |
| `ROADMAP.jsonl` | Active single-ledger roadmap (local, gitignored) |
| `tests/*.test.mjs` | Deterministic unit and multi-host subprocess integration tests |

## Core Invariants

1. **Zero dynamic code execution from target repositories:** Never call `import()` or execute files from an inspected repository. All check rules live in static `catalogue/*.json` data.
2. **One ledger (`ROADMAP.jsonl`):** An `in_progress` entry defines `planned_touches` (writable scope), `verify[]` (acceptance commands), and `base_head` (sealed to `HEAD` on `task start`). Direct file edits to `ROADMAP.jsonl` are blocked by `pre-tool.mjs`; mutate via `cli/foundry.mjs task`.
3. **One process per hook event:** Keep `hooks/pre-tool.mjs` free of heavy subprocesses on clean paths (`~30 ms` in-process; `~67 ms` p50 subprocess on Windows including Node startup) and fail-open on unexpected internal errors (except protected harness/Git baseline targets, which fail-closed).
4. **Version parity:** `.claude-plugin/plugin.json`, `.claude-plugin/marketplace.json`, `.codex-plugin/plugin.json`, and `plugin.json` must carry identical `"version"` strings (`foundry doctor --hooks` enforces parity).

## Verification Commands

```shell
node --test
node cli/foundry.mjs doctor --hooks --json
node cli/foundry.mjs doctor --refs --json
node cli/foundry.mjs doctor --release --json
claude plugin validate --profile directory .
agy plugin validate .
```
