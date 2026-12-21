#!/usr/bin/env bash
set -euo pipefail
fail() { printf '::error::%s\n' "$1" >&2; exit 1; }

[[ ${CI_TOOLS:-} =~ ^[a-zA-Z0-9._+/@:\ -]+$ ]] || fail 'Expected a space-separated list of mise tools'
read -r -a tools <<< "$CI_TOOLS"
[[ -n ${tools[0]:-} ]] || fail 'Expected at least one CI tool'
enable_tools=
install_args=--locked
tool_selector='^[a-zA-Z0-9][a-zA-Z0-9._+:/-]*(@[a-zA-Z0-9][a-zA-Z0-9._+:/-]*)?$'
for tool in "${tools[@]}"; do
  [[ $tool =~ $tool_selector ]] ||
    fail 'An invalid CI tool selector was supplied'
  name=${tool%%@*}
  # Bash 3.2 considers a zero-length array unbound under nounset.
  # The validated names cannot contain commas, so match the whole name.
  [[ ",$enable_tools," != *",$name,"* ]] || fail 'Repeated CI tool selector'
  enable_tools+="${enable_tools:+,}$name"
  install_args+=" $tool"
done
[[ $CI_CACHE_SAVE == true || $CI_CACHE_SAVE == false ]] || fail 'Invalid cache_save Boolean'
[[ $CI_RESTORE_CARGO == true || $CI_RESTORE_CARGO == false ]] || fail 'Invalid restore_cargo_cache Boolean'
[[ ${CI_MISE_HASH:-} =~ ^[0-9a-f]{64}$ ]] || fail 'Expected checked-out mise configuration or lock files'
[[ -z $CI_MISE_VERSION || $CI_MISE_VERSION =~ ^[0-9]{4}\.[0-9]+\.[0-9]+$ ]] || fail 'Expected exact mise version'
[[ -z $CI_CARGO_SUFFIX || $CI_CARGO_SUFFIX =~ ^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$ ]] || fail 'Invalid Cargo cache suffix'
if [[ $CI_RESTORE_CARGO == true ]]; then
  case "$CI_RUNNER_OS" in Linux|Windows|macOS) ;; *) fail 'Invalid Cargo cache runner OS' ;; esac
  [[ ${CI_CARGO_HASH:-} =~ ^[0-9a-f]{64}$ ]] || fail 'Expected a checked-out Cargo.lock'
fi

save=false
if [[ $CI_CACHE_SAVE == true && ${GITHUB_EVENT_NAME:-} == workflow_dispatch &&
      ${GITHUB_REF:-} == refs/heads/main && -n ${GITHUB_REPOSITORY:-} &&
      ${GITHUB_WORKFLOW_REF:-} == "$GITHUB_REPOSITORY/.github/workflows/ci.yml@refs/heads/main" &&
      ( ${GITHUB_JOB:-} == verify || ${GITHUB_JOB:-} == verify-macos ) ]]; then
  save=true
fi
mise_key='mise-ci-v1-{{platform}}'
if [[ -n $CI_MISE_VERSION ]]; then mise_key+='-{{version}}'; fi
{
  printf 'install_args=%s\nenable_tools=%s\nmise_version=%s\n' "$install_args" "$enable_tools" "$CI_MISE_VERSION"
  printf 'mise_cache_key=%s-%s\nsave=%s\n' "$mise_key" "$CI_MISE_HASH" "$save"
  if [[ $CI_RESTORE_CARGO == true ]]; then
    prefix="$CI_RUNNER_OS-cargo-${CI_CARGO_SUFFIX:+$CI_CARGO_SUFFIX-}"
    printf 'cargo_cache_key=%s%s\ncargo_cache_prefix=%s\n' "$prefix" "$CI_CARGO_HASH" "$prefix"
  fi
} >> "$GITHUB_OUTPUT"
printf 'MISE_ENABLE_TOOLS=%s\n' "$enable_tools" >> "$GITHUB_ENV"
