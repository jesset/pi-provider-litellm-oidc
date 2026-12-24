#!/bin/zsh
set -uo pipefail

if (( $# < 3 )); then
  printf 'usage: %s <source-repo> <new-audit-root> <host-contract.mjs> [versions...]\n' "$0" >&2
  exit 2
fi
SOURCE_REPO=$1
AUDIT_ROOT=$2
HOST_CONTRACT=$3
shift 3
VERSIONS=("$@")
if (( ${#VERSIONS[@]} == 0 )); then
  VERSIONS=(1.4.0 1.5.0 1.5.1 1.5.2 1.6.0 1.6.1 1.7.0 1.8.0 1.9.0 1.9.1 1.10.0 1.11.0)
fi
if [[ -e "$AUDIT_ROOT" ]]; then
  printf 'refusing to reuse an existing audit directory: %s\n' "$AUDIT_ROOT" >&2
  exit 2
fi
mkdir -p "$AUDIT_ROOT/results" "$AUDIT_ROOT/sources"
SUMMARY="$AUDIT_ROOT/summary.tsv"
FAILURES=0
printf 'version\tstep\texit_code\tlog\n' > "$SUMMARY"
{
  printf 'source_commit='
  git -C "$SOURCE_REPO" rev-parse HEAD
  printf 'source_snapshot=tracked and untracked working-tree files, excluding ignored files\n'
  printf 'node='
  node --version
  printf 'npm='
  npm --version
  printf 'bun='
  bun --version
  printf 'date_utc='
  date -u +%Y-%m-%dT%H:%M:%SZ
} > "$AUDIT_ROOT/environment.txt"
git -C "$SOURCE_REPO" status --short > "$AUDIT_ROOT/source-status.txt"
if ! (
  cd "$SOURCE_REPO" || exit 1
  git ls-files -co --exclude-standard -z | tar --null -T - -cf "$AUDIT_ROOT/source.tar"
); then
  printf 'failed to snapshot the working tree\n' >&2
  exit 1
fi

run_step() {
  local version=$1
  local step=$2
  local log=$3
  shift 3
  "$@" > "$log" 2>&1
  local exit_code=$?
  if (( exit_code != 0 )); then (( FAILURES += 1 )); fi
  printf '%s\t%s\t%s\t%s\n' "$version" "$step" "$exit_code" "$log" >> "$SUMMARY"
  printf '[%s] %-16s exit=%s\n' "$version" "$step" "$exit_code"
  return 0
}

for version in "${VERSIONS[@]}"; do
  result="$AUDIT_ROOT/results/$version"
  workdir="$AUDIT_ROOT/sources/$version"
  mkdir -p "$result" "$workdir"
  tar -xf "$AUDIT_ROOT/source.tar" -C "$workdir"
  VERSION="$version" DIR="$workdir" node --input-type=module -e '
    import { readFileSync, writeFileSync } from "node:fs";
    const path = `${process.env.DIR}/package.json`;
    const pkg = JSON.parse(readFileSync(path, "utf8"));
    pkg.devDependencies["@earendil-works/pi-ai"] = process.env.VERSION;
    pkg.devDependencies["@earendil-works/pi-coding-agent"] = process.env.VERSION;
    writeFileSync(path, `${JSON.stringify(pkg, null, 2)}\n`);
  '
  run_step "$version" install "$result/install.log" npm install --prefix "$workdir" --ignore-scripts --no-audit --no-fund --package-lock=true
  cp "$workdir/package.json" "$result/package.json"
  cp "$workdir/package-lock.json" "$result/package-lock.json"
  run_step "$version" npm-ls "$result/npm-ls.log" npm --prefix "$workdir" ls @earendil-works/pi-ai @earendil-works/pi-coding-agent --depth=0
  run_step "$version" build "$result/build.log" npm --prefix "$workdir" run build
  run_step "$version" typecheck "$result/typecheck.log" npm --prefix "$workdir" run typecheck
  run_step "$version" bun-test "$result/bun-test.log" bun --cwd "$workdir" test
  run_step "$version" cli-version "$result/cli-version.log" node "$workdir/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js" --version
  run_step "$version" host-contract "$result/host-contract.json" node "$HOST_CONTRACT" "$workdir" "$workdir/dist/index.js"
  rm -rf "$workdir/node_modules"
done
printf 'Summary: %s\n' "$SUMMARY"
if (( FAILURES > 0 )); then exit 1; fi
