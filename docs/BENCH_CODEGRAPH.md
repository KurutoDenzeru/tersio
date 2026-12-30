# Tersio benchmark: 🕸️ CodeGraph

Protocol: [BENCHMARK.md](./BENCHMARK.md), section 3 (Agentic) and section 6 (quality gates).

- Agent: omp 19.9.0
- Model: `fireworks-nexus/deepseek-v4.1-flash-1214-flex`, thinking effort `max`, temperature not reported by the harness
- Mode or stack: CodeGraph `on` against Base (`off`); every other mode off
- CodeGraph index: bundle 1.6.7, sync mode `manual`, built from the bug commit
- Tersio: 2.25.31
- Repository and commit: `tersio` at `f40ff12` plus the injected bug, fixture commit `a6b1017`
- Runs (N), date: 3 per case plus one discarded warm-up per case, 2026-12-30
- Sessions: one process per run, the fixture reset before each run
- Path: saved default, written per condition into a scratch `TERSIO_HOME`

The CodeGraph arm is Tersio with CodeGraph on and Caveman, Ponytail, RTK, pstack, Tokenfold and Combo
off. The base arm is `omp --no-extensions`, so it carries no map and no Tersio extension. The runner
resolved `codegraphDefault` from each scratch home through the resolver the extension calls, and both
arms matched. Three runs per case is short of the guide's five.

CodeGraph exposes one tool by default, `codegraph_explore`: it returns the verbatim source of the
symbols the question names, the call paths between them, and a blast-radius summary. The index skips
some folders by default, so the gate checks the opened files against the index's own file table, not
against the working tree.

**Verdict: no measurable change. Median session tokens moved −0.4% (105,117 to 104,649) at 3/3 on both
arms, the agent never called `codegraph_explore`, and both arms opened 2 files. The map was available and
covered every opened file; the agent did not use it on this one-line bug.**

## Agentic

The map changes which files the agent opens, not what the prompt says, so its columns are session
tokens, wall time, and pass rate.

| Case | Reply median | Total median | Δ Net | Δ% | Wall median | Pass |
|---|---:|---:|---:|---:|---:|---:|
| Base (`off`) | 791 | 105117 | 0 | 0% | 37.0s | 3/3 |
| CodeGraph `on` | 936 | 104649 | -468 | -0.4% | 34.0s | 3/3 |

## Files opened

The count a reader looks for: distinct files the agent opened with the `read` tool in the main session.
The index was built once from the bug commit, and no run resynced it.

| Case | Files opened | Indexed | Uncovered |
|---|---:|---:|---:|
| Base (`off`) | 2 | n/a | n/a |
| CodeGraph `on` | 2 | 2 | 0 |

No run edited a test file, and every run finished with the target test green.

## Findings

- Median session tokens moved −0.4%, inside the base arm's own spread.
- `codegraph_explore` was called in 0 of 3 CodeGraph runs: the map was on and unused.
- Both arms opened 2 files, so the map did not narrow the search on this fixture.
- The index covered every opened file, so the condition itself is sound.
- The fixture's bug is a one-line change in one file. A task that spans files would exercise the map.

## Gates

- Agentic: the suite passes and no test file was edited. 3 of 3 on both arms.
- CodeGraph: the suite passes, no test file was edited, and the index covered the files the run touched.
  0 of 3 runs had an uncovered file.
