#!/usr/bin/env sh
set -eu

if ! command -v opencode >/dev/null 2>&1; then
  echo "opencode CLI not found on PATH. Install OpenCode v2 first." >&2
  exit 1
fi

if opencode plugin list 2>/dev/null | grep -q "opencode-board"; then
  echo "opencode-board is already installed."
else
  echo "Installing opencode-board from GitHub..."
  opencode plugin add "github:imranshaiedi-byte/opencode-board#main"
fi

echo "Installed plugins:"
opencode plugin list
