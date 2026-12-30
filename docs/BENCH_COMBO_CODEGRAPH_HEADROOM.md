# Tersio benchmark: 🧩 Combo + 🍃 Headroom + 🕸️ CodeGraph

Protocol: [BENCHMARK.md](./BENCHMARK.md). Stack: Combo plus Headroom `on` and CodeGraph `on`.

- Agent: omp 19.9.0
- Model: `fireworks-nexus/deepseek-v4.1-flash-1214-flex`, thinking effort `max`, temperature not reported by the harness
- Mode or stack: Combo `lite`, `balanced`, `max`, each with Headroom `on` and CodeGraph `on`
- CodeGraph index: bundle 1.6.7, sync mode `manual`, built from the fixture commit
- Tersio: 2.25.31
- Repository and commit: `tersio` at `f40ff12`, fixture commit `a6b1017`
- Runs (N), date: prose 5 runs per prompt (15 per case); agentic 3 per case, 2026-12-30
- Sessions: one process per run, the fixture reset before each run
- Path: saved default, written per condition into a scratch `TERSIO_HOME`

The scratch home removes the live per-mode keys and sets `comboDefault`, plus the layers this stack names. A probe confirmed the preset blocks land in the system prompt. Three agentic runs per case is short of the guide's five.

## Prose

CodeGraph writes no prompt text and Headroom is a transport layer, so these rows are the Combo preset rows.

| Case | Reply median | Δ Tokens | Δ% | Total median | Δ Net | Quality |
|---|---:|---:|---:|---:|---:|---:|
| Base (`off`) | 46 | 0 | 0% | 9223 | 0 | 10/15 |
| Combo `lite` + stack | 47 | 1 | +2.2% | 10307 | 1084 | 11/15 |
| Combo `balanced` + stack | 49 | 3 | +6.5% | 10487 | 1264 | 12/15 |
| Combo `max` + stack | 40 | -6 | -13.0% | 9948 | 725 | 10/15 |

## Agentic

| Case | Reply median | Total median | Δ Net | Δ% | Wall median | Pass |
|---|---:|---:|---:|---:|---:|---:|
| Base (`off`) | 791 | 105117 | 0 | 0% | 37.0s | 3/3 |
| Combo `lite` + stack | 610 | 125666 | 20549 | +19.5% | 38.0s | 3/3 |
| Combo `balanced` + stack | 598 | 112939 | 7822 | +7.4% | 26.0s | 3/3 |
| Combo `max` + stack | 882 | 148385 | 43268 | +41.2% | 48.0s | 3/3 |

## Files opened

| Case | Files opened | Indexed | Uncovered |
|---|---:|---:|---:|
| Base (`off`) | 2 | n/a | n/a |
| Combo `lite` + stack | 2 | 2 | 0 |
| Combo `balanced` + stack | 2 | 2 | 0 |
| Combo `max` + stack | 3 | 3 | 0 |

No run edited a test file, and every run finished with the target test green.

## Verdict

Verdict: `balanced` is the cheapest of the family at +7.4%; `lite` +19.5% and `max` +41.2%, all 3/3, 2 files opened, fixture `a6b1017`.
