// Types for config.mjs, so tests/unit/worker-config.test.ts typechecks (tsconfig.json has no allowJs).

import type { Engine } from './handler.js';

export interface ParsedToml {
  data: Record<string, unknown>;
  unconfirmed: string[];
}

export interface ExpectedConfig {
  name: string;
  compatibility_date: string;
  compatibility_flags: string[];
  bindings: string[];
  workers_dev: boolean;
  preview_urls: boolean;
  logpush: boolean;
  observability: boolean;
  routes: string[];
  html_handling: 'none' | 'redirects';
  not_found_handling: 'single-page-application' | '404-page' | 'none';
  run_worker_first: string[];
}

export function parseToml(text: string): ParsedToml;
export function expectedConfig(toml: ParsedToml | Record<string, unknown>): ExpectedConfig;
export const NOT_VERSIONED: ReadonlySet<string>;
export function diffConfig(expected: object, live: object): { lines: string[]; differs: boolean };
export function checkEngines(toml: ParsedToml | Record<string, unknown>, engines: unknown, previous?: readonly Engine[]): Engine[];
