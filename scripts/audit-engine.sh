#!/usr/bin/env bash
# Audits the engine's Rust dependencies with cargo-deny, against scripts/deny.toml:
#   advisories  the RustSec advisory database (vulnerabilities, unmaintained crates,
#               crates yanked from crates.io), fetched fresh on every run;
#   sources     crates.io and the one git crate the lockfile pins by commit, nothing else;
#   licenses    every crate's licence expression against the allow list.
# Checked: the patched WebZjs workspace (its lockfile is engine/webzjs.Cargo.lock; every
# feature, every target, build and dev dependencies included) and the wallet backend's own
# test lockfile (engine/zcash_client_memory/Cargo.lock).
#
# cargo-deny is pinned (CARGO_DENY_VERSION) and installed from crates.io with
# `cargo install --locked` (crates.io's checksums, its published lockfile) into
# .webzjs/target/celari-tools/. Needs git, rustup and network access; builds nothing of
# the engine. Exit status 0 only if all checks pass. Used by CI (the engine-audit job).
# Needs bash 4 or later, as scripts/build-webzjs.sh does (mapfile), and sha256sum.
set -euo pipefail

# Said at once, not as "mapfile: command not found" half-way through (review of the release
# pipeline, item 21): macOS ships bash 3.2.
if [ -z "${BASH_VERSINFO:-}" ] || [ "${BASH_VERSINFO[0]}" -lt 4 ]; then
  echo "error: scripts/audit-engine.sh needs bash 4 or later (this is ${BASH_VERSION:-not bash}). On macOS: brew install bash, then run it with that bash" >&2
  exit 1
fi
command -v sha256sum >/dev/null || { echo "error: sha256sum not found (on macOS before 15: brew install coreutils)" >&2; exit 1; }

CARGO_DENY_VERSION="0.20.2"

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SRC="$ROOT/.webzjs"
CONFIG="$ROOT/scripts/deny.toml"

# The patched sources and the lockfile, exactly as a build would have them.
WEBZJS_PREPARE_ONLY=1 bash "$ROOT/scripts/build-webzjs.sh"
channel="$(sed -n 's/^channel *= *"\(.*\)"/\1/p' "$SRC/rust-toolchain.toml")"
rustup toolchain install "$channel" --profile minimal

tools="$SRC/target/celari-tools/cargo-deny-$CARGO_DENY_VERSION"
# A cached copy is reused only while it is the file installed here (its SHA-256, recorded
# then, checked before it runs): a stale binary printing the right version could report
# "advisories ok" without checking anything (review round 7, DRIFT-4).
if ! (cd "$tools" 2>/dev/null && sha256sum --check --status --strict installed.sha256 2>/dev/null) ||
  [ "$("$tools/bin/cargo-deny" --version 2>/dev/null || true)" != "cargo-deny $CARGO_DENY_VERSION" ]; then
  echo "Installing cargo-deny $CARGO_DENY_VERSION into $tools"
  build="$SRC/target/celari-tools/cargo-deny-build"
  (cd "$SRC" && CARGO_TARGET_DIR="$build" cargo "+$channel" install --quiet --locked --force --root "$tools" cargo-deny --version "$CARGO_DENY_VERSION")
  (cd "$tools" && sha256sum bin/cargo-deny > installed.sha256)
  rm -rf "$build"
fi
echo "$("$tools/bin/cargo-deny" --version), advisory database: $(grep -o 'https://[^"]*' "$CONFIG" | head -n 1)"

status=0
echo "== WebZjs workspace (engine/webzjs.Cargo.lock)"
(cd "$SRC" && RUSTUP_TOOLCHAIN="$channel" "$tools/bin/cargo-deny" --locked --config "$CONFIG" \
  check advisories sources licenses) || status=1
echo "== engine/zcash_client_memory (its test lockfile)"
(cd "$ROOT/engine/zcash_client_memory" && RUSTUP_TOOLCHAIN="$channel" "$tools/bin/cargo-deny" --locked \
  --config "$CONFIG" check advisories sources licenses) || status=1

# What the ignore entries in scripts/deny.toml rely on (audit 2026-11-14, L12): cargo-deny
# looks at every feature of every target, so it also sees crates no wasm build compiles.
# libsqlite3-sys (RUSTSEC-2026-0459) and atomic-polyfill (RUSTSEC-2023-0089) must reach
# neither wasm package, and pin-utils (RUSTSEC-2026-0441) only through async-std <-
# wasm_thread, like async-std (RUSTSEC-2025-0052). Checked on the graphs the build resolves:
# the crates and features scripts/build-webzjs.sh builds, for wasm32, from the patched
# crate's directory so that .webzjs/.cargo/config.toml's wasm32 rustflags (+atomics, the
# getrandom_backend cfg) decide the cfg()-gated dependencies as in the build, and with no
# RUSTFLAGS or CARGO_ENCODED_RUSTFLAGS of the caller, which would replace them.
wasm_tree() {
  local crate="$1" features="$2"
  shift 2
  (cd "$SRC/crates/$crate" && env -u RUSTFLAGS -u CARGO_ENCODED_RUSTFLAGS RUSTUP_TOOLCHAIN="$channel" \
    cargo tree --locked --target wasm32-unknown-unknown -e normal,build --no-default-features \
    ${features:+--features "$features"} "$@")
}
echo "== The wasm builds' dependency graphs (scripts/build-webzjs.sh's crates and features)"
mapfile -t builds < <(sed -n 's/^build \(webzjs-[a-z-]*\) "\([^"]*\)"$/\1 \2/p' "$ROOT/scripts/build-webzjs.sh")
if [ "${#builds[@]}" -eq 0 ] || ! printf '%s\n' "${builds[@]}" | grep -q '^webzjs-wallet '; then
  echo "error: no 'build webzjs-wallet \"<features>\"' line in scripts/build-webzjs.sh" >&2
  status=1
fi
for b in ${builds[@]+"${builds[@]}"}; do
  crate="${b%% *}"
  features="${b#* }"
  echo "-- $crate (features: ${features:-none})"
  bad=0
  if ! graph="$(wasm_tree "$crate" "$features" --prefix none --format '{p}')"; then
    echo "error: cargo tree failed for $crate" >&2
    status=1 bad=1
    continue
  fi
  for banned in libsqlite3-sys atomic-polyfill; do
    if grep -q "^$banned v" <<<"$graph"; then
      echo "error: $banned reaches the wasm ($crate, features: ${features:-none}); its scripts/deny.toml entry no longer holds" >&2
      wasm_tree "$crate" "$features" -i "$banned" >&2 || true
      status=1 bad=1
    fi
  done
  if grep -q '^pin-utils v' <<<"$graph"; then
    # Every path to pin-utils: its parents at depth 1 and theirs at depth 2.
    paths="$(wasm_tree "$crate" "$features" -i pin-utils --depth 2 --prefix depth --format '{p}' | sed 's/ (\*)$//')"
    others="$(sed -n -e 's/^1\([^ ]*\) .*/\1/p' <<<"$paths" | grep -v -x 'async-std' || true)
$(sed -n -e 's/^2\([^ ]*\) .*/\1/p' <<<"$paths" | grep -v -x 'wasm_thread' || true)"
    if [ -n "${others//$'\n'/}" ]; then
      echo "error: pin-utils reaches the wasm ($crate) through more than async-std <- wasm_thread:" >&2
      printf '%s\n' "$paths" >&2
      status=1 bad=1
    fi
  fi
  if [ "$crate" = webzjs-wallet ]; then
    # Sanity checks that this is the threaded build's graph: wasm_thread is in it, and the
    # config's wasm32 rustflags change it (getrandom and uuid add js-sys under
    # cfg(target_feature = "atomics")). Were the rustflags not applied, the graph would be
    # the same as with RUSTFLAGS set to nothing, which replaces them.
    if ! grep -q '^wasm_thread v' <<<"$graph"; then
      echo "error: wasm_thread is not in the webzjs-wallet graph; this is not the threaded build's graph" >&2
      status=1 bad=1
    fi
    full="$(wasm_tree "$crate" "$features" --prefix depth --format '{p}')"
    plain="$(cd "$SRC/crates/$crate" && RUSTFLAGS='' RUSTUP_TOOLCHAIN="$channel" cargo tree --locked \
      --target wasm32-unknown-unknown -e normal,build --no-default-features --features "$features" \
      --prefix depth --format '{p}')"
    if [ "$full" = "$plain" ]; then
      echo "error: .webzjs/.cargo/config.toml's wasm32 rustflags (+atomics) do not change the webzjs-wallet graph, so they were not applied" >&2
      status=1 bad=1
    fi
  fi
  [ "$bad" != 0 ] || echo "ok: neither libsqlite3-sys nor atomic-polyfill; pin-utils only through async-std <- wasm_thread"
done
exit "$status"
