#!/usr/bin/env bash
# Copyright 2026, Daniel Scholl
# SPDX-License-Identifier: MIT
#
# Installs the newest SPI Code release on a Mac with Apple silicon:
#   curl -fsSL https://raw.githubusercontent.com/danielscholl-osdu/spi-code/main/scripts/install.sh | bash
# Set SPI_CODE_NO_OPEN=1 to install without opening the app, and SPI_CODE_INSTALL_DIR to install
# somewhere other than /Applications.

set -euo pipefail

repo="danielscholl-osdu/spi-code"
team="UPFKZ3V7LY"
bundle_id="com.danielscholl.spicode"
app="SPI Code.app"
work=""
stage=""
lock=""
dest=""

fail() {
  printf 'SPI Code install: %s\n' "$1" >&2
  exit 1
}

say() {
  printf '%s\n' "$1"
}

fetch() {
  curl -fsSL --proto '=https' --tlsv1.2 --retry 3 -o "$2" "$1"
}

cleanup() {
  rm -rf "$work" 2>/dev/null || true
  if [[ -n $stage && -e $stage/previous.app && ! -e $dest/$app ]]; then
    if ! mv "$stage/previous.app" "$dest/$app" 2>/dev/null; then
      printf 'SPI Code install: the previous copy is in %s\n' "$stage/previous.app" >&2
      stage=""
    fi
  fi
  if [[ -n $stage ]]; then
    chmod -R u+w "$stage" 2>/dev/null || true
    rm -rf "$stage" 2>/dev/null || printf 'SPI Code install: could not delete %s\n' "$stage" >&2 || true
  fi
  [[ -z $lock ]] || rm -f "$lock" 2>/dev/null || true
}

refuse_running() {
  if pgrep -xq "SPI Code"; then
    fail "SPI Code is running. Quit it, then run this again."
  fi
}

main() {
  [[ $(uname -s) == Darwin ]] || fail "this script is for macOS. On Windows, run install.ps1."
  [[ $(uname -m) == arm64 ]] || fail "SPI Code needs a Mac with Apple silicon."
  refuse_running

  work=$(mktemp -d)
  trap cleanup EXIT

  fetch "https://github.com/$repo/releases/latest/download/latest-mac.yml" "$work/latest-mac.yml" ||
    fail "could not read the latest release from GitHub."
  local version
  version=$(sed -n 's/^version: *//p' "$work/latest-mac.yml" | head -n 1 | tr -d "\"' \r")
  [[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || fail "the latest release names no version."

  local zip="SPI-Code-$version-arm64.zip"
  local base="https://github.com/$repo/releases/download/v$version"
  say "Downloading SPI Code $version"
  fetch "$base/SHA256SUMS" "$work/SHA256SUMS" || fail "could not download SHA256SUMS for $version."
  fetch "$base/$zip" "$work/$zip" || fail "could not download $zip."

  local expected actual
  expected=$(awk -v file="$zip" '$2 == file { print $1 }' "$work/SHA256SUMS")
  actual=$(shasum -a 256 "$work/$zip" | awk '{ print $1 }')
  [[ -n $expected && $actual == "$expected" ]] || fail "$zip does not match SHA256SUMS. Nothing was installed."

  mkdir "$work/app"
  ditto -x -k "$work/$zip" "$work/app" || fail "could not unpack $zip."
  local unpacked="$work/app/$app"
  [[ -d $unpacked ]] || fail "$zip holds no $app."

  codesign --verify --deep --strict "$unpacked" 2>/dev/null ||
    fail "$app has a broken signature. Nothing was installed."
  local details
  details=$(codesign -dv "$unpacked" 2>&1)
  if ! grep -Fxq "TeamIdentifier=$team" <<<"$details" || ! grep -Fxq "Identifier=$bundle_id" <<<"$details"; then
    fail "$app is not signed by SPI Code's developer. Nothing was installed."
  fi
  spctl --assess --type execute "$unpacked" 2>/dev/null ||
    fail "Gatekeeper refuses $app. Nothing was installed."

  dest="${SPI_CODE_INSTALL_DIR:-}"
  if [[ -z $dest ]]; then
    dest="/Applications"
    [[ -w $dest ]] || dest="$HOME/Applications"
  fi
  mkdir -p "$dest" || fail "could not create $dest."
  stage=$(mktemp -d "$dest/.spi-code-install.XXXXXX") || fail "could not write to $dest."
  ditto "$unpacked" "$stage/$app" || fail "could not copy SPI Code into $dest. Nothing was changed."
  codesign --verify --deep --strict "$stage/$app" 2>/dev/null ||
    fail "the copy in $dest has a broken signature. Nothing was changed."

  shlock -f "$dest/.spi-code.lock" -p $$ || fail "another SPI Code install is running. Wait for it, then run this again."
  lock="$dest/.spi-code.lock"
  refuse_running
  if [[ -e $dest/$app ]]; then
    mv "$dest/$app" "$stage/previous.app" || fail "could not move the installed SPI Code aside. Nothing was changed."
  fi
  if ! mv "$stage/$app" "$dest/$app"; then
    if [[ -e $stage/previous.app ]] && ! mv "$stage/previous.app" "$dest/$app"; then
      local kept="$stage/previous.app"
      stage=""
      fail "could not move SPI Code into $dest. The previous copy is in $kept."
    fi
    fail "could not move SPI Code into $dest. The installed copy was kept."
  fi

  say "Installed SPI Code $version in $dest"
  if [[ ${SPI_CODE_NO_OPEN:-} != 1 ]]; then
    open "$dest/$app"
  fi
}

main "$@"
