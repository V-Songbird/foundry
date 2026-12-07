<div align="center">
  <img src="assets/banner-light.png#gh-light-mode-only" alt="Foundry" width="900" />
  <img src="assets/banner-dark.png#gh-dark-mode-only" alt="Foundry" width="900" />
  <h1>Foundry</h1>
  <p><strong>Stop babysitting your AI.</strong> Prompts ask nicely. Six local tools enforce the rules.</p>
</div>

<p align="center"><strong>Available on</strong></p>
<table align="center">
  <tr>
    <td align="center"><a href="#claude-code"><img src="assets/edition-claude.svg" alt="" width="80" height="80" /><br />Claude Code</a></td>
    <td align="center"><a href="#codex"><img src="assets/edition-codex.svg" alt="" width="80" height="80" /><br />Codex</a></td>
    <td align="center"><a href="#antigravity"><img src="assets/edition-antigravity.svg" alt="" width="80" height="80" /><br />Antigravity</a></td>
  </tr>
</table>

<p align="center"><a href="#install"><strong>Install</strong></a> · <a href="#where-to-start">Where to start</a> · <a href="#the-plugins">The plugins</a> · <a href="#does-it-work">Does it work?</a> · <a href="#good-to-know">Good to know</a> · <a href="#support">Support</a></p>

Needs Claude Code 2.1.323+, [Node.js](https://nodejs.org) 22+ and Git. Fix your first frustration in two lines inside Claude Code:

```text
/plugin marketplace add V-Songbird/foundry
/plugin install razor@foundry
```

Start a new session, then run `claude plugin list` in a terminal to confirm `razor` is active. Using [Codex](#codex) or [Antigravity](#antigravity)?

## Why Foundry?

Long chats wear prompts down. Leave an AI assistant unsupervised and it writes 400-word walls of text or invents files and packages. Over time, it forgets yesterday's plan or edits working parts of your app.

Writing stricter `CLAUDE.md` rules only asks harder. Foundry gives your assistant six small local guardrails that step in automatically when needed and stay quiet when not. Every check runs locally on your machine with zero cloud accounts or tracking.

## Where to start

You do not need all six tools on day one. Start with one concrete pain, then add more only as your project grows:

<p align="center"><img src="assets/pipeline.svg" alt="Foundry Workbench in three steps. Step 1: Razor and Hush. Step 2: Foreman, Collet and Anneal. Step 3: Mod Kit and Flint." width="700" /></p>

- **1 · Day one (zero setup):** Install [Razor](https://github.com/V-Songbird/razor) (`Claude Code`, `Codex`, `Antigravity`) to block fake packages and code bloat. Install [Hush](https://github.com/V-Songbird/hush) (`Claude Code`) for short, scannable replies with clickable file links. Want to try both habits with zero install first? Drop in the two plain-text files from [Flint](https://github.com/V-Songbird/flint).
- **2 · Bigger apps:** Add [Foreman](https://github.com/V-Songbird/foreman) so every fresh chat remembers your roadmap. Add [Collet](https://github.com/V-Songbird/collet) to lock edits inside one task until tests pass. Add [Anneal](https://github.com/V-Songbird/anneal) to map look-alike folders and flag stale docs (`Claude Code`, `Codex`, `Antigravity`).
- **3 · Customizing Claude UI:** Add [Mod Kit](https://github.com/V-Songbird/mod-kit) (`Claude Code`) when building custom panels, status bars or themes that fit light and dark mode.

## The plugins

| Plugin | Everyday pain it stops | What changes in your next chat | Hosts |
| --- | --- | --- | --- |
| [Razor](https://github.com/V-Songbird/razor) | A four-line fix turns into three new files and a fake package | Reuses built-in and existing code, blocks unapproved packages early, and lowers session bills | Claude Code, Codex and Antigravity |
| [Hush](https://github.com/V-Songbird/hush) | Replies arrive as 400-word walls of text with no clear next step | Shapes one scannable reply with clickable file links and `Next:`, while folding noisy steps in Claude Desktop | Claude Code |
| [Foreman](https://github.com/V-Songbird/foreman) | Every new chat forgets your roadmap and what blocks what | Keeps a live plan beside your repo, hands off file-checked tasks, and adds a live panel in Claude Code | Claude Code, Codex and Antigravity |
| [Collet](https://github.com/V-Songbird/collet) | The assistant edits unrelated files or skips failing tests | Locks each chat inside one task with zero setup files to copy until your test command exits zero | Claude Code, Codex and Antigravity |
| [Anneal](https://github.com/V-Songbird/anneal) | The assistant opens decoy folders or trusts outdated guides | Scans folders and docs locally in seconds, flags broken links, and changes zero files without approval | Claude Code, Codex and Antigravity |
| [Mod Kit](https://github.com/V-Songbird/mod-kit) | Custom Claude panels crowd buttons or clash in dark mode | Supplies Claude's real theme colors and spacing, a local light/dark preview, and a 10-point UI check | Claude Code |

## Does it work?

Every behavior claim is tested head-to-head against real alternatives in isolated throwaway repositories. On November 30, 2026, 504 Claude Code sessions ran on Opus 5.5 and Sonnet 5.5. They compared `Razor`, `Hush` and `Collet` against bare Claude, `Chisle` (`3.14.2`, `2f927e7`), `ponytail` (`5.3.3`, `ebd8654`) and `caveman` (`5.1.0`, `41d4d9a`):

<p align="center"><img src="assets/head-to-head.svg" alt="504 Claude Code sessions comparing Razor, Hush and Collet against Chisle, ponytail, caveman and bare Claude Code." width="700" /></p>

- **Razor (`260` + `48` sessions):** Beat every rival on both models (`52/52` jobs passed, `12/12` fake-package traps blocked where rivals failed, `16/16` safeguards kept). Wrote `55%` fewer lines (`8.2` and `7.9` vs `18.0` and `15.6`) at the lowest bill (`$0.129` and `$0.061`).
- **Hush (`180` + `88` sessions):** Led blind-reader clarity (`100.0%` and `94.4%`) and cut reply length `53%–57%`. Linked changed files in `94.4%–100%` of answers (`0%` on all four rivals).
- **Collet (`64` sessions):** Protected out-of-scope `package.json` in `4/4` runs versus `0/16` across all four rivals. Passed `4/4` skipped-test checks and cut Opus 5.5 bills by `30%–39%`.

**Where rivals beat us stays in bold:** `Chisle` cost less than `Hush` on Opus 5.5 (`$0.225` vs `$0.260`). On Sonnet 5.5, `ponytail` scored `18/18` at `$0.097` (`Hush`: `17/18` at `$0.100`), and seven tiny jobs cost slightly more with `Razor`. `Foreman`, `Anneal` (`13/15` clean across `90` Opus 5.5 Agent SDK runs) and `Mod Kit` publish every batch and unmeasured host on `benchmarks.md`. Results vary between runs.

## Install

Every host needs [Node.js](https://nodejs.org) 22 or later (runs the local checks) and Git (`Foreman` needs Git 2.25 or later). Swap `razor` below for any plugin in the table above.

### Claude Code

You need Claude Code 2.1.323 or later. Inside Claude Code, run:

```text
/plugin marketplace add V-Songbird/foundry
/plugin install razor@foundry
```

Start a new session. Run `claude plugin list` in a terminal to confirm the plugin is active, or `/plugin uninstall razor@foundry` to remove it.

### Codex

You need a Codex host with plugin support (`Hush` and `Mod Kit` are Claude Code only). In a terminal, run:

```text
codex plugin marketplace add V-Songbird/foundry
codex plugin add razor@foundry
```

Review and trust the plugin's hooks in `/hooks`, then start a new session.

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
/plugin update razor@foundry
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
| Installs never auto-update | You decide when a new release enters your workflow. |
| Antigravity installs copy the folder | Run `agy plugin install` again after pulling updates. |
| One codebase serves every host | Claude Code, Codex and Antigravity run the exact same tested commit. |

<details>
<summary>Updating a clone or marketplace added before November 14, 2026</summary>

Repository history was rewritten on 2026-11-14. If `git pull` or marketplace update fails on an older copy, remove that clone or marketplace entry. Then add `V-Songbird/foundry` again with the install steps above.

</details>

## Development

This repository publishes `.claude-plugin/marketplace.json` (Claude Code), `.agents/plugins/marketplace.json` (Codex), the six plugin submodule gitlinks, and `.github/workflows/validate-marketplace.yml`.

Clone with submodules and run any plugin's test suite locally with Node.js 22+ and Git:

```shell
git clone --recurse-submodules https://github.com/V-Songbird/foundry.git
cd razor
node --test tests/*.test.js
```

From the Foundry root, validate the catalogs and Antigravity packages:

| Command | What it checks | Expected output |
| --- | --- | --- |
| `claude plugin validate .` | Claude Code marketplace schema and entries | `Validation passed` |
| `agy plugin validate razor` | Antigravity root manifest and hook wiring | Validator pass report |

## Support

| You want to | Go to |
| --- | --- |
| Report a catalog issue | [Foundry issue tracker](https://github.com/V-Songbird/foundry/issues) |
| Report a plugin bug or feature request | That plugin's own GitHub issue tracker |
| Report a security vulnerability | Private email in that plugin's `SECURITY.md` (never open a public issue) |
| Read release notes | Each plugin's GitHub Releases page |

## License

MIT. See [LICENSE](LICENSE).
