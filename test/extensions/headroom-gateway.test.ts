import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { ompProfileModelsFiles, ompRoutedModelsFiles, restoreOmpGateway } from '../../extensions/shared/headroom-proxy.ts';
import { withHome } from '../helpers/env.ts';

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

test('legacy YAML upstream markers restore a routed provider without losing its original URL', () => {
  withHome((home) => {
    const file = writeOmp(home, 'providers:\n  commandcode:\n    api: openai-completions\n    tersio-headroom-upstream: https://api.commandcode.ai/provider\n    baseUrl: http://127.0.0.1:8787/v1\n');
    expect(restoreOmpGateway(8787)).toBe(true);
    expect(readFileSync(file, 'utf8')).toBe('providers:\n  commandcode:\n    api: openai-completions\n    baseUrl: https://api.commandcode.ai/provider\n');
  });
});

test('restores provider and model endpoints only where their markers match a proxy route', () => {
  withHome((home) => {
    const file = writeOmp(home, `providers:
  example:
    # tersio-headroom-upstream: https://provider.example/v1
    baseUrl: http://127.0.0.1:8787/v1
    models:
    - id: managed
      # tersio-headroom-upstream: https://model.example/v1
      baseUrl: http://127.0.0.1:8787/v1
    - id: manual
      baseUrl: http://127.0.0.1:8787/v1
`);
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
    const text = 'providers:\n  example:\n    # tersio-headroom-upstream: https://provider.example/v1\n    baseUrl: http://127.0.0.1:5555/v1\n';
    const file = writeOmp(home, text);
    expect(restoreOmpGateway(8787)).toBe(false);
    expect(readFileSync(file, 'utf8')).toBe(text);
  });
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
    expect(ompRoutedModelsFiles(8787).sort()).toEqual([...files].sort());
    for (const file of ompProfileModelsFiles()) restoreOmpGateway(8787, file);
    expect(readFileSync(files[0]!, 'utf8')).toContain('baseUrl: https://default.test/v1');
    expect(readFileSync(files[1]!, 'utf8')).toContain('baseUrl: https://work.test/v1');
    expect(readFileSync(files[2]!, 'utf8')).toBe(manual);
    expect(ompRoutedModelsFiles(8787)).toEqual([files[2]]);
  });
});
