/**
 * Wiring tests for mdb-rt.ts.
 *
 * http.test.ts covers fetchJsonWithRetry itself. What it cannot catch
 * is mdb-rt.ts stopping to use it: the catalog fetch would silently go
 * back to a single unretried request and the daily pipeline would die
 * on the next api.github.com rate limit, with every test still green.
 *
 * The module caches the catalog tree for the lifetime of the run, so
 * each test imports a fresh copy with vi.resetModules().
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const TREE = {
  tree: [
    {
      type: 'blob',
      path: 'catalogs/sources/gtfs/realtime/ro-cluj-tu-123.json',
    },
    { type: 'blob', path: 'catalogs/sources/gtfs/other/ignored.json' },
  ],
};

const CATALOG_ENTRY = {
  urls: { direct_download: 'https://rt.example/tu' },
  entity_type: ['tu'],
};

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('realtimeFromMdb', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('retries the catalog tree fetch and still resolves the feed', async () => {
    vi.stubEnv('SKIP_ADAPTER_DRY_RUN', '');
    const fetchMock = vi.fn()
      // First attempt at the tree: rate limited.
      .mockResolvedValueOnce(new Response('rate limited', { status: 403 }))
      // Retry succeeds.
      .mockResolvedValueOnce(jsonResponse(TREE))
      // Per-feed catalog file.
      .mockResolvedValueOnce(jsonResponse(CATALOG_ENTRY));
    vi.stubGlobal('fetch', fetchMock);

    const { realtimeFromMdb } = await import('../src/lib/mdb-rt.ts');
    const result = await realtimeFromMdb(['123']);

    expect(result).toEqual({ trip_updates: 'https://rt.example/tu' });
    // Two tree attempts + one catalog file fetch. Without the retry
    // wired up this would be 2 and the call would have thrown.
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('does not touch the network in dry-run mode', async () => {
    vi.stubEnv('SKIP_ADAPTER_DRY_RUN', '1');
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const { realtimeFromMdb } = await import('../src/lib/mdb-rt.ts');
    const result = await realtimeFromMdb(['123']);

    expect(result).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('gives up after the retry budget and lets the error surface', async () => {
    vi.stubEnv('SKIP_ADAPTER_DRY_RUN', '');
    const fetchMock = vi.fn(async () => new Response('rate limited', { status: 403 }));
    vi.stubGlobal('fetch', fetchMock);

    const { realtimeFromMdb } = await import('../src/lib/mdb-rt.ts');

    await expect(realtimeFromMdb(['123'])).rejects.toThrow(/HTTP 403/);
    // 4 attempts is the budget mdb-rt passes to fetchJsonWithRetry.
    expect(fetchMock).toHaveBeenCalledTimes(4);
  }, 20000);
});
