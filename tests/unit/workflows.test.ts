import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

// What the release rests on in .github/workflows (audit 2026-11-14, H1.1, H1.2, H1.5; review of
// the release pipeline, items 1, 10, 16 and 17): which run uploads the release artifact, what
// the attest job may sign and with which permissions, and how the weekly live check runs. A
// condition dropped from an `if:` or a permission added to a job changes none of the other
// tests, so they are stated here.

const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');

type Yaml = string | Yaml[] | { [key: string]: Yaml };
type YamlMap = { [key: string]: Yaml };

/**
 * Reads the subset of YAML the workflows use, and refuses anything else, as
 * deploy/cloudflare/config.mjs does for wrangler.toml (no YAML package is a dependency):
 * block mappings and sequences, `- key: value` items, plain and quoted scalars (kept as
 * strings), one-line `[a, b]` lists, `|` blocks, and comments.
 */
function parseYaml(text: string): Yaml {
  const lines = text.split('\n');
  let i = 0;
  const fail = (why: string): never => {
    throw new Error(`workflow line ${i + 1}: ${why}: ${lines[i] ?? '<end>'}`);
  };
  const indentOf = (l: string) => l.length - l.trimStart().length;
  /** Moves to the next line that is not blank or a comment; false at the end. */
  const next = () => {
    while (i < lines.length && (lines[i]!.trim() === '' || lines[i]!.trimStart().startsWith('#'))) i++;
    return i < lines.length;
  };
  const isItem = (l: string) => l.trimStart() === '-' || l.trimStart().startsWith('- ');

  function scalar(raw: string): Yaml {
    // Cut a trailing comment (" #" outside quotes).
    let quote = '';
    let end = raw.length;
    for (let k = 0; k < raw.length; k++) {
      const c = raw[k]!;
      if (quote) {
        if (c === quote) quote = '';
      } else if ((c === '"' || c === "'") && (k === 0 || raw[k - 1] === ' ')) {
        quote = c;
      } else if (c === '#' && k > 0 && raw[k - 1] === ' ') {
        end = k;
        break;
      }
    }
    const v = raw.slice(0, end).trim();
    if (/^'.*'$/.test(v)) return v.slice(1, -1).replaceAll("''", "'");
    if (/^".*"$/.test(v)) return v.slice(1, -1).includes('\\') ? fail('escapes in a double-quoted scalar') : v.slice(1, -1);
    if (/^\[.*\]$/.test(v)) return v.slice(1, -1).split(',').map((s) => s.trim()).filter((s) => s !== '');
    if (/^[{&*!]/.test(v)) return fail('flow mappings, anchors and tags are not read');
    return v;
  }

  /** The value after `key:`, where `key` sits at `indent`. */
  function value(rest: string, indent: number): Yaml {
    if (/^[|>][+-]?$/.test(rest)) {
      const body: string[] = [];
      while (i < lines.length && (lines[i]!.trim() === '' || indentOf(lines[i]!) > indent)) body.push(lines[i++]!);
      while (body.length > 0 && body.at(-1)!.trim() === '') body.pop();
      const cut = Math.min(...body.filter((l) => l.trim() !== '').map(indentOf));
      return body.map((l) => l.slice(cut)).join('\n');
    }
    if (rest !== '' && !rest.startsWith('#')) return scalar(rest);
    if (!next()) return '';
    const at = indentOf(lines[i]!);
    if (at > indent) return isItem(lines[i]!) ? sequence(at) : mapping(at);
    if (at === indent && isItem(lines[i]!)) return sequence(at);
    return '';
  }

  function mapping(indent: number): YamlMap {
    const out: YamlMap = {};
    while (next() && indentOf(lines[i]!) >= indent) {
      const line = lines[i]!;
      if (indentOf(line) > indent) fail('unexpected indentation');
      const m = /^([A-Za-z0-9_.-]+):(?: (.*))?$/.exec(line.trim());
      if (!m) return fail('not `key: value`');
      const key = m[1]!;
      if (Object.hasOwn(out, key)) fail(`${key} is set twice`);
      i++;
      out[key] = value((m[2] ?? '').trim(), indent);
    }
    return out;
  }

  function sequence(indent: number): Yaml[] {
    const out: Yaml[] = [];
    while (next() && indentOf(lines[i]!) === indent && isItem(lines[i]!)) {
      const content = lines[i]!.trimStart().slice(1).trim();
      if (/^[A-Za-z0-9_.-]+:( |$)/.test(content)) {
        // `- key: value`: a mapping whose first key shares the dash's line.
        lines[i] = `${' '.repeat(indent + 2)}${content}`;
        out.push(mapping(indent + 2));
      } else {
        i++;
        out.push(scalar(content));
      }
    }
    return out;
  }

  if (!next()) return {};
  const doc = mapping(0);
  if (next()) fail('content after the document');
  return doc;
}

const map = (v: Yaml | undefined, what: string): YamlMap => {
  if (v === undefined || typeof v === 'string' || Array.isArray(v)) throw new Error(`${what} is not a mapping`);
  return v;
};
const list = (v: Yaml | undefined, what: string): Yaml[] => {
  if (!Array.isArray(v)) throw new Error(`${what} is not a list`);
  return v;
};
const text = (v: Yaml | undefined, what: string): string => {
  if (typeof v !== 'string') throw new Error(`${what} is not a scalar`);
  return v;
};

const CI = map(parseYaml(read('.github/workflows/ci.yml')), 'ci.yml');
const VERIFY = map(parseYaml(read('.github/workflows/verify-live.yml')), 'verify-live.yml');
const jobsOf = (wf: YamlMap) => map(wf.jobs, 'jobs');
const stepsOf = (wf: YamlMap, job: string) => list(map(jobsOf(wf)[job], job).steps, `${job}.steps`).map((s, n) => map(s, `${job} step ${n}`));
/** The index of the one step of a job that `pick` accepts. */
function stepIndex(steps: YamlMap[], pick: (s: YamlMap) => boolean, what: string): number {
  const found = steps.flatMap((s, n) => (pick(s) ? [n] : []));
  if (found.length !== 1) throw new Error(`${what}: ${found.length} steps`);
  return found[0]!;
}
const uses = (s: YamlMap) => (typeof s.uses === 'string' ? s.uses : '');
const run = (s: YamlMap) => (typeof s.run === 'string' ? s.run : '');

describe('the YAML reader of this test', () => {
  it('reads the constructs the workflows use', () => {
    const doc = parseYaml(
      [
        '# a comment',
        'name: CI # trailing',
        'on:',
        '  push:',
        '    branches: [main, dev]',
        '  schedule:',
        "    - cron: '23 4 * * 1'",
        'jobs:',
        '  a:',
        "    if: github.event_name == 'push' && x != 'y'",
        '    steps:',
        '      # between steps',
        '      - uses: actions/checkout@abc # v1',
        '        with:',
        '          persist-credentials: false',
        '      - name: Two lines',
        '        run: |',
        '          echo one # kept',
        '',
        '          echo "two: three"',
        '      - run: echo "::warning title=a::b"',
        '',
      ].join('\n'),
    );
    expect(doc).toEqual({
      name: 'CI',
      on: { push: { branches: ['main', 'dev'] }, schedule: [{ cron: '23 4 * * 1' }] },
      jobs: {
        a: {
          if: "github.event_name == 'push' && x != 'y'",
          steps: [
            { uses: 'actions/checkout@abc', with: { 'persist-credentials': 'false' } },
            { name: 'Two lines', run: 'echo one # kept\n\necho "two: three"' },
            { run: 'echo "::warning title=a::b"' },
          ],
        },
      },
    });
  });

  it('refuses what it does not read, and a key set twice', () => {
    for (const bad of ['a: {b: 1}', 'a: &x 1', 'a: 1\na: 2', 'a:\n  b: 1\n    c: 2', '- a', 'a: "x\\n"']) {
      expect(() => parseYaml(bad), bad).toThrow(/workflow line \d+/);
    }
  });
});

describe('.github/workflows/ci.yml', () => {
  const jobs = jobsOf(CI);
  const build = stepsOf(CI, 'webzjs');
  const attest = stepsOf(CI, 'attest');
  const ON_MAIN = "github.event_name == 'push' && github.ref == 'refs/heads/main'";

  it('gives the workflow read access only; only the attest job has more', () => {
    expect(CI.permissions).toEqual({ contents: 'read' });
    expect(Object.keys(jobs).sort()).toEqual(['app', 'attest', 'engine-audit', 'webzjs']);
    for (const [name, job] of Object.entries(jobs)) {
      if (name !== 'attest') expect(map(job, name).permissions, name).toBeUndefined();
    }
    expect(map(jobs.attest, 'attest').permissions).toEqual({ contents: 'read', 'id-token': 'write', attestations: 'write' });
  });

  it('pins every action by commit', () => {
    const all = [...Object.keys(jobs).flatMap((j) => stepsOf(CI, j)), ...stepsOf(VERIFY, 'verify')].map(uses).filter((u) => u !== '');
    expect(all.length).toBeGreaterThan(8);
    for (const u of all) expect(u).toMatch(/^actions\/[a-z-]+(\/[a-z]+)?@[0-9a-f]{40}$/);
  });

  const upload = stepIndex(build, (s) => s.id === 'upload_release', 'the release upload');
  const hashList = stepIndex(build, (s) => s.id === 'release_list', 'the hash list step');

  it('uploads the release artifact only for a push to main that was built from source and matched the pinned list', () => {
    const step = build[upload]!;
    expect(uses(step)).toMatch(/^actions\/upload-artifact@[0-9a-f]{40}$/);
    expect(step.if).toBe(
      `${ON_MAIN} && steps.plan.outputs.from_source == 'true' && steps.plan.outputs.have_list == 'true' && steps.check.outcome == 'success'`,
    );
    expect(step.with).toEqual({
      name: 'celari-release',
      path: '${{ runner.temp }}/celari-release/',
      // Without it dist/.well-known/security.txt is left out of the artifact.
      'include-hidden-files': 'true',
      'if-no-files-found': 'error',
    });
  });

  it('is the only step of the workflow that uploads under that name', () => {
    const uploads = Object.keys(jobs)
      .flatMap((j) => stepsOf(CI, j))
      .filter((s) => uses(s).startsWith('actions/upload-artifact@'))
      .map((s) => text(map(s.with, 'with').name, 'name'));
    expect(uploads.sort()).toEqual(['celari-release', 'playwright-traces', 'webzjs-vendor-sha256']);
  });

  it('writes the hash list and uploads it before any test tooling runs in the job', () => {
    const tooling = build.flatMap((s, n) => (/playwright|test:e2e/.test(run(s)) ? [n] : []));
    expect(tooling.length).toBe(2);
    expect(hashList).toBeLessThan(upload);
    expect(upload).toBeLessThan(Math.min(...tooling));
    // No step between the list and the upload: nothing runs on the copy that ships.
    expect(upload).toBe(hashList + 1);
  });

  it('hands the attest job the id of the uploaded artifact and the SHA-256 of the list it wrote (review item 1)', () => {
    expect(map(jobs.webzjs, 'webzjs').outputs).toEqual({
      release_artifact_id: '${{ steps.upload_release.outputs.artifact-id }}',
      release_list_sha256: '${{ steps.release_list.outputs.sha256 }}',
    });
    const script = run(build[hashList]!);
    expect(script).toContain('list_sha256="$(sha256sum "$list" | cut -d \' \' -f 1)"');
    expect(script).toContain('echo "sha256=$list_sha256" >> "$GITHUB_OUTPUT"');
  });

  it('runs the attest job only for a push to main, after the whole build job', () => {
    const job = map(jobs.attest, 'attest');
    expect(job.if).toBe(ON_MAIN);
    expect(job.needs).toBe('webzjs');
  });

  it('downloads that artifact by its id, never by a name (review item 1)', () => {
    const n = stepIndex(attest, (s) => uses(s).startsWith('actions/download-artifact@'), 'the download');
    expect(attest[n]!.with).toEqual({
      'artifact-ids': '${{ needs.webzjs.outputs.release_artifact_id }}',
      path: '${{ runner.temp }}/rel',
    });
    // Before it: without an id the action would take every artifact of the run.
    const guard = attest[n - 1]!;
    expect(guard.env).toEqual({
      ARTIFACT_ID: '${{ needs.webzjs.outputs.release_artifact_id }}',
      LIST_SHA256: '${{ needs.webzjs.outputs.release_list_sha256 }}',
    });
    expect(run(guard)).toContain('if [[ ! "$ARTIFACT_ID" =~ ^[0-9]+$ ]] || [[ ! "$LIST_SHA256" =~ ^[0-9a-f]{64}$ ]]; then');
    expect(run(guard)).toMatch(/nothing is signed"\n\s*exit 1\n/);
  });

  it('signs the list only if it hashes to what the build job wrote, and only after the checks (review item 1)', () => {
    const sign = stepIndex(attest, (s) => uses(s).startsWith('actions/attest-build-provenance@'), 'the attestation');
    expect(sign).toBe(attest.length - 1);
    expect(attest[sign]!.with).toEqual({ 'subject-path': '${{ runner.temp }}/rel/release/celari-dist.sha256' });
    const check = stepIndex(attest, (s) => s.name === 'Check the artifact against its hash list', 'the artifact check');
    expect(check).toBeLessThan(sign);
    const step = attest[check]!;
    expect(step['working-directory']).toBe('${{ runner.temp }}/rel');
    expect(step.env).toEqual({ LIST_SHA256: '${{ needs.webzjs.outputs.release_list_sha256 }}' });
    const script = run(step);
    expect(script).toContain('got="$(sha256sum release/celari-dist.sha256 2>/dev/null | cut -d \' \' -f 1)" || got=""');
    expect(script).toMatch(/if \[ -z "\$LIST_SHA256" \] \|\| \[ "\$got" != "\$LIST_SHA256" \]; then\n.*Nothing is signed\."\n\s*exit 1\n/);
    // That comparison comes first, then the tree: dist/ and the list only, dist/ equal to it.
    expect(script.indexOf('"$got" != "$LIST_SHA256"')).toBeLessThan(script.indexOf('find . ! -type f'));
    expect(script).toContain('cmp -s release/celari-dist.sha256 "$RUNNER_TEMP/recomputed.sha256"');
  });

  it('runs no repository code in the attest job', () => {
    expect(attest.map(uses).filter((u) => u.startsWith('actions/checkout@'))).toEqual([]);
    expect(attest.map(uses).filter((u) => u !== '').map((u) => u.split('@')[0])).toEqual(['actions/download-artifact', 'actions/attest-build-provenance']);
    for (const s of attest) expect(run(s)).not.toMatch(/\b(npm|npx|node|bash scripts)\b/);
  });

  it('checks security.txt of the build with scripts/security-txt.mjs, which warns before Expires and fails after it (review item 17)', () => {
    const n = stepIndex(build, (s) => s.name === 'dist/.well-known/security.txt is current', 'the security.txt step');
    expect(run(build[n]!)).toBe('node scripts/security-txt.mjs dist/.well-known/security.txt https://app.celariwallet.com');
    expect(n).toBeLessThan(hashList);
  });

  it('runs the release and live-check harnesses in the job a release needs', () => {
    const n = stepIndex(stepsOf(CI, 'app'), (s) => /tests\/scripts\/test-release\.sh/.test(run(s)), 'the harness step');
    expect(run(stepsOf(CI, 'app')[n]!).split('\n')).toEqual(['bash tests/scripts/test-release.sh', 'bash tests/scripts/test-verify-live.sh']);
  });
});

describe('.github/workflows/verify-live.yml', () => {
  const job = map(jobsOf(VERIFY).verify, 'verify');
  const steps = stepsOf(VERIFY, 'verify');

  it('reads only: the repository, the run and its artifact, the attestation', () => {
    expect(VERIFY.permissions).toEqual({ contents: 'read', actions: 'read', attestations: 'read' });
    expect(job.permissions).toBeUndefined();
  });

  it('ends a stalled run (review item 10)', () => {
    expect(Number(text(job['timeout-minutes'], 'timeout-minutes'))).toBeGreaterThan(0);
    expect(Number(text(job['timeout-minutes'], 'timeout-minutes'))).toBeLessThanOrEqual(30);
  });

  it('checks out main with its tags and without keeping the token', () => {
    const checkout = steps[stepIndex(steps, (s) => uses(s).startsWith('actions/checkout@'), 'checkout')]!;
    expect(checkout.with).toEqual({ 'fetch-depth': '0', 'persist-credentials': 'false' });
  });

  it('passes with "no release yet" only on the schedule; a run by hand fails without a release (review item 10)', () => {
    const step = steps[stepIndex(steps, (s) => run(s).includes('scripts/verify-live.sh'), 'the check')]!;
    expect(step.env).toEqual({ GH_TOKEN: '${{ github.token }}', COMMIT: '${{ inputs.commit }}', EVENT: '${{ github.event_name }}' });
    expect(run(step).split('\n')).toEqual([
      'args=()',
      'if [ -n "${COMMIT:-}" ]; then args=(--commit "$COMMIT"); fi',
      'if [ "$EVENT" = schedule ]; then args+=(--no-release-ok); fi',
      'bash scripts/verify-live.sh "${args[@]}"',
    ]);
    expect(Object.keys(map(VERIFY.on, 'on')).sort()).toEqual(['schedule', 'workflow_dispatch']);
  });
});
