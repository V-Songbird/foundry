---
name: foundry
description: "Drives Foundry CLI. Use when picking, starting, widening, committing, sealing, or closing ROADMAP.jsonl tasks, or running doctor. Not for hand-editing ROADMAP.jsonl."
license: MIT
metadata:
  version: "2.3.0"
---

Run `node "<foundry-root>/cli/foundry.mjs"` (`--format text|md|json`; `--help`).

Rules: stay in `planned_touches` (`task widen`; WIP via `task checkpoint`); `task close` runs `verify[]` + red/frozen (never pre-run; test edits need `--changed-behaviour`); `--no-red` is fixed at `task add` (close refuses it); `seal` hashes control/fixtures (`seal --check` checks drift); never retry `HUMAN_ONLY`.

- `foundry task status`, `task show`, `task check`, `task archive`, `task start`
- `foundry task list --status --limit --compact`, `foundry task search [q] --limit --compact`
- `foundry task pick --limit`, `foundry task pick-batch --max --worktree`
- `foundry task add --title --touches --verify --depends --no-red --start`
- `foundry task annotate --id --notes`, `task update-deps --id --depends`, `task widen --add --why`, `task checkpoint --commit`
- `foundry task close [id] --timeout-ms --mutate --in-place --commit --changed-behaviour`
- `foundry commit --message --verify --mutate --strict --dry-run`
- Human-only: `task update-status`, `task correct`, `allow`, `require-receipt`, `seal`
- `foundry allow --list`, `foundry require-receipt`, `foundry seal --list --check --accept`
- `foundry doctor --hooks --strict-parity --refs --unused-deps --sessions --release --online --link`
- `foundry verify --mutate --in-place --baseline --commit --range --attest-squash`
- `foundry impact --map`, `foundry run --timeout-ms --json -- <cmd>`
