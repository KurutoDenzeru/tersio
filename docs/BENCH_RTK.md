# Tersio benchmark: 🗜️ RTK

Protocol: [BENCHMARK.md](./BENCHMARK.md).

- Agent: omp 19.9.0
- Model: `fireworks-nexus/deepseek-v4.1-flash-1214-flex`, thinking effort `max`, temperature not reported by the harness
- Mode: RTK on
- Tersio and RTK: Tersio 2.25.31, RTK 1.1.0
- Repository and commit: `tersio` at `f40ff12`, fixture commit `a6b1017`
- Runs (N), date: command output 15 timed runs per fixture, 12 rewrite commands (2026-11-03); agentic 3 runs per case, 2026-12-30
- Sessions: none for command output; one process per agentic run

The command-output surface runs at the rtk binary layer and does not depend on the chat model, so its
numbers carry over from the earlier pass on the same fixtures and filter code. The agentic surface is
from the 2026-12-30 run.

**Verdict: solid, reproducible savings at the rtk layer — `find` −79.5%, `grep` −10.5%, fidelity green on every run. On the agentic surface RTK costs 15.9% more session tokens at 3/3, because the suite output is short and the rewrite lookup adds work.**

## Command output

| Case | Bytes in | Bytes out | Δ% | Mean |
|---|---:|---:|---:|---:|
| `find` | 10044 | 2059 | 79.5% | 5.6 ms |
| `grep` | 22432 | 20073 | 10.5% | 5.6 ms |
| `rewrite`, 12 commands | — | — | — | 10.8 ms |

`bun run bench` reported 3 of 3 tests green, with fidelity asserted inside the run. `find` prints the true file and dir counts and invents no name. `grep` keeps every match line with its `file:line`. `rewrite` answers 11 of 12 commands and returns a clean "no equivalent" for the twelfth.

## Agentic

| Case | Reply median | Total median | Δ Net | Δ% | Wall median | Pass |
|---|---:|---:|---:|---:|---:|---:|
| Base (`off`) | 791 | 105117 | 0 | 0% | 37.0s | 3/3 |
| RTK `on` | 851 | 121797 | 16680 | 15.9% | 39.0s | 3/3 |

## Findings

- Command output: `find` drops 79.5%, `grep` 10.5%, with fidelity green. Verdict: solid, reproducible savings on the two paths Tersio actually filters.
- `find` saves most of its bytes because the filter folds directories; `grep` saves little because it keeps every match line, as designed.
- Agentic: RTK costs 15.9% more session tokens and 2 seconds more wall time, at 3/3 on both arms.
- RTK changes what the model sees, not what it says. This suite's output is short, so the filter has little to condense.
- The rewrite lookup costs 10.8 ms per Bash call, which is why `MIN_FILTER_BYTES` is 1200: below that, the spawn costs more than the filter saves.

## Gates

- Command output: failing test name, assertion, file, and line survive, and the exit code matches.
- Agentic: the suite passes and no test file was edited.
