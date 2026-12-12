export type ChatTurn = {
  role: 'user' | 'assistant';
  content: string;
};

export type AnswerExcerpt = {
  chunkId: string;
  content: string;
  documentName: string;
  versionNumber: number;
  pageStart: number;
  pageEnd: number;
};

export interface LLMProvider {
  answer(input: {
    question: string;
    history: ChatTurn[];
    excerpts: AnswerExcerpt[];
  }): Promise<string>;
}

export interface EmbeddingProvider {
  readonly dimensions: number;
  embedDocuments(texts: string[]): Promise<number[][]>;
  embedQuery(text: string): Promise<number[]>;
}

export interface PageTranscriber {
  transcribePage(input: { pageNumber: number; pdfPage: Uint8Array }): Promise<string>;
}

export type ProviderSet = {
  llm: LLMProvider;
  embeddings: EmbeddingProvider;
  transcriber: PageTranscriber;
};

export class ProviderRateLimitError extends Error {
  readonly code = 'PROVIDER_RATE_LIMITED';

  constructor() {
    super('The AI provider is temporarily rate limited. The job will retry shortly.');
    this.name = 'ProviderRateLimitError';
  }
}

export class ProviderUnavailableError extends Error {
  readonly code = 'PROVIDER_UNAVAILABLE';

  constructor() {
    super('The AI provider is temporarily unavailable. The job will retry shortly.');
    this.name = 'ProviderUnavailableError';
  }
}

export class ProviderConfigurationError extends Error {
  readonly code = 'PROVIDER_CONFIGURATION_ERROR';

  constructor(cause?: unknown) {
    super('The AI provider rejected its configuration. Check the API key and model IDs.', {
      cause,
    });
    this.name = 'ProviderConfigurationError';
  }
}
