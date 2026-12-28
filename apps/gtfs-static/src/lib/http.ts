/**
 * Shared HTTP helpers - single User-Agent + WAF body guard.
 *
 * The WAF guard lives in @n3ary/gtfs-spec/waf so every consumer
 * (publisher + every feed adapter) shares one implementation. See
 * the module header in packages/spec/src/waf/index.ts for the
 * detection policy + rationale.
 *
 * History: previously had a local copy of the WAF body guard in
 * this file. Centralised so a new WAF fingerprint only needs
 * adding in one place - and so the publisher and every adapter
 * can't drift on what counts as "looks like a WAF".
 */

import { createWriteStream } from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { assertNotWafResponse } from '@n3ary/gtfs-spec/waf';

export const UA = 'gtfs/2.0 (https://github.com/n3ary/gtfs-publisher)';

/**
 * Non-2xx response. Carries the status so a caller can decide whether
 * the failure is worth retrying. The message format is unchanged
 * (`GET <url>: HTTP <status>`) so existing log greps and tests keep
 * working.
 */
export class HttpStatusError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = 'HttpStatusError';
    this.status = status;
  }
}

export async function fetchJson(url: string, extraHeaders: Record<string, string> = {}): Promise<unknown> {
  const res = await fetch(url, { headers: { 'User-Agent': UA, ...extraHeaders } });
  if (!res.ok) throw new HttpStatusError(`GET ${url}: HTTP ${res.status}`, res.status);
  // Guard catches the 200+HTML / 200+error-JSON cases that
  // res.json() would otherwise either parse as data or fail with
  // a generic SyntaxError. Adds URL + marker context.
  const { buf } = await assertNotWafResponse(res, url, 'json');
  try {
    return JSON.parse(buf.toString('utf8'));
  } catch (e) {
    throw new Error(`GET ${url}: response body is not valid JSON: ${(e as Error).message}`);
  }
}

export async function fetchText(url: string): Promise<string> {
  const res = await fetch(url, { headers: { 'User-Agent': UA } });
  if (!res.ok) throw new Error(`GET ${url}: HTTP ${res.status}`);
  return res.text();
}

export async function fetchToFile(url: string, dest: string): Promise<void> {
  const res = await fetch(url, { headers: { 'User-Agent': UA } });
  if (!res.ok || !res.body) throw new Error(`GET ${url}: HTTP ${res.status}`);
  // Buffer the body in memory so we can sniff for WAF HTML /
  // captcha pages BEFORE writing to disk. fetchToFile is used for
  // .gtfs.zip downloads (Transitous + remote sources). A Cloudflare
  // challenge page returned with HTTP 200 used to be written to
  // disk as a zip file - either failing unzip loudly downstream or
  // parsing as garbage rows. Either way the published SQLite ended
  // up poisoned.
  const { buf } = await assertNotWafResponse(res, url, 'zip');
  await pipeline(Readable.from(buf), createWriteStream(dest));
}

/**
 * Statuses worth retrying: rate limiting (403 from api.github.com,
 * 429 from anywhere), request timeout / overload, and the usual
 * upstream 5xx set. Everything else - 404, 401, a WAF page, malformed
 * JSON - is a deterministic answer from the server, and retrying only
 * delays the real error.
 */
const RETRYABLE_STATUS = new Set([403, 408, 425, 429, 500, 502, 503, 504]);

export interface RetryOptions {
  /** Total attempts, including the first one. Default 4. */
  attempts?: number;
  /** Delay before the second attempt; doubles each time. Default 1000ms. */
  baseDelayMs?: number;
  /** Upper bound for the backoff delay. Default 8000ms. */
  maxDelayMs?: number;
  /** Called before each sleep, for logging. */
  onRetry?: (info: {
    attempt: number;
    attempts: number;
    /** Absent for network-level failures (no HTTP response at all). */
    status?: number | undefined;
    delayMs: number;
    error: string;
  }) => void;
  /** Injectable for tests; defaults to setTimeout. */
  sleep?: (ms: number) => Promise<void>;
}

function retryability(err: unknown): { retryable: boolean; status?: number } {
  if (err instanceof HttpStatusError) {
    return { retryable: RETRYABLE_STATUS.has(err.status), status: err.status };
  }
  // DNS failures, connection resets and timeouts surface as a plain
  // TypeError out of fetch - transient by nature, so worth one more go.
  if (err instanceof TypeError) return { retryable: true };
  return { retryable: false };
}

/**
 * fetchJson with bounded exponential backoff on transient failures.
 *
 * Deliberately narrow: it only retries transport-level problems. A WAF
 * page or a malformed body is a real answer about the content, and the
 * guard's job is to fail loudly on those - retrying would just hide a
 * poisoned upstream behind a longer wait.
 */
export async function fetchJsonWithRetry(
  url: string,
  extraHeaders: Record<string, string> = {},
  opts: RetryOptions = {},
): Promise<unknown> {
  const attempts = Math.max(1, opts.attempts ?? 4);
  const baseDelayMs = opts.baseDelayMs ?? 1000;
  const maxDelayMs = opts.maxDelayMs ?? 8000;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  let lastErr: unknown;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await fetchJson(url, extraHeaders);
    } catch (err) {
      lastErr = err;
      const { retryable, status } = retryability(err);
      if (!retryable || attempt === attempts) throw err;

      const backoff = Math.min(baseDelayMs * 2 ** (attempt - 1), maxDelayMs);
      // Jitter so a burst of parallel runs doesn't retry in lockstep.
      const delayMs = backoff + Math.floor(Math.random() * 250);
      opts.onRetry?.({
        attempt,
        attempts,
        status,
        delayMs,
        error: (err as Error).message,
      });
      await sleep(delayMs);
    }
  }
  throw lastErr;
}