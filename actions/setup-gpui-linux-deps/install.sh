#!/usr/bin/env bash
set -euo pipefail

is_ubuntu() {
  grep -Eq '^ID="?ubuntu"?$' /etc/os-release
}

has_ubuntu_archive() {
  [[ -s "$1" ]]
}

install_gpui_dependencies() {
  local profile="$1"
  local ubuntu_archive=/etc/apt/sources.list.d/ubuntu.sources
  local -a packages
  case "$profile" in
    minimal-build)
      packages=(pkg-config libfontconfig-dev libxcb1-dev libxkbcommon-dev libxkbcommon-x11-dev)
      ;;
    build|headless)
      packages=(
        pkg-config libxcb1-dev libxkbcommon-dev libxkbcommon-x11-dev
        libx11-dev libxi-dev libxtst-dev libwayland-dev wayland-protocols
        libfontconfig1-dev libfreetype-dev libvulkan-dev libegl-dev libgl1-mesa-dev
      )
      if [[ "$profile" == headless ]]; then
        packages+=(mesa-vulkan-drivers libvulkan1)
      fi
      ;;
    *)
      printf 'Invalid GPUI dependency profile: %s\n' "$profile" >&2
      return 2
      ;;
  esac

  if ! is_ubuntu || ! has_ubuntu_archive "$ubuntu_archive"; then
    printf 'GPUI dependency installation requires Ubuntu with archive sources in %s\n' "$ubuntu_archive" >&2
    return 1
  fi

  # Use the runner image's Ubuntu archives and keyring, not unrelated feed
  # files. Update and install must use the same package source view.
  local -a apt_options=(
    -o "Dir::Etc::sourcelist=$ubuntu_archive" -o 'Dir::Etc::sourceparts=-'
    -o Acquire::Retries=3
  )
  sudo apt-get "${apt_options[@]}" -o APT::Get::List-Cleanup=false --error-on=any update || return "$?"
  sudo apt-get "${apt_options[@]}" install -y --no-install-recommends "${packages[@]}"
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  install_gpui_dependencies "${GPUI_LINUX_PROFILE-build}"
fi
