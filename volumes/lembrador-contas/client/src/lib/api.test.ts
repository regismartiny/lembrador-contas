import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { ApiError, apiFetch, getCsrfToken, setCsrfToken } from './api';

const originalFetch = globalThis.fetch;
let captured: { url: string; init?: RequestInit } | null = null;
let nextResponse: {
  status: number;
  ok: boolean;
  redirected: boolean;
  headers: Record<string, string>;
  body: unknown;
} | null = null;

function fakeFetch(url: string, init?: RequestInit): Promise<Response> {
  captured = { url, init };
  const r = nextResponse ?? {
    status: 200,
    ok: true,
    redirected: false,
    headers: { 'content-type': 'application/json' },
    body: {},
  };
  return Promise.resolve({
    status: r.status,
    ok: r.ok,
    redirected: r.redirected,
    headers: {
      get: (name: string) => r.headers[name.toLowerCase()] ?? null,
    },
    json: () => Promise.resolve(r.body),
  } as Response);
}

beforeEach(() => {
  captured = null;
  nextResponse = null;
  setCsrfToken(undefined);
  globalThis.fetch = fakeFetch as unknown as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe('csrf token cache', () => {
  test('set and get round-trip, ignoring falsy values', () => {
    expect(getCsrfToken()).toBe('');
    setCsrfToken('tok-1');
    expect(getCsrfToken()).toBe('tok-1');
    setCsrfToken(undefined);
    expect(getCsrfToken()).toBe('tok-1');
  });
});

describe('apiFetch', () => {
  test('returns JSON and adopts a new csrfToken from the response', async () => {
    nextResponse = {
      status: 200,
      ok: true,
      redirected: false,
      headers: { 'content-type': 'application/json' },
      body: { csrfToken: 'tok-new', value: 42 },
    };
    const data = await apiFetch<{ value: number }>('/api/test');
    expect(data.value).toBe(42);
    expect(getCsrfToken()).toBe('tok-new');
  });

  test('returns {} for 204 responses', async () => {
    nextResponse = {
      status: 204,
      ok: true,
      redirected: false,
      headers: {},
      body: {},
    };
    await expect(apiFetch('/api/test')).resolves.toEqual({});
  });

  test('throws ApiError with server message on non-OK JSON', async () => {
    nextResponse = {
      status: 403,
      ok: false,
      redirected: false,
      headers: { 'content-type': 'application/json' },
      body: { error: 'Acesso negado', code: 'FORBIDDEN' },
    };
    await expect(apiFetch('/api/test')).rejects.toThrow('Acesso negado');
    try {
      await apiFetch('/api/test');
    } catch (err) {
      expect(err).toBeInstanceOf(ApiError);
      expect((err as ApiError).status).toBe(403);
      expect((err as ApiError).code).toBe('FORBIDDEN');
    }
  });

  test('redirected responses become a 401 auth error', async () => {
    nextResponse = {
      status: 200,
      ok: true,
      redirected: true,
      headers: { 'content-type': 'application/json' },
      body: {},
    };
    try {
      await apiFetch('/api/test');
      throw new Error('expected ApiError');
    } catch (err) {
      expect(err).toBeInstanceOf(ApiError);
      expect((err as ApiError).status).toBe(401);
      expect((err as ApiError).authRequired).toBe(true);
    }
  });

  test('adds csrf header only for non-GET requests when a token exists', async () => {
    setCsrfToken('tok-1');
    await apiFetch('/api/test');
    const getHeaders = captured?.init?.headers as Headers | undefined;
    expect(getHeaders?.get('x-csrf-token')).toBeNull();

    await apiFetch('/api/test', { method: 'POST', body: JSON.stringify({}) });
    const postHeaders = captured?.init?.headers as Headers | undefined;
    expect(postHeaders?.get('x-csrf-token')).toBe('tok-1');
    expect(postHeaders?.get('Content-Type')).toBe('application/json');
  });
});
