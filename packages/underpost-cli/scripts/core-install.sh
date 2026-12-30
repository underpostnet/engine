#!/bin/bash
# core-install.sh <engine-root> [<stage-root>]: the locked npm packages of an engine checkout, installed one time.
# A root tree with the MARK of the same inputs is complete, and nothing installs again. Without a stage, the packages
# install beside the checkout and take their place by rename. With a stage, a copy of the sources of the next checkout,
# they go into the stage only: a tree of the same inputs in <engine-root> is linked. An interrupted run leaves no MARK,
# and the next run removes what it left. It changes no key and no state of the node.
set -euo pipefail

ROOT=$(realpath "${1:?core-install.sh <engine-root> [<stage-root>]}")
STAGE=${2:-}
MARK=node_modules/.underpost-install

report() { echo "underpost: $*" >&2; }

# workspaces_of <root>: the directories of the workspaces of a checkout.
workspaces_of() {
  node -p '(JSON.parse(require("fs").readFileSync(process.argv[1])).workspaces ?? []).join("\n")' "$1/package.json"
}

# inputs_of <root>: what an install depends on: each manifest, the lockfile, the npm configuration and the toolchain.
inputs_of() {
  local file
  for file in package.json $(workspaces_of "$1" | sed 's|$|/package.json|') package-lock.json .npmrc; do
    [ ! -f "$1/$file" ] || echo "$file $(sha256sum < "$1/$file" | cut -d' ' -f1)"
  done
  echo "node $(node --version) npm $(npm --version) $(uname -sm)"
}

# mark_of <root> <inputs>: the inputs of an install and the tree that npm recorded.
mark_of() { printf '%s\ntree %s\n' "$2" "$(sha256sum < "$1/node_modules/.package-lock.json" | cut -d' ' -f1)"; }

# holds <root> <inputs>: whether a checkout holds the complete tree of these inputs.
holds() {
  [ -f "$1/$MARK" ] && [ -f "$1/node_modules/.package-lock.json" ] && [ "$(cat "$1/$MARK")" = "$(mark_of "$1" "$2")" ]
}

# trees_of <root>: the dependency trees of a checkout. The root tree, which holds the MARK, is the last one.
trees_of() {
  local directory
  for directory in $(workspaces_of "$1") .; do
    [ ! -d "$1/$directory/node_modules" ] || echo "$directory/node_modules"
  done
}

# install_in <stage>: installs the packages of a copy of the sources, then writes its MARK.
install_in() {
  local inputs
  inputs=$(inputs_of "$1")
  (cd "$1" && npm ci --no-audit --no-fund --no-update-notifier >&2)
  mark_of "$1" "$inputs" > "$1/$MARK"
}

if [ -n "$STAGE" ]; then
  STAGE=$(realpath "$STAGE")
  if holds "$ROOT" "$(inputs_of "$STAGE")"; then
    for tree in $(trees_of "$ROOT"); do cp -al "$ROOT/$tree" "$STAGE/$tree"; done
  else
    install_in "$STAGE"
  fi
  exit
fi

if holds "$ROOT" "$(inputs_of "$ROOT")"; then
  report "the npm packages of $ROOT are installed"
  exit
fi
# The Git directory shares the file system of the checkout, and no clean reads it.
work="$ROOT/.git/underpost-core-install"
rm -rf "$work"
mkdir -m 700 "$work" "$work/previous"
mkdir "$work/stage"
git -c safe.directory='*' -C "$ROOT" ls-files -z | tar -C "$ROOT" --null -T - -c | tar -x -C "$work/stage"
install_in "$work/stage"
rm -f "$ROOT/$MARK"
count=0
for tree in $(trees_of "$ROOT"); do mv "$ROOT/$tree" "$work/previous/$((count += 1))"; done
for tree in $(trees_of "$work/stage"); do mv "$work/stage/$tree" "$ROOT/$tree"; done
rm -rf "$work"
