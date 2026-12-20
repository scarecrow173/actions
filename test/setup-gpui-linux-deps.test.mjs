import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../actions/setup-gpui-linux-deps/install.sh', import.meta.url));
const build = [
  'pkg-config', 'libxcb1-dev', 'libxkbcommon-dev', 'libxkbcommon-x11-dev',
  'libx11-dev', 'libxi-dev', 'libxtst-dev', 'libwayland-dev', 'wayland-protocols',
  'libfontconfig1-dev', 'libfreetype-dev', 'libvulkan-dev', 'libegl-dev', 'libgl1-mesa-dev',
];
const apt = [
  'apt-get', '-o', 'Dir::Etc::sourcelist=/etc/apt/sources.list.d/ubuntu.sources',
  '-o', 'Dir::Etc::sourceparts=-', '-o', 'Acquire::Retries=3',
];
const update = [...apt, '-o', 'APT::Get::List-Cleanup=false', '--error-on=any', 'update'];
const install = [...apt, 'install', '-y', '--no-install-recommends'];

function run(profile, { ubuntu = '1', archives = '1', fail = '' } = {}) {
  const bash = [
    'source "$1"',
    'ubuntu="$3"; archives="$4"; fail="$5"',
    'is_ubuntu() { [[ "$ubuntu" = 1 ]]; }',
    'has_ubuntu_archive() { [[ "$archives" = 1 ]]; }',
    'sudo() {',
    '  printf "%s\\x1f" "$@"',
    '  printf "\\n"',
    '  for arg in "$@"; do if [[ -n "$fail" && "$arg" = "$fail" ]]; then return 63; fi; done',
    '}',
    'install_gpui_dependencies "$2"',
  ].join('\n');
  const p = spawnSync('bash', ['-ec', bash, 'fixture', script, profile, ubuntu, archives, fail], {
    encoding: 'utf8',
  });
  assert.ifError(p.error);
  return {
    code: p.status, stderr: p.stderr,
    calls: p.stdout.trim().split('\n').filter(Boolean).map(line => line.split('\x1f').filter(Boolean)),
  };
}

for (const [profile, packages] of [
  ['minimal-build', ['pkg-config', 'libfontconfig-dev', 'libxcb1-dev', 'libxkbcommon-dev', 'libxkbcommon-x11-dev']],
  ['build', build],
  ['headless', [...build, 'mesa-vulkan-drivers', 'libvulkan1']],
]) {
  test(profile + ' uses the exact package list from Ubuntu archives only', () => {
    const actual = run(profile);
    assert.equal(actual.code, 0, actual.stderr);
    assert.deepEqual(actual.calls, [update, [...install, ...packages]]);
  });
}

test('rejects an unknown, blank or crafted profile without invoking apt', () => {
  for (const profile of ['unknown', '', 'build; sudo apt-get install other']) {
    const actual = run(profile);
    assert.equal(actual.code, 2);
    assert.match(actual.stderr, /Invalid GPUI dependency profile/);
    assert.deepEqual(actual.calls, []);
  }
});

test('rejects a non-Ubuntu host or missing Ubuntu sources before invoking apt', () => {
  for (const options of [{ ubuntu: '0' }, { archives: '0' }]) {
    const actual = run('build', options);
    assert.equal(actual.code, 1);
    assert.match(actual.stderr, /requires Ubuntu with archive sources/);
    assert.deepEqual(actual.calls, []);
  }
});

test('does not install after index refresh fails, and propagates installer failure', () => {
  const before = run('build', { fail: 'update' });
  assert.equal(before.code, 63);
  assert.deepEqual(before.calls, [update]);

  const after = run('build', { fail: 'install' });
  assert.equal(after.code, 63);
  assert.deepEqual(after.calls, [update, [...install, ...build]]);
});
