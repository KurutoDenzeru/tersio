# Invariants and Property Tests

The executable checks live in [`test/shared/invariants.test.ts`](../test/shared/invariants.test.ts). Each generator uses a fixed seed, so a failure names a reproducible case.

This audit covers the pure and data-boundary invariants behind the bug-fix history. The branch point contains 301 `fix:` commits. Many of those fixes are platform, UI, or install-ordering cases that example tests pin better than properties. The table below maps the invariant classes that can be stated formally.

## Invariants

| ID | Invariant | Formal statement | Proof or counterexample | Test |
|---|---|---|---|---|
| I1 | Cache round-trip | For every key `k` and value `v`, `cachePut(k, v)` followed by `cacheGet(k)` returns `v`. | `cache-store.ts` base64-encodes the gzip body, so tabs, newlines, quotes, and NUL bytes survive the TSV bridge. SQLite stores the row as text. | `cache round-trips arbitrary text` |
| I2 | Cache prefix is literal | `cacheKeys(p) = { k in cache \| p is a prefix of k }`. | Counterexample found: `LIKE 'a%%'` matched `axb` for prefix `a%`. Fixed by filtering SQL matches with `startsWith(prefix)` in `cache-store.ts`. | `cacheKeys uses literal prefixes` |
| I3 | JSONC semantic preservation | For valid JSONC `T`, `parse(spliceTopLevelKey(T, k, v))[k] = v`; every other value is unchanged; existing comments remain. | Counterexample found: replacing `"mcp": { "x": true } // keep mcp` dropped `// keep mcp`. Fixed by reusing `keepComment` for top-level replacement. | `JSONC edits preserve comments` |
| I4 | JSONC layout preservation | Replacing a scalar does not consume the newline or indentation before its delimiter. | Counterexample found: replacing `"x": 1` inside a nested object produced `"x": 2}`. Fixed by stopping `valueEnd` at depth-zero whitespace. Insertion now uses the root indentation. | `JSONC edits preserve layout` |
| I5 | Trace folding is idempotent | `foldTraces(foldTraces(R)) = foldTraces(R)`. | Each output row is keyed by `rootSessionFile`; merging is associative and a second pass sees one row per root. DSH rows are removed on the first pass. | `foldTraces is idempotent` |
| I6 | Trace folding preserves totals | Sum of `requests`, `tokens`, and `costUsd` over folded rows equals the sum over non-DSH input rows. | Merging adds each field once; models are unioned; timestamps take min and max. | `foldTraces is idempotent and preserves totals` |
| I7 | Error signature is stable | `errorSignature(errorSignature(x)) = errorSignature(x)` and `len <= 180`. HTTP status codes remain. | Normalization replaces UUIDs, prefixed IDs, hex runs, and non-status numbers with tokens that no later pass matches. Truncation is a fixed point. | `errorSignature is idempotent` |
| I8 | Pricing snapshot equals live lookup | For one snapshot, `priceResolver()(m) = priceFor(m)` for every model `m`. Operator overrides win over the live table. | `priceResolver` captures `loadLivePrices()` and `overrideStamp()` once and delegates to the same `resolvePrice`. Its memo only caches pure results. | `priceResolver agrees with priceFor` |
| I9 | Settings update is atomic and total | A valid update preserves every unrelated key. A malformed file is refused and remains byte-identical. | `updateSettings` clones a fresh parse, writes a sibling temp file, then renames. A malformed existing file throws before any write. | `updateSettings preserves unrelated keys` |
| I10 | Stats breakdowns reconcile | `overall.requests = sum(byModel) = sum(byProvider) = sum(byProject) = sum(byAgentType) = sum(series) = sum(hourOfDay)`. The same holds for tokens and cost. | All breakdowns use the same `SOURCE` and `where` predicate. The project CTE changes only where the folder expression is evaluated; tool and trace combinations preserve grouping in JS. | `agent stats aggregates reconcile` |
| I11 | Snapshot round-trip | A readable snapshot lists its members, and restoring it reproduces each member's bytes exactly. | `writeSnap` records `bodyBytes`, `packedBytes`, and per-member SHA-256. `readBodies` verifies all three before `restoreDataBackup` writes. | `snapshot round-trip preserves arbitrary file bytes` |
| I12 | Share of total | For `total > 0` and a partition `p1 + ... + pn = total`, `0 <= shareOf(pi, total) <= 1` and the shares sum to 1. For `total <= 0`, `shareOf` is 0. | `shareOf(part, total)` is `part / total` when `total > 0`; the guard is zero, not one, so sub-dollar totals work. | `shareOf sums a partition` |
| I13 | Currency arithmetic stays finite | For finite `usd >= 0` and every supported currency, `convertUsd` is finite and non-negative and `formatCurrency` is non-empty. | Snapshot rates are positive finite constants; decimal places are bounded. | `currency conversion and formatting` |
| I14 | Proxy endpoints are an equivalence relation | On valid URLs, `sameProxyEndpoint(a, a)` is true, `sameProxyEndpoint(a, b) = sameProxyEndpoint(b, a)`, and loopback spellings match on the same protocol and port. | `URL` normalizes scheme, host, and port; loopback is an explicit set; invalid URLs return false. Unbracketed IPv6 is outside the valid-URL domain. | `sameProxyEndpoint is reflexive` |
| I15 | Version order is numeric and strict | `newerThan(a, b)` is irreflexive and transitive, and compares numeric components rather than strings. | Components are parsed with `parseInt` and compared lexicographically as three numbers. Leading `v` is ignored. | `newerThan is a strict numeric order` |
| I16 | RTK version normalization is idempotent | `normalizeRtkVersion(normalizeRtkVersion(x)) = normalizeRtkVersion(x)`, and documented `rtk`/`v` prefixes are stripped. | One pass removes an optional `rtk ` prefix and one leading `v`; the result carries neither. | `normalizeRtkVersion is idempotent` |

## Counterexamples Found During This Audit

1. `cacheKeys('a%')` returned `axb` as well as `a%b`, because SQL `LIKE` treated `%` as a wildcard. Fixed in `extensions/shared/cache-store.ts`.
2. `spliceTopLevelKey` dropped a trailing comment beside a replaced top-level value. Fixed in `extensions/shared/jsonc-edit.ts`.
3. `valueEnd` consumed the newline and indentation before a scalar's closing delimiter, collapsing nested JSONC layout. Fixed in `extensions/shared/jsonc-edit.ts`.

All three are now pinned by the property tests above.

## Scope and Limits

- These tests cover the core invariant classes. They do not replace the existing example tests for platform paths, subprocess failures, UI rendering, install ordering, or network error handling.
- A literal property test for every one of the 301 fix commits is not useful. Many fixes are one-off platform or UI cases. The invariant classes above group the bugs that share a state contract.
- The formal arguments are paper proofs over the implemented algorithms. Property tests sample generated inputs; they are evidence, not a machine-checked proof.
