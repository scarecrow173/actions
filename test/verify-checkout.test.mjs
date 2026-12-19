import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../actions/verify-checkout/verify.sh', import.meta.url));
const git = (cwd, ...args) => execFileSync('git', args, {
  cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  env: { ...process.env, GIT_AUTHOR_DATE: '2020-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2020-01-01T00:00:00Z' },
}).trim();

const cases = [
  ['matching event without a configured expectation', () => ({}), true],
  ['matching required expectation', ({ head }) => ({ CHECKOUT_EXPECTED_SHA: head, CHECKOUT_EXPECTED_REQUIRED: 'true' }), true],
  ['checkout remains bound to the event even if expected matches', ({ prev, head }) => ({ CHECKOUT_EVENT_SHA: prev, CHECKOUT_EXPECTED_SHA: head }), false],
  ['event matches but expected points to a real other revision', ({ prev }) => ({ CHECKOUT_EXPECTED_SHA: prev }), false],
  ['a missing required expectation is rejected', () => ({ CHECKOUT_EXPECTED_REQUIRED: 'true' }), false],
  ['uppercase expectation is rejected by default', ({ head }) => ({ CHECKOUT_EXPECTED_SHA: head.toUpperCase() }), false],
  ['uppercase expectation is accepted only by opt-in', ({ head }) => ({
    CHECKOUT_EXPECTED_SHA: head.toUpperCase(), CHECKOUT_EXPECTED_CASE_INSENSITIVE: 'true',
  }), true],
  ['event must remain lowercase despite case-insensitive expectation', ({ head }) => ({
    CHECKOUT_EVENT_SHA: head.toUpperCase(), CHECKOUT_EXPECTED_CASE_INSENSITIVE: 'true',
  }), false],
  ['abbreviated event SHA is rejected', ({ head }) => ({ CHECKOUT_EVENT_SHA: head.slice(0, 8) }), false],
  ['invalid boolean input is rejected', () => ({ CHECKOUT_EXPECTED_REQUIRED: 'yes' }), false],
  ['a path outside a checkout is rejected', ({ root }) => ({ CHECKOUT_DIRECTORY: join(root, 'outside') }), false],
  ['a Git directory override does not change the verified checkout', ({ root }) => ({ GIT_DIR: join(root, 'unrelated') }), true],
];

for (const [name, overrides, ok] of cases) {
  test(name, (t) => {
    const root = mkdtempSync(join(tmpdir(), 'verify-checkout-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    git(root, 'init', '-q', '--object-format=sha1', 'checkout space');
    const checkout = join(root, 'checkout space');
    for (const message of ['previous revision', 'current revision']) {
      git(checkout, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false',
        'commit', '-q', '--allow-empty', '-m', message);
    }
    const head = git(checkout, 'rev-parse', 'HEAD');
    assert.notEqual(head, head.toUpperCase());
    const prev = git(checkout, 'rev-parse', 'HEAD^');
    const output = join(root, 'outputs');
    writeFileSync(output, '');
    const run = spawnSync('bash', [script], {
      cwd: root, encoding: 'utf8', env: {
        ...process.env,
        GITHUB_OUTPUT: output,
        CHECKOUT_DIRECTORY: checkout,
        CHECKOUT_EVENT_SHA: head,
        CHECKOUT_EXPECTED_SHA: '',
        CHECKOUT_EXPECTED_REQUIRED: 'false',
        CHECKOUT_EXPECTED_CASE_INSENSITIVE: 'false',
        ...overrides({ root, checkout, head, prev }),
      },
    });
    assert.ifError(run.error);
    assert.equal(run.status, ok ? 0 : 1, run.stderr);
    assert.equal(readFileSync(output, 'utf8'), ok ? `actual_sha=${head}\n` : '');
  });
}
