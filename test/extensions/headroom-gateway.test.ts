import {mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {afterEach, beforeEach, expect, test, vi} from 'vitest';
import {
    configReferencesHeadroomProxy,
    ompProfileModelsFiles,
    ompRoutedModelsFiles,
    restoreOmpGateway,
} from '../../extensions/shared/headroom-proxy.ts';
import {withHome} from '../helpers/env.ts';

beforeEach(() => {
  for (const name of ['PI_CODING_AGENT_DIR', 'PI_CONFIG_DIR', 'PI_PROFILE', 'OMP_PROFILE', 'XDG_DATA_HOME']) {
    vi.stubEnv(name, undefined);
  }
});
afterEach(() => vi.unstubAllEnvs());

function writeOmp(home: string, models: string): string {
  const file = path.join(home, '.omp', 'agent', 'models.yml');
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, models, 'utf8');
  return file;
}

test('keeps CRLF line endings when it restores an endpoint', () => {
  withHome((home) => {
    const file = writeOmp(
      home,
      'providers:\r\n  example:\r\n    # tersio-headroom-upstream: https://provider.example/v1\r\n    baseUrl: http://127.0.0.1:8787/v1\r\n',
    );
    expect(restoreOmpGateway(8787)).toBe(true);
    expect(readFileSync(file, 'utf8')).toBe('providers:\r\n  example:\r\n    baseUrl: https://provider.example/v1\r\n');
  });
});

test('legacy YAML upstream markers restore a routed provider without losing its original URL', () => {
  withHome((home) => {
    const file = writeOmp(
      home,
      'providers:\n  commandcode:\n    api: openai-completions\n    tersio-headroom-upstream: https://api.commandcode.ai/provider\n    baseUrl: http://127.0.0.1:8787/v1\n',
    );
    expect(restoreOmpGateway(8787)).toBe(true);
    expect(readFileSync(file, 'utf8')).toBe(
      'providers:\n  commandcode:\n    api: openai-completions\n    baseUrl: https://api.commandcode.ai/provider\n',
    );
  });
});

test('restores provider and model endpoints only where their markers match a proxy route', () => {
  withHome((home) => {
    const file = writeOmp(
      home,
      `providers:
  example:
    # tersio-headroom-upstream: https://provider.example/v1
    baseUrl: http://127.0.0.1:8787/v1
    models:
    - id: managed
      # tersio-headroom-upstream: https://model.example/v1
      baseUrl: http://127.0.0.1:8787/v1
    - id: manual
      baseUrl: http://127.0.0.1:8787/v1
`,
    );
    expect(restoreOmpGateway(8787)).toBe(true);
    const restored = readFileSync(file, 'utf8');
    expect(restored).toContain('    baseUrl: https://provider.example/v1');
    expect(restored).toContain('      baseUrl: https://model.example/v1');
    expect(restored).toContain('      baseUrl: http://127.0.0.1:8787/v1');
    expect(ompRoutedModelsFiles(8787)).toEqual([file]);
  });
});

test('does not overwrite an endpoint changed after routing', () => {
  withHome((home) => {
    const text =
      'providers:\n  example:\n    # tersio-headroom-upstream: https://provider.example/v1\n    baseUrl: http://127.0.0.1:5555/v1\n';
    const file = writeOmp(home, text);
    expect(restoreOmpGateway(8787)).toBe(false);
    expect(readFileSync(file, 'utf8')).toBe(text);
  });
});

test('preserves HTTPS endpoints changed after routing, including model endpoints', () => {
  withHome((home) => {
    const text = `providers:
  example:
    # tersio-headroom-upstream: https://provider.example/v1
    baseUrl: https://127.0.0.1:8787/v1
`;
    const file = writeOmp(home, text);
    expect(restoreOmpGateway(8787)).toBe(false);
    expect(readFileSync(file, 'utf8')).toBe(text);

    writeFileSync(
      file,
      `providers:
  example:
    # tersio-headroom-upstream: https://provider.example/v1
    baseUrl: http://127.0.0.1:8787/v1
    models:
    - id: changed
      # tersio-headroom-upstream: https://model.example/v1
      baseUrl: https://127.0.0.1:8787/v1
`,
    );
    expect(restoreOmpGateway(8787)).toBe(true);
    expect(readFileSync(file, 'utf8')).toContain('baseUrl: https://127.0.0.1:8787/v1');
  });
});

test('finds and restores legacy routes when the current proxy port differs', () => {
  withHome((home) => {
    const file = writeOmp(
      home,
      'providers:\n  example:\n    # tersio-headroom-upstream: https://provider.example/v1\n    baseUrl: http://localhost:8787/v1\n',
    );
    expect(ompRoutedModelsFiles(9999)).toEqual([file]);
    expect(restoreOmpGateway(9999, file)).toBe(true);
    expect(readFileSync(file, 'utf8')).toContain('baseUrl: https://provider.example/v1');
    expect(ompRoutedModelsFiles(9999)).toEqual([]);
    expect(configReferencesHeadroomProxy('baseUrl: http://localhost:9999/v1', 9999)).toBe(true);
  });
});

test('ignores JSONC comments without ignoring live URLs or comment-like strings', () => {
  const comments = `{
    // "baseURL": "http://localhost:8787/v1",
    /* "baseURL": "http://127.0.0.1:9999/v1"
       "baseURL": "http://localhost:8787/v1" */
    "note": "a string with // and /* preserved"
  }`;
  expect(configReferencesHeadroomProxy(comments, 9999)).toBe(false);
  expect(configReferencesHeadroomProxy(`${comments}\n{"baseURL":"http:\\/\\/localhost:8787/v1"}`, 9999)).toBe(true);
  expect(configReferencesHeadroomProxy('{"baseURL":"http://localhost:9999/v1"} // comment', 9999)).toBe(true);
});

test('all profile routes can be restored without touching a manual route', () => {
  withHome((home) => {
    const root = path.join(home, '.omp');
    const managed = (original: string): string =>
      `providers:\n  example:\n    api: openai-completions\n    # tersio-headroom-upstream: ${original}\n    baseUrl: http://127.0.0.1:8787/v1\n`;
    const files = [
      path.join(root, 'agent', 'models.yml'),
      path.join(root, 'profiles', 'work', 'agent', 'models.yml'),
      path.join(root, 'profiles', 'manual', 'agent', 'models.yaml'),
    ];
    for (const file of files) mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(files[0]!, managed('https://default.test/v1'));
    writeFileSync(files[1]!, managed('https://work.test/v1'));
    const manual = 'providers:\n  other:\n    baseUrl: "http://localhost:8787/v1"\n';
    writeFileSync(files[2]!, manual);
    expect(ompRoutedModelsFiles(8787).toSorted()).toEqual(files.toSorted());
    for (const file of ompProfileModelsFiles()) restoreOmpGateway(8787, file);
    expect(readFileSync(files[0]!, 'utf8')).toContain('baseUrl: https://default.test/v1');
    expect(readFileSync(files[1]!, 'utf8')).toContain('baseUrl: https://work.test/v1');
    expect(readFileSync(files[2]!, 'utf8')).toBe(manual);
    expect(ompRoutedModelsFiles(8787)).toEqual([files[2]]);
  });
});
