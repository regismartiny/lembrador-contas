let csrfTokenCache = '';

export function setCsrfToken(token: string | undefined) {
  if (token) csrfTokenCache = token;
}

export function getCsrfToken(): string {
  return csrfTokenCache;
}

export class ApiError extends Error {
  status: number;
  authRequired?: boolean;
  code?: string;
  closedPeriods?: string[];

  constructor(
    message: string,
    status: number,
    authRequired?: boolean,
    code?: string,
    closedPeriods?: string[]
  ) {
    super(message);
    this.status = status;
    this.authRequired = authRequired;
    this.code = code;
    this.closedPeriods = closedPeriods;
  }
}

export async function apiFetch<T>(url: string, options: RequestInit = {}): Promise<T> {
  const headers = new Headers(options.headers || {});
  headers.set('Accept', 'application/json');

  const isFormData = typeof FormData !== 'undefined' && options.body instanceof FormData;
  if (!isFormData && options.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  if (csrfTokenCache && options.method && options.method.toUpperCase() !== 'GET') {
    headers.set('x-csrf-token', csrfTokenCache);
  }

  const response = await fetch(url, {
    credentials: 'same-origin',
    ...options,
    headers,
  });

  if (response.redirected) {
    throw new ApiError('Sessão expirada. Faça login novamente.', 401, true);
  }

  if (response.status === 204) {
    return {} as T;
  }

  const contentType = response.headers.get('content-type') || '';
  const data = contentType.includes('application/json')
    ? await response.json().catch(() => ({}))
    : {};
  if (!response.ok) {
    throw new ApiError(
      data?.error || data?.message || `Erro HTTP ${response.status}`,
      response.status,
      data?.authRequired,
      data?.code,
      Array.isArray(data?.closedPeriods) ? data.closedPeriods : undefined
    );
  }

  if (data?.csrfToken) {
    setCsrfToken(data.csrfToken);
  }

  return data as T;
}
