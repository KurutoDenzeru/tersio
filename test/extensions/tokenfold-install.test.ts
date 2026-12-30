// tokenfold bundle helpers on synthetic input: no network and no disk writes outside a temp TERSIO_HOME.
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  installedTokenfoldVersion,
  parseSha256Sums,
  tokenfoldAsset,
  tokenfoldBundleRoot,
} from '../../extensions/tokenfold/install.ts';

describe('tokenfold bundle helpers', () => {
  const previousHome = process.env.TERSIO_HOME;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tersio-tokenfold-test-'));

  beforeAll(() => {
    process.env.TERSIO_HOME = home;
  });

  afterAll(() => {
    if (previousHome === undefined) delete process.env.TERSIO_HOME;
    else process.env.TERSIO_HOME = previousHome;
    fs.rmSync(home, { recursive: true, force: true });
  });

  test('tokenfoldAsset maps the five published targets and refuses the rest', () => {
    expect(tokenfoldAsset('darwin', 'arm64')).toBe('tokenfold-aarch64-apple-darwin.tar.gz');
    expect(tokenfoldAsset('darwin', 'x64')).toBe('tokenfold-x86_64-apple-darwin.tar.gz');
    expect(tokenfoldAsset('linux', 'arm64')).toBe('tokenfold-aarch64-unknown-linux-musl.tar.gz');
    expect(tokenfoldAsset('linux', 'x64')).toBe('tokenfold-x86_64-unknown-linux-musl.tar.gz');
    expect(tokenfoldAsset('win32', 'x64')).toBe('tokenfold-x86_64-pc-windows-msvc.tar.gz');
    expect(tokenfoldAsset('win32', 'arm64')).toBeNull();
    expect(tokenfoldAsset('freebsd', 'x64')).toBeNull();
  });

  test('parseSha256Sums reads the name-to-hash lines and skips junk', () => {
    const sums = parseSha256Sums(
      'e80a6cfd7cd07bebd2d7169cd954af756b626d48ecac8c82f52592f9f0610fa5  tokenfold-aarch64-apple-darwin.tar.gz\nnot a line\n' +
        'CDF281487D3AD3D162E24D8232C0E07FA3037CDB8C8B47601A242DA573600F07 *tokenfold-x86_64-apple-darwin.tar.gz\n',
    );
    expect(sums.get('tokenfold-aarch64-apple-darwin.tar.gz')).toBe(
      'e80a6cfd7cd07bebd2d7169cd954af756b626d48ecac8c82f52592f9f0610fa5',
    );
    expect(sums.get('tokenfold-x86_64-apple-darwin.tar.gz')).toBe(
      'cdf281487d3ad3d162e24d8232c0e07fa3037cdb8c8b47601a242da573600f07',
    );
    expect(sums.size).toBe(2);
  });

  test('tokenfoldBundleRoot sits under TERSIO_HOME and reports no version when empty', async () => {
    expect(tokenfoldBundleRoot()).toBe(path.join(home, 'tokenfold', 'bundles'));
    expect(await installedTokenfoldVersion()).toBeNull();
  });
});
