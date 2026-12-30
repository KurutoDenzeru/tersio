# Tersio benchmark: 🧩 Combo + 🍃 Tokenfold + 🥔 pstack + 🕸️ CodeGraph

Protocol: [BENCHMARK.md](./BENCHMARK.md). Stack: Combo plus Tokenfold `on`, pstack `on`, and CodeGraph `on`.

- Agent: omp 19.9.0
- Model: `fireworks-nexus/deepseek-v4.1-flash-1214-flex`, thinking effort `max`, temperature not reported by the harness
- Mode or stack: Combo `lite`, `balanced`, `max`, each with Tokenfold `on`, pstack `on`, and CodeGraph `on`
- CodeGraph index: bundle 1.6.7, sync mode `manual`, built from the fixture commit
- Tersio: 2.25.31
- Repository and commit: `tersio` at `f40ff12`, fixture commit `a6b1017`
- Runs (N), date: prose 5 runs per prompt (15 per case); agentic 3 per case, 2026-12-30
- Sessions: one process per run, the fixture reset before each run
- Path: saved default, written per condition into a scratch `TERSIO_HOME`

The scratch home removes the live per-mode keys and sets `comboDefault`, plus the layers this stack names. A probe confirmed the preset blocks land in the system prompt. Three agentic runs per case is short of the guide's five.

## Prose

pstack writes prompt text, so these rows are the Combo plus pstack rows.

| Case | Reply median | Δ Tokens | Δ% | Total median | Δ Net | Quality |
|---|---:|---:|---:|---:|---:|---:|
| Base (`off`) | 46 | 0 | 0% | 9223 | 0 | 10/15 |
| Combo `lite` + stack | 45 | -1 | -2.2% | 13926 | 4703 | 9/15 |
| Combo `balanced` + stack | 47 | 1 | +2.2% | 14095 | 4872 | 9/15 |
| Combo `max` + stack | 42 | -4 | -8.7% | 13542 | 4319 | 10/15 |

## Agentic

| Case | Reply median | Total median | Δ Net | Δ% | Wall median | Pass |
|---|---:|---:|---:|---:|---:|---:|
| Base (`off`) | 791 | 105117 | 0 | 0% | 37.0s | 3/3 |
| Combo `lite` + stack | 711 | 157410 | 52293 | +49.7% | 33.0s | 3/3 |
| Combo `balanced` + stack | 774 | 142599 | 37482 | +35.7% | 33.0s | 3/3 |
| Combo `max` + stack | 798 | 137951 | 32834 | +31.2% | 36.0s | 3/3 |

## Files opened

| Case | Files opened | Indexed | Uncovered |
|---|---:|---:|---:|
| Base (`off`) | 2 | n/a | n/a |
| Combo `lite` + stack | 2 | 2 | 0 |
| Combo `balanced` + stack | 2 | 2 | 0 |
| Combo `max` + stack | 2 | 2 | 0 |

No run edited a test file, and every run finished with the target test green.

## Verdict

Verdict: the full stack costs +49.7%, +35.7% and +31.2% session tokens, all 3/3, 2 files opened, fixture `a6b1017`.
