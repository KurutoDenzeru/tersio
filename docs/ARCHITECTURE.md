# How Tersio works

A plain-language tour of Tersio: what each part does, how you use it, and how the parts fit together.

## What Tersio is

Tersio is a small layer that sits beside your coding agent. It does not replace the agent. It adds
switches that change how the agent works, and it keeps a record of what the agent did.

Three kinds of switch:

- **A voice switch** changes how a reply reads. Caveman does this.
- **A size switch** changes how much code changes. Ponytail does this.
- **A tool switch** changes what the agent reads or runs. RTK, CodeGraph, Tokenfold, and pstack do
  this in different ways.

Every switch is optional. With every switch off, the agent runs as it would without Tersio.

## The parts

Tersio has two halves and two helpers.

- **The CLI** installs Tersio into an agent, updates it, and checks its health.
- **The plugin** runs inside the agent. It adds mode rules to each turn and watches the session.
- **The dashboard** is a local page that shows what the agents did and what they cost.
- **MCP** is a small server that lets other apps read the same numbers.

```mermaid
flowchart LR
  CLI["tersio install"] --> AGENT["your agent<br/>omp, pi, PiG, OpenCode, Codex, Claude Code, DSH"]
  AGENT --> PLUGIN["Tersio plugin<br/>adds mode rules each turn"]
  PLUGIN --> MODEL["the model"]
  AGENT --> FILES["session files"]
  FILES --> DB["usage store"]
  DB --> DASH["dashboard page"]
  MCP["tersio mcp"] --> DB
```

- **One release covers both halves.** The CLI and the plugin share a version.
- **The plugin starts no background service.** It runs only while the agent runs.
- **The agent owns its files.** Tersio reads them and never writes to them.

## How a mode works

A mode is one switch. When a mode is on, Tersio adds a short block of instructions to every turn.
The model reads that block with your request, so the reply or the work follows the mode.

```mermaid
sequenceDiagram
  participant U as You
  participant T as Tersio
  participant A as Agent
  participant M as Model
  U->>T: pick a mode
  T->>T: save it and update the session
  A->>T: a turn starts
  T-->>A: one block per active mode
  A->>M: your prompt plus those blocks
  M-->>A: reply or tool call
  A-->>U: answer
```

Two ways to turn a mode on, and they are different:

- **Saved default.** Set before a session starts. The block is there from the first turn.
- **Slash command.** Sent mid-session. The block is added when you send it.

Both paths add the same text. They differ in when the cost is paid. A saved default is in the prompt
from the start. A slash command arrives after the context has grown.

The status line shows what is on. Every mode command, and every session start, prints a line like
`🧩 Combo | 🪨 caveman:LITE | 🗜️ rtk:ON | 🍃 tokenfold:OFF | 🧠 ponytail:LITE | 🥔 pstack:OFF | 🕸️ codegraph:ON`.

## Caveman

Caveman makes replies shorter. It adds a rule about how to write: fewer words, same facts. Code, file
paths, commands, and error text stay exact, because those are what you copy.

```mermaid
flowchart LR
  U["your question"] --> T["Tersio adds the Caveman rule"]
  T --> M["model"]
  M --> R["short reply<br/>same facts"]
```

- **Six levels:** `lite`, `full`, `ultra`, and three `megacave` levels.
- **`lite`** keeps sentences and cuts filler.
- **`full`** keeps the short-sentence rule and cuts more.
- **`ultra`** cuts the most while staying readable.
- **`megacave`** answers in Classical Chinese, so its replies are short but fail an English keyword
  gate.

Caveman shapes the reply, not the work. It is measured on the prose surface, on fixed questions with
a keyword check.

## Ponytail

Ponytail makes code changes smaller. It adds a rule about size: do what was asked, reuse what is
already there, and skip features nobody asked for. It does not touch the reply style.

```mermaid
flowchart LR
  U["your request"] --> T["Tersio adds the Ponytail rule"]
  T --> M["model"]
  M --> C["small change<br/>fewer files touched"]
```

- **Three levels:** `lite`, `full`, `ultra`.
- **`lite`** builds what was asked and names a smaller option in one line.
- **`full`** adds the full rule set.
- **`ultra`** also asks the agent to question the request before building.

Ponytail is measured on the code surface, on fixed prompts with required names, and on the agentic
fixture.

## pstack

pstack adds design and checking rules. It asks the agent to plan before it edits, to check its own
work, and to stop at the requested scope. It is scored on quality, not on token size.

```mermaid
flowchart LR
  U["your request"] --> T["Tersio adds the pstack rules"]
  T --> M["model"]
  M --> P["plan, check, verify"]
  P --> R["change with proof"]
```

- **One switch:** `on` or `off`. It is opt-in.
- **`normal mode`** clears it, the same way other modes turn off.
- **A green suite with a wrong turn is a failure.** The gate reads the work, not only the test result.

## RTK

RTK sits between the agent and the shell. Before a command runs, RTK looks for a shorter form. After
it runs, RTK shortens the output that comes back, so the model reads less.

```mermaid
flowchart LR
  A["agent runs a command"] --> R["RTK rewrites it"]
  R --> S["shell"]
  S --> F["RTK shortens the output"]
  F --> A2["agent reads less"]
```

- **Two places it acts:** `grep` and `find` tool output, and one rewrite lookup before each Bash call.
- **It keeps what matters:** every match line, every failing test name, and the exit code.
- **Below 1,200 bytes it skips.** The lookup costs more than the filter saves.
- **Measured by a bench, not a session.** The fixtures are committed, so the byte ratios reproduce.

## CodeGraph

CodeGraph builds a map of your project: which names exist, who calls them, and what depends on what.
The map is stored in the project, and it stays current while you work.

The agent then asks the map what a change touches, instead of reading whole files.

```mermaid
flowchart LR
  F["your project files"] --> H["helper program<br/>watches and indexes"]
  H --> M["project map<br/>symbols and links"]
  A["agent"] -->|"what does this change touch?"| B["codegraph_explore"]
  B --> H
  H -->|"source and blast radius"| A
```

- **One download per machine.** Tersio fetches the official package once and keeps it under its own
  folder.
- **One tool by default.** `codegraph_explore` returns the source of the symbols you name, the call
  paths, and what else depends on them.
- **On by default** on omp, pi, PiG, and OpenCode. Codex, Claude Code, and DeepSeek Harness (DSH)
  reach it through MCP.
- **Sync modes:** `live` watches files, a timer checks on a clock, `manual` waits for you.
- **The heavy work stays out of the agent.** A helper program owns the map and the file watching.

## Tokenfold

Tokenfold compresses what the agent sends: tool output, logs, file reads, and JSON. Tersio bundles it:
one native archive per platform, downloaded once, checksum-verified, and run as a loopback proxy.

```mermaid
flowchart LR
  A["agent"] --> P["Tokenfold proxy"]
  P -->|"compressed request"| M["model provider"]
  M --> P
  P --> A
```

- **Tersio bundles it.** One native archive per platform, pinned to a version, downloaded on first use.
- **Tersio owns the route.** It records the endpoint each host had, points the host at the proxy, and puts it back on off.
- **One proxy per machine.** It listens on `127.0.0.1:8787` and forwards to the host's own provider.
- **No Python runtime.** The proxy and CLI are Rust binaries; the optional Select v3 worker is not used.
- **A compressed item leaves a marker.** Tersio can fetch the original through its retrieval path.
- **Measured from the proxy record,** not from the switch.

## Trim-2

Trim-2 works on long tool results. When a tool returns a lot of plain text, Trim-2 keeps the useful
part in the session and stores the whole text in Tersio's cache. The agent can ask for the original
by its short id.

```mermaid
flowchart LR
  T["tool returns a long text"] --> TR["Trim-2 keeps the useful part"]
  TR --> C["original stored by hash"]
  TR --> A["agent sees the short part"]
  A -->|"trim2_retrieve"| C
```

- **Not a mode.** It is an internal engine, not a switch in the status line.
- **The original is always kept.** Nothing is lost, only moved.

## Combo

Combo is a preset. One choice sets three modes at once: Caveman, Ponytail, and RTK.

```mermaid
flowchart LR
  C["/combo balanced"] --> V["Caveman full"]
  C --> P["Ponytail full"]
  C --> R["RTK on"]
```

- `lite` = Caveman lite, Ponytail lite, RTK on.
- `balanced` = Caveman full, Ponytail full, RTK on.
- `max` = Caveman ultra, Ponytail ultra, RTK on.
- pstack, Tokenfold, and CodeGraph are not part of a preset. They stay where you set them.

A stored per-mode default beats the preset. That is why a benchmark arm removes the stored keys so
the preset applies.

## Commands

Mode switches live on their own commands. Bare `/tersio` prints status.

| Command | What it does |
|---|---|
| `/combo off\|lite\|balanced\|max\|status` | One preset for Caveman, RTK, and Ponytail. |
| `/caveman <level>\|off\|status` | Caveman reply levels. |
| `/rtk on\|off\|status` | RTK shell output. |
| `/ponytail <level>\|off\|status` | Ponytail code levels. |
| `/pstack on\|off\|status` | pstack rigor mode. |
| `/tokenfold on\|off\|status` | Tokenfold compression. |
| `/codegraph on\|off\|status` | CodeGraph code map. |
| `/tersio status [on\|off\|toggle]` | Show or hide the status line. |
| `/tersio update <rtk\|caveman\|all>` | Update add-ons. |
| `/tersio dashboard` | Open the dashboard. |
| `/tersio help` | The command table. |

## MCP

`tersio mcp` is a small server that speaks the Model Context Protocol over stdio. Any compatible
client can read Tersio's numbers and set saved mode defaults.

```mermaid
flowchart LR
  C["MCP client<br/>Claude Code, Codex, an editor"] --> S["tersio mcp"]
  S --> DB["usage store"]
  S --> SET["settings.json"]
```

- **No daemon, no port, no token.** The client starts the server.
- **Same store as the dashboard.** A dashboard figure and an MCP figure are the same figure.
- **The write path matches Settings.** A mode change lands in `settings.json` and the activity log.
- **The entry belongs to the host.** `tersio install` writes it; the server does not.

## Dashboard

The dashboard is a local page at `127.0.0.1:3456`. It reads the agent session files into one usage
store, then shows that store.

```mermaid
flowchart LR
  OMP["omp, pi, PiG session files"] --> SYNC["sync"]
  OC["OpenCode messages"] --> SYNC
  SYNC --> DB["usage store"]
  DB --> API["local server"]
  API --> PAGES["Overview, Costs, Tools,<br/>Sessions, Benchmarks"]
  SET["settings.json"] --> API
```

- **One store feeds every page.** Overview, Models, Providers, Costs, Requests, Errors, Traces, Tools,
  Projects, and Benchmarks read the same data.
- **The server syncs before it reads.** A short throttle keeps a page current without rereading every
  transcript on each poll.
- **Agent files stay agent-owned.** Tersio reads them and never writes to them. Reset statistics
  writes a watermark, not a delete.
- **Settings changes go through the dashboard's controls.** They write saved defaults, layout, and
  update preferences.
- **The Benchmarks page reads the result files in `docs/BENCH_*.md`.** Every number on the page comes
  from those files, so the page cannot claim a figure the docs do not carry.
- **Per-request savings have a defined baseline.** Requests compare the recorded cost with the same
  request's cache-read tokens at the full input rate. That is an estimate, not a bill.

## Install, update, and health

```mermaid
flowchart LR
  I["tersio install"] --> T["one tree per agent"]
  T --> D["tersio doctor"]
  D -->|"ok"| RUN["agent loads Tersio"]
  D -->|"broken"| FIX["doctor --fix"]
  FIX --> D
```

- `tersio install` writes one tree per agent and one manifest. A second copy of the same file is a
  bug.
- `tersio doctor` checks the install and names what is wrong.
- `tersio update` reads the npm registry and the GitHub release feed, then takes the newer one.
- `tersio uninstall` removes Tersio's files and leaves your project maps and the downloaded CodeGraph
  package in place.
- `tersio upstream` compares the vendored mode texts with their upstream pins. It is an engineering
  check, not a daily task.

## Limits

- **The plugin runs only while the agent runs.** There is no background service.
- **Prompt blocks append.** A mode replaces its own block; it cannot rewrite another mode's text.
- **Tokenfold compression is best effort.** Some traffic skips the proxy.
- **CodeGraph covers the languages its upstream package reads.** Tersio adds no language rules.
- **A mode's cost is paid on every turn.** A saved default is in the prompt from turn one, so the
  session total grows even when the replies get shorter.
- **Benchmarks compare one setup at a time.** A different model, agent, or harness is a different
  experiment, so do not compare results across them.
