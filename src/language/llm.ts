/**
 * Local-only language model adapter. The router is asked for a local Ollama provider with private data
 * flagged, so text can never be sent to a cloud provider from this layer.
 */
import { OllamaProvider } from '../ai/ollamaProvider.js';
import { providerRouter, type ProviderRouter } from '../ai/providerRouter.js';
import type { LanguageModel } from './corrector.js';

export function createLocalLanguageModel(router: ProviderRouter = providerRouter): LanguageModel {
  return {
    async complete(messages, options, signal) {
      const decision = router.route({ taskType: 'conversation', containsPrivateData: true, formats: ['ollama'] });
      const config = decision.provider;
      if (!config || !config.local) throw new Error('No local AI model is available. Start Ollama and try again.');
      const provider = new OllamaProvider({ baseUrl: config.baseUrl, model: config.model, timeoutMs: config.timeoutMs ?? 60_000 });
      try {
        const reply = await provider.chat(messages, {
          ...(options?.temperature !== undefined ? { temperature: options.temperature } : {}),
          ...(options?.json ? { json: true } : {}),
          ...(options?.maxTokens !== undefined ? { maxTokens: options.maxTokens } : {}),
        }, signal);
        router.reportSuccess(config.id);
        return reply;
      } catch (error) {
        if (!signal?.aborted) router.reportFailure(config.id);
        throw error;
      }
    },
  };
}
