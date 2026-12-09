#!/bin/sh
# Atrous accounts (macOS / Linux): the sign-in behind Settings > Accounts. The PowerShell twin is
# login.ps1; see it for how the sign-in dialog drives this terminal.
#   sh login.sh <claude|codex> <account folder>
# Runs `claude auth login` (CLAUDE_CONFIG_DIR = the folder) or `codex login` (CODEX_HOME = the
# folder), then exits 0 when the account is logged in, else 1, after a last line
# "atrous-login: ok|failed". Never waits for a key. <account folder> "default" is the main
# account (Reconnect on it): CLAUDE_CONFIG_DIR / CODEX_HOME stay as they are.

tool=$1
dir=$2

if [ "$dir" != default ]; then
  if [ -z "$dir" ] || [ ! -f "$dir/.atrous-account.json" ]; then
    echo "atrous-login: failed (the account's folder is missing)"
    exit 1
  fi
  if [ "$tool" = codex ]; then export CODEX_HOME="$dir"; else export CLAUDE_CONFIG_DIR="$dir"; fi
fi

if [ "$tool" = codex ]; then
  codex login
  codex login status >/dev/null 2>&1
else
  claude auth login
  claude auth status --json >/dev/null 2>&1
fi
if [ $? -eq 0 ]; then
  echo "atrous-login: ok"
  exit 0
fi
echo "atrous-login: failed"
exit 1
