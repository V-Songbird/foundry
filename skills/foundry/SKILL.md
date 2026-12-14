---
name: foundry
description: "Drives Foundry CLI for tasks, commits, seals, stokes, and doctor. Never hand-edit ROADMAP.jsonl."
license: MIT
metadata:
  version: "2.4.0"
---

Run `node "<foundry-root>/cli/foundry.mjs"` (`--format text|md|json`; `--help`).

Rules: stay in `planned_touches` (`task widen`; WIP: `task checkpoint`); `task close` runs `verify[]` + red/frozen (never pre-run; test edits need `--changed-behaviour`); `--no-red` is fixed at `task add`; never retry `HUMAN_ONLY`.

- `foundry task status`, `task show`, `task check`, `task archive`, `task start`
- `foundry task list --status --limit --compact`, `foundry task search [q] --limit --compact`
- `foundry task pick --limit`, `foundry task pick-batch --max --worktree`
- `foundry task add --title --touches --verify --stokes --depends --no-red --start`
- `foundry task annotate --id --notes`, `task update-deps --id --depends`, `task widen --add --stokes --why`, `task checkpoint --commit`
- `foundry task close [id] --timeout-ms --mutate --stokes --in-place --commit --changed-behaviour`
- `foundry commit --message --verify --stokes --mutate --strict --dry-run`
- `foundry stokes seal --out --file --contract`, `stokes verify --manifest --ablate --base`
- Human-only: `task update-status`, `task correct`, `allow`, `require-receipt`, `seal`
- `foundry allow --list`, `foundry require-receipt`, `foundry seal --list --check --accept --stokes`
- `foundry doctor --hooks --strict-parity --refs --unused-deps --sessions --release --online --link`
- `foundry verify --mutate --stokes --stokes-ancestor --in-place --baseline --commit --range --attest-squash`
- `foundry impact --map`, `foundry run --timeout-ms --json -- <cmd>`
