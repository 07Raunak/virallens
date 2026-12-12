import {
  ProviderConfigurationError,
  ProviderRateLimitError,
  ProviderUnavailableError,
} from './contracts.js';

function statusCode(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const record = error as {
    status?: unknown;
    statusCode?: unknown;
    code?: unknown;
    response?: { status?: unknown };
  };
  if (typeof record.status === 'number') return record.status;
  if (typeof record.statusCode === 'number') return record.statusCode;
  if (typeof record.code === 'number') return record.code;
  if (typeof record.response?.status === 'number') return record.response.status;
  return undefined;
}

export async function withProviderRetry<T>(work: () => Promise<T>): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      return await work();
    } catch (error) {
      lastError = error;
      const status = statusCode(error);
      if (status !== undefined && status !== 429 && status < 500) {
        if (status === 400 || status === 401 || status === 403) {
          throw new ProviderConfigurationError(error);
        }
        throw error;
      }
      if (attempt < 3) {
        await new Promise((resolve) => setTimeout(resolve, 250 * 2 ** attempt));
      }
    }
  }

  const status = statusCode(lastError);
  if (status === 429) throw new ProviderRateLimitError();
  throw new ProviderUnavailableError();
}
