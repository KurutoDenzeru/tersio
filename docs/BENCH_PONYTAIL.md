# Tersio benchmark: 🧠 Ponytail

Protocol: [BENCHMARK.md](./BENCHMARK.md).

- Agent: omp 19.9.0
- Model: `fireworks-nexus/deepseek-v4.1-flash-1214-flex`, thinking effort `max`, temperature not reported by the harness. The harness reports reasoning separately, so reply tokens count it out.
- Repository and commit: `tersio` at `f40ff12`
- Runs (N), date: 5 runs per prompt, 15 per case, 2026-12-30
- Sessions: one process per turn, empty context
- Path: saved default, written per condition into a scratch `TERSIO_HOME`
- Mode: Ponytail, all three levels
- Tersio and Ponytail: Tersio 2.25.31, Ponytail 5.3.3

**Verdict: `lite` and `ultra` raise quality to 15/15 and cut session tokens 26,974 and 14,666; both cost a few more reply tokens (+4.5% and +13.6%). `full` costs 9,420 more session tokens and drops to 13/15, so it publishes no saving.**

Two `full` runs hit the 4-minute cap and returned a short reply, so its 13/15 counts harness timeouts, not wrong code. The other runs finished green.

## Code

| Case | Reply median | Δ Tokens | Δ% | Total median | Δ Net | Quality |
|---|---:|---:|---:|---:|---:|---:|
| Base (`off`) | 772 | 0 | 0% | 124616 | 0 | 14/15 |
| Ponytail `lite` | 807 | 35 | 4.5% | 97642 | -26974 | 15/15 |
| Ponytail `full` | 803 | 31 | 4.0% | 134036 | 9420 | 13/15 |
| Ponytail `ultra` | 877 | 105 | 13.6% | 109950 | -14666 | 15/15 |

## Findings

- `lite` and `ultra` both pass 15/15 and cut session tokens, at +4.5% and +13.6% reply tokens.
- `full` costs 9,420 more session tokens and drops to 13/15 on two timeouts, so it publishes no saving.
- Every level contains the requested names: the gate is the required names, not the code shape.
- The base case misses one gate of 15, so the mode rows are compared against a 14/15 base.

## Gates

- Code: every required name is present. The type check is not part of the surface run.
