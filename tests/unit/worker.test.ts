import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { SECURITY_HEADERS, createHandler, type Engine, type EngineObject, type Env } from '../../deploy/cloudflare/handler.js';

// The celari-app Worker that serves the engine wasm from R2 (audit 2026-11-14, H1.4; reviewer R1,
// R7, R15): the live Worker's logic, now in the repository.

const BYTES = new TextEncoder().encode('\0asm pretend engine bytes');
const SHA = createHash('sha256').update(BYTES).digest();
const ENGINE: Engine = { path: '/assets/webzjs_wallet_bg-AbCd1234.wasm', size: BYTES.length, sha256: SHA.toString('hex') };
const OLD: Engine = { path: '/assets/webzjs_wallet_bg-0ld0ld00.wasm', size: 3, sha256: createHash('sha256').update('old').digest('hex') };
const ETAG = '"0123abcd"';
const UPLOADED = new Date('2026-11-09T14:43:00.500Z');

/** An R2 object as the binding returns it; `cancelled` records a body that was cancelled. */
function object(over: Partial<EngineObject> = {}, bytes: Uint8Array = BYTES) {
  const state = { cancelled: false };
  const body = new ReadableStream({
    start(c) {
      c.enqueue(bytes);
      c.close();
    },
    cancel() {
      state.cancelled = true;
    },
  });
  const sha = createHash('sha256').update(bytes).digest();
  const obj: EngineObject = {
    size: bytes.length,
    checksums: { sha256: sha.buffer.slice(sha.byteOffset, sha.byteOffset + sha.byteLength) },
    httpEtag: ETAG,
    uploaded: UPLOADED,
    body,
    ...over,
  };
  return { obj, state };
}

/** env.WASM with one stored object (or none), recording which keys were read. */
function env(stored: EngineObject | null, key = ENGINE.path.slice(1)) {
  const reads: string[] = [];
  const find = async (k: string) => {
    reads.push(k);
    return k === key ? stored : null;
  };
  const e: Env = { WASM: { head: find, get: find } };
  return { env: e, reads };
}

const handler = createHandler([OLD, ENGINE]);
const req = (path: string, init: RequestInit = {}) => new Request(`https://app.celariwallet.com${path}`, init);

/** The /* block of public/_headers, as a header map. */
function headersBlock(): Record<string, string> {
  const text = readFileSync(new URL('../../public/_headers', import.meta.url), 'utf8');
  const out: Record<string, string> = {};
  let inBlock = false;
  for (const line of text.split('\n')) {
    if (line.startsWith('#') || line.trim() === '') continue;
    if (!/^\s/.test(line)) {
      inBlock = line.trim() === '/*';
      continue;
    }
    if (inBlock) {
      const i = line.indexOf(':');
      out[line.slice(0, i).trim()] = line.slice(i + 1).trim();
    }
  }
  return out;
}

describe('the celari-app Worker', () => {
  it('answers 404, no-store, for any path that is not a listed engine, without reading R2', async () => {
    const { env: e, reads } = env(object().obj);
    for (const path of ['/', '/index.html', '/assets/webzjs_wallet_bg-other.wasm', `${ENGINE.path}x`]) {
      const res = await handler.fetch(req(path), e);
      expect(res.status).toBe(404);
      expect(res.headers.get('Cache-Control')).toBe('no-store');
    }
    expect(reads).toEqual([]);
  });

  it('refuses methods other than GET and HEAD with 405 and Allow', async () => {
    const res = await handler.fetch(req(ENGINE.path, { method: 'POST', body: 'x' }), env(object().obj).env);
    expect(res.status).toBe(405);
    expect(res.headers.get('Allow')).toBe('GET, HEAD');
  });

  it('refuses cross-site and same-site requests (hotlinking) with 403', async () => {
    for (const site of ['cross-site', 'same-site']) {
      const { env: e, reads } = env(object().obj);
      const res = await handler.fetch(req(ENGINE.path, { headers: { 'Sec-Fetch-Site': site } }), e);
      expect(res.status).toBe(403);
      expect(res.headers.get('Vary')).toBe('Sec-Fetch-Site');
      expect(reads).toEqual([]);
    }
  });

  it('serves the engine with its headers when Sec-Fetch-Site is same-origin or absent (curl)', async () => {
    for (const headers of [{ 'Sec-Fetch-Site': 'same-origin' }, {} as Record<string, string>]) {
      const res = await handler.fetch(req(ENGINE.path, { headers }), env(object().obj).env);
      expect(res.status).toBe(200);
      expect(new Uint8Array(await res.arrayBuffer())).toEqual(BYTES);
      expect(res.headers.get('Content-Type')).toBe('application/wasm');
      expect(res.headers.get('Content-Length')).toBe(String(BYTES.length));
      expect(res.headers.get('Cache-Control')).toBe('public, max-age=31536000, immutable');
      expect(res.headers.get('ETag')).toBe(ETAG);
      expect(res.headers.get('Vary')).toBe('Sec-Fetch-Site');
      expect(res.headers.get('Last-Modified')).toBe(UPLOADED.toUTCString());
      for (const [name, value] of Object.entries(headersBlock())) expect(res.headers.get(name), name).toBe(value);
    }
  });

  it('serves every listed engine, so a tab of an earlier release still finds its wasm (reviewer R15)', async () => {
    const { obj } = object({}, new TextEncoder().encode('old'));
    const res = await handler.fetch(req(OLD.path), env(obj, OLD.path.slice(1)).env);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('old');
  });

  it('answers HEAD from the object metadata', async () => {
    const res = await handler.fetch(req(ENGINE.path, { method: 'HEAD' }), env(object({ body: undefined }).obj).env);
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Length')).toBe(String(BYTES.length));
  });

  it('answers 404 when R2 has no object under the path', async () => {
    const res = await handler.fetch(req(ENGINE.path), env(null).env);
    expect(res.status).toBe(404);
  });

  it('refuses an object whose size is off by one, and cancels its body (503)', async () => {
    for (const size of [BYTES.length - 1, BYTES.length + 1]) {
      const { obj, state } = object({ size });
      const res = await handler.fetch(req(ENGINE.path), env(obj).env);
      expect(res.status).toBe(503);
      expect(await res.text()).toBe('Wallet engine unavailable\n');
      expect(state.cancelled).toBe(true);
    }
  });

  it('refuses an object whose SHA-256 checksum differs by one bit (503)', async () => {
    const bad = Buffer.from(SHA);
    bad[31] = bad[31]! ^ 1;
    const { obj, state } = object({ checksums: { sha256: bad.buffer.slice(bad.byteOffset, bad.byteOffset + 32) } });
    const res = await handler.fetch(req(ENGINE.path), env(obj).env);
    expect(res.status).toBe(503);
    expect(state.cancelled).toBe(true);
  });

  it('refuses an object stored without a SHA-256 checksum (a plain or multipart upload) (503; reviewer R1)', async () => {
    for (const checksums of [undefined, {}, { sha256: new ArrayBuffer(16) }]) {
      const res = await handler.fetch(req(ENGINE.path), env(object({ checksums }).obj).env);
      expect(res.status).toBe(503);
    }
  });

  it('answers If-None-Match with 304 and no body', async () => {
    for (const inm of [ETAG, `W/${ETAG}`, '*', `"zzz", ${ETAG}`]) {
      const { obj, state } = object();
      const res = await handler.fetch(req(ENGINE.path, { headers: { 'If-None-Match': inm } }), env(obj).env);
      expect(res.status, inm).toBe(304);
      expect(res.body).toBeNull();
      expect(res.headers.get('Content-Length')).toBeNull();
      expect(state.cancelled).toBe(true);
    }
    const res = await handler.fetch(req(ENGINE.path, { headers: { 'If-None-Match': '"other"' } }), env(object().obj).env);
    expect(res.status).toBe(200);
  });

  it('answers If-Modified-Since with 304 when the object is not newer', async () => {
    const res = await handler.fetch(
      req(ENGINE.path, { headers: { 'If-Modified-Since': UPLOADED.toUTCString() } }),
      env(object().obj).env,
    );
    expect(res.status).toBe(304);
  });

  it('answers a mismatched If-Match with 412', async () => {
    const { obj, state } = object();
    const res = await handler.fetch(req(ENGINE.path, { headers: { 'If-Match': '"other"' } }), env(obj).env);
    expect(res.status).toBe(412);
    expect(state.cancelled).toBe(true);
    const ok = await handler.fetch(req(ENGINE.path, { headers: { 'If-Match': ETAG } }), env(object().obj).env);
    expect(ok.status).toBe(200);
  });

  it('refuses a malformed engine list', () => {
    expect(() => createHandler([])).toThrow(/no engine/);
    expect(() => createHandler([ENGINE, ENGINE])).toThrow(/twice/);
    expect(() => createHandler({ ...ENGINE, sha256: 'DE38' })).toThrow(/not an engine entry/);
    expect(() => createHandler({ ...ENGINE, path: '/index.html' })).toThrow(/not an engine entry/);
    expect(() => createHandler({ ...ENGINE, size: 0 })).toThrow(/not an engine entry/);
    expect(createHandler(ENGINE)).toBeTruthy();
  });

  it('sends the same security headers as public/_headers', () => {
    expect(SECURITY_HEADERS).toEqual(headersBlock());
  });
});
