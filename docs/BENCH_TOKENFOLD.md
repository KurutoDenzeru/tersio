# Tersio benchmark: 🍃 Tokenfold

Protocol: [BENCHMARK.md](./BENCHMARK.md), section 9.

- Agent: CLI measurement, no model in the loop
- Model: n/a, the proxy compresses payloads without a model call
- Tokenfold: 0.7.0 (bundled Rust binary, no Python runtime)
- Proxy: loopback `127.0.0.1:8787`, default `balanced` preset, `o200k_base` estimator
- Repository and commit: `tersio` at `756819d`
- Runs (N), date: one fixed payload per row; agentic 1 run per case, 2026-12-30

**Verdict: Tokenfold removes 64.2% of a repeated log and 26.2% of a 300-row JSON array. A 200-line free-form log saves 0.04%, so it compresses repeated structure, not prose. On the agentic fixture one run per arm cost 38.5% more session tokens at 1/1 pass on both arms, so the agentic arm is a smoke test, not a rate.**

## Compression

Measured with `tokenfold compress` on fixed payloads, tokens from its own receipt.

| Payload | Tokens before | Tokens after | Saved | Saved % | Transforms | Sentinel |
|---|---:|---:|---:|---:|---|---|
| Repeated log, 300 lines | 5100 | 1828 | 3272 | 64.2% | `balanced` | n/a |
| JSON array, 300 rows | 12602 | 9303 | 3299 | 26.2% | `balanced` | n/a |
| Free-form log, 200 lines | 7406 | 7403 | 3 | 0.04% | `balanced` | n/a |

## Agentic

One run per arm on the agentic fixture, model `kiro/claude-haiku-4.5`.

| Case | Reply median | Total median | Δ Net | Δ% | Wall median | Pass |
|---|---:|---:|---:|---:|---:|---:|
| Base (`off`) | 1424 | 119206 | 0 | 0% | 33.0s | 1/1 |
| Tokenfold `on` | 2031 | 165074 | 45868 | 38.5% | 41.0s | 1/1 |

Files opened: base 3, Tokenfold 4. No run edited a test file.

## Findings

- Repeated log lines shrink 64.2%: the template engine stores the shared labels once and keeps every value.
- A 300-row JSON array shrinks 26.2%: repeated keys and values fold into a columnar form.
- Free-form log lines with unique text shrink almost nothing (0.04%): there is no repeated structure to fold.
- Compression is lossless by default, so every value survives.
- Tokenfold is a bundled Rust binary, so no Python runtime is installed.
- On the agentic fixture, one run per arm cost 38.5% more session tokens at 1/1 on both arms. One run cannot rank the arms.

## Gates

- `tokens_saved > 0` on the repeated log and the JSON array.
- Compression is lossless by default; no sentinel is dropped.
