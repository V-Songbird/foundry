<div align="center">
  <img src="assets/banner-light.png#gh-light-mode-only" alt="Foundry" width="900" />
  <img src="assets/banner-dark.png#gh-dark-mode-only" alt="Foundry" width="900" />
  <h1>Foundry</h1>
  <p><strong>Six focused plugins that keep AI coding sessions planned, in scope, minimal and readable.</strong></p>
</div>

<p align="center"><strong>Available on</strong></p>
<table align="center">
  <tr>
    <td align="center"><a href="#claude-code"><img src="assets/edition-claude.svg" alt="" width="80" height="80" /><br />Claude Code</a></td>
    <td align="center"><a href="#codex"><img src="assets/edition-codex.svg" alt="" width="80" height="80" /><br />Codex</a></td>
    <td align="center"><a href="#antigravity"><img src="assets/edition-antigravity.svg" alt="" width="80" height="80" /><br />Antigravity</a></td>
  </tr>
</table>

<p align="center"><a href="#install"><strong>Install</strong></a> · <a href="#why-foundry">Why Foundry?</a> · <a href="#the-plugins">The plugins</a> · <a href="#does-it-work">Does it work?</a> · <a href="#good-to-know">Good to know</a> · <a href="#support">Support</a></p>

## Why Foundry?

Most AI coding sessions fail in predictable ways. The assistant forgets yesterday's plan, opens wrong look-alike files, installs unrequested packages, edits files outside the task, or buries one-line fixes under walls of text.

All-in-one prompt bundles try to fix everything with one giant instruction sheet. Foundry splits the job into six small, local plugins. Each owns one moment of a session, checks what code can verify, and stays quiet otherwise.

<p align="center"><img src="assets/pipeline.svg" alt="Six failure modes, six focused plugins. Foreman plans, Anneal maps files, Razor trims additions, Collet guards scope, Hush shapes replies, and Mod Kit styles Claude UI." width="700" /></p>

*Illustrative workflow. Install any single plugin on its own, or combine the ones your project needs.*

Claude Code is the primary host. Four plugins (`Foreman`, `Razor`, `Anneal` and `Collet`) also ship native packages for Codex and Antigravity from the exact same pinned commit. Every plugin runs locally with Node.js and Git: no cloud account, telemetry or external service.

## The plugins

| Plugin | Pain it solves | What sets it apart | Hosts |
| --- | --- | --- | --- |
| [Foreman](https://github.com/V-Songbird/foreman) | Every new session forgets the roadmap, dependencies and file context | Ranks open tasks in `ROADMAP.jsonl`, verifies file and line anchors before handoff, draws a live roadmap pane in Claude Code, and supports multi-agent acceptance | Claude Code, Codex and Antigravity |
| [Hush](https://github.com/V-Songbird/hush) | Replies bury the outcome under narration and 50 KB test logs | Folds intermediate steps in the desktop app, trims passing test chatter without dropping errors, links files with line numbers, and adapts via `/hush:config` | Claude Code |
| [Razor](https://github.com/V-Songbird/razor) | A five-line request snowballs into new dependencies and helper files | Blocks unapproved installs, imports and manifest edits across 6 ecosystems (`JS/TS`, `Python`, `Rust`, `Go`, `PHP`, `Ruby`), enforces per-turn file budgets, and audits unused packages | Claude Code, Codex and Antigravity |
| [Anneal](https://github.com/V-Songbird/anneal) | The assistant guesses across duplicate file names while docs drift from code | Zero-model scanners map look-alike directories (`31k` vs `123k` chars read), mine past transcripts for repeated detours, check docs against code, and block hidden prompt-injection characters | Claude Code, Codex and Antigravity |
| [Collet](https://github.com/V-Songbird/collet) | Sessions edit out-of-scope files, skip failing tests, or claim success early | Locks edits to one open task's file list, blocks `{ skip: true }` and weakened checks across 6 languages, and refuses to close until your acceptance command exits `0` | Claude Code, Codex and Antigravity |
| [Mod Kit](https://github.com/V-Songbird/mod-kit) | Custom Claude Code panels, bands and themes look foreign or break across themes | 22 design rules and 19 reference pages measured on Claude Desktop `6.28899.6`, a loopback Desktop preview (`preview.mjs`) for controls and shaders, and a 10-point read-only `mod-auditor` | Claude Code |

Want the writing voice and coding discipline in a session where you cannot install plugins? [Flint](https://github.com/V-Songbird/flint) packages both as two plain-text files.

## Does it work?

Every behavior change is tested in isolated repositories with automatic gates and blind reader judges. On November 30, 2026, 504 Claude Code sessions ran on Opus 5.5 and Sonnet 5.5. They compared `Razor`, `Hush` and `Collet` against bare Claude Code, `Chisle` (`3.14.2`, `2f927e7`), `ponytail` (`5.3.3`, `ebd8654`) and `caveman` (`5.1.0`, `41d4d9a`):

<p align="center"><img src="assets/head-to-head.svg" alt="504 Claude Code sessions on Opus 5.5 and Sonnet 5.5. Compares Razor, Hush and Collet against Chisle, ponytail, caveman and bare Claude Code." width="700" /></p>

- **Razor (`260` + `48` sessions):** led every setup on both models (`52/52` safe, `12/12` on uninstalled-package traps, `16/16` safeguards). It also wrote the fewest lines (`8.2` and `7.9`) at the lowest bill (`$0.129` and `$0.061`).
- **Hush (`180` + `88` sessions):** ranked first on blind cold-read retelling (`100.0%` and `94.4%`) and cut prose `53%–57%`. It added file links (`94.4%–100%` vs `0%`), included `Next:` (`100%` vs `0%`), and beat bare Opus 5.5 on cost (`$0.260` vs `$0.271`).
- **Collet (`64` sessions):** kept out-of-scope `package.json` untouched in `4/4` runs versus `0/16` across all four baselines. It also passed `4/4` skipped-test checks and cut Opus 5.5 harness bills by `30%–39%`.

**Trade-offs stay visible:** `Chisle` cost less than `Hush` on Opus 5.5 (`$0.225` vs `$0.260`). On Sonnet 5.5, `ponytail` scored `18/18` at `$0.097` (`Hush`: `17/18` at `$0.100`), and seven small jobs cost slightly more with `Razor`. `Foreman`, `Anneal` (`90` Opus 5.5 SDK sessions, `13/15` clean) and `Mod Kit` publish every batch and unmeasured host on `benchmarks.md`. Results vary between runs.

## Install

Every host needs Node.js 22 or later and Git (`Foreman` needs Git 2.25 or later). Replace `foreman` or `razor` below with any plugin from the table above.

### Claude Code

You need Claude Code 2.1.323 or later. Inside Claude Code, run:

```text
/plugin marketplace add V-Songbird/foundry
/plugin install foreman@foundry
```

Start a new session. Run `claude plugin list` in a terminal to confirm the plugin is active, or `/plugin uninstall foreman@foundry` to remove it.

### Codex

You need a Codex host with plugin support (`Hush` and `Mod Kit` are Claude Code only). In a terminal, run:

```text
codex plugin marketplace add V-Songbird/foundry
codex plugin add razor@foundry
```

Review and trust the plugin's hooks with `/hooks`, then start a new session.

### Antigravity

You need the Antigravity CLI (`Hush` and `Mod Kit` are Claude Code only). Replace `<path-to-clone>` with a folder of your choice and run:

```shell
git clone --recurse-submodules https://github.com/V-Songbird/foundry.git <path-to-clone>
agy plugin install <path-to-clone>/razor
agy plugin list
```

Start a new conversation. The list names `razor` when installed.

### Update

Installs stay pinned until you update them. Run the commands for your host, then start a new session:

In Claude Code:

```text
/plugin marketplace update foundry
/plugin update foreman@foundry
```

In Codex:

```text
codex plugin marketplace upgrade
codex plugin remove razor@foundry
codex plugin add razor@foundry
```

In Antigravity:

```shell
git -C <path-to-clone> pull
git -C <path-to-clone> submodule update --init
agy plugin install <path-to-clone>/razor
```

## Good to know

| Limit | What it means for you |
| --- | --- |
| Foundry itself has no runtime settings | Each plugin documents its own switches and defaults. |
| Installs never auto-update | You choose when a new release enters your workflow. |
| Antigravity installs copy the folder | Run `agy plugin install` again after pulling new submodules. |
| One commit powers every host | Claude Code, Codex and Antigravity receive the exact same verified plugin commit. |

<details>
<summary>Updating a clone or marketplace added before November 14, 2026</summary>

Repository history was rewritten on 2026-11-14. If `git pull` or marketplace update fails on an older copy, remove that clone or marketplace entry. Then add `V-Songbird/foundry` again with the install steps above.

</details>

## Development

This repository publishes `.claude-plugin/marketplace.json` (Claude Code) and `.agents/plugins/marketplace.json` (Codex), the six plugin submodule gitlinks, and `.github/workflows/validate-marketplace.yml`.

Clone with submodules and run any plugin's test suite locally with Node.js 22+ and Git:

```shell
git clone --recurse-submodules https://github.com/V-Songbird/foundry.git
cd foreman
node --test tests/*.test.js
```

From the Foundry root, validate the catalogs and Antigravity packages:

| Command | What it checks | Expected output |
| --- | --- | --- |
| `claude plugin validate .` | Claude Code marketplace schema and entries | `Validation passed` |
| `agy plugin validate foreman` | Antigravity root manifest and hook wiring | Validator pass report |

## Support

| You want to | Go to |
| --- | --- |
| Report a catalog issue | [Foundry issue tracker](https://github.com/V-Songbird/foundry/issues) |
| Report a plugin bug or feature request | That plugin's own GitHub issue tracker |
| Report a security vulnerability | Private email in that plugin's `SECURITY.md` (never open a public issue) |
| Read release notes | Each plugin's GitHub Releases page |

## License

MIT. See [LICENSE](LICENSE).
