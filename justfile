set windows-shell := ["powershell.exe", "-NoLogo", "-NoProfile", "-Command"]

default:
    @just --list

notes-clip scene version="":
    bun scripts/notes-media.ts clip "{{scene}}" "{{version}}"

notes-upload version:
    bun scripts/notes-media.ts upload "{{version}}"

notes-check version:
    bun scripts/notes-media.ts check "{{version}}"

check: test test-core

notices:
    bun scripts/notices.ts

# Before a release: tests, docs, the next version's notes and clips, then what
# changed since the last release, to review by hand.
[unix]
pre-release: test docs-check
    #!/usr/bin/env bash
    set -euo pipefail
    if ! cmp -s api/gpui-kit.d.ts api/released/gpui-kit.d.ts || ! cmp -s api/atrous.d.ts api/released/atrous.d.ts; then
      echo "error: api/released/ is behind api/: run \`just api-bless\` before tagging so shipped API additions become part of the compatibility floor." >&2
      exit 1
    fi
    if ! git diff --quiet HEAD -- api/; then
      echo "error: api/ has uncommitted changes: commit the updated api/released/ floor before tagging." >&2
      exit 1
    fi
    version=$(sed -n 's/^version = "\(.*\)"/\1/p' Cargo.toml | head -1)
    last=$(git describe --tags --abbrev=0 --match 'v*')
    if grep -q "^## \[$version\]" CHANGELOG.md; then
      bun scripts/notes-media.ts check "$version"
    else
      echo "note: CHANGELOG.md has no [$version] entry yet: write the release notes before tagging."
    fi
    echo; echo "Since $last:"; git log --oneline "$last"..HEAD
    echo
    if git diff --quiet "$last"..HEAD -- src/SKILL.md; then
      echo "review: the agent manual (atrous --skill, src/SKILL.md) is unchanged since $last. Does it still match the changes above?"
    else
      echo "review: the agent manual (atrous --skill) changed since $last. Read it once more."
    fi
    echo "review: the mod guide (defaults/AGENTS.md), README.md and docs/ describe the changes above."

# One build: the app and its core (core/), release builds, with atrous-core,
# atc (and conpty on Windows) put beside target/release/atrous.
[unix]
build:
    bash scripts/build

[windows]
build:
    powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/build.ps1

# The app alone, debug (what docs and quick checks run).
build-app:
    cargo build --locked

# Vendored gpui-base unit tests (Linux only; CI runs this on Linux alongside herdr-shell).
[linux]
test-base *args:
    bash scripts/test-base {{args}}

[linux]
test:
    node --test scripts/accounts.test.mjs scripts/tmux.test.mjs scripts/skills.test.mjs scripts/nest.test.mjs
    bun install --frozen-lockfile
    bun run test:scripts
    cargo test --locked -p atrous -p herdr-shell
    bash scripts/test-base

[macos]
[windows]
test:
    node --test scripts/accounts.test.mjs scripts/tmux.test.mjs scripts/skills.test.mjs scripts/nest.test.mjs
    bun install --frozen-lockfile
    bun run test:scripts
    cargo test --locked -p atrous -p herdr-shell

# atrous-core's own tests (core/ is its own workspace).
[unix]
test-core:
    cargo test --locked --manifest-path core/Cargo.toml

# Windows' own ConPTY swallows answers to programs: atc's tests need the one it ships.
[windows]
test-core:
    powershell.exe -NoProfile -ExecutionPolicy Bypass -File core/scripts/fetch-conpty.ps1 -Dest core/target/debug
    cargo test --locked --manifest-path core/Cargo.toml

docs-generate: build-app
    bun scripts/docs.ts generate

# The mod API lock (api/): record what the build declares now, or make it
# the released compatibility floor (api/released/).
api-update:
    cargo test --locked -p atrous --test api_lock update_api_baseline -- --ignored --nocapture

api-bless:
    cargo test --locked -p atrous --test api_lock bless_api_baseline -- --ignored --nocapture

docs-check: build-app
    bun test scripts/docs.test.ts
    bun scripts/docs.ts check

[linux]
install:
    bash scripts/install-linux

[macos]
install:
    bash scripts/install-macos

[windows]
install:
    powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/install-windows.ps1
