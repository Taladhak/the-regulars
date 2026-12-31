#!/bin/sh
# Builds the program to hand out: ./build.sh [--offline] [-j JOBS]
#
# The compiler writes where each source file was into the program, and that path
# has the name of whoever built it. Here those paths are replaced, and the
# program is refused if one is still in it.
set -eu
cd "$(dirname "$0")"

fail() {
  echo "$1" >&2
  exit 1
}

# Only what can't change which program is built, or where it goes.
offline= jobs=
while [ $# -gt 0 ]; do
  case $1 in
    --offline) offline=--offline ;;
    -j)
      [ $# -gt 1 ] || fail "-j needs a number"
      shift
      case $1 in '' | *[!0-9]*) fail "-j needs a number" ;; esac
      jobs=-j$1
      ;;
    *) fail "Not known here: $1. Use: ./build.sh [--offline] [-j JOBS]" ;;
  esac
  shift
done

here=$(pwd -P)
cargo=${CARGO_HOME:-$HOME/.cargo}
target=${CARGO_TARGET_DIR:-$here/target}
program=$target/release/the-regulars
sep=$(printf '\037')
CARGO_ENCODED_RUSTFLAGS="--remap-path-prefix=$HOME=/home${sep}--remap-path-prefix=$cargo=/cargo${sep}--remap-path-prefix=$here=/the-regulars"
export CARGO_ENCODED_RUSTFLAGS

# So that an older one is never taken for the one built now.
rm -f "$program"
cargo build --release --locked --target-dir "$target" $offline $jobs
[ -f "$program" ] && [ ! -L "$program" ] && [ -r "$program" ] && [ -s "$program" ] || fail "There is no program at $program"

# grep says 0 for found, 1 for not found, and more when it could not look.
for path in "$HOME" "$cargo" "$here" /Users/; do
  found=0
  LC_ALL=C grep -aqF -e "$path" "$program" || found=$?
  case $found in
    1) ;;
    0) fail "The program has a path of this computer in it, so don't hand it out: $program" ;;
    *) fail "Could not look through the program, so don't hand it out: $program" ;;
  esac
done
echo "$program"
