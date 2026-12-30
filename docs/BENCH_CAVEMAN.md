# Tersio benchmark: 🪨 Caveman

Protocol: [BENCHMARK.md](./BENCHMARK.md).

- Agent: omp 19.9.0
- Model: `fireworks-nexus/deepseek-v4.1-flash-1214-flex`, thinking effort `max`, temperature not reported by the harness. The harness reports reasoning separately, so reply tokens count it out.
- Repository and commit: `tersio` at `f40ff12`
- Runs (N), date: 5 runs per prompt, 15 per case, 2026-12-30
- Sessions: one process per turn, empty context
- Path: saved default, written per condition into a scratch `TERSIO_HOME`
- Mode: Caveman, all six levels
- Tersio and Caveman: Tersio 2.25.31, Caveman pin v4.0.1

**Verdict: `lite` is the only level that saves reply tokens (−8.7%) and raises quality (11/15 against base 10/15). Every level costs more session tokens than it saves, because the rule body rides in every turn's prompt. All three `megacave` levels fall below base quality, so they publish no saving.**

The base case misses the `reus` group on P1 and the `concurren`/`wait` group on P2, so per the guide those gate misses measure the gate, not the mode.

## Prose

| Case | Reply median | Δ Tokens | Δ% | Total median | Δ Net | Quality |
|---|---:|---:|---:|---:|---:|---:|
| Base (`off`) | 46 | 0 | 0% | 9223 | 0 | 10/15 |
| Control (`Answer concisely.`) | 46 | 0 | 0% | 9127 | -96 | 7/15 |
| Caveman `lite` | 42 | -4 | -8.7% | 10153 | 930 | 11/15 |
| Caveman `full` | 44 | -2 | -4.3% | 10308 | 1085 | 10/15 |
| Caveman `ultra` | 43 | -3 | -6.5% | 9799 | 576 | 10/15 |
| Caveman `megacave-lite` | 49 | 3 | 6.5% | 10152 | 929 | 5/15 |
| Caveman `megacave-full` | 67 | 21 | 45.7% | 10073 | 850 | 0/15 |
| Caveman `megacave-ultra` | 47 | 1 | 2.2% | 10109 | 886 | 4/15 |

## Findings

- `lite` saves 8.7% of reply tokens and raises quality to 11/15 against base 10/15.
- `full` and `ultra` match base quality at 10/15 with smaller reply savings.
- Every level has a positive Δ Net: the rule body costs more per turn than the shorter reply saves.
- The control prompt saves nothing on replies here (46 against 46) and lowers quality to 7/15.
- All three `megacave` levels fall below base quality (5, 0, and 4 of 15), so they publish no saving.

## Gates

- Prose: three sentences and every required keyword.
