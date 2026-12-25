// Serves app.celariwallet.com on Cloudflare Workers (the celari-app Worker; audit 2026-11-14,
// H1.4). This is the live Worker's code, moved into the repository unchanged in behaviour,
// with three edits: a local hex() instead of Uint8Array.prototype.toHex (not in Node, where
// tests/unit/worker.test.ts runs it); the Permissions-Policy that public/_headers sends too
// (L16a); and a list of engines instead of one (reviewer R15, below).
//
// Everything is a static asset (site/, with headers from site/_headers, which is
// public/_headers) except the wallet engine's wasm, which is over the 25 MiB static-asset
// limit. That file lives in the R2 bucket bound as WASM, under the same path it has on the
// site, and is served here, same-origin, so the page stays cross-origin isolated and the build
// needs no change. Only the engines' paths are routed to this code (assets.run_worker_first in
// wrangler.toml lists them).
//
// The engines come from deploy/cloudflare/engines.json, a list that only grows: R2 is
// add-only, so a tab opened before a release that changed the engine, and a rollback to an
// earlier Worker version, still find the wasm their page asks for. Each one is served only if
// the stored object has exactly the listed size and the SHA-256 checksum R2 recorded when
// deploy/release.sh uploaded it (R2 keeps a SHA-256 only when the uploader supplies one).

export const CSP =
  "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self' blob:; " +
  "connect-src 'self' https:; img-src 'self' data:; style-src 'self' 'unsafe-inline'; " +
  "object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

// The same headers public/_headers puts on every static asset (tests/unit/vite-security.test.ts
// keeps the two equal).
export const SECURITY_HEADERS = Object.freeze({
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Strict-Transport-Security": "max-age=63072000",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
  "Content-Security-Policy": CSP,
});

const ENGINE_PATH = /^\/assets\/[A-Za-z0-9_-]+\.wasm$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;

/**
 * @param {{path: string, size: number, sha256: string} | readonly {path: string, size: number, sha256: string}[]} engines
 */
export function createHandler(engines) {
  const list = Array.isArray(engines) ? engines : [engines];
  if (list.length === 0) throw new Error("no engine to serve");
  const byPath = new Map();
  for (const e of list) {
    if (!ENGINE_PATH.test(e?.path ?? "") || !Number.isSafeInteger(e.size) || e.size <= 0 || !SHA256_HEX.test(e.sha256 ?? "")) {
      throw new Error(`not an engine entry: ${JSON.stringify(e)}`);
    }
    if (byPath.has(e.path)) throw new Error(`engine listed twice: ${e.path}`);
    byPath.set(e.path, Object.freeze({ path: e.path, size: e.size, sha256: e.sha256 }));
  }

  return {
    async fetch(request, env) {
      const url = new URL(request.url);

      const engine = byPath.get(url.pathname);
      if (!engine) return plain(404, "Not Found\n");

      if (request.method !== "GET" && request.method !== "HEAD") {
        return plain(405, "Method Not Allowed\n", { Allow: "GET, HEAD" });
      }

      // Only the wallet's own pages load the engine. Refuse other sites embedding or
      // hotlinking it; browsers send Sec-Fetch-Site, other clients may not.
      const site = request.headers.get("Sec-Fetch-Site");
      if (site === "cross-site" || site === "same-site") {
        return plain(403, "Forbidden\n", { Vary: "Sec-Fetch-Site" });
      }

      const key = engine.path.slice(1);
      const object = request.method === "HEAD" ? await env.WASM.head(key) : await env.WASM.get(key);
      if (!object) return plain(404, "Not Found\n");

      if (!verified(object, engine)) {
        await object.body?.cancel();
        return plain(503, "Wallet engine unavailable\n");
      }

      const status = conditionalStatus(request.headers, object);
      if (status !== 200) await object.body?.cancel();
      if (status === 412) return plain(412, "Precondition Failed\n");

      return new Response(status === 200 ? object.body ?? null : null, {
        status,
        headers: wasmHeaders(object, status),
      });
    },
  };
}

function hex(buffer) {
  return Array.from(new Uint8Array(buffer), (b) => b.toString(16).padStart(2, "0")).join("");
}

function verified(object, engine) {
  const checksum = object.checksums?.sha256;
  return object.size === engine.size &&
    checksum?.byteLength === 32 &&
    hex(checksum) === engine.sha256;
}

function plain(status, text, extra = {}) {
  return new Response(text, {
    status,
    headers: {
      ...SECURITY_HEADERS,
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store",
      ...extra,
    },
  });
}

function conditionalStatus(headers, object) {
  const etag = object.httpEtag;
  const uploaded = Math.floor(object.uploaded.getTime() / 1_000) * 1_000;
  const ifMatch = headers.get("If-Match");
  const unmodifiedSince = Date.parse(headers.get("If-Unmodified-Since"));
  if (ifMatch !== null ? !matchesEtag(ifMatch, etag) : uploaded > unmodifiedSince) {
    return 412;
  }

  const ifNoneMatch = headers.get("If-None-Match");
  const modifiedSince = Date.parse(headers.get("If-Modified-Since"));
  if (ifNoneMatch !== null ? matchesEtag(ifNoneMatch, etag, true) : uploaded <= modifiedSince) {
    return 304;
  }
  return 200;
}

function matchesEtag(value, etag, weak = false) {
  if (value.trim() === "*") return true;
  const tags = value.match(/(?:W\/)?"[^"]*"/g) ?? [];
  return tags.some((tag) => (weak ? tag.replace(/^W\//, "") : tag) === etag);
}

function wasmHeaders(object, status) {
  return {
    ...SECURITY_HEADERS,
    "Content-Type": "application/wasm",
    ...(status === 200 ? { "Content-Length": String(object.size) } : {}),
    "Cache-Control": "public, max-age=31536000, immutable",
    "Last-Modified": object.uploaded.toUTCString(),
    Vary: "Sec-Fetch-Site",
    ETag: object.httpEtag,
  };
}
