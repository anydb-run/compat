#!/usr/bin/env bash

DIR="$(realpath "$0")" && DIR="${DIR%/*}"
cd "$DIR"
set -ex

if [ -d "sh" ]; then
  cd sh
  git pull
  cd ..
else
  local_share="$HOME/.local/share"
  sh="$local_share/cargo_sh"
  if [ ! -d "$sh" ]; then
    mkdir -p "$local_share"
    cd "$local_share"
    # Public repo over HTTPS without auth, shared by local and CI
    git clone --depth=1 https://atomgit.com/i18n-site/cargo_sh.git "$sh"
    cd "$sh"
    bun i
  else
    cd "$sh"
    git pull
  fi
  cd "$DIR"
  ln -s "$sh" sh
fi

mise trust || true
