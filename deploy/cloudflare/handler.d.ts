// Types for handler.js, so tests/unit/worker.test.ts typechecks (tsconfig.json has no allowJs).

/** An engine wasm the Worker serves from R2: its site path, byte size and SHA-256 (hex). */
export interface Engine {
  path: string;
  size: number;
  sha256: string;
}

/** The part of an R2 object the handler reads. */
export interface EngineObject {
  size: number;
  checksums?: { sha256?: ArrayBuffer };
  httpEtag: string;
  uploaded: Date;
  body?: ReadableStream | null;
}

export interface Env {
  WASM: {
    head(key: string): Promise<EngineObject | null>;
    get(key: string): Promise<EngineObject | null>;
  };
}

export const CSP: string;
export const SECURITY_HEADERS: Readonly<Record<string, string>>;

export function createHandler(engines: Engine | readonly Engine[]): {
  fetch(request: Request, env: Env): Promise<Response>;
};
