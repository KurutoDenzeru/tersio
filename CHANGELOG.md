## Unreleased

### Added
- **Trim-2 also trims OpenCode and DeepSeek Harness tool results.** Each session uses its last user ask as the query, and the per-host default and dashboard metrics work like Pi and OMP's.
- **`tersio doctor` proves Headroom compresses.** A new `headroom-effect` row sends a fixed log payload through the local proxy and fails if tokens do not drop or the FATAL line is lost. It is skipped, never failed, when Headroom is off or the proxy cannot answer. A `rtk-duplicate-hook` warning names the old `~/.omp/agent/extensions/rtk.ts` when it runs beside Tersio's own RTK hook.
- **`bun run bench:agentic`.** An omp A/B runner for the agentic surface in `docs/BENCHMARK.md`: base against Tersio on a clone with one injected bug, with medians and spend. `--conditions` adds arms with Caveman and Ponytail at `full` or `off`, or with Headroom off. It starts only with `--yes`.

### Changed
- **OMP's Headroom dashboard always listens on `8790`** (or `TERSIO_OMP_HEADROOM_DASHBOARD_PORT`), never on the proxy port `8787`, so starting the shared proxy no longer moves it.
- **`/tersio update` no longer replaces Ponytail.** Upstream now ships JavaScript only, and its tarball overwrote the TypeScript copy Tersio loads. Ponytail updates arrive with Tersio releases.
- **Smaller prompt overhead.** The RTK guidance injected each turn is about 80% shorter (2,175 to 476 characters), and the MCP tool list is about 40% smaller (4,662 to 2,787 characters). `tersio_modes` now points to `tersio://settings` for the session-only Headroom note.

### Fixed
- **Claude Code receives CodeGraph mode guidance.** Its plugin injects the CodeGraph block when the mode is on, and its MCP bundle serves the search.
- **A linked OMP plugin is never overwritten.** `tersio install`, `doctor --fix`, `update` and the in-session Caveman update no longer write into a source checkout or replace its link with the npm copy.
- **OMP gets one rtk hook.** Install and `doctor --fix` no longer create `~/.omp/agent/extensions/rtk.ts`, which doctor then reported as a duplicate; a generated copy is removed.
- **A second OMP session no longer warns about port 8790** when another Tersio session holds it.
- **Windows: tersio update works for a bun install, and the Codex hook no longer crashes** when `tersio` is an npm `.cmd` shim.
- **`tersio update --host` no longer re-runs rtk's install script.** rtk updates itself; Tersio installs it only when missing, from the installer at a release tag instead of `master`.
- **`tersio update` fails when the global install fails.** It used to print "Done" and exit 0; it now exits 1 before refreshing any agent, so the dashboard and `doctor --fix cli` report the failure.
- **`tersio uninstall` shows everything it removes.** The OMP preview lists `extensions/rtk.ts`, and the menu no longer offers an "RTK binary" choice that removed nothing.
- **Session defaults are saved even when the OMP plugin install fails** and the add-ons fall back to the agent folder.
- **`tersio update` keeps your own `codegraph` command.** It replaces `~/.local/bin/codegraph` only when the link points into a CodeGraph bundle folder.
- **`tersio doctor --fix headroom` no longer mistakes OMP's own Headroom children for a stranger.** A pid list left at `~/.tersio/headroom-session-children` by a pre-release build kept every session child unregistered, so the proxy start refused with "a headroom proxy is already running on another port". The next OMP session replaces that file, and a Headroom child whose OMP process has died is stopped.
- **Headroom no longer flattens tool descriptions.** Its compressor collapses every run of whitespace in a tool description, newlines included, which squashed the multi-line syntax of omp's `edit` tool; the model then wrote malformed edits (7 failed first edits in 6 runs, against 0 with Headroom off) and spent a turn retrying. The session gateway now returns the tool schemas exactly as sent. Messages are still compressed.
- **One Headroom child per OMP process.** A subagent used to start its own Headroom proxy (about 500 MB) and a second dashboard listener on the fallback port. Sessions in one process now share a single child, and the last one to leave closes it.
- **A failing `rtk rewrite` no longer blocks your command.** A timeout, crash or unexpected exit code leaves the bash command as typed. Only rtk's explicit deny (exit 2) blocks, and a missing rtk binary still does.
- **The dashboard no longer crashes or leaks files.** A malformed `%` in the session `file` parameter answers 404 instead of throwing. The session and entry routes read only files inside the agent session folders; any other path gets 403, symlinks included. A missing session file is now a 404. `/health` reports the `TERSIO_HOME` you set.
- **Old plugin dependencies are really dropped.** `tersio install` removed `tersio-omp` and `oh-my-pi-token-saver` from the plugin's `package.json` only in memory when the version was already current; it now saves the change.
- **`tersio upstream --md` reports a write failure** and exits 1 instead of printing a report path that was never written.
- **Usage reports pick up new transcripts again.** A cached snapshot no longer hides rows from a due sync, and cached time ranges expire after five minutes.
- **A state migration no longer loses keys.** The old `state` row or file is removed only after every key is stored, and an older reset timestamp moves into the usage store instead of being dropped.
- **A transcript that cannot be read no longer erases the rows already stored for it.**
- **Concurrent OMP sessions share one Headroom child more safely:** a dead child gets one replacement, a new child waits for the old one to finish closing, and one session turning its dashboard off no longer closes it for the others.
- **Headroom children left by a dead OMP session are waited for, then force-killed after a grace period,** before a new child starts, including when the port is fixed. A reused owner pid (Linux) is no longer taken for the session, and a child that cannot be identified keeps its registry entry.
- **A failed route write rolls back the failing endpoint too,** and a refused route record no longer lingers in memory.
- **`doctor --fix headroom` treats a config it cannot read as routed.** The `headroom-effect` probe requires a reported transform. When Headroom is on and its proxy answers, each doctor run adds one entry to Headroom's request log; the probe is skipped without Headroom or when the proxy cannot answer.
- **Headroom no longer force-kills the wrong process or drops another session's route.** A stale OMP Headroom child is force-stopped only if its pid still has the start time recorded at registration, a failed route save restores only its own host's entry, and sibling OMP sessions share the Codex websocket guard so one leaving doesn't re-enable it for the others.
- **A legacy reset timestamp now migrates into the usage store `TERSIO_USAGE_DB` points at,** and a migration that could not write is retried instead of dropped for the session.
- **MCP cancel reaches queued calls.** A cancel for a tool call still waiting behind another one now stops it before it starts.
- **Dashboard currency follows the latest pick.** `/settings` reports the currency most recently saved from the picker, and a pick made while browser storage is blocked is no longer overwritten by the server default.
- **`tersio update` fails when the CodeGraph runtime update fails.** It no longer reports success after a CodeGraph error.
- **`tersio update` keeps a `codegraph` link made by the upstream installer.** It replaces `~/.local/bin/codegraph` only when the link points into Tersio's own bundle folder, including when `TERSIO_HOME` is relative.
- **Dashboard traces under `$DSH_HOME` open.** Session transcripts under a relocated DeepSeek Harness home are now allowed.
- **Saving the sync target keeps your passphrase.** A blank passphrase field used to erase the saved one, so the next backup failed and earlier backups could not be opened without retyping it. Blank now keeps it, like the other secrets.
- **MCP cancel works.** Cancelling a slow `tersio_codegraph` or `tersio_headroom` call now stops it at once instead of waiting until it finished. A cancel names only the request with the same id type: `1` and `"1"` are different requests.
- **Dashboard `/export` links no longer hang**; they open the dashboard. `/health` runs each tool's `--version` once, so it answers about half a second faster with Headroom installed.
- **A malformed `settings.json` is refused, never replaced**, and a save changes only the keys you chose.
- **Uninstalling one agent keeps the other agents' settings**, and declining an uninstall changes nothing.
- **Backups no longer copy omp's login database**, and every snapshot is readable only by you. A restore never touches that database.
- **Headroom keeps each agent's own upstream across restarts**, and refuses to start when two agents need different ones.
- **Install and doctor delete only files Tersio shipped.**
- **Codex hooks and OMP plugins from other tools survive** a malformed file or a shared hook group.
- **DeepSeek Harness runs `rtk_run` in the session directory**, not in your home.
- **Claude's RTK hook follows the resolved setting**, including `inherit` and `doctor --fix`.
- **Claude and Codex usage is counted once per response.** The next sync re-reads transcripts, so totals can drop.
- **Retention holds** when an old session grows, and transcripts past the first 2,000 are counted.
- **`tersio update` from a source checkout installs nothing** and says how to update.
- **OpenCode sessions keep their own modes**, and a finished subagent no longer stops CodeGraph for its parent.
- **OpenCode and DeepSeek Harness installs fail loudly** when nothing was mounted.
- **Trim-2 and the OpenCode hooks work on Node 20.**
- **Dashboard cost shares are right for totals under $1.**

## v2.25.30

### Added
- **LiteLLM gateway option.** `tersio litellm` can run a local LiteLLM middleman that shrinks prompts through Headroom. One rule picks the shrinker per message — Tersio, the middleman, or nobody — on every host, and the default stays Tersio. Thanks to @FrancoStino (#126).

### Fixed
- **Headroom starts beside static OMP routes.** A Pi start no longer blocks on OMP files alone; only a real upstream clash blocks it.

## v2.25.26

### Changed
- Tags now publish to npm automatically. The tag job proves the GitHub run identity to npm, so no stored token lives in the repository. The manual dispatch still packs a dry run without a release.

## v2.25.25

### Added
- **Headroom in OMP now works for one chat at a time.** Type `/headroom on` and Tersio starts a private helper on your machine. The helper shrinks what OMP sends and leaves your saved OMP settings unchanged. Thanks to @FrancoStino (#122).
- **Trim-2 now trims tool output inside Tersio.** Large tool results in pi and OMP keep the lines that answer your current ask. Tersio drives the upstream Caveman 5.1.0 trim-2 engine through a sidecar binary. Original tool output is cached in the Tersio cache by SHA-256; `trim2_retrieve` returns it.

### Changed
- **Tersio no longer sets up or restores old permanent Headroom routes in OMP.** Undo an old route first, then turn on the one-chat version. Thanks to @FrancoStino (#122).

### Fixed
- **The dashboard moves to a new address after a clash.** Tersio shows you the new address when Headroom needs the old spot. Health checks and settings repairs now report a problem and do not stop Tersio. Thanks to @FrancoStino (#122).
- **The Caveman rule label tracks the newest release again.** The pin moves to v5.1.0. The three tracked bodies stay byte-identical from v4.1.0 to v5.1.0, so no mode text changes. A `tersio update` run now advances the recorded tag when the bodies already match the newest release. The plan line no longer reports the old tag as up to date. The upstream check also accepts a Caveman release with no `caveman.skill` asset, which upstream stopped shipping after v4.1.0.

## v2.25.24

### Added
- `tersio mcp --dashboard` serves the dashboard on loopback beside stdio MCP. A bind failure warns and leaves MCP running, and `--port` now defaults to `$TERSIO_DASHBOARD_PORT` or `3456`. Thanks to @FrancoStino (#113).
- Monthly Dependabot updates for the Bun dependencies and the GitHub Actions.

### Changed
- **A busy dashboard port is now a reported failure.** The server listens on the requested port only, instead of walking up to ten ports. Thanks to @FrancoStino (#113).
- **Headroom routes OMP roles and fallbacks when the mode turns on**, not on their first request. `pstackDefault`, `headroomDefault`, and `codegraphDefault` stop depending on the Combo preset, so a stored one survives a preset change. Thanks to @FrancoStino (#113).

### Fixed
- Embedded dashboard doctor repairs run in a forked child, so MCP stdout stays valid JSON-RPC while the repair output is collected. Thanks to @FrancoStino (#113).
- Headroom no longer aborts a request for an API it cannot proxy, and an `x-headroom-base-url` header must match the real upstream before it counts as routed. Thanks to @FrancoStino (#113).

## v2.25.23

### Added
- **CodeGraph integration**, a new third-party surface beside the shipped modes. Tersio installs the upstream bundle into its own cache and answers symbol search, callers, and blast radius from the agent session, the CLI (`tersio codegraph status|init|sync|explore`), the MCP server, and the dashboard. The full upstream CLI is linked as `codegraph`, and the install asks before enabling it on a host. CodeGraph's own telemetry stays off wherever Tersio runs it. Thanks to @FrancoStino (#111).
- **CodeGraph answers every host that carries the mode.** DSH and Codex reported a hardcoded `off` while the stored default was already `on`, so the bar and status line disagreed with the setting. Both read the stored default now, DSH offers a CodeGraph row in its popover, and Codex answers `/codegraph on|off|status`. The README command table lists `/codegraph` beside the other switches.
- **Share usage hands the card to the OS share sheet**, so the image arrives as an attachment instead of text alone. The PNG travels as a real `File` through `navigator.share`, the only channel that carries bytes; a plain intent URL accepts text and a link only. One Share button replaces the X, Reddit, and LinkedIn buttons, because the sheet lists whatever the machine has installed. A platform without file sharing falls back to the clipboard with a note to paste.

### Changed
- The Headroom proxy starts inside tighter bounds. Telemetry and the anonymous upload beacon are off, the eager preload that loaded Magika and eight tree-sitter parsers at startup is skipped, and the two compression caches are capped at 16MB and 50 sessions instead of 64MB and 500. A saved `--telemetry` is stripped from the deployment flags, because headroom maps that flag onto `HEADROOM_TELEMETRY=on` after it reads the environment, so the environment alone could not win. Measured idle, the proxy falls from 443MB to 408MB.
- `.bun-version` follows the local Bun, 1.4.2 to 1.4.5. CI and the release workflow both pin it, so the lockfile is frozen against the runtime that builds it.
- The dashboard's dependencies move up: `lucide-react`, `react-resizable-panels`, `shadcn`, `@types/react`, `oxlint`, and `vite`, with their transitive trees.
- `.config/actionlint.yaml` is gone. It was a stale copy of `.github/actionlint.yaml`, which is the path actionlint reads, and nothing referenced the duplicate.

### Fixed
- A stopped Headroom proxy takes its worker pool with it. Headroom runs image compression in a spawned subprocess, and a stop that signalled only the proxy reparented that worker to init, where it kept its ONNX models for the life of the machine. On this machine 41 such strays held 2.4GB. The stop now reads the process tree before it signals anything, stops the proxy first, then the workers. A start reclaims any worker left with no proxy running, so a pool orphaned by an earlier stop cannot outlive the next one.
- The share card printed its first month twice. Column zero opens on the Sunday before the window, so it usually catches the tail of the month before, and that month earned a label for a column it barely reached. A month needs its own first week inside the grid now, which leaves the twelve months a year actually holds.
- CodeGraph no longer wedges or collides under load. Every worker request carries a deadline, so a worker that stops answering fails the call instead of holding the turn open. Syncs take a cross-process lock, because two agent processes on one repository were two SQLite writers and SQLite answered that with `disk I/O error`. Callers are capped at the source instead of crossing the worker boundary to be dropped. Status files whose writer is gone are reclaimed on the write path, so one file per session no longer accumulates.


### Security
- `SECURITY.md` now states what the ledger holds, what leaves the machine, and where the legal duties sit. The ledger stores an absolute transcript path, so it names you; the file is `0600` from the first schema open instead of inheriting the umask. Four outbound requests are named: a currency lookup, a price refresh, install and update, and a Sync target you configure yourself. The declaration places controller duties with whoever runs the machine, because no personal data reaches the maintainers and no processing agreement is offered.

## v2.25.22

### Added
- `/tersio status on|off|toggle` shows or hides the footer status line and saves the choice as that agent's default (`statusVisible` in `~/.tersio/settings.json`, shared key or `hosts.<agent>`). The line is on unless a stored value says otherwise. The Claude, Codex, and dsh surfaces are unchanged. Thanks to @chxrlie (#109).
- The Costs page reads actual cost against an unoptimized baseline, and names what prompt caching and Headroom compression saved. Thanks to @FrancoStino (#108).

### Changed
- The snapshot list groups by age: `Today`, `Yesterday`, `This week`, `This month`, `This year`, then the year itself, and each row carries its age in words (`today`, `yesterday`, `3 days ago`, `a week ago`, `2 months ago`, `a year ago`). A list of raw stamps made a week-old file and a year-old file read alike.
- The snapshot list pages eight at a time with a shadcn `Pagination` footer, so a long history reads a page instead of scrolling inside the card. Each page opens the age bucket its first row belongs to, and the footer states the visible range.
- Snapshots rotate by date instead of one flat cap. The newest 14 are kept, then the newest of each earlier day for 30 days, then the newest of each month for a year, then the newest of each year for 5 years. A run of restores used to drop every trace of last week within minutes, and a flat monthly cap dropped every trace of last year. `BACKUP_DAILY_DAYS`, `BACKUP_MONTHLY_MONTHS`, and `BACKUP_YEARLY_YEARS` name the three windows, and the Data pane states them.
- `tersio update` refreshes RTK through RTK's own installer, so one command covers every component Tersio manages. Tersio still writes no update logic of its own. Thanks to @FrancoStino (#108).
- The dashboard listens on port `3456` by default, or `$TERSIO_DASHBOARD_PORT`, so a bookmark survives a restart. A busy port walks up to ten ports before the start fails. Thanks to @FrancoStino (#108).
- Headroom routes every omp model a role or a fallback chain names, not only the default one. A provider with no block gets one built from omp's model cache. Thanks to @FrancoStino (#108).

### Fixed
- Every pi extension loads again. `codex-state.ts`, `claude-state.ts`, and `claude-plugin.ts` walked to a package root at import time, and the pi tree has no `package.json` above it, so `/tersio`, `/headroom`, and the rtk filter each failed with `package root not found`. The walk now runs on first use.
- The pi Ponytail package loads again. `ponytail-instructions.ts` imported `../../shared/utils.ts`, which sits outside the package pi copies, so `/ponytail` failed with `Cannot find module`. The helper is now local to that package.
- A regression test installs into an empty home and imports each pi entry, so a parent import or an import-time root walk fails the suite instead of pi's startup.
- `tersio install` keeps `omp-plugins.lock.json` level with the installed version, so `omp plugin doctor` no longer reports version drift. Thanks to @FrancoStino (#108).
- Gemini Antigravity clients use the proxy root beside Anthropic, instead of the OpenAI `/v1` path. Thanks to @FrancoStino (#108).

## v2.25.20

### Added
- INSTALL.md and README.md now name Claude Code's own install route: `/plugin marketplace add` then `/plugin install`. The Tersio CLI route follows it as the one that adds RTK and Headroom.
- The dashboard's Latest requests, Requests, and Traces tables carry an Agent column: each harness's brand mark and name, sortable and searchable like the other cells.
- Mode switches now save the next session's defaults. `/combo`, `/caveman`, `/rtk`, `/ponytail`, `/pstack`, `/headroom`, and the stop phrases write the current state to the host section and the shared defaults, so a new session starts where the last one ended.
- Claude Code now ships Tersio's MCP server in the plugin bundle, so Headroom recovery and stats tools are reachable from Claude. The host check reads the bundled `.mcp.json` instead of assuming the plugin carries one.
- The Claude plugin carries pstack's playbooks, skills, principles, and references, and prints the absolute skill directory in the injected rule.
- Claude slash commands gain `/tersio:update` and `/tersio:help`.
- Claude mode stop phrases (`normal mode`, `stop caveman`, `caveman off`, `stop ponytail`, `ponytail off`, `pstack off`) turn the matching modes off and tell the model that earlier rules no longer apply.
- Claude transcript traces now render turns, one model span per request, and tool spans with their results.

### Fixed
- `test/cli/claude-hook.test.ts` keys its fake filesystem on one separator, so the Windows runner reads the same paths the hook builds. A Claude mod may not import `node:path`, and the fake map kept backslashes.
- The menu layout tests pin the update feed. A publish that lands before `npm view` catches up made `dist/tersio.js` print an update prompt instead of the menu, and seven captures failed on a clean tree.
- `tersio uninstall --host claude` unwraps Headroom's Claude route instead of restoring the OMP gateway and leaving Claude pointed at a stopped proxy.
- Claude's RTK toggle now adds or removes the `rtk hook claude` entry in `~/.claude/settings.json`; the stored preference was previously a label only.
- The Claude plugin reads `TERSIO_HOME` and `CLAUDE_CONFIG_DIR` instead of assuming `~/.tersio` and `~/.claude`.
- The host menu no longer lists a disabled “Claude Code — Coming soon” entry beside the real host.
- Headroom routes Anthropic-compatible providers at the proxy root and OpenAI providers under `/v1`. Thanks to @FrancoStino (#102).
- The bun hand-off probe allows 10s instead of 2s. Under load the probe timed out, the CLI read that as a broken bun, stayed on node, and the runtime test failed with no stated cause.
- The error icons render again. lucide 1.70 renamed `circle-alert` to `circle-exclamation-point` and `triangle-alert` to `triangle-exclamation-point` and dropped both old keys, which eleven files still named; a missing name falls back to a question-mark glyph, so the build stayed green.
- `happy-dom` moves to 21.0.4 for CVE-2026-33943, a high-severity advisory where an unsanitized import alias reached host code. A devDependency, so the shipped bundle is unchanged.

### Changed
- The bare `tersio` launch shows a spinner while its six-hour update cache refreshes from npm and GitHub, and prompts a yes/no CLI update when one is pending. The update row then tucks the installed agents under an `AI agents` choice like Uninstall. The submenu updates all agents or one, and marks outdated hosts with their version. The update plan labels `RTK binary` and `Headroom binary`, omits `latest unknown`, and drops the duplicate closing Tersio line.
- Doctor and the Settings diagnosis list each agent's own version instead of the Tersio package version. A host whose agent binary is absent dims and stops hovering; the install badge carries the state, so the redundant “not installed” and leftover-file lines are gone.
- Doctor no longer reports a per-host Headroom route or the shared proxy endpoint. The Headroom binary row stays.
- The Headroom proxy no longer loads its Kompress ONNX model at startup. Footprint falls from about 600MB to 274MB and threads from 23 to 9, measured on the same machine. The cheaper engines still run every turn: Code-Aware AST compression, the compression cache, and CCR, which between them carried the work; one of 131 learned routing patterns had used the model. A deployment that passes `--enable-kompress` keeps it.
- The dashboard ships the 97 Lucide icons it names instead of all 2,029, cutting the bundle every user downloads from 2,616 kB to 1,964 kB, and from 872 kB to 705 kB gzipped.
- Carbon moves from Usage to the Insights group in the dashboard rail, above Tools and Projects, because it reads as an impact figure rather than a usage one. The section id and the `f` hotkey are unchanged.

### Removed
- `date-fns` and `simple-icons` leave the dashboard workspace. Neither had a single import; together they cost 52MB of installed tree and nothing in the bundle.

## v2.25.19

### Added
- Tersio registers its Codex prompt hook in `~/.codex/hooks.json`, beside rtk and headroom. Current Codex removed plugin-declared hooks, so the copy inside the plugin never ran and a literal `/combo lite` reached the model. Uninstall removes only Tersio's entry.
- `/headroom on|off|status` is now a Codex slash command, with its own prompt file and `$headroom` skill. It stores the same `headroomDefault` the CLI writes and says the endpoint route applies at install or from the dashboard switch, because moving the route needs the running proxy.
- A literal `/combo lite` answers in Tersio's prompt hook instead of the model: the mode applies and the command returns before a turn starts, with no network round trip.
- Codex's prompt hook returns a `systemMessage` on every turn: the same `🧩 LITE | 🪨 caveman:LITE | …` combo line the DSH bar and the CLI print. Codex Desktop exposes no plugin status bar, so the hook result is the surface.
- `/combo help` lists the presets and changes nothing.
- Codex is now a Tersio host: `tersio install --host codex` materializes a local marketplace and installs the portable plugin with its bundled MCP server. A prompt hook applies literal `/combo`, `/caveman`, and `/ponytail` commands and keeps those modes active for the session; per-mode skills expose `$combo`, `$caveman`, `$ponytail`, `$pstack`, `$rtk`, and `$tersio`, with `/prompts:*` fallbacks. Codex rollout sessions feed every dashboard page with requests, models, providers, API, payloads, errors, tools, real working-directory projects, and separate traces. Headroom routes Codex through its own `init codex` / `unwrap codex` commands and the dashboard detects CLI and desktop installs on macOS, Windows, and Linux; RTK remains out of the Codex v1 surface.

### Changed
- The upstream **Agent copies** chart labels each row with the agent's own mark instead of its name, so six agents fit without a wide axis. The caption and the chart's accessible name still spell every agent out.
- The Caveman pin moves to v4.1.0. All three tracked rule bodies are byte-identical between v4.0.1 and v4.1.0, so no mode text changes; the pin only clears the stale badge. Caveman 4.1.0's two action items target its own proxy config and `caveman-compress`, neither of which Tersio writes.
- `tersio install --host omp` rewrites the OMP manifest pin when `node_modules` already matches, so `omp plugin doctor` no longer reports version drift. Thanks to @FrancoStino (#97).
- A blocked Codex command now prints the combo line under its confirmation, because Codex renders only `reason` and drops `systemMessage`.
- Headroom's Codex route writes `openai_base_url` with the `/v1` path, so Codex upgrades `ws://…/v1/responses`. A root URL answered 403 on the WebSocket upgrade before every turn fell back to HTTPS, which read as an error on each run.
- The Codex install now says that its prompt hook needs one approval in `/hooks`. Codex skips a hook whose recorded trust hash no longer matches, and the install re-adds the plugin, so a literal `/combo lite` reaches the model and reports the slow path instead of answering.
- A quick start drawer now holds its header and footer on the same skeleton as its body. Install and Update were reachable while the first read was still in flight, and headroom and rtk defaulted to "not installed" until health answered, so the footer offered Install for a tool that was already there.
- The canvas mode badges for caveman, pstack, Ponytail, RTK, and Headroom now carry the version, tinted green when it matches the newest upstream the last check saw and orange when it is behind. An unmeasured check stays gray instead of claiming either, and the tooltip names both versions.
- The dashboard harness badge shows the version alone, shortened to the release, and the Headroom drawer names the install option: `durable` or `routed`. DeepSeek Harness gained a version badge: `/health` asked the PATH wrapper, which is a stub that exits before answering, so the probe now prefers the desktop app's own CLI and reports `0.2.2-rc.1` instead of nothing.
- The Ponytail rules load from the package's `extensions/ponytail/skills` when the module sits in `dist/`, which the build never copies skills into. Every emitted CLI used to report the broken-install stub instead of the real rules.
- The Codex prompt hook reads `session_id` from its payload, so a mode command applies to the session that sent it instead of the host defaults.
- Doctor groups advisory findings under a dedicated Warnings section and names Oh My Pi consistently. The Upstream check now compares Codex's generated hook and MCP files structurally, so absolute runtime paths no longer read as drift.
- `tersio` now runs the command under bun whenever bun is installed, instead of the node its shebang names. The whole CLI follows, MCP server included, and `TERSIO_RUNTIME=node` keeps a machine on node. A real command spends about 15% less CPU; a command that only prints text pays roughly 30ms for the second boot.
- The MCP server starts under bun directly when bun is installed, instead of booting node and then handing off to bun. Its process tree is one bun process at about 36 MB; a machine without bun stays on one node process at about 72 MB.
- The MCP server no longer loads the whole dashboard to answer two tools. The agent-stats layer moved to its own module, so the server imports 30 files instead of 51.
- The MCP server asks for a summary view instead of the dashboard full view. One `tersio_stats` call now costs about 18 MB of resident memory and 0.5s; it cost about 51 MB and 2s.
- zlib is loaded when a cache row is first written or read, not at import, so a process that never caches never pays its 8 MB.
- The proxy starts directly instead of through `headroom install start`, which kept a second 82 MB Python process alive for the life of the proxy.
- A restart no longer brings that supervisor back either: the proxy is stopped and started directly with the upstream just written.
- Uninstalling stops the proxy instead of leaving it serving a provider endpoint nothing points at.
- Turning Headroom off for the last routed agent stops the proxy. One agent of two keeps it running.
- A machine under 2 GB of memory is not given the proxy. The install names the floor as the reason, and `TERSIO_HEADROOM_FORCE=1` overrides it.
- Stopping the proxy only touches the port Tersio owns, so another tool running headroom on another port is left alone.
- The installed `tersio` entry replaces its node process with bun in place, instead of keeping node alive to wait on a bun child, so a hand-off leaves one process instead of two.
- The saved settings are parsed once and reused until the text changes, so restoring a session no longer parses the same file six times. The file is still read on every check, because a stat cannot see a same-size rewrite on Windows.
- RTK output filtering keeps one temporary directory for the life of the process, instead of creating and removing one for every filtered result.

### Fixed
- The dashboard's Headroom update now passes `--yes`. Without the flag headroom asked a confirmation no TTY could answer, printed `Aborted!`, and left the binary where it was.
- The Headroom drawer checks the release feed when it opens, so an available update is a button rather than a two-click hunt, and it waits three minutes for `uv tool upgrade` to finish instead of one.
- The Headroom drawer names the agents that swap endpoints from the live routes. Codex and Oh My Pi keep headroom's own block, so they no longer read as endpoint swaps.
- Quick start keeps its last read across navigation. Coming back paints the host state instead of a skeleton, and an install that was running when the page was left keeps its spinner, then reports its own result.
- The proxy starts on the first agent session after a reboot. A proxy still binding its port was read as another tool's proxy, so the start was refused and the route pointed at a dead port. A proxy on Tersio's own port now waits instead of refusing.
- A shell whose command line mentions `headroom.cli proxy` no longer counts as a proxy. `pgrep -f` matched the text, so a `tersio doctor` run could report one or refuse a start; only a Python interpreter counts now.
- The proxy stops when the last agent session quits. Each session claims it, and a quit waits 2.5s before the stop so a restart does not race it. A session that dies without a quit stops refreshing its claim, which expires after 20 minutes.
- A confirm prompt still reads its answer after the hand-off: the CLI opens its stdin reader when a prompt needs it, not when it boots.
- The DSH plugin now activates from an npm install. The package root and `./dsh-plugin` export the compiled `dist/extensions/dsh/index.js` instead of raw TypeScript, which Node refuses to strip under `node_modules` (`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`), so the entry never imported from the registry copy. Thanks to @nosidak (#91).
- The DSH plugin reads its mode rules from the package root when it runs from `dist/`, so the caveman, Ponytail and pstack bodies no longer fall back to "rule is missing" on an npm install.
- `rtk_run` in DeepSeek Harness answers the string its own schema declares. It returned `{ content }` against a `string` schema, so every call failed with `INVALID_TOOL_OUTPUT`. A command that exits non-zero now returns its output as text instead of throwing. Thanks to @nosidak (#93).

## v2.25.18

### Added
- The installer now asks before adding Tersio's MCP server to an agent. The question reads "Add the Tersio MCP server to … (optional)", so a machine that should stay untouched can say no.
- Agents get two new MCP tools: one lists every supported agent with its version and whether Tersio is connected, the other lists the newest sessions with their cost and tokens.
- An MCP client can read the saved settings and the agent list directly, without spending a tool call.
- A small Tersio pill now sits under the message box in DeepSeek Harness. It shows the current Combo with a puzzle icon and the word Off, Lite, Balanced or Max.
- Click the pill to open a card that switches the Combo, or any single mode on its own: Caveman, RTK, Headroom, Ponytail and pstack.
- The Headroom switch in that card reads and writes the same saved setting the installer, the command line and the dashboard use, so the three agree.
- Settings → Data can now send an encrypted copy of your Tersio data to WebDAV, S3 storage, or a private GitHub repository. You choose the passphrase once; old copies are listed by date and can be restored from there.
- A Test connection button proves the saved details can read, write, and delete in that account, so a storage service that only pretends to accept uploads is caught before you rely on it.
- Tersio now records DeepSeek Harness usage like every other agent: tokens, request time, first-response time, and which request each row came from.
- RTK now works in DeepSeek Harness with nothing extra to install. Once RTK is on, shell commands are shortened for you.

### Changed
- OpenCode is routed in both its versions. V2 keeps the endpoint under `providers.<id>.settings.baseURL` in `opencode.jsonc`, and V1 under `provider.<id>.api` or its options. A `.jsonc` file is edited in place, so its comments survive, and the route is refused rather than flattening a file it cannot put back.
- DeepSeek Harness pins its MCP command to the installed binary, because a GUI launch inherits no shell `PATH`.
- Tersio now writes the headroom endpoint for every agent itself, including omp and OpenCode. Uninstalling, or switching a route off, puts the old endpoint back from Tersio's own record; Tersio no longer asks headroom to unwrap anything.
- The Headroom card in the dashboard is one switch per agent: it points that agent's provider at the local proxy and keeps it there across restarts. The separate wrapped-tools list and the saved record of which tool was wrapped when are gone.
- Tersio no longer downloads, replaces, or removes the rtk program. `tersio install` uses the binary already on your machine, the way rtk's own docs describe. rtk is part of what Tersio ships, so a machine without it gets rtk's own quick install automatically — their `install.sh` script on macOS and Linux, `winget install rtk-ai.rtk` on Windows — with no question to answer. If the new rtk lands somewhere your shell cannot see yet, the install says exactly which line to add to your shell profile.
- `tersio doctor --fix` re-connects rtk instead of downloading it, and `tersio uninstall --remove-rtk` removes Tersio's connection but never your rtk program.
- `/tersio update rtk` and the dashboard card now tell you when rtk has a newer release and point you at rtk's installer, instead of downloading it for you.
- A mode change over MCP can now target one agent, the same way the dashboard and the installer already could.
- Switching a mode in DeepSeek Harness no longer posts a message in the conversation. The pill is the only feedback, like the other agents.
- The pill stays quiet until you hover over it or open it, and the card follows the app's own light and dark panels.
- Status lines now read `🧩 LITE | 🪨 caveman:LITE | 🗜️ rtk:ON | …`: the word COMBO is gone, and every mode uses a colon instead of an equals sign. Pi, OpenCode, Oh My Pi, the command line and the dashboard all follow it.
- Balanced no longer carries a "not recommended" note in the installer or the dashboard.
- The DeepSeek Harness status card is sized to its content, with one row per mode and a single sliding highlight instead of separate buttons. It no longer hides behind the message box.
- DeepSeek Harness sessions no longer show on the Traces page; that app keeps its own Trajectory view.
- Snapshots in Settings → Data select one at a time, with softer highlight colours.
- The same RTK command rewriting now serves Pi, Pi-In-Go, Oh My Pi, and DeepSeek Harness from one shared piece, so a fix reaches all of them at once.

### Fixed
- An MCP row the Harness patch targets is restated in full, so an override no longer drops `failOnStartupError` or the tool timeout. `tersio uninstall --host dsh` removes it with the bundle.
- Duplicate headroom proxies are found on Windows as well, so `tersio doctor --fix headroom` works there.
- Three doctor tests failed on a working checkout because they counted stale files; they now name the file instead of the count.
- Headroom's proxy no longer piles up. A session that found the health check slow used to start a second proxy, and nothing ever stopped it; on this machine eleven copies were holding about seven gigabytes. A start is now serialised across processes, a proxy on another port is never duplicated, and `tersio doctor --fix headroom` stops the duplicates and starts one where the routes expect it.
- A headroom binary that cannot be spawned no longer crashes the caller with an unhandled process error.
- OpenCode and omp are routed without headroom's own writer, so the off switch restores the file Tersio changed instead of depending on a command that may not exist.
- An omp model served by a gateway block (the usual magpie setup) is now routed under that block instead of failing with "not in the agent's catalog".
- `tersio doctor` names an agent whose headroom route drifted, and names a route that is in place.
- The RTK install gives up after two minutes instead of five when the machine is offline.
- Headroom's proxy now starts with the agent session, not only when the dashboard is open. A routed agent works after a reboot without anything else running first.
- DeepSeek Harness is routed on the profile the app is actually running. The old code always wrote the desktop profile, even when `dsh web` was the one in use.
- The first route for Pi, PiG or DeepSeek Harness now starts Headroom pointed at that agent's provider, instead of refusing with an instruction the user could not act on.
- Switching omp's route off puts its gateway address back and removes the marker Tersio wrote.
- A Headroom installed somewhere off `PATH` can be named with `TERSIO_HEADROOM_BIN`, instead of the install guessing.
- The Tersio pill in DeepSeek Harness no longer fails to come back after a page refresh or a plugin update. The page could not load the same file twice, so it now keeps its own names to itself.
- DeepSeek Harness no longer reports Tersio's MCP server as missing: its entry ships inside the plugin bundle, and the check now looks there.
- Agents launched from the desktop now find Tersio's MCP server. The entry stores the full path when the command is findable, and keeps the short name as a fallback.
- Adding the MCP entry to a commented OpenCode config no longer drops the comments.
- A long Headroom eval no longer fails before it finishes; the DeepSeek Harness client now waits long enough.
- Cancelling a tool call in the client now stops the work behind it.
- `tersio doctor` names any installed agent whose MCP entry is missing, with the command that fixes it.
- Quick start agent cards now show the Headroom setting you saved instead of replacing it with "unrouted". Hovering the row still warns when that agent has no live route, so the card never claims compression it is not getting.
- Remote backups survive a brief server hiccup: a failed request retries on its own instead of losing the run.
- A storage service hosted under a sub-path, a very long list of old copies, and a GitHub repository that does not sort its files are all handled now.
- A crash while saving sync settings can no longer wipe the saved passphrase.
- WebDAV folders that do not exist yet are created during the first backup.

## v2.25.17

### Added
- A Benchmark page for developers: every measured result in one place, with charts, the raw tables, and the notes each run wrote.
- A history window in Settings → Data. Keep usage for 7 days to a year, or forever.
- Tersio now works with DeepSeek Harness: install, update, remove, and dashboard support.
- The dashboard can open on your phone, with a QR code for the address.
- Models and providers now lead with token volume, with request share beside it.

### Changed
- Lite is the recommended Combo preset. Balanced is marked as not recommended.
- The readme lists the benchmark numbers in a single table, and the tagline no longer repeats the guide.
- The benchmark guide and its result files describe only what a run records. The command-surface rows and the unfilled review-round column are gone.
- The dashboard is faster and calmer: remembered ranges, smaller downloads, a cleaner layout, larger Settings, simpler drawers, and a clearer Add agent picker.
- The Upstream page now explains the scorecard in plain English: the pin, the copy, drift, gaps, what is lacking, and the full ledger. The radar chart stays, and the agent table lists Tersio hosts only.
- The benchmark guide is now `docs/BENCHMARK.md`, and the old per-agent result files are gone. Results use one file per mode or stack: `BENCH_CAVEMAN`, `BENCH_PONYTAIL`, `BENCH_RTK`, `BENCH_HEADROOM`, `BENCH_PSTACK`, `BENCH_COMBO`, `BENCH_COMBO_HEADROOM`, `BENCH_COMBO_PSTACK`, and `BENCH_COMBO_ALL`. The guide adds a Headroom compression check that reads proxy JSONL and verifies a token drop plus the surviving sentinel.
- The Upstream gaps block now groups uncarried upstream, local paths, and agent drift with repair commands. The Agents table keeps one State cell instead of separate Stale, Missing, and Unloaded columns. The duplicate Gaps card is gone, and the check card fills its row with the last run.
- The dashboard keeps fewer loose files. Saved records, caches, prices, upstream data, brand marks, Headroom state, and session state now live in fewer places.
- The dashboard watch prints only the live, LAN, and QR lines. Restarts and UI errors stay quiet, and a missing build returns a retry page.
- Quick start agent cards read `unrouted` for Headroom when the session default is on but that agent has no route. They no longer claim compression a host does not get.
- Oh My Pi and OpenCode now read the active model route too. A leftover Headroom config block no longer makes the drawer or the host card claim compression.
- Brand logos load when needed and stay cached.
- The Headroom drawer lists only tools it can really set up. ZCode and Continue are gone.
- Switches explain what changed, and failed actions show the real reason.
- RTK setup is one request to RTK. Tersio no longer edits agent config itself.
- Ponytail uses one rule file and modern files. Old copies are ignored.
- `tersio update` updates Tersio only. Add-ons refresh per agent with `tersio update --host <agent>`.
- A scripted install prints one line about optional Headroom.
- Tokscale is no longer credited.
- Behind the scenes, agent support, dashboard data, and usage code now share one source, so future changes are smaller.
- Headroom now routes Pi, PiG, and DeepSeek Harness through their active provider endpoint. The install and the Quick start switch save the old endpoint and restore it on off.
- The Headroom drawer lists Tersio's five agents only. Claude Code and Codex rows are gone. A present agent without its Tersio tree reads as Tersio missing and offers Install.
- The Add agent picker hides an empty group. Claude Code and Codex leave that picker too, so only PiG remains under Unavailable.
- An OpenCode plugin entry that outlives its tree now reads as declared, so the install menu and doctor name the missing tree instead of the whole agent.

### Fixed
- A Headroom route that another tool reset is put back automatically at the next session, so you no longer edit the gateway by hand.
- The dashboard action button follows your accent colour instead of staying green.
- The check icon on the Upstream page spins while a check runs.
- A Headroom switch writes the provider block an agent keeps in its own catalog. Pi and PiG take the endpoint and models from `models-store.json`, so a provider with no `models.json` block is routed without a hand edit, and the same path serves omp.
- Oh My Pi routes a model whose id names a provider it keeps built-in, such as `commandcode/...`. Tersio writes the block that provider needs and reads its real endpoint from omp's model cache, so the route chip no longer says `routed via magpie` while traffic leaves for the provider's own API.
- A model that names its own endpoint is routed with its provider. Pi, PiG, and Oh My Pi read and write both.
- Oh My Pi routes the provider of the active role, not the first local gateway in the file.
- A Headroom route now reports what its reader sees. A write that leaves traffic bypassing the proxy is rolled back.
- The Headroom warning names the command that routes the agent.
- Headroom now tells the truth: it starts its runtime before enabling, waits for the runtime, refuses to claim compression when traffic does not use it, and shows live counters and routing.
- Compressed content can be retrieved through Tersio's own MCP server. One shared entry covers OMP, Pi, PiG, and OpenCode.
- Headroom can use a local model gateway as its upstream and records the original address for undo. Some gateways rewrite their own settings, so reapply the Headroom setup after changing models.
- Headroom fallback keeps the saved mode and connection style, and every Headroom writer uses the same proxy address.
- RTK setup is one command per agent. PiG gets the Pi hook.
- Doctor treats leftover files as not installed, stops touching agents you do not have, and leaves the DeepSeek Harness desktop profile alone.
- pstack and Ponytail track their upstreams again. Ponytail moves to 5.3.3, and missing pstack skills now ship.
- Closing the dashboard releases the port. Requests are no longer counted twice. History survives updates and resets.
- Install keeps each agent's own settings, model logos are correct, and uninstalled tools read as uninstalled.
- Uninstalling OpenCode removes the plugin paths it wrote, so a stale Tersio entry no longer survives.
- Uninstalling an agent now removes its Headroom route first: Headroom's unwrap for Oh My Pi and OpenCode, and the saved endpoint for Pi, PiG, and DeepSeek Harness.
- A Headroom route is refused when the proxy names no upstream for that protocol, or forwards to another provider. An agent cannot silently send traffic to the wrong upstream.
- No stray files are left in your projects.
- A saved agent card can no longer sit on another card and hide it. The Quick start page draws the agent group in three columns again.
- The default agent group uses your saved position. A fourth agent starts a new row under the first column.

## v2.25.16

### Added
 - **`inherit` is a first-class value.** A `hosts.<agent>` section stores only real overrides, `inherit` returns a field to the shared store, and `tersio doctor` prints the shared defaults plus each agent's overrides.
 - **The OMP plugin manifest defaults every mode setting to `inherit`**, so `omp plugin config get` follows Tersio's store instead of reporting a second, contradictory default.

### Fixed
 - **Ponytail skills load on OMP.** The install registers the bundled skills directory in OMP's `skills.customDirectories` and uninstall removes it; OMP's plugin manifest has no skills field, so the old declaration was ignored.

## v2.25.15

### Added
 - **PiG (Pi-in-go) support.** `tersio install --host pig` sets Tersio up for PiG the same way it does for the other agents: its extensions, RTK, the session modes, and Ponytail. The doctor, uninstall, the upstream check, and the Quick start page know the host too. Thanks to @trun9ko33 (#77).
 - **Headroom mode.** [Headroom](https://github.com/headroomlabs-ai/headroom) shrinks what an agent reads and writes. Turn it on with `/headroom on`, see it in the status line, and the Combo presets leave it alone. A missing binary is named, never installed silently.
 - **Headroom in the dashboard.** An Install button when it is missing, a card with the savings it records, and a session-start switch in Settings.
 - **`tersio_headroom` on the MCP server** reports those savings, and can also ask Headroom for its memory, its evals, or its dashboard.
 - **Per-agent session defaults.** An install for one agent can save its own preset, so each agent starts the way you set it.
 - A `--headroom-default on|off` flag.
 - **Uninstall asks what to remove.** One Enter-driven list: your agents, the RTK binary, or the Headroom binary. Removing Headroom unwraps its agents first.
 - **Headroom lifecycle.** `tersio update` refreshes it, turning the mode off unwraps, and the switch state is shared by every browser and corrected from Headroom's own check.
 - **The installer asks about Headroom** right after the preset.
 - **A fullscreen Quick start canvas.** Drag nodes anywhere, snap them to each other, and the layout is remembered on the machine.
 - **Node options open in place.** Mode dialogs, agent drawers, and for Headroom a switch per supported tool with a footer that updates or removes it. The Modes tab is gone; its rows live here.
 - **Headroom on the upstream check**, so `tersio upstream` says when it is behind. A failed install shows the reason instead of spinning.
 - A slow read says "Still reading your sessions" with a retry instead of waiting forever, and the sidebar keeps every item visible, dimmed while loading.
 - The developer switch survives a refresh.
 - **`tersio mcp`** lets an MCP client read usage, see what changed, and set modes without opening the dashboard.

### Fixed
 - The updater no longer ships as an extension, so pi starts again.
 - The update check names the Caveman rule's version, and no longer claims Ponytail is missing.
 - `/new` on Oh My Pi starts with your defaults again. Thanks to @FrancoStino (#74).

## v2.25.14

### Added
 - A **Logs** page in the dashboard's Developer group. It records what Tersio changes on this machine, newest first: mode and preset switches, installs, updates, and removals with their exit state, every file the installer rewrites, and doctor checks and repairs. The CLI and the dashboard write the same `~/.tersio/activity.jsonl`, so a terminal install shows up there too; the file keeps the last 4000 entries and the page rereads it while open.
- A **Quick start** page in the dashboard, first in the rail. It draws the pipeline as one canvas: the three agents loading the same extensions, the four prompt blocks in injection order, then one output node for the whole turn. Each agent node opens its own menu with Update, Install, and Uninstall, and a dashed slot under the agents offers only the agents this machine is missing; an uninstalled agent leaves the canvas, and the slot goes when there is nothing left to add. The Combo preset sits centred against the agent column. The canvas scales to the card width and picks one of three layouts (wide, tablet, phone), so the diagram is drawn at every size instead of being replaced by a list. It reads this machine's settings and installed hosts, so a mode that is off or an agent that is not installed draws dimmed, and an active connector carries a travelling dash. Clicking a node opens a menu beside it with its role and the command that changes it, a mode switches to any of its levels from that menu, and the canvas pans and zooms. It reads no usage store, so it paints before any snapshot arrives and costs no query.

### Removed
 - Three slash commands nobody used: `/ai-addons`, `/tersio usage`, and `/tersio check`. `/tersio update` still refreshes the add-ons, the dashboard still shows the ledger, and `tersio doctor` still runs the health check. The updater keeps its code behind `/tersio update`; only the duplicate command entries are gone.
 - The MCP server's HTTP transport and its config writer. The server speaks stdio only now: a client starts `tersio mcp` itself, so there is no port to open, no token to copy, and no config for Tersio to write.

### Changed
 - The dashboard now remembers the accent color and the rail width you pick. Both survive a restart and a different browser, because Tersio stores them with your other settings instead of leaving them in the browser.
 - The rail, the mode banner, the Quick start canvas, and the Logs page show a placeholder while they load. A fast disk read settles first, so the placeholder never flickers.
 - The share card fits its content. The calendar card is shorter, so its figures sit nearer the calendar.
 - The rail reads "Tersio Dashboard" instead of "Tersio stats", and its first group is named "Setup".
 - The Quick start canvas moves with its state. An agent that joins or leaves slides the column into place, a mode switch fades its node and pulses its ring, and a connector fades as it lights or dims.
 - The Settings dialog no longer carries a Connection pane. Each agent's CLI version now shows on its node in the pipeline, and no file path is drawn.
 - `tersio update` now asks which agent to refresh. It used to default to Oh My Pi and never ask, so an update on a pi or OpenCode machine refreshed the wrong tree while the help said a terminal asks. `--host` still pins the agent, and `--yes` keeps the old default for scripts.
 - pstack is now opt-in, and no Combo preset turns it on. A preset sets Caveman, RTK, and Ponytail, and leaves pstack where you had it. This makes the preset cheaper for anyone who does not want the rigor mode, and lets you keep pstack on across a preset change. Set it on its own with `/pstack on` or the pstack row in Settings, which stays editable while a preset is active.
 - One host derivation replaces three. `isPiHost` tested for a missing zod factory, which is also true on OpenCode, so it answered `pi` there while the adapter table answered `opencode`. Every predicate and adapter now reads the same function, and `isOpencodeHost` is new.
 - Each host adapter now names the session events it emits, so a mode loops over that list instead of hard-coding five event names. OpenCode emits none of them, and its dead handler registrations are gone.

### Fixed
 - Provider and vendor logos are now saved on your machine the first time they load. The dashboard used to request them from the internet on every visit, so a slow answer left an empty tile and every icon downloaded again each time. A logo that cannot load now shows the provider's first letter instead of a blank square.
 - Some logos came back blank because Tersio assumed every logo was the same file type. It now handles every type these sites use, including the ones a host converts on the way, so the icon always matches its actual file.
 - `tersio update` run from a source checkout applies the update with that checkout. It delegated to the published package, which cannot carry unshipped changes, so an update in progress failed with `Unknown command: pi`. The global install is skipped there too, because it would replace the tree the checkout lives in.
 - `tersio update --host <agent>` failed with `Unknown command: omp`. The command reader treated a flag's value as the command name, so the inner run the update delegates to printed the help text and exited 1. A flag's value is skipped now, and a test covers the delegated form.
 - The caveman row in Settings offers the retired Wenyan names, and the CLI rejects them: picking one failed with `unknown caveman level`. The row names the Megacave levels now, which is what the mode banner has shown since the rename.
 - Update picks the right package manager when `HOME` itself is a symlink. The running copy was resolved but the `~/.bun` prefix was not, so a bun install under a symlinked home was refreshed through npm. Both sides now resolve the same way.
 - Updating no longer loops when the command is a symlink. The bin at `~/.bun/bin/tersio` points into the bun global tree, and the update read the link's own path, so it still chose npm and the loop survived. It now resolves the link first.
 - The RTK shell hook registers only on a host that emits `tool_call` and `tool_result`. OpenCode drives its own tool hooks, so the shared filter registered two handlers there that could never fire.

## v2.25.13

### Fixed
 - Update picks the right package manager when `HOME` itself is a symlink. The running copy was resolved but the `~/.bun` prefix was not, so a bun install under a symlinked home was refreshed through npm. Both sides now resolve the same way.
 - Updating no longer loops when the command is a symlink. The bin at `~/.bun/bin/tersio` points into the bun global tree, and the update read the link's own path, so it still chose npm and the loop survived. It now resolves the link first.

## v2.25.12

### Fixed
 - Updating no longer loops. If you installed Tersio with bun, `tersio update` refreshed the npm copy instead, so the old version stayed on your path and offered the same update every time. It now refreshes whichever copy is running, and says which one it used.
 - The closing line names your agent instead of always saying OMP. Tersio installs into OMP, pi, and OpenCode, so the uninstall message now names the one you removed.


[Showing lines 1-358 of 429 (50.0KB limit). Use offset=359 to continue.]
