// Reads deploy/cloudflare/wrangler.toml and engines.json for deploy/release.sh,
// scripts/verify-live.sh and tests/unit/worker-config.test.ts (audit 2026-11-14, H1.3, H1.4;
// reviewer R2, R15). No dependency: wrangler.toml is kept to a small subset of TOML (comments,
// `key = value` with a "string" without escapes, true/false, an integer or a one-line array of
// strings, [table] and [[array.table]]), and anything outside it is refused, so what this file
// reads is what wrangler reads.
//
//   node config.mjs expected    <wrangler.toml>                 the settings release.sh compares with the live Worker, as JSON
//   node config.mjs unconfirmed <wrangler.toml>                 settings whose comment starts with "# UNCONFIRMED"
//   node config.mjs engines     <wrangler.toml> <engines.json> [<engines.json of the previous release>]
//                                                               checks the engine list (below); prints it as TSV
//   node config.mjs diff        <expected.json> <live.json>     field by field; exit 1 on any difference
//   node config.mjs html-handling <wrangler.toml>               the html_handling verify-live maps paths with

import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const KEY = /^[A-Za-z0-9_-]+$/;

/** Parses the TOML subset. Returns { data, unconfirmed: [line numbers and text] }. */
export function parseToml(text) {
  const data = {};
  let table = data;
  const unconfirmed = [];
  text.split('\n').forEach((raw, i) => {
    const n = i + 1;
    const fail = (why) => {
      throw new Error(`wrangler.toml:${n}: ${why}: ${raw}`);
    };
    const { code, comment } = splitComment(raw, fail);
    if (/^#\s*UNCONFIRMED\b/.test(comment) && code.trim() !== '') unconfirmed.push(`${n}: ${raw.trim()}`);
    const line = code.trim();
    if (line === '') return;
    let m;
    if ((m = /^\[\[([A-Za-z0-9_.-]+)\]\]$/.exec(line))) {
      const parent = walk(data, m[1].split('.').slice(0, -1), fail);
      const name = m[1].split('.').at(-1);
      parent[name] ??= [];
      if (!Array.isArray(parent[name])) fail(`${m[1]} is not an array of tables`);
      table = {};
      parent[name].push(table);
    } else if ((m = /^\[([A-Za-z0-9_.-]+)\]$/.exec(line))) {
      table = walk(data, m[1].split('.'), fail);
    } else if ((m = /^([A-Za-z0-9_-]+)\s*=\s*(.+)$/.exec(line))) {
      if (Object.hasOwn(table, m[1])) fail(`${m[1]} is set twice`);
      table[m[1]] = value(m[2].trim(), fail);
    } else {
      fail('not in the TOML subset this file may use');
    }
  });
  return { data, unconfirmed };
}

function splitComment(raw, fail) {
  let inString = false;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (c === '\\') fail('escapes are not used in this file');
    if (c === "'") fail("use double quotes");
    if (c === '"') inString = !inString;
    if (c === '#' && !inString) return { code: raw.slice(0, i), comment: raw.slice(i) };
  }
  if (inString) fail('unterminated string');
  return { code: raw, comment: '' };
}

function walk(root, path, fail) {
  let t = root;
  for (const k of path) {
    if (!KEY.test(k)) fail(`bad key ${k}`);
    t[k] ??= {};
    if (typeof t[k] !== 'object' || Array.isArray(t[k])) fail(`${k} is not a table`);
    t = t[k];
  }
  return t;
}

function value(v, fail) {
  if (v === 'true') return true;
  if (v === 'false') return false;
  if (/^-?[0-9]+$/.test(v)) return Number(v);
  if (/^"[^"]*"$/.test(v)) return v.slice(1, -1);
  if (/^\[.*\]$/.test(v)) {
    const inner = v.slice(1, -1).trim();
    if (inner === '') return [];
    const items = inner.split(',').map((s) => s.trim()).filter((s, i, a) => s !== '' || i !== a.length - 1);
    return items.map((s) => (/^"[^"]*"$/.test(s) ? s.slice(1, -1) : fail(`only arrays of strings are used: ${s}`)));
  }
  return fail(`value not in the subset: ${v}`);
}

const HTML_HANDLING = ['auto-trailing-slash', 'force-trailing-slash', 'drop-trailing-slash', 'none'];
const NOT_FOUND = ['single-page-application', '404-page', 'none'];

/**
 * The settings of the Worker that wrangler.toml asks for, in the shape release.sh builds from the
 * Cloudflare API and from read-only requests to the live site (deploy/lib.sh, live_config), so the
 * two can be compared field by field. Settings this file does not state are refused rather than
 * left to wrangler's defaults: the comparison must know what the deploy will set.
 * assets.run_worker_first is not compared (the API does not show it, and the engines it lists
 * have no static asset, so the Worker answers them either way); checkEngines checks it against
 * engines.json instead.
 */
export function expectedConfig(toml) {
  const t = toml.data ?? toml;
  const need = (cond, what) => {
    if (!cond) throw new Error(`wrangler.toml: ${what}`);
  };
  need(typeof t.name === 'string' && t.name !== '', 'name is required');
  need(typeof t.main === 'string', 'main is required');
  need(/^\d{4}-\d{2}-\d{2}$/.test(t.compatibility_date ?? ''), 'compatibility_date must be YYYY-MM-DD');
  need(Array.isArray(t.compatibility_flags), 'compatibility_flags must be stated (an empty list if none)');
  need(typeof t.workers_dev === 'boolean', 'workers_dev must be stated');
  need(typeof t.preview_urls === 'boolean', 'preview_urls must be stated');
  need(t.keep_vars === true, 'keep_vars must be true (vars set in the dashboard are kept)');
  need(typeof t.logpush === 'boolean', 'logpush must be stated');
  need(typeof t.observability?.enabled === 'boolean', '[observability] enabled must be stated');
  const a = t.assets;
  need(a && typeof a.directory === 'string', '[assets] directory is required');
  need(HTML_HANDLING.includes(a.html_handling), `[assets] html_handling must be one of ${HTML_HANDLING.join(', ')}`);
  need(NOT_FOUND.includes(a.not_found_handling), `[assets] not_found_handling must be one of ${NOT_FOUND.join(', ')}`);
  need(Array.isArray(a.run_worker_first), '[assets] run_worker_first must list the engine paths');
  const routes = t.routes ?? [];
  need(Array.isArray(routes) && routes.length > 0, 'at least one [[routes]] entry is required');
  for (const key of Object.keys(t)) {
    need(
      ['name', 'main', 'compatibility_date', 'compatibility_flags', 'workers_dev', 'preview_urls', 'keep_vars', 'logpush', 'observability', 'assets', 'routes', 'r2_buckets'].includes(key),
      `${key} is not compared with the live Worker by release.sh; add it to deploy/cloudflare/config.mjs first`,
    );
  }
  const bindings = (t.r2_buckets ?? []).map((b) => `r2_bucket ${b.binding} ${b.bucket_name}`);
  if (a.binding) bindings.push(`assets ${a.binding}`);
  return {
    name: t.name,
    compatibility_date: t.compatibility_date,
    compatibility_flags: [...t.compatibility_flags].sort(),
    bindings: bindings.sort(),
    workers_dev: t.workers_dev,
    preview_urls: t.preview_urls,
    logpush: t.logpush,
    observability: t.observability.enabled,
    routes: routes
      .map((r) => (r.custom_domain === true ? `custom_domain ${r.pattern}` : `route ${r.pattern}`))
      .sort(),
    html_handling: a.html_handling === 'none' ? 'none' : 'redirects',
    not_found_handling: a.not_found_handling,
  };
}

/**
 * Settings `wrangler rollback` does not restore (they belong to the script, not to a version),
 * so a deploy that changes one of them cannot be undone with the printed rollback command.
 */
export const NOT_VERSIONED = new Set(['routes', 'workers_dev', 'preview_urls', 'logpush', 'observability']);

/** Field-by-field comparison; returns the lines to print and whether anything differs. */
export function diffConfig(expected, live) {
  const lines = [];
  let differs = false;
  for (const key of Object.keys(expected)) {
    const want = JSON.stringify(expected[key]);
    const have = JSON.stringify(live[key] ?? null);
    const kind = NOT_VERSIONED.has(key) ? 'not versioned: wrangler rollback does NOT restore it' : 'versioned';
    if (want === have) {
      lines.push(`same     ${key} = ${want}`);
    } else {
      differs = true;
      lines.push(`DIFFERS  ${key}: live ${have}, repository ${want} (${kind})`);
    }
  }
  return { lines, differs };
}

const ENGINE_PATH = /^\/assets\/[A-Za-z0-9_-]+\.wasm$/;

/**
 * Checks engines.json (reviewer R15): well-formed entries, no path twice, every entry of the
 * previous release's list still there and unchanged (the list only grows, like R2), and
 * assets.run_worker_first naming exactly the listed paths, so each one reaches the Worker.
 */
export function checkEngines(toml, engines, previous = []) {
  const t = toml.data ?? toml;
  if (!Array.isArray(engines) || engines.length === 0) throw new Error('engines.json: a non-empty list is required');
  const seen = new Map();
  for (const e of engines) {
    const ok =
      e && Object.keys(e).sort().join() === 'path,sha256,size' && ENGINE_PATH.test(e.path) &&
      Number.isSafeInteger(e.size) && e.size > 0 && /^[0-9a-f]{64}$/.test(e.sha256);
    if (!ok) throw new Error(`engines.json: not an engine entry: ${JSON.stringify(e)}`);
    if (seen.has(e.path)) throw new Error(`engines.json: ${e.path} is listed twice`);
    seen.set(e.path, e);
  }
  for (const p of previous) {
    const now = seen.get(p.path);
    if (!now) throw new Error(`engines.json: ${p.path} was served by the previous release and is gone; the list only grows (an open tab or a rollback still loads it)`);
    if (now.size !== p.size || now.sha256 !== p.sha256) throw new Error(`engines.json: ${p.path} changed since the previous release; an engine path never changes its bytes`);
  }
  const routed = [...(t.assets?.run_worker_first ?? [])].sort();
  const listed = [...seen.keys()].sort();
  if (JSON.stringify(routed) !== JSON.stringify(listed)) {
    throw new Error(`wrangler.toml [assets] run_worker_first ${JSON.stringify(routed)} must list exactly the engines of engines.json ${JSON.stringify(listed)}`);
  }
  return engines;
}

function main(argv) {
  const [cmd, ...args] = argv;
  const toml = (p) => parseToml(readFileSync(p, 'utf8'));
  const json = (p) => JSON.parse(readFileSync(p, 'utf8'));
  switch (cmd) {
    case 'expected':
      console.log(JSON.stringify(expectedConfig(toml(args[0]))));
      return 0;
    case 'unconfirmed':
      for (const l of toml(args[0]).unconfirmed) console.log(l);
      return 0;
    case 'engines':
      for (const e of checkEngines(toml(args[0]), json(args[1]), args[2] ? json(args[2]) : [])) {
        console.log(`${e.path}\t${e.size}\t${e.sha256}`);
      }
      return 0;
    case 'diff': {
      const { lines, differs } = diffConfig(json(args[0]), json(args[1]));
      for (const l of lines) console.log(l);
      return differs ? 1 : 0;
    }
    case 'html-handling':
      console.log(toml(args[0]).data.assets?.html_handling ?? 'auto-trailing-slash');
      return 0;
    default:
      console.error('usage: node config.mjs expected|unconfirmed|engines|diff|html-handling ...');
      return 2;
  }
}

// Run as a program (not imported): compared through realpath, since a temporary directory can
// sit behind a symlink (macOS /var), and a silent no-op here would pass every check.
const invoked = process.argv[1] ? realpathSync(process.argv[1]) : '';
if (invoked === realpathSync(fileURLToPath(import.meta.url))) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (e) {
    console.error(`error: ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
  }
}
