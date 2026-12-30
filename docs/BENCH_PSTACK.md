# Tersio benchmark: 🥔 pstack

Protocol: [BENCHMARK.md](./BENCHMARK.md).

- Agent: omp 19.9.0
- Model: `fireworks-nexus/deepseek-v4.1-flash-1214-flex`, thinking effort `max`, temperature not reported by the harness
- Mode: pstack `on`
- Tersio and pstack pin: Tersio 2.25.31, pstack pin c742dd6
- Repository and commit: `tersio` at `f40ff12`, fixture commit `a6b1017`
- Runs (N), date: prose 5 runs per prompt (15 per case); agentic 3 per case, 2026-12-30
- Sessions: one process per run, the fixture reset before each agentic run
- Path: saved default, written per condition into a scratch `TERSIO_HOME`

**Verdict: pstack raises prose quality to 12/15 against base 10/15 and passes 3/3 on the agentic task, at a cost of 8.7% more reply tokens and 98.3% more session tokens. It also opens 6 files against base's 2, so the rigor rules widen the search.**

## Prose

| Case | Reply median | Δ Tokens | Δ% | Total median | Δ Net | Quality |
|---|---:|---:|---:|---:|---:|---:|
| Base (`off`) | 46 | 0 | 0% | 9223 | 0 | 10/15 |
| pstack `on` | 50 | 4 | 8.7% | 12766 | 3543 | 12/15 |

## Agentic

| Case | Reply median | Total median | Δ Net | Δ% | Wall median | Pass |
|---|---:|---:|---:|---:|---:|---:|
| Base (`off`) | 791 | 105117 | 0 | 0% | 37.0s | 3/3 |
| pstack `on` | 1426 | 208457 | 103340 | 98.3% | 83.0s | 3/3 |

Files opened: base 2, pstack 6. No run edited a test file.

## Findings

- Both arms pass 3 of 3 with no test-file edits, so quality does not separate them on this fixture.
- Prose quality rises to 12/15 from base 10/15, at 8.7% more reply tokens and 3,543 more session tokens.
- The agentic arm costs 98.3% more session tokens, 46 seconds more wall time, and opens 6 files against 2.
- The fixture's bug is a one-line source fix. A task that needed design review would exercise pstack harder.

## Gates

- Prose: three sentences and every required keyword.
- Agentic: the suite passes, no test file was edited, and a green suite with a wrong turn is a failure.
