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
| `lib/dep-gates.mjs` | Monorepo-unioned `installedDeps`, `dep-guard`, `manifest-guard`, `blankRegions`-backed `import-guard`, opt-in `dep_policy: "strict"`, `file-meter`, and `auditUnusedDeps` |
| `lib/compressor.mjs` | Claude Code `PostToolUse` output compressor (lazy transcript read), `PostToolUse` / `PostToolUseFailure` outcome unwrapping, 128-bit `sha256` secret-screened sidecars, `PreCompact` summary |
| `lib/roadmap-reader.mjs` | Lightweight read-only `ROADMAP.jsonl` reader (`openTask`, `checkRoadmapGuard`, worktree bindings) for hot-path hooks |
| `lib/proof.mjs`, `lib/proof-runner.mjs`, `lib/verify-runner.mjs` | Pure proof, verification, and worktree engine with zero dependency on `ROADMAP.jsonl`: `treeState`, `proveChange` (red/frozen proofs against `base_head`, `--in-place` atomic delta swaps, polyglot cache linking), `verifyAcceptanceOracleRed`, bounded process-tree termination (`FOUNDRY_PROOF_JOBS=<n>`) |
| `lib/mutator.mjs` | Diff-scoped deterministic micro-mutation proof engine (`--mutate`) sampling single-operator mutants via `blankRegions` to detect hollow test oracles |
| `lib/seal.mjs` | Cryptographic SHA-256 seal engine for control-plane files, golden-fixture globs, owner-authored acceptance oracles (`foundry seal [--accept]`), owner/agent-write-once Stokes manifests (`foundry seal --stokes` / `foundry stokes seal`), and per-repo HMAC key custody (`resolveStokesKey`) |
| `lib/stokes/*.mjs` | Roadmap-independent Stokes physical verification engine (`sigma.mjs` Compact DSL + anti-vacuity/HMAC sealer, `sandbox.mjs` CoW sandbox + code digest, `sensors.mjs` bounded SQLite/regex/PNG/WAV/CDP/file/JSON/fs sensors, `holonomy.mjs` closed-loop/diamond/conservation runner, `jacobian.mjs` concolic probes + checkout-free diff-hunk ablation, `runtime-hook.mjs`, `runner.mjs` sync subprocess bridge, `index.mjs` orchestrator + `law_code_digest`/`proof_token` emitter) |
| `lib/receipt.mjs`, `lib/receipt-format.mjs` | Proof receipt trailers v1.1 (`Foundry-*`, `Foundry-Stokes-*`, `Foundry-Squash-*`), zero-RCE Stokes trust gating (`--stokes`, `--stokes-ancestor`, `STOKES_SIGMA_HMAC_KEY`), `verifyCommit`, `verifyCommitRange`, ticketless `foundry commit`, `--format text\|md\|json` renderers, and `stderr` progress heartbeats |
| `lib/ledger.mjs` | Single-ledger `ROADMAP.jsonl` engine: bakery lock, `base_head` sealing, `task add --start`, `task close` orchestration, factual `loop-meter`, DAG/wave `pick-batch --worktree`, `safeCommitTask` |
| `lib/doctor.mjs`, `lib/doctor-*.mjs`, `lib/impact.mjs` | Modular `foundry doctor` facade (`doctor-hooks` multi-skill validation + `--link` PATH shim, `doctor-refs`, `doctor-sessions`, `doctor-release`) and `foundry impact [--map]` blob-SHA index |
| `cli/foundry.mjs` | Unified CLI entrypoint (`task`, `commit`, `allow`, `require-receipt`, `seal`, `stokes`, `doctor`, `verify`, `impact`, `run`) with per-command flag schemas and `--format text\|md\|json` output |
| `skills/*/SKILL.md`, `skills/*/agents/openai.yaml` | Compact `<2 KB` multi-host skills (`foundry` and companion `stokes`) shared by Claude Code, Codex, and Antigravity |
| `docs/receipt-spec.md`, `docs/ci/foundry-pr-check.yml` | Open Proof Receipt Specification (v1.1) and reusable GitHub Actions PR verification workflow with optional trusted Stokes verification inputs |
| `ROADMAP.jsonl` | Active single-ledger roadmap (local, gitignored) |
| `tests/*.test.mjs` | Deterministic unit and multi-host subprocess integration tests |

## Core Invariants

1. **No target-repo code:** never `import()` or run inspected-repo files; rules are static `catalogue/*.json`.
2. **One ledger:** change `ROADMAP.jsonl` only via `cli/foundry.mjs task`; `task start` seals `base_head`, `planned_touches` is write scope. Ticketless `foundry commit`, `lib/proof.mjs`, `lib/receipt.mjs`, and `lib/stokes/*.mjs` stay zero-dependency on `ROADMAP.jsonl`.
3. **One process per hook event:** `hooks/pre-tool.mjs` clean paths spawn no heavy subprocess (`~30 ms`); fail open, except protected harness/Git baseline targets.
4. **Version parity:** the 4 manifests share one `"version"` (`doctor --hooks`).
5. **Skills:** every shipped skill (`skills/*/SKILL.md`) is `< 2,048` bytes with aligned `metadata.version` and valid frontmatter (`doctor --hooks` validates all skill packages); `skills/foundry/SKILL.md` names every `--help` command, `task` subcommand and only accepted flags, and `skills/stokes/SKILL.md` names only accepted CLI commands and flags.
6. **Ruleset pins:** tests pin `RULESET` / `SUBAGENT_RULESET` header, marker and length; update them together.

## Verification Commands

```shell
node --test
node cli/foundry.mjs doctor --hooks --json
node cli/foundry.mjs doctor --refs --json
node cli/foundry.mjs doctor --release --json
claude plugin validate --profile directory .
agy plugin validate .
```
