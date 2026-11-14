// Checks a security.txt (RFC 9116) of one of the two sites (audit 2026-11-14, L13), and judges
// its Expires the same way wherever it is judged: CI's build job runs this file on
// dist/.well-known/security.txt, tests/unit/security-txt.test.ts imports expiryStatus.
//
//   node scripts/security-txt.mjs <security.txt> <origin, e.g. https://app.celariwallet.com>
//
// An Expires date that is near is a reminder, not a refusal (review of the release pipeline,
// item 17): the build job is one of the jobs a release needs, and a fix must be releasable in
// the weeks before the date. From WARN_DAYS before it the check warns (an annotation in GitHub
// Actions); it fails only once the date has passed, when the file on the site is no longer
// valid, or when the field is malformed. Exit status 0 unless something failed.

import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const DAY = 24 * 60 * 60 * 1000;

/** From this many days before Expires on, the checks warn. */
export const WARN_DAYS = 60;

/**
 * The state of an Expires value at `now` (milliseconds): 'error' when it is not an RFC 3339
 * UTC time or has passed, 'warn' in its last WARN_DAYS days, 'ok' before that.
 */
export function expiryStatus(expires, now = Date.now()) {
  const at = Date.parse(expires);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(expires) || Number.isNaN(at)) {
    return { level: 'error', message: `Expires is not an RFC 3339 UTC time: ${expires}` };
  }
  const days = Math.floor((at - now) / DAY);
  if (at <= now) {
    return { level: 'error', message: `Expires ${expires} has passed: renew public/ and landing/public/.well-known/security.txt (SECURITY.md)` };
  }
  if (at - now <= WARN_DAYS * DAY) {
    return { level: 'warn', message: `Expires ${expires} is ${days} days away: renew public/ and landing/public/.well-known/security.txt (SECURITY.md)` };
  }
  return { level: 'ok', message: `Expires ${expires} is ${days} days away` };
}

/** The findings for one file: [{ level: 'error' | 'warn' | 'ok', message }], in file order. */
export function checkFile(text, origin, now = Date.now()) {
  const out = [];
  if (!text.split('\n').includes(`Canonical: ${origin}/.well-known/security.txt`)) {
    out.push({ level: 'error', message: `no Canonical line for ${origin}` });
  }
  const expires = text.split('\n').filter((l) => l.startsWith('Expires: ')).map((l) => l.slice('Expires: '.length));
  if (expires.length !== 1) {
    out.push({ level: 'error', message: `needs exactly one Expires, has ${expires.length}` });
  } else {
    out.push(expiryStatus(expires[0], now));
  }
  return out;
}

function main(argv) {
  const [file, origin] = argv;
  if (!file || !origin) {
    console.error('usage: node scripts/security-txt.mjs <security.txt> <origin>');
    return 2;
  }
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    console.log(`::error title=security.txt::${file} is missing`);
    return 1;
  }
  let failed = false;
  for (const { level, message } of checkFile(text, origin)) {
    if (level === 'ok') console.log(`${file}: ${message}`);
    else console.log(`::${level === 'warn' ? 'warning' : 'error'} title=security.txt::${file}: ${message}`);
    failed ||= level === 'error';
  }
  return failed ? 1 : 0;
}

// Run as a program (not imported), compared through realpath as in deploy/cloudflare/config.mjs.
const invoked = process.argv[1] ? realpathSync(process.argv[1]) : '';
if (invoked === realpathSync(fileURLToPath(import.meta.url))) {
  process.exitCode = main(process.argv.slice(2));
}
