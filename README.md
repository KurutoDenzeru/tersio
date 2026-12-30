![Banner](./docs/Banner.webp)

# ✂️ Tersio — Token Saver & Usage Tracker

[![npm version](https://shieldcn.dev/npm/@krtclcdy%2Ftersio.svg?variant=branded&size=xs&logo=npm)](https://www.npmjs.com/package/@krtclcdy/tersio)
[![node](https://shieldcn.dev/badge/node-%3E%3D20.12-22c55e.svg?variant=branded&size=xs&logo=nodedotjs)](https://nodejs.org)
[![npm downloads](https://shieldcn.dev/npm/dm/@krtclcdy%2Ftersio.svg?variant=branded&size=xs&logo=npm)](https://www.npmjs.com/package/@krtclcdy/tersio)
[![Build](https://shieldcn.dev/github/ci/KurutoDenzeru/tersio.svg?variant=branded&size=xs&logo=githubactions&label=Build)](https://github.com/KurutoDenzeru/tersio/actions)
[![MIT](https://shieldcn.dev/badge/license-MIT-2563eb.svg?variant=branded&size=xs&logo=opensourceinitiative)](./LICENSE)

Token saver & usage tracker for coding agents: Caveman, RTK, Ponytail, Headroom, pstack, CodeGraph, and a gain dashboard — one-command combos over one shared extension tree.


## 🎯 What this is, and why you would use it

Coding agents bill you per token. Three of the costs you never asked for:

- **Replies carry filler.** The same three sentences, plus a greeting, a hedge, a recap, and a "hope this helps".
- **Shell output is noise.** A failing test prints hundreds of lines to reach the four that matter.
- **The rules repeat every turn.** Your agent re-reads its instructions on every single turn.

Tersio installs into Oh My Pi, Pi, Pi-in-go, OpenCode, DeepSeek Harness, Codex, and Claude Code, and cuts those costs:

| Mode | What it does for you |
|---|---|
| 🪨 **Caveman** | Shorter replies. Answer first, filler gone, and code, commands, paths, and errors stay exact. |
| 🗜️ **RTK** | Condensed shell output, every signal kept. A failing test still names the test, the assertion, and the line. |
| 🧠 **Ponytail** | Leaner code. YAGNI: no feature, option, or abstraction nobody asked for, and the shortest diff that still works. |
| 🥔 **pstack** | Rigor mode. It applies a design principle when the moment fits, and owns the approach, the check, and the design. Opt-in, on its own switch. |
| 🍃 **Headroom** | Headroom shrinks tool output, file reads, and history. Opt-in; Tersio reads its savings and never turns it on for you. |
| 🕸️ **CodeGraph** | A local code graph of symbols, callers, and dependencies, so the agent asks for the blast radius of a change instead of reading whole files. On by default. |
| 🧩 **Combo** | One command sets Caveman, RTK, and Ponytail, at three strengths. |
| 📊 **Dashboard** | What you spent, per model and per day. |

## ⚡ Getting Started

All install paths in one table, with update and remove commands: [INSTALL.md](./INSTALL.md).

**Default** (macOS/Linux) — one line. Installs the CLI via npm, then runs the main installer (scope + Combo preset menus) in the same pass:

```bash
curl -fsSL https://github.com/KurutoDenzeru/tersio/releases/latest/download/install.sh | sh
```

**Windows** — one line, the same pass through PowerShell:

```powershell
irm https://github.com/KurutoDenzeru/tersio/releases/latest/download/install.ps1 | iex
```

Then run the CLI. Bare `tersio` opens a menu and asks which host to install into. Install one host directly, or let the host install the package itself:

| Host | Tersio install | Host-native install |
|---|---|---|
| [Codex](https://github.com/openai/codex) | `tersio install --host codex` | `codex plugin marketplace add KurutoDenzeru/tersio`<br>or `codex plugin add tersio@tersio` |
| [Claude Code](https://code.claude.com) | `tersio install --host claude` | `/plugin marketplace add KurutoDenzeru/tersio`<br>then `/plugin install tersio@tersio` |
| [OpenCode](https://opencode.ai) | `tersio install --host opencode` | `opencode plugin add @krtclcdy/tersio` |
| [Oh My Pi](https://github.com/can1357/oh-my-pi) | `tersio install --host omp` | `omp plugin install @krtclcdy/tersio` |
| [Pi](https://github.com/earendil-works/pi) | `tersio install --host pi` | `pi install npm:@krtclcdy/tersio` |
| [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) | `tersio install --host dsh` | `dsh plugin --profile web add npm:@krtclcdy/tersio` |
| [Pi-in-Go (PiG)](https://pi-in-go.dev) | `tersio install --host pig` | `pig install npm:@krtclcdy/tersio` |

One-off use without installing:

```bash
npm exec --yes --prefer-online --package=@krtclcdy/tersio@latest -- tersio install
```

### Requirements

| Need | Detail |
|---|---|
| Host | [OMP](https://github.com/can1357/oh-my-pi), [Pi](https://github.com/earendil-works/pi), [OpenCode](https://opencode.ai), [PiG](https://pi-in-go.dev), [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness), Codex, or [Claude Code](https://code.claude.com) — `tersio install --host <omp\|pi\|opencode\|pig\|dsh\|codex\|claude>` |
| Node.js | 20.12+ with npm. The installed bin starts with `#!/usr/bin/env node`, so the CLI needs Node.js even when Bun runs it |
| Bun | Optional. Preferred when on PATH, npm otherwise; also supplies SQLite in process |
| SQLite | Bun, Node 22.5+ `node:sqlite`, or the `sqlite3` binary on PATH |
| OS | macOS, Linux, or Windows, native (`install.ps1`). WSL works too, installed from inside it |

## 📊 Dashboard

`tersio dashboard` opens a local page (defaults to port `3456`, or `$TERSIO_DASHBOARD_PORT`) for usage, cost, tools, traces, and savings. Other pages cover Models, Providers, Costs, Carbon, Requests, Errors, Tools, and Projects.

**Quick start (Recommended)** is the place to see the whole setup workflow: the modes, the agents, and how one turn moves from prompt to output.

![Tersio Quick start dashboard](./docs/Quick%20Start.webp)

**Overview** shows spend, requests, tokens, cache rate, and the latest calls.

![Tersio Overview dashboard](./docs/Overview.webp)

## 🧪 Benchmarks

One model, `fireworks-nexus/deepseek-v4.1-flash-1214-flex`, five runs per prompt on prose and code, three per case on the agentic surface. Method: [docs/BENCHMARK.md](./docs/BENCHMARK.md).

| Case | Reply Δ% | Δ Net | Quality | Agentic Δ% | Wall Δ |
|---|---:|---:|---:|---:|---:|
| Base | 0 | 0 | 10/15 · 14/15 | 0 | 0 |
| Caveman `lite` | -8.7% | +930 | 11/15 | — | — |
| Caveman `full` | -4.3% | +1,085 | 10/15 | — | — |
| Caveman `ultra` | -6.5% | +576 | 10/15 | — | — |
| Caveman `megacave-lite` | +6.5% | +929 | 5/15 | — | — |
| Caveman `megacave-full` | +45.7% | +850 | 0/15 | — | — |
| Caveman `megacave-ultra` | +2.2% | +886 | 4/15 | — | — |
| Ponytail `lite` | +4.5% | -26,974 | 15/15 | — | — |
| Ponytail `full` | +4.0% | +9,420 | 13/15 | — | — |
| Ponytail `ultra` | +13.6% | -14,666 | 15/15 | — | — |
| pstack `on` | +8.7% | +3,543 | 12/15 | +98.3% | +46.0s |
| RTK `on` | -79.5% find, -10.5% grep | — | 3/3 | +15.9% | +2.0s |
| Headroom `on` | -94.9% payload | — | sentinel | — | — |
| CodeGraph `on` | — | — | 3/3 | -0.4% | -3.0s |
| Combo `lite` | +2.2% | +1,084 | 11/15 | +11.9% | 0.0s |
| Combo `balanced` | +6.5% | +1,264 | 12/15 | +25.1% | -5.0s |
| Combo `max` | -13.0% | +725 | 10/15 | +7.3% | -6.0s |
| Combo + Headroom `lite` | +2.2% | +1,084 | 11/15 | +8.0% | -2.0s |
| Combo + Headroom `balanced` | +6.5% | +1,264 | 12/15 | +28.6% | -4.0s |
| Combo + Headroom `max` | -13.0% | +725 | 10/15 | +19.4% | -5.0s |
| Combo + pstack `lite` | -2.2% | +4,703 | 9/15 | +51.7% | +6.0s |
| Combo + pstack `balanced` | +2.2% | +4,872 | 9/15 | +53.2% | +19.0s |
| Combo + pstack `max` | -8.7% | +4,319 | 10/15 | +48.0% | -6.0s |
| Combo + CodeGraph `lite` | +2.2% | +1,084 | 11/15 | +30.8% | +21.0s |
| Combo + CodeGraph `balanced` | +6.5% | +1,264 | 12/15 | +11.1% | -5.0s |
| Combo + CodeGraph `max` | -13.0% | +725 | 10/15 | +38.0% | 0.0s |
| Combo + Headroom + pstack `lite` | -2.2% | +4,703 | 9/15 | +54.8% | +7.0s |
| Combo + Headroom + pstack `balanced` | +2.2% | +4,872 | 9/15 | +55.6% | +4.0s |
| Combo + Headroom + pstack `max` | -8.7% | +4,319 | 10/15 | +73.7% | -8.0s |
| Combo + Headroom + CodeGraph `lite` | +2.2% | +1,084 | 11/15 | +19.5% | +1.0s |
| Combo + Headroom + CodeGraph `balanced` | +6.5% | +1,264 | 12/15 | +7.4% | -11.0s |
| Combo + Headroom + CodeGraph `max` | -13.0% | +725 | 10/15 | +41.2% | +11.0s |
| Combo + pstack + CodeGraph `lite` | -2.2% | +4,703 | 9/15 | +60.1% | 0.0s |
| Combo + pstack + CodeGraph `balanced` | +2.2% | +4,872 | 9/15 | +34.7% | -6.0s |
| Combo + pstack + CodeGraph `max` | -8.7% | +4,319 | 10/15 | +72.0% | +5.0s |
| Combo + all `lite` | -2.2% | +4,703 | 9/15 | +49.7% | -4.0s |
| Combo + all `balanced` | +2.2% | +4,872 | 9/15 | +35.7% | -4.0s |
| Combo + all `max` | -8.7% | +4,319 | 10/15 | +31.2% | -1.0s |

Base: 46 reply tokens, 9,223 total, 10 of 15 on prose; 772 reply tokens, 124,616 total, 14 of 15 on code; 105,117 tokens at 37.0s on the agentic fixture (3 runs). Agentic rows rest on 3 runs, so read them as smoke tests; no bill savings are claimed. `CodeGraph` was on in every agentic run and `codegraph_explore` was called in 0 of them. Per-mode files: [Caveman](./docs/BENCH_CAVEMAN.md), [Ponytail](./docs/BENCH_PONYTAIL.md), [pstack](./docs/BENCH_PSTACK.md), [RTK](./docs/BENCH_RTK.md), [Headroom](./docs/BENCH_HEADROOM.md), [CodeGraph](./docs/BENCH_CODEGRAPH.md), [Combo](./docs/BENCH_COMBO.md), [Combo + Headroom](./docs/BENCH_COMBO_HEADROOM.md), [Combo + pstack](./docs/BENCH_COMBO_PSTACK.md), [Combo + CodeGraph](./docs/BENCH_COMBO_CODEGRAPH.md), [Combo + Headroom + pstack](./docs/BENCH_COMBO_ALL.md), [Combo + Headroom + CodeGraph](./docs/BENCH_COMBO_CODEGRAPH_HEADROOM.md), [Combo + pstack + CodeGraph](./docs/BENCH_COMBO_CODEGRAPH_PSTACK.md), [Stack](./docs/BENCH_STACK.md).

## 🔌 MCP

`tersio mcp` speaks the Model Context Protocol, so any MCP-capable client can read Tersio's data and set its modes mid-session. Nothing to run: the client starts Tersio when it needs it and stops it when done.

Add this entry under `mcpServers` in the client's MCP settings:

```json
{
  "mcpServers": {
    "tersio": {
      "command": "tersio",
      "args": ["mcp"]
    }
  }
}
```

For development, use an absolute Bun command with `args: ["/absolute/path/to/tersio/tersio.ts", "mcp"]`. A source checkout uses its own entry when creating an MCP registration, instead of another global installation. Existing server commands are preserved; restart the MCP server after changing one. This does not switch the installed agent extensions or an already running dashboard.

Your agent then gets seven tools:

| Tool | What it answers |
|---|---|
| `tersio_stats` | Requests, errors, tokens, and cost for a period. |
| `tersio_activity` | What Tersio changed, newest first. |
| `tersio_hosts` | Each agent, its version, and whether it reaches Tersio. |
| `tersio_sessions` | Recent sessions with model, tokens, and cost. |
| `tersio_modes` | The starting modes, shown or changed, for every agent or one. |
| `tersio_headroom` | Savings, live status, stored originals, and its own commands. |
| `tersio_codegraph` | Symbol search, callers, and blast radius from the CodeGraph index. |

Two resources answer without using a tool: `tersio://settings` and `tersio://hosts`.

## 🖥️ CLI

| Command | Purpose |
|---|---|
| `tersio install` | Install (user scope: all OMP sessions) |
| `tersio update` | Update the Tersio CLI. `--host <agent>` also refreshes that agent's extensions and add-ons (Caveman rule, Headroom, Ponytail) and reports a newer rtk release; no prompt is asked |
| `tersio doctor` (Defaults row) | `tersio doctor` prints the shared defaults and each agent's overrides, so a value's source is visible without reading the store |
| `tersio doctor` | Check each host, extension/plugin wiring, Ponytail, RTK, and OpenCode service health (`--fix` repairs, `--fix=<scope>` one scope, `--dry-run` previews) |
| `tersio dashboard` | Open the Dashboard (`--open`, `--export <file>`, `--port <n>` (defaults to `3456` or `$TERSIO_DASHBOARD_PORT`), `--currency <code>`, `--bind lan` for network reads; localhost by default) |
| `tersio mcp` | Start the Tersio MCP server on stdio (see [MCP](#-mcp)) |
| `tersio modes` | Read or set session defaults without a slash command; `--host <agent>` scopes the write |
| `tersio uninstall` | Remove extensions, registrations, the Ponytail plugin, and the `rtk.ts` OMP wiring (`--keep-ponytail` keeps Ponytail; `--remove-rtk` also removes that wiring, never the binary) |
| `tersio version` | Print version |

Flags: `--dry-run`, `--yes`/`-y`, `--verbose`, `--combo-default`/`--caveman-default`/`--rtk-default`/`--ponytail-default`/`--pstack-default`/`--headroom-default`/`--codegraph-default`, `--codegraph-sync <live\|5m\|15m\|1h\|manual>`, `--currency <code>` (usage/dashboard display currency; flag wins, then the dashboard's own default, then USD). Legacy `--doctor` / `--uninstall` forms still work.

`--bind lan` exposes dashboard data without authentication to the local network. State-changing requests are accepted only from the local machine and the dashboard's own origin. The dashboard prints LAN addresses at startup and a QR code for each address when stdout is a terminal and `NO_COLOR` is unset.

pstack is an adapted fork pinned in each Tersio release. `tersio update --host <agent>` installs that release's copy; newer upstream changes first need review and a new Tersio release.

## ⌨️ Commands reference

Mode switches live on their own commands; bare `/tersio` prints status. A switch also saves the default for the next session, while reopening a session restores the entries that session already carries. Every mode command, and every session start, prints the status line:

```
🧩 COMBO MAX: 🪨 caveman=ULTRA | 🗜️ rtk=ON | 🍃 headroom=ON | 🧠 ponytail=ULTRA | 🥔 pstack=ON | 🕸️ codegraph:ON
```

It is display-only — it never enters the model context, so it costs the session nothing.

| Command | Purpose |
|---|---|
| `/combo off\|lite\|balanced\|max\|status` | One preset for caveman, RTK, and Ponytail. pstack and headroom stay separate. |
| `/caveman lite\|full\|ultra\|megacave-lite\|megacave-full\|megacave-ultra\|off\|status` | [Caveman](https://github.com/JuliusBrussee/caveman) reply levels. Legacy `wenyan` names still work. |
| `/rtk on\|off\|status` | [RTK](https://github.com/rtk-ai/rtk) shell output. Exact bytes skip it. |
| `/ponytail off\|lite\|full\|ultra\|status` | [Ponytail](https://github.com/DietrichGebert/ponytail) code levels. |
| `/pstack on\|off\|status` | [pstack](https://github.com/cursor/plugins/tree/main/pstack) rigor mode. Opt-in; `normal mode` clears it. |
| `/headroom on\|off\|status` | [Headroom](https://github.com/headroomlabs-ai/headroom) compression. Opt-in; for OMP it compresses supported request payloads without replacing provider extensions. Tersio reads its savings and never installs it silently. |
| `/codegraph on\|off\|status` | [CodeGraph](https://github.com/colbymchenry/codegraph) code search. On by default on OMP, pi, PiG, and OpenCode; the sync interval is shared across agents. |
| `/tersio status [on\|off\|toggle]` | Active modes and combo level. `on`, `off`, or `toggle` shows or hides the footer status line and saves the choice for this agent. |
| `/tersio update <rtk\|caveman\|all> [--dry-run]` | Update add-ons. |
| `/tersio dashboard` | Open the dashboard. |
| `/tersio help` | This table. |

With RTK enabled, the OMP, pi, and PiG shell hooks block a command if RTK cannot check it or denies it. Commands that RTK identifies as unsupported run unchanged. If RTK is missing, these hooks block shell commands until it is available or RTK is switched off. Native tool results are filtered separately and only when a matching filter can reduce them.

## 🗂️ Files and backups

Shared, and identical for every host:

| What | Path |
|---|---|
| Session defaults | `~/.tersio/settings.json` — combo, caveman, rtk, ponytail, pstack, headroom, status line (`statusVisible`), and currency. `hosts.<agent>` overrides one agent; `inherit` restores the shared value |
| RTK binary | Not Tersio's: whatever `rtk` resolves to on `PATH` (or `~/.bun/bin`). rtk installs and updates it |
| Ledger and caches | `~/.tersio/usage.db` — usage rows, prices, scorecard, state, Headroom records, and layout. Local only |
| Activity log | `~/.tersio/activity.jsonl` — one line per change, as the Logs page reads it |
| Host scope | The same `usage.db` mirrors omp, pi, PiG, OpenCode, DeepSeek Harness, Codex, and Claude Code sessions, split by host and agent kind |
| Snapshots | `~/.tersio/backups/` — one hashed `.snap` each, fourteen kept, carrying `usage.db` whole |

The installer writes `<file>.bak` before it replaces a source. `tersio doctor --fix extensions` restores a damaged tree, and `doctor --fix registrations` drops retired or duplicate `config.yml` entries.

Settings → **Data** holds snapshots, the backup schedule, retention (7 days to Forever; older usage rows drop on the next sync; transcripts stay), and Reset behind Advanced. Restore saves the current state first, then copies the snapshot over the live files; delete never touches live data. Snapshots leave out omp's login database, and a restore never touches it. Both ask first, name what they change, and leave files outside the snapshot untouched. Reset confirms, clears the usage ledger, Trim-2 metrics, and RTK rows, hides the summary, and keeps transcripts, RTK history, and prices.

Active modes reassert after Ponytail's prompt block on every top-level turn, including after history compaction.

## 🛠️ Troubleshooting

**Ponytail or Combo command missing on OMP:** confirm `~/.omp/plugins/package.json` lists `@krtclcdy/tersio`, then run `tersio install`, restart OMP, and check `tersio doctor`. A damaged tree is repaired by `tersio doctor --fix extensions`.

**RTK missing:** rtk is part of Tersio, so `tersio install` installs it when no binary is found — rtk's own install script from a pinned rtk release on macOS/Linux, `winget` on Windows — then binds it, reading `~/.local/bin` even before your shell picks it up. If that install cannot run, it prints rtk's install page — [rtk-ai.app/docs/getting-started/installation](https://www.rtk-ai.app/docs/getting-started/installation/) — and finishes everything else.

**Headroom installed somewhere unusual:** point Tersio at the binary with `TERSIO_HEADROOM_BIN=/path/to/headroom`; the install and the routing both read it.

**Headroom dashboard port taken:** the durable proxy owns `8787`. An OMP session's Headroom dashboard never binds it: it always listens on `TERSIO_OMP_HEADROOM_DASHBOARD_PORT` (default `8790`). When that port is taken, the session runs without its own dashboard and compression is unaffected; it warns only when the holder is another program, not a sibling Tersio session.

**RTK savings and adoption:** the Gain numbers read rtk's own `history.db` (`%LOCALAPPDATA%\rtk` on Windows), so pi and OpenCode runs are already in them. The adoption row counts executed Bash calls from the omp and pi transcripts and OpenCode's v2 sqlite or pre-v2 JSON tree. The eligible list comes from `rtk rewrite`, cached per binary version. Native tool calls (`read`/`edit`/`eval`) and exact bytes bypass RTK.

**RTK update available:** `tersio update`, `tersio doctor`, and the dashboard report the version rtk upstream ships. Tersio installs rtk only when it is missing and never updates it; update rtk with its own installer.

## 🤝🏻 Contributing

Contributions are always welcome, whether you're fixing bugs, improving docs, or shipping new features that make the project better for everyone.

Check out [CONTRIBUTING.md](CONTRIBUTING.md) to learn how to get started and follow the recommended workflow.

## ⚖️ License

This project is released under the MIT License, giving you the freedom to use, modify, and distribute the code with minimal restrictions.

For the full legal text, see the [LICENSE](LICENSE) file.
