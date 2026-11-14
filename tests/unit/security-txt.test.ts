import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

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

  it('has one Expires, an RFC 3339 UTC time in the future and less than a year ahead', () => {
    const exp = f.get('expires') ?? [];
    expect(exp).toHaveLength(1);
    expect(exp[0]).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/);
    const at = Date.parse(exp[0]!);
    expect(at).toBeGreaterThan(Date.now());
    // RFC 9116 section 2.5.5 recommends less than a year. CI's build job also wants more than
    // 30 days left, and scripts/verify-live.sh warns 30 days before it passes.
    expect(at - Date.now()).toBeLessThan(366 * DAY);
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
