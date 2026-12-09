import { createModels } from '@earendil-works/pi-ai/models';
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai';
import { anthropicProvider } from '@earendil-works/pi-ai/providers/anthropic';

// Credentials stay in the provider's environment resolution, never in the session manifest.
export function createHostModels() {
  const models = createModels();
  models.setProvider(openaiProvider());
  models.setProvider(anthropicProvider());
  return models;
}

/** Catalog/auth checks only: no inference request and no secret values in diagnostics. */
export async function requireModelAccess(models: import('@earendil-works/pi-ai/models').Models, provider: string, id: string) {
  if (!models.getProvider(provider)) throw new Error(`Unknown provider: ${provider}. Use the models command to list providers/models.`);
  const model = models.getModel(provider, id);
  if (!model) throw new Error(`Unknown model: ${provider}/${id}. Use the models command to list model IDs.`);
  if (!await models.checkAuth(provider)) {
    const variable = provider === 'openai' ? 'OPENAI_API_KEY' : provider === 'anthropic' ? 'ANTHROPIC_API_KEY' : 'the provider credential';
    throw new Error(`No credentials configured for ${provider}. Set ${variable} in your environment; do not paste keys into prompts or source files.`);
  }
  return model;
}
