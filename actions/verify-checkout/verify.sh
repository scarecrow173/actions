#!/usr/bin/env bash
set -euo pipefail
export LC_ALL=C

die() { printf 'Checkout verification failed: %s\n' "$1" >&2; exit 1; }
event=${CHECKOUT_EVENT_SHA:-}
expected=${CHECKOUT_EXPECTED_SHA:-}
required=${CHECKOUT_EXPECTED_REQUIRED:-false}
ignore_case=${CHECKOUT_EXPECTED_CASE_INSENSITIVE:-false}
directory=${CHECKOUT_DIRECTORY:-}

[[ $required == true || $required == false ]] || die 'expected-required must be true or false'
[[ $ignore_case == true || $ignore_case == false ]] || die 'expected-case-insensitive must be true or false'
[[ $event =~ ^[0-9a-f]{40}$ ]] || die 'event-sha must be a lowercase 40-hex Git SHA'
if [[ -n $expected ]]; then
  if [[ $ignore_case == true ]]; then
    expected=$(printf '%s' "$expected" | tr 'A-F' 'a-f')
  fi
  [[ $expected =~ ^[0-9a-f]{40}$ ]] || die 'expected-sha must be a 40-hex Git SHA in the configured case'
elif [[ $required == true ]]; then
  die 'expected-sha is required'
fi
[[ -n $directory ]] || die 'working-directory is required'

# Resolve HEAD in the requested checkout, independent of the caller shell's Git repository overrides.
actual=$(unset GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR; git -C "$directory" rev-parse --verify HEAD) ||
  die 'cannot resolve HEAD in working-directory'
[[ $actual =~ ^[0-9a-f]{40}$ ]] || die 'HEAD is not a lowercase 40-hex Git SHA'
[[ $actual == "$event" ]] || die "HEAD $actual does not match event-sha $event"
[[ -z $expected || $actual == "$expected" ]] || die "HEAD $actual does not match expected-sha $expected"
printf 'Actual checkout verified: %s\n' "$actual"
if [[ -n ${GITHUB_OUTPUT:-} ]]; then
  printf 'actual_sha=%s\n' "$actual" >> "$GITHUB_OUTPUT"
fi
