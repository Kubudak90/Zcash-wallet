// Types for security-txt.mjs, so tests/unit/security-txt.test.ts typechecks (tsconfig.json has no allowJs).

export interface Finding {
  level: 'ok' | 'warn' | 'error';
  message: string;
}

export const WARN_DAYS: number;
export function expiryStatus(expires: string, now?: number): Finding;
export function checkFile(text: string, origin: string, now?: number): Finding[];
