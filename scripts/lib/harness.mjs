import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

try {
  process.loadEnvFile(path.join(repoRoot, '.env'));
} catch {
  // .env is optional when the runner exports the variables directly.
}

export const fixturesDir = path.join(repoRoot, 'fixtures');
export const webOrigin = process.env.WEB_ORIGIN ?? 'http://localhost:3000';

export function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function startApi() {
  const externalUrl = process.env.API_URL?.replace(/\/$/, '');
  if (externalUrl) {
    return { baseUrl: externalUrl, logs: () => '', stop: async () => {} };
  }

  const apiDir = path.join(repoRoot, 'apps', 'api');
  const child = spawn(
    process.execPath,
    ['--env-file=../../.env', '--import', 'tsx', 'src/index.ts'],
    { cwd: apiDir, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let output = '';
  const capture = (chunk) => {
    output = `${output}${chunk}`.slice(-40_000);
  };
  child.stdout.on('data', capture);
  child.stderr.on('data', capture);
  const exited = new Promise((resolve) => {
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
  const baseUrl = `http://127.0.0.1:${process.env.API_PORT ?? '4000'}`;

  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`API exited before becoming healthy.\n${output}`);
    }
    try {
      const response = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(1500) });
      if (response.ok) {
        return {
          baseUrl,
          logs: () => output,
          stop: async () => {
            if (child.exitCode === null) {
              child.kill();
              await Promise.race([exited, delay(5000)]);
              if (child.exitCode === null) child.kill('SIGKILL');
            }
          },
        };
      }
    } catch {
      // API is still starting.
    }
    await delay(500);
  }
  child.kill();
  throw new Error(`API did not become healthy within 120s.\n${output}`);
}

export class ApiError extends Error {
  constructor(message, status, code, body) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.body = body;
  }
}

export class ApiClient {
  constructor(baseUrl) {
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.cookies = new Map();
  }

  cookie(name) {
    return this.cookies.get(name);
  }

  cookieHeader() {
    return [...this.cookies.entries()].map(([name, value]) => `${name}=${value}`).join('; ');
  }

  async request(pathname, options = {}) {
    const method = options.method ?? 'GET';
    const headers = { ...(options.headers ?? {}) };
    const cookies = this.cookieHeader();
    if (cookies) headers.cookie = cookies;
    if (method !== 'GET' && method !== 'HEAD') {
      headers.origin = webOrigin;
      const csrf = this.cookie('virallens_csrf');
      if (csrf) headers['x-csrf-token'] = csrf;
    }
    let body;
    if (options.form) {
      body = options.form;
    } else if (options.body !== undefined) {
      headers['content-type'] = 'application/json';
      body = JSON.stringify(options.body);
    }

    const response = await fetch(`${this.baseUrl}${pathname}`, {
      method,
      headers,
      body,
      signal: AbortSignal.timeout(options.timeoutMs ?? 120_000),
    });
    for (const header of response.headers.getSetCookie?.() ?? []) {
      const pair = header.split(';', 1)[0];
      const separator = pair.indexOf('=');
      if (separator > 0) this.cookies.set(pair.slice(0, separator), pair.slice(separator + 1));
    }
    if (response.status === 204) return response;
    return response;
  }

  async json(pathname, options = {}) {
    const response = await this.request(pathname, options);
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new ApiError(
        payload.error?.message ?? `Request failed with ${response.status}`,
        response.status,
        payload.error?.code ?? 'REQUEST_FAILED',
        payload,
      );
    }
    return payload;
  }

  async signUp(email, password) {
    return this.json('/auth/signup', { method: 'POST', body: { email, password } });
  }

  async upload(fileName, bytes) {
    const form = new FormData();
    form.append('file', new Blob([bytes]), fileName);
    const response = await this.request('/documents', { method: 'POST', form });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new ApiError(
        payload.error?.message ?? `Upload failed with ${response.status}`,
        response.status,
        payload.error?.code ?? 'UPLOAD_FAILED',
        payload,
      );
    }
    return payload;
  }

  async uploadFixture(fileName, name = fileName) {
    const bytes = await readFile(path.join(fixturesDir, fileName));
    return this.upload(name, bytes);
  }

  async document(documentId) {
    return (await this.json(`/documents/${documentId}`)).document;
  }

  async waitForReady(documentId, timeoutMs = 240_000) {
    const deadline = Date.now() + timeoutMs;
    let last;
    while (Date.now() < deadline) {
      last = await this.document(documentId);
      if (last.status === 'ready') return last;
      if (last.status === 'failed') {
        throw new Error(
          `Ingestion failed for ${documentId}: ${last.error_code ?? 'UNKNOWN'} (${last.error_message ?? 'no message'})`,
        );
      }
      await delay(2000);
    }
    throw new Error(
      `Document ${documentId} was not ready within ${timeoutMs}ms (last status: ${last?.status ?? 'unknown'})`,
    );
  }

  async createConversation() {
    return (await this.json('/conversations', { method: 'POST', body: { title: 'Harness' } }))
      .conversation.id;
  }

  async ask(conversationId, content) {
    return this.json(`/conversations/${conversationId}/messages`, {
      method: 'POST',
      body: { content },
    });
  }

  async deleteAccount() {
    return this.request('/auth/account', { method: 'DELETE' });
  }
}

export function quote(value) {
  return JSON.stringify(value);
}
