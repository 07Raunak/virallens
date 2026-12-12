import crypto from 'node:crypto';

import type {
  AnswerExcerpt,
  ChatTurn,
  EmbeddingProvider,
  LLMProvider,
  PageTranscriber,
  ProviderSet,
} from '../src/providers/contracts.js';

function deterministicVector(text: string): number[] {
  const vector = Array<number>(768).fill(0);
  for (const token of text.toLocaleLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) {
    const digest = crypto.createHash('sha256').update(token).digest();
    const index = digest.readUInt32BE(0) % vector.length;
    vector[index] = vector[index]! + (digest[4]! % 2 === 0 ? 1 : -1);
  }
  const magnitude = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0)) || 1;
  return vector.map((value) => value / magnitude);
}

export class FakeLLMProvider implements LLMProvider {
  readonly calls: Array<{ question: string; history: ChatTurn[]; excerpts: AnswerExcerpt[] }> = [];
  readonly queuedResponses: string[] = [];

  async answer(input: {
    question: string;
    history: ChatTurn[];
    excerpts: AnswerExcerpt[];
  }): Promise<string> {
    this.calls.push(input);
    const queued = this.queuedResponses.shift();
    if (queued !== undefined) return queued;
    const excerpt = input.excerpts[0];
    if (!excerpt) {
      return JSON.stringify({
        answerable: false,
        answer: "I couldn't find this in your documents.",
        citations: [],
      });
    }
    const quote = excerpt.content.trim().split('\n').at(-1)!.slice(0, 100);
    return JSON.stringify({
      answerable: true,
      answer: `The document states: ${quote}`,
      citations: [{ chunk_id: excerpt.chunkId, quote }],
    });
  }
}

class FakeEmbeddingProvider implements EmbeddingProvider {
  readonly dimensions = 768;

  async embedDocuments(texts: string[]): Promise<number[][]> {
    return texts.map(deterministicVector);
  }

  async embedQuery(text: string): Promise<number[]> {
    return deterministicVector(text);
  }
}

class FakePageTranscriber implements PageTranscriber {
  response = '| Item | Limit |\n| --- | --- |\n| Leave | 30 days |';
  calls = 0;

  async transcribePage(): Promise<string> {
    this.calls += 1;
    return this.response;
  }
}

export function createFakeProviders(): {
  providers: ProviderSet;
  llm: FakeLLMProvider;
  transcriber: FakePageTranscriber;
} {
  const llm = new FakeLLMProvider();
  const transcriber = new FakePageTranscriber();
  return {
    providers: {
      llm,
      embeddings: new FakeEmbeddingProvider(),
      transcriber,
    },
    llm,
    transcriber,
  };
}
