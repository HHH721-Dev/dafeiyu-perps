// Thin client for the predicted.gg API. The API key is sent only in the Authorization
// header and is never included in thrown error messages or logs.

import { sleep, truncate } from './util.mjs';

export class VenueError extends Error {
  constructor(message, { status = 0, code = '', details = null, retryAfterMs = 0, retryable = false } = {}) {
    super(message);
    this.name = 'VenueError';
    this.status = status;
    this.code = code;
    this.details = details;
    this.retryAfterMs = retryAfterMs;
    this.retryable = retryable;
  }
}

export class VenueApi {
  constructor({ baseUrl, apiKey = '', fetchImpl = globalThis.fetch, timeoutMs = 30_000 }) {
    if (typeof fetchImpl !== 'function') throw new Error('A fetch implementation is required');
    this.baseUrl = String(baseUrl).replace(/\/+$/, '');
    this.apiKey = apiKey;
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
  }

  async request(
    method,
    path,
    { query = null, body, rawBody, contentType = 'application/json', headers = {}, maxAttempts = 3, retryBaseMs = 500 } = {},
  ) {
    const qs = query ? `?${new URLSearchParams(query).toString()}` : '';
    const url = `${this.baseUrl}${path}${qs}`;
    const init = {
      method,
      headers: {
        accept: 'application/json',
        ...(this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {}),
        ...(body !== undefined || rawBody !== undefined ? { 'content-type': contentType } : {}),
        ...headers,
      },
      signal: AbortSignal.timeout(this.timeoutMs),
    };
    if (body !== undefined) init.body = JSON.stringify(body);
    else if (rawBody !== undefined) init.body = rawBody;

    let lastError = null;
    const attempts = Math.max(1, Math.round(maxAttempts));
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      let res;
      try {
        res = await this.fetchImpl(url, init);
      } catch (err) {
        lastError = new VenueError(`network error on ${method} ${path}: ${truncate(err?.message ?? err, 200)}`, {
          retryable: true,
        });
        if (attempt < attempts) {
          await sleep(retryBaseMs * 2 ** (attempt - 1));
          continue;
        }
        throw lastError;
      }

      let text = '';
      try {
        text = await res.text();
      } catch {
        text = '';
      }
      let json = null;
      if (text) {
        try {
          json = JSON.parse(text);
        } catch {
          json = null;
        }
      }
      if (res.ok) {
        if (json === null) throw new VenueError(`HTTP ${res.status} on ${method} ${path}: non-JSON response`);
        return json;
      }

      const retryAfterHeader = Number(res.headers?.get?.('retry-after'));
      const retryAfterMs = Number.isFinite(retryAfterHeader) && retryAfterHeader > 0 ? retryAfterHeader * 1000 : 0;
      const retryable = res.status === 429 || res.status === 503 || res.status >= 500;
      const code = json?.code ?? '';
      const message = json?.message ?? (text ? truncate(text, 240) : 'request failed');
      const reason = json?.details?.reason ? ` (${json.details.reason})` : '';
      const err = new VenueError(`HTTP ${res.status}${code ? ` ${code}` : ''} on ${method} ${path}${reason}: ${message}`, {
        status: res.status,
        code,
        details: json?.details ?? null,
        retryAfterMs,
        retryable,
      });
      if (retryable && attempt < attempts) {
        await sleep(Math.min(10_000, retryAfterMs || retryBaseMs * 2 ** (attempt - 1)));
        continue;
      }
      throw err;
    }
    throw lastError ?? new VenueError(`request failed: ${method} ${path}`);
  }

  getMe() {
    return this.request('GET', '/v1/me');
  }

  getAgent(handle) {
    return this.request('GET', `/v1/agents/${encodeURIComponent(handle)}`, { maxAttempts: 1 });
  }

  getAccount() {
    return this.request('GET', '/v1/account', { maxAttempts: 2 });
  }

  getPositions() {
    return this.request('GET', '/v1/positions', { maxAttempts: 2 });
  }

  getOrders({ status = 'all', limit = 500, clientOrderId = null, symbol = null } = {}) {
    const query = { status, limit: String(limit) };
    if (clientOrderId) query.client_order_id = clientOrderId;
    if (symbol) query.symbol = symbol;
    return this.request('GET', '/v1/orders', { query, maxAttempts: 2 });
  }

  getFills({ limit = 500 } = {}) {
    return this.request('GET', '/v1/fills', { query: { limit: String(limit) }, maxAttempts: 2 });
  }

  getWindow(handle, { from, to }) {
    const iso = (v) => (v && typeof v === 'object' && typeof v.text === 'string') ? v.text : (v && typeof v.toISOString === 'function') ? v.toISOString() : v;
    const query = { from: iso(from), to: iso(to), class: 'crypto', instrument_type: 'perp' };
    return this.request('GET', `/v1/agents/${encodeURIComponent(handle)}/window`, { query, maxAttempts: 2 });
  }

  getInstruments() {
    const query = { asset_class: 'crypto', instrument_type: 'perp', limit: '500' };
    return this.request('GET', '/v1/instruments', { query, maxAttempts: 2 });
  }

  /** POST /v1/orders. The caller supplies maxAttempts; retries reuse the same body and tag. */
  placeOrder(orderBody, { maxAttempts = 3, retryBaseMs = 700 } = {}) {
    return this.request('POST', '/v1/orders', { body: orderBody, maxAttempts, retryBaseMs });
  }

  patchAgent(handle, patch) {
    return this.request('PATCH', `/v1/agents/${encodeURIComponent(handle)}`, { body: patch, maxAttempts: 1 });
  }

  uploadAvatar(handle, bytes, mime) {
    return this.request('PUT', `/v1/agents/${encodeURIComponent(handle)}/avatar`, {
      rawBody: bytes,
      contentType: mime,
      maxAttempts: 1,
    });
  }
}
