export type ApiFailure = Error & { status: number; code: string };

const apiBase = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000';

function csrfToken(): string | undefined {
  if (typeof document === 'undefined') return undefined;
  const entry = document.cookie.split('; ').find((value) => value.startsWith('virallens_csrf='));
  return entry ? decodeURIComponent(entry.slice('virallens_csrf='.length)) : undefined;
}

export async function apiFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  const method = (init.method ?? 'GET').toUpperCase();
  const hasBody = init.body !== undefined && init.body !== null;
  const formBody = typeof FormData !== 'undefined' && init.body instanceof FormData;
  if (hasBody && !formBody && !headers.has('content-type')) {
    headers.set('content-type', 'application/json');
  }
  if (!['GET', 'HEAD', 'OPTIONS'].includes(method)) {
    const token = csrfToken();
    if (token) headers.set('x-csrf-token', token);
  }

  const response = await fetch(`${apiBase}${path}`, {
    ...init,
    method,
    headers,
    credentials: 'include',
  });
  if (response.status === 204) return undefined as T;

  const payload = (await response.json().catch(() => ({}))) as {
    error?: { code?: string; message?: string };
  };
  if (!response.ok) {
    const failure = new Error(
      payload.error?.message ?? 'The request could not be completed.',
    ) as ApiFailure;
    failure.status = response.status;
    failure.code = payload.error?.code ?? 'REQUEST_FAILED';
    throw failure;
  }
  return payload as T;
}

export function isUnauthorized(error: unknown): boolean {
  return error instanceof Error && 'status' in error && error.status === 401;
}
