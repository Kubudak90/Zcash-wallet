// The lightwalletd address typed in Settings, in the one form Celari stores and compares.

/** The host (and port) of a server address, for display; the address as it is when it does not parse. */
export function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/**
 * `value` as a server address: https, no user name or password, no query and no fragment, without
 * a trailing slash; null for anything else (review round 8, A-4). Celari appends gRPC-web paths
 * to it (engine/lightd.ts, WebZjs), so with "#x" or "?x" every request went to the server's root
 * and failed, and an address typed with a space or a trailing slash read as another server than
 * the same one saved, which asked to trust it again.
 */
export function normalizeServerUrl(value: string): string | null {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) return null;
  // A bare "?" or "#" leaves search and hash empty but stays in the text: rebuilt without them.
  if (/[?#]/.test(value)) return null;
  return url.origin + url.pathname.replace(/\/+$/, '');
}

/** A server address in the form two of them are compared in: normalised when it can be, else as it is. */
const comparedForm = (url: string) => normalizeServerUrl(url) ?? url;

/**
 * The stored server when it is another one than the page's engine was started on (`engineServer`;
 * null before it has): the one the page moves to when it reloads, and until then not the one it
 * uses (audit 2026-11-14, L5). Both are compared normalised, so a server stored as 'https://x/'
 * by an older build is not another one than 'https://x' (reviewer D4-R12); null when they are
 * the same.
 */
export function serverAfterReload(engineServer: string | null, stored: string): string | null {
  return engineServer !== null && comparedForm(stored) !== comparedForm(engineServer) ? stored : null;
}
