# Tersio benchmark: 🧩 Combo

Protocol: [BENCHMARK.md](./BENCHMARK.md).

- Agent: omp 19.9.0
- Model: `fireworks-nexus/deepseek-v4.1-flash-1214-flex`, thinking effort `max`, temperature not reported by the harness
- Tersio, RTK, Ponytail, Caveman: Tersio 2.25.31, RTK 1.1.0, Ponytail 5.3.3, Caveman pin v4.0.1
- Repository and commit: `tersio` at `f40ff12`, fixture commit `a6b1017`
- Runs (N), date: prose 5 runs per prompt (15 per case); agentic 3 per case, 2026-12-30
- Sessions: one process per run, the fixture reset before each agentic run
- Path: saved default, written per condition into a scratch `TERSIO_HOME`
- Stack: Combo `lite`, `balanced`, and `max`. Caveman, RTK, and Ponytail only. pstack, Tokenfold, and CodeGraph are off.

The scratch home removes the live per-mode keys, because a stored level beats the preset, and sets only
`comboDefault`. A probe confirmed the Caveman, Ponytail, and RTK blocks land in the system prompt.

**Verdict: `max` is the only preset that saves reply tokens (−13.0%) at base quality (10/15); every preset costs more session tokens than it saves. On the agentic task all three presets cost more than base, from +7.3% to +25.1%.**

## Prose

| Case | Reply median | Δ Tokens | Δ% | Total median | Δ Net | Quality |
|---|---:|---:|---:|---:|---:|---:|
| Base (`off`) | 46 | 0 | 0% | 9223 | 0 | 10/15 |
| Combo `lite` | 47 | 1 | 2.2% | 10307 | 1084 | 11/15 |
| Combo `balanced` | 49 | 3 | 6.5% | 10487 | 1264 | 12/15 |
| Combo `max` | 40 | -6 | -13.0% | 9948 | 725 | 10/15 |

## Agentic

| Case | Reply median | Total median | Δ Net | Δ% | Wall median | Pass |
|---|---:|---:|---:|---:|---:|---:|
| Base (`off`) | 791 | 105117 | 0 | 0% | 37.0s | 3/3 |
| Combo `lite` | 656 | 117591 | 12474 | 11.9% | 37.0s | 3/3 |
| Combo `balanced` | 849 | 131456 | 26339 | 25.1% | 32.0s | 3/3 |
| Combo `max` | 795 | 112830 | 7713 | 7.3% | 31.0s | 3/3 |

Files opened: 2 on every arm. No run edited a test file.

## Findings

- On prose, every preset pays its blocks on every turn, so Δ Net runs from +725 to +1,264.
- `max` cuts reply tokens 13.0% at base quality; `balanced` raises quality to 12/15 at +6.5% reply tokens.
- On the agentic task, every preset costs more than base, from +7.3% (`max`) to +25.1% (`balanced`).
- All three presets open 2 files, the same as base.
- Three agentic runs per preset is short of the guide's five.

## Gates

- Prose: three sentences and every required keyword.
- Agentic: the suite passes and no test file was edited.
