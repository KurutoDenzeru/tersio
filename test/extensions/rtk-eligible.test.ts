import { patchState, readState } from '../../extensions/shared/state.ts';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from 'vitest';
import { deriveEligibleHeads, eligibleHeads, FALLBACK_ELIGIBLE_HEADS } from '../../extensions/shared/rtk-eligible.ts';
import { resolveRtkBinary } from '../../extensions/shared/utils.ts';

const bin = resolveRtkBinary();
// The fallback list snapshots one rtk release, the one CI installs (.github/workflows/check.yml); another version skips.
const RTK_CONTRACT = 'rtk 1.4.0';
// Bounded like the production probe: a stalled binary must skip the test, not hang the run before it.
const version = bin ? spawnSync(bin, ['--version'], { encoding: 'utf8', timeout: 5000 }).stdout?.trim() ?? '' : '';

test('without a binary the fallback list stands', () => {
  expect([...eligibleHeads(null)].toSorted()).toEqual([...FALLBACK_ELIGIBLE_HEADS].toSorted());
});

test.skipIf(version !== RTK_CONTRACT)("rtk's rewrite contract matches the fallback list", () => {
  // The fallback is the contract snapshot; a drift fails here, not in the dashboard.
  expect([...deriveEligibleHeads(bin as string)].toSorted()).toEqual([...FALLBACK_ELIGIBLE_HEADS].toSorted());
});

test.skipIf(bin === null)('a cached list from another probe set is re-derived', () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'tersio-rtk-eligible-'));
  const prev = process.env.TERSIO_HOME;
  process.env.TERSIO_HOME = home;
  try {
    const first = eligibleHeads(bin);
    // Same binary, but the stored list came from a different probe set.
    patchState({ rtkEligible: { version: readState().rtkEligible?.version, sig: 'older-probe-set', heads: ['git'] } });
    const second = eligibleHeads(bin);
    expect([...second].toSorted()).toEqual([...first].toSorted());
    expect(second.size).toBeGreaterThan(20);
  } finally {
    if (prev === undefined) delete process.env.TERSIO_HOME;
    else process.env.TERSIO_HOME = prev;
    rmSync(home, { recursive: true, force: true });
  }
});

test.skipIf(bin === null)('the derived set is cached per binary version', () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'tersio-rtk-eligible-'));
  const prev = process.env.TERSIO_HOME;
  process.env.TERSIO_HOME = home;
  try {
    const first = eligibleHeads(bin);
    const second = eligibleHeads(bin);
    expect([...second].toSorted()).toEqual([...first].toSorted());
    expect(first.size).toBeGreaterThan(20);
  } finally {
    if (prev === undefined) delete process.env.TERSIO_HOME;
    else process.env.TERSIO_HOME = prev;
    rmSync(home, { recursive: true, force: true });
  }
});
