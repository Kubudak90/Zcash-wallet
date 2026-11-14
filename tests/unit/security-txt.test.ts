import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { WARN_DAYS, checkFile, expiryStatus } from '../../scripts/security-txt.mjs';

// The security contact of both sites (audit 2026-11-14, L13): RFC 9116 security.txt for
// app.celariwallet.com (public/, copied into dist/ by the build) and celariwallet.com
// (landing/public/), and SECURITY.md in the repository. Reports go through GitHub private
// vulnerability reporting only, no e-mail address.

const path = (p: string) => new URL(`../../${p}`, import.meta.url);
const read = (p: string) => readFileSync(path(p), 'utf8');

const REPO = 'https://github.com/Kubudak90/Zcash-wallet';
const CONTACT = `${REPO}/security/advisories/new`;
const POLICY = `${REPO}/blob/main/SECURITY.md`;
const DAY = 24 * 60 * 60 * 1000;

/** Field name (lower case) -> values, in file order. Comments and blank lines are skipped. */
function fields(text: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const line of text.split('\n')) {
    if (line === '' || line.startsWith('#')) continue;
    const m = /^([A-Za-z][A-Za-z0-9-]*): (\S.*)$/.exec(line);
    if (!m) throw new Error(`not a field line: ${JSON.stringify(line)}`);
    const name = m[1]!.toLowerCase();
    out.set(name, [...(out.get(name) ?? []), m[2]!]);
  }
  return out;
}

const SITES = [
  { file: 'public/.well-known/security.txt', origin: 'https://app.celariwallet.com' },
  { file: 'landing/public/.well-known/security.txt', origin: 'https://celariwallet.com' },
] as const;

describe.each(SITES)('$file', ({ file, origin }) => {
  it('exists', () => {
    expect(existsSync(path(file))).toBe(true);
  });

  const text = existsSync(path(file)) ? read(file) : '';
  const f = fields(text);

  it('is plain ASCII text with LF line endings and a final newline (RFC 9116 section 3)', () => {
    expect(text).toMatch(/^[\x20-\x7e\n]+$/);
    expect(text.endsWith('\n')).toBe(true);
  });

  it('names GitHub private vulnerability reporting as the only contact', () => {
    expect(f.get('contact')).toEqual([CONTACT]);
  });

  it('carries its own canonical URL and the policy', () => {
    expect(f.get('canonical')).toEqual([`${origin}/.well-known/security.txt`]);
    expect(f.get('policy')).toEqual([POLICY]);
    expect(f.get('preferred-languages')).toEqual(['en, tr']);
  });

  it('has one Expires, an RFC 3339 UTC time that has not passed and is less than a year ahead', () => {
    const exp = f.get('expires') ?? [];
    expect(exp).toHaveLength(1);
    // The same judgement as CI's build job (scripts/security-txt.mjs). A date that is near is
    // a reminder to renew, not a failure: this suite is one of the jobs a release needs, and a
    // fix must stay releasable in the weeks before the date (review of the release pipeline,
    // item 17). It fails once the date has passed.
    const status = expiryStatus(exp[0]!);
    if (status.level === 'warn') {
      console.warn(`${file}: ${status.message}`);
      if (process.env.GITHUB_ACTIONS) console.log(`::warning title=security.txt::${file}: ${status.message}`);
    }
    expect(status.level, status.message).not.toBe('error');
    // RFC 9116 section 2.5.5 recommends less than a year.
    expect(Date.parse(exp[0]!) - Date.now()).toBeLessThan(366 * DAY);
  });

  it('passes the check CI runs on the built copy', () => {
    expect(checkFile(text, origin).filter((x) => x.level === 'error')).toEqual([]);
  });

  it('uses only fields RFC 9116 defines', () => {
    const known = ['acknowledgments', 'canonical', 'contact', 'encryption', 'expires', 'hiring', 'policy', 'preferred-languages'];
    for (const name of f.keys()) expect(known).toContain(name);
  });
});

describe('the two security.txt files', () => {
  it('differ only in Canonical, so they are renewed together', () => {
    const strip = (p: string) => (existsSync(path(p)) ? read(p) : p).replace(/^Canonical: .*$/m, '');
    expect(strip(SITES[0].file)).toBe(strip(SITES[1].file));
  });
});

// Review of the release pipeline, item 17: a near Expires warns, only a passed one fails.
describe('scripts/security-txt.mjs', () => {
  const NOW = Date.parse('2026-11-14T12:00:00Z');
  const inDays = (days: number) => new Date(NOW + days * DAY).toISOString().replace(/\.\d+Z$/, 'Z');

  it('warns from 60 days before Expires', () => {
    expect(WARN_DAYS).toBe(60);
    expect(expiryStatus(inDays(61), NOW).level).toBe('ok');
    expect(expiryStatus(inDays(60), NOW)).toEqual({
      level: 'warn',
      message: `Expires ${inDays(60)} is 60 days away: renew public/ and landing/public/.well-known/security.txt (SECURITY.md)`,
    });
    expect(expiryStatus(inDays(30), NOW).level).toBe('warn');
    expect(expiryStatus(inDays(1), NOW).level).toBe('warn');
    expect(expiryStatus(new Date(NOW + 1000).toISOString(), NOW).level).toBe('warn');
  });

  it('fails only once Expires has passed, or when it is not an RFC 3339 UTC time', () => {
    expect(expiryStatus(new Date(NOW).toISOString(), NOW).level).toBe('error');
    expect(expiryStatus(inDays(-1), NOW)).toMatchObject({ level: 'error', message: expect.stringContaining('has passed') });
    for (const bad of ['', '2027-11-01', '2027-11-01T00:00:00+03:00', '2027-13-01T00:00:00Z', 'next year']) {
      expect(expiryStatus(bad, NOW), bad).toMatchObject({ level: 'error', message: expect.stringContaining('not an RFC 3339 UTC time') });
    }
  });

  const ORIGIN = 'https://app.celariwallet.com';
  const file = (expires: string[], canonical = `${ORIGIN}/.well-known/security.txt`) =>
    [`Contact: ${CONTACT}`, ...expires.map((e) => `Expires: ${e}`), `Canonical: ${canonical}`, ''].join('\n');

  it('wants the Canonical line of the site and exactly one Expires', () => {
    expect(checkFile(file([inDays(200)]), ORIGIN, NOW)).toEqual([{ level: 'ok', message: `Expires ${inDays(200)} is 200 days away` }]);
    expect(checkFile(file([inDays(200)], 'https://celariwallet.com/.well-known/security.txt'), ORIGIN, NOW)[0]).toEqual({
      level: 'error',
      message: `no Canonical line for ${ORIGIN}`,
    });
    expect(checkFile(file([]), ORIGIN, NOW)).toEqual([{ level: 'error', message: 'needs exactly one Expires, has 0' }]);
    expect(checkFile(file([inDays(200), inDays(300)]), ORIGIN, NOW)).toEqual([{ level: 'error', message: 'needs exactly one Expires, has 2' }]);
  });

  // As CI's build job runs it: the exit status decides whether the job (and so a release) fails.
  const SCRIPT = fileURLToPath(new URL('../../scripts/security-txt.mjs', import.meta.url));
  const run = (content: string | null) => {
    const dir = mkdtempSync(join(tmpdir(), 'security-txt-'));
    const path = join(dir, 'security.txt');
    if (content !== null) writeFileSync(path, content);
    try {
      return { status: 0, out: execFileSync(process.execPath, [SCRIPT, path, ORIGIN], { encoding: 'utf8' }) };
    } catch (e) {
      const err = e as { status: number; stdout: string };
      return { status: err.status, out: err.stdout };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const fromNow = (days: number) => new Date(Date.now() + days * DAY).toISOString().replace(/\.\d+Z$/, 'Z');

  it('as a program: passes quietly when Expires is far, passes with a warning annotation when it is near', () => {
    const far = run(file([fromNow(200)]));
    expect(far.status).toBe(0);
    expect(far.out).not.toContain('::');
    const near = run(file([fromNow(20)]));
    expect(near.status).toBe(0);
    expect(near.out).toMatch(/^::warning title=security\.txt::.*is (19|20) days away: renew/m);
    expect(near.out).not.toContain('::error');
  });

  it('as a program: fails with an error annotation when Expires has passed, or the file is wrong or missing', () => {
    const past = run(file([fromNow(-1)]));
    expect(past.status).toBe(1);
    expect(past.out).toMatch(/^::error title=security\.txt::.*has passed/m);
    expect(run(file([fromNow(200)], 'https://elsewhere.example/.well-known/security.txt'))).toMatchObject({ status: 1 });
    expect(run(file([]))).toMatchObject({ status: 1 });
    const missing = run(null);
    expect(missing.status).toBe(1);
    expect(missing.out).toMatch(/^::error title=security\.txt::.*is missing/m);
  });
});

describe('SECURITY.md', () => {
  const text = existsSync(path('SECURITY.md')) ? read('SECURITY.md') : '';

  it('points to private vulnerability reporting and both security.txt files', () => {
    expect(text).toContain(CONTACT);
    expect(text).toContain('public/.well-known/security.txt');
    expect(text).toContain('landing/public/.well-known/security.txt');
  });

  it('gives no e-mail address (DECISIONS: GitHub private reporting only)', () => {
    expect(text).not.toMatch(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/);
  });
});
