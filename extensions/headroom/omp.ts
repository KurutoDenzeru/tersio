// OMP entry: the only place a static pi-ai import is resolved by OMP's extension loader. index.ts is
// also imported by the CLI, where that package does not exist, so the transport crosses this boundary.
// @ts-expect-error -- supplied by the OMP runtime, not a Tersio build dependency.
import { streamOpenAICodexResponses } from '@oh-my-pi/pi-ai/providers/openai-codex-responses';
// @ts-expect-error -- supplied by the OMP runtime.
import { streamOpenAICompletions } from '@oh-my-pi/pi-ai/providers/openai-completions';
// @ts-expect-error -- supplied by the OMP runtime.
import { streamOpenAIResponses } from '@oh-my-pi/pi-ai/providers/openai-responses';
// @ts-expect-error -- supplied by the OMP runtime.
import { streamAnthropic } from '@oh-my-pi/pi-ai/providers/anthropic';
// @ts-expect-error -- supplied by the OMP runtime.
import { streamGoogle } from '@oh-my-pi/pi-ai/providers/google';
import headroomSessionExtension from './index.ts';
import type { CodexStream } from '../shared/headroom-codex-gateway.ts';

// OMP's native openrouter dispatch picks the same adapters: Responses unless the session opts out.
const streamOpenRouter: CodexStream = (model, context, options) =>
  (process.env.PI_OPENROUTER_RESPONSES === '0' ? streamOpenAICompletions : streamOpenAIResponses)(
    model,
    context,
    options,
  );

export default function headroom(pi: Parameters<typeof headroomSessionExtension>[0]): Promise<void> {
  return headroomSessionExtension(pi, {
    codexStream: streamOpenAICodexResponses as CodexStream,
    streams: {
      'openai-completions': streamOpenAICompletions as CodexStream,
      'openai-responses': streamOpenAIResponses as CodexStream,
      'anthropic-messages': streamAnthropic as CodexStream,
      'google-generative-ai': streamGoogle as CodexStream,
      openrouter: streamOpenRouter,
    },
  });
}
