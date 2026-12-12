import { env } from '../env.js';

import type { ProviderSet } from './contracts.js';
import { GeminiEmbeddingProvider, GeminiLLMProvider, GeminiPageTranscriber } from './gemini.js';
import { NoopPageTranscriber, OllamaEmbeddingProvider, OllamaLLMProvider } from './ollama.js';

export function createProviders(): ProviderSet {
  const llm = env.LLM_PROVIDER === 'gemini' ? new GeminiLLMProvider() : new OllamaLLMProvider();
  const embeddings =
    env.EMBEDDING_PROVIDER === 'gemini'
      ? new GeminiEmbeddingProvider()
      : new OllamaEmbeddingProvider();
  const transcriber =
    env.LLM_PROVIDER === 'gemini' ? new GeminiPageTranscriber() : new NoopPageTranscriber();

  return { llm, embeddings, transcriber };
}

export type { ProviderSet } from './contracts.js';
