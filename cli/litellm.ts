// `tersio litellm`: who compresses a LiteLLM-provider request, and the opt-in managed Gateway. Native models are never affected.
import {existsSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import type {HostScope, LitellmCompression} from '../extensions/shared/plugin-settings.ts';
import {
    effectiveLitellmCompression,
    LITELLM_COMPRESSION_MODES,
    LITELLM_GATEWAY_SETTING_KEYS,
    litellmGatewayWanted,
    readLitellmCompression,
    saveLitellmCompression,
    saveLitellmGatewayEnabled,
    saveLitellmGatewaySetting,
} from '../extensions/shared/plugin-settings.ts';
import {
    gatewayConfigTemplate,
    gatewayStatus,
    LITELLM_PROXY_PIN,
    litellmGatewaySettings,
    startStack,
    stopStack,
    validateGatewayConfig,
} from '../extensions/shared/litellm-runtime.ts';
import {parseHostArg} from './hosts.ts';

function positional(argv: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--host') {
      i += 1;
      continue;
    }
    if (!argv[i]!.startsWith('-')) out.push(argv[i]!);
  }
  return out;
}

const USAGE = `Usage: tersio litellm [status | policy local|gateway|off] [--host <host>]
       tersio litellm init | enable | disable | start | stop [--force]
       tersio litellm set litellmGatewayPort|litellmCompressorPort|litellmGatewayConfig <value>

  policy local    the session compressor owns litellm models (default; today's behaviour)
  policy gateway  the LiteLLM guardrail owns them; the session compressor skips them
  policy off      nobody compresses them
  --host <host>   scope to one host; without it, the shared default rules
  enable          validate ${LITELLM_PROXY_PIN} config, start the compressor and the proxy
  disable         stop both; refuses while a gateway stack answers under the gateway policy unless --force`;

function fail(detail: string): void {
  console.error(`[fail] ${detail}`);
  process.exitCode = 1;
}

async function printStatus(host: HostScope | undefined): Promise<void> {
  const scope = host ? ` for ${host}` : '';
  const hostFlag = host ? ` --host ${host}` : '';
  const policy = readLitellmCompression(host);
  console.log(`LiteLLM compression policy${scope}: ${policy}`);
  const settings = litellmGatewaySettings();
  if (!existsSync(settings.configFile)) {
    console.log(`Managed gateway: config missing at ${settings.configFile} · write one with: tersio litellm init`);
    return;
  }
  const problems = validateGatewayConfig(readFileSync(settings.configFile, 'utf8'), settings.compressorPort);
  const status = await gatewayStatus();
  const up = status.gatewayUp && status.compressorUp;
  console.log(
    `Managed gateway: ${settings.enabled ? 'enabled' : 'disabled'} · gateway ${status.gatewayUp ? 'up' : 'down'} on 127.0.0.1:${status.state?.gateway.port ?? settings.port} · compressor ${status.compressorUp ? 'up' : 'down'} on 127.0.0.1:${status.state?.compressor.port ?? settings.compressorPort}`,
  );
  console.log(`Config: ${settings.configFile} (${problems.length === 0 ? 'valid' : problems.join('; ')})`);
  // A half-up stack holds the port `start` wants, so the leftover goes first; doctor says the same.
  if (!up && (status.gatewayUp || status.compressorUp))
    console.log('Next: one half is still running; run: tersio litellm stop && tersio litellm start');
  // A state is not a consequence: with this policy and nothing answering, the models fail.
  else if (policy === 'gateway' && !status.gatewayUp)
    console.log(
      'Next: litellm models fail closed until a gateway answers; run: tersio litellm enable, or point at an external gateway',
    );
  else if (!up && settings.enabled)
    console.log(
      policy === 'gateway'
        ? 'Next: tersio litellm start'
        : `Next: start refuses under the ${policy} policy; run: tersio litellm disable, or tersio litellm policy gateway${hostFlag}, then start`,
    );
}

export async function runLitellm(argv: string[]): Promise<void> {
  let host: HostScope | undefined;
  try {
    host = parseHostArg(argv);
  } catch (error) {
    fail((error as Error).message);
    return;
  }
  const words = positional(argv);
  const verb = (words[0] ?? 'status').toLowerCase();
  const scope = host ? ` for ${host}` : '';
  const hostFlag = host ? ` --host ${host}` : '';
  const gatewayWanted = () => (host ? readLitellmCompression(host) === 'gateway' : litellmGatewayWanted());
  const startGate = (why: string): boolean => {
    if (gatewayWanted()) return true;
    fail(`set the policy first: tersio litellm policy gateway${hostFlag} (${why})`);
    return false;
  };

  if (verb === 'status') {
    await printStatus(host);
    return;
  }

  if (verb === 'policy') {
    const value = (words[1] ?? '').toLowerCase();
    if (!(LITELLM_COMPRESSION_MODES as readonly string[]).includes(value)) {
      console.error(`[fail] invalid policy: ${value || '(none)'}. Valid: ${LITELLM_COMPRESSION_MODES.join(', ')}`);
      console.error(USAGE);
      process.exitCode = 1;
      return;
    }
    // The proxy is the transport for litellm/... models, not only the compressor: stopping it cuts
    // those requests off. Its guardrail is default_on, so a running stack keeps compressing under
    // `off` and compresses twice under `local`; neither can be changed at runtime. Refuse, and name
    // the explicit stop, so the cut-off is the user's decision rather than a side effect.
    if (value !== 'gateway') {
      const status = await gatewayStatus();
      if (status.state !== null && (status.gatewayUp || status.compressorUp)) {
        fail(
          `the managed gateway is answering: stopping it would cut off litellm models, and leaving it running keeps its guardrail compressing. Run: tersio litellm stop, then: tersio litellm policy ${value}${host ? ` --host ${host}` : ''}`,
        );
        return;
      }
    }
    if (!saveLitellmCompression(host ?? null, value as LitellmCompression)) {
      fail('could not write the settings file');
      return;
    }
    console.log(`LiteLLM compression policy${scope}: ${value}. Applies from the next request; no restart.`);
    // Gateway ownership without a running gateway means those models fail closed at the proxy.
    // The probe only runs for a managed stack: an external gateway is not ours to detect.
    if (value === 'gateway') {
      const managed = litellmGatewaySettings().enabled;
      const status = await gatewayStatus();
      // The guardrail talks to the compressor, so a proxy without it fails closed too.
      if (!managed || !(status.gatewayUp && status.compressorUp)) {
        console.log(
          '[warn] no managed gateway is up: litellm models fail until you run: tersio litellm enable (an external gateway needs litellmGatewayEnabled)',
        );
      }
    }
    return;
  }

  if (verb === 'set') {
    const key = (words[1] ?? '').trim();
    const raw = (words[2] ?? '').trim();
    if (!(LITELLM_GATEWAY_SETTING_KEYS as readonly string[]).includes(key)) {
      fail(`unknown setting: ${key || '(none)'}. Valid: ${LITELLM_GATEWAY_SETTING_KEYS.join(', ')}`);
      console.error(USAGE);
      process.exitCode = 1;
      return;
    }
    if (key === 'litellmGatewayConfig') {
      if (raw === '') {
        fail('litellmGatewayConfig needs a file path');
        return;
      }
      const file = path.resolve(raw);
      if (!saveLitellmGatewaySetting(key, file)) fail('could not write the settings file');
      else
        console.log(
          `LiteLLM config path: ${file}. Restart the stack to apply: tersio litellm stop && tersio litellm start`,
        );
      return;
    }
    const port = Number(raw);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      fail(`invalid port: ${raw || '(none)'}. Expected an integer between 1 and 65535`);
      return;
    }
    // Two owners on one port would make the second start fail with a message about a stranger's process.
    const settings = litellmGatewaySettings();
    const other = key === 'litellmGatewayPort' ? settings.compressorPort : settings.port;
    if (port === other) {
      fail(`${key}: ${port} is already the ${key === 'litellmGatewayPort' ? 'compressor' : 'gateway'} port`);
      return;
    }
    if (!saveLitellmGatewaySetting(key, port)) {
      fail('could not write the settings file');
      return;
    }
    // The guardrail's api_base is the user's file, so a moved compressor port must be carried there by hand.
    const follow =
      key === 'litellmCompressorPort'
        ? ` Set the guardrail api_base to http://127.0.0.1:${port} in ${settings.configFile}.`
        : '';
    console.log(`${key}: ${port}.${follow} Restart the stack to apply: tersio litellm stop && tersio litellm start`);
    return;
  }

  if (verb === 'init') {
    const settings = litellmGatewaySettings();
    if (existsSync(settings.configFile)) {
      console.log(`LiteLLM config already exists: ${settings.configFile}`);
      return;
    }
    mkdirSync(path.dirname(settings.configFile), { recursive: true });
    writeFileSync(settings.configFile, gatewayConfigTemplate(settings.compressorPort), {
      encoding: 'utf8',
      mode: 0o600,
    });
    console.log(`Wrote ${settings.configFile}. Set its model_list and upstream key, then: tersio litellm enable`);
    return;
  }

  if (verb === 'enable') {
    // The guardrail must be the owner; enabling it under `local` compresses every litellm request twice.
    if (!startGate('otherwise both sides compress the same request')) return;
    const started = await startStack();
    if (!started.ok) {
      fail(started.detail);
      return;
    }
    if (!saveLitellmGatewayEnabled(true)) fail('the stack runs but the enabled flag could not be written');
    console.log(`LiteLLM gateway: ${started.detail}. Select a model as litellm/<alias>; native models stay unchanged.`);
    return;
  }

  if (verb === 'start') {
    // Same invariant as `enable`: a managed stack only runs while the gateway owns compression,
    // or its guardrail would compress under `off` and compress twice under `local`.
    if (!startGate('otherwise the guardrail and the session disagree')) return;
    const started = await startStack();
    if (!started.ok) fail(started.detail);
    else console.log(`LiteLLM gateway: ${started.detail}`);
    return;
  }

  if (verb === 'stop') {
    const stopped = await stopStack();
    if (!stopped.ok) {
      fail(stopped.detail);
      return;
    }
    console.log(`LiteLLM gateway: ${stopped.detail}`);
    if (gatewayWanted()) {
      console.log(
        `[warn] the policy is still gateway: litellm models now fail closed until you run: tersio litellm policy local${hostFlag}`,
      );
    }
    return;
  }

  if (verb === 'disable') {
    const policy = effectiveLitellmCompression();
    // A running stack under `gateway` is the state this command must not create silently: those
    // models would fail closed with no proxy. The order below is the only one that works, because
    // changing the policy away from gateway is itself refused while the stack answers.
    const status = await gatewayStatus();
    const answering = status.state !== null && (status.gatewayUp || status.compressorUp);
    if (answering && policy === 'gateway' && !argv.includes('--force')) {
      fail(
        `the policy is gateway and the stack is answering, so stopping it now would leave litellm models fail closed. Run: tersio litellm stop, then: tersio litellm policy local${hostFlag}, then: tersio litellm disable — or add --force to stop anyway and change the policy later`,
      );
      return;
    }
    const stopped = await stopStack();
    if (!stopped.ok) {
      fail(stopped.detail);
      return;
    }
    if (!saveLitellmGatewayEnabled(false)) {
      fail(`${stopped.detail} — but the enabled flag could not be cleared; settings still say enabled`);
      return;
    }
    console.log(`LiteLLM gateway disabled: ${stopped.detail}`);
    if (policy === 'gateway')
      console.log(
        `[warn] the policy is still gateway: litellm models fail closed until you run: tersio litellm policy local${hostFlag}`,
      );
    return;
  }

  console.error(`[fail] unknown litellm command: ${verb}`);
  console.error(USAGE);
  process.exitCode = 1;
}
