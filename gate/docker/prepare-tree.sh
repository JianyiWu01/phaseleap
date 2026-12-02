#!/bin/sh
# phaseleap-gate: rebuild "HEAD = target branch, index = merged tree (gate paths reverted)" inside the sandbox volume.
# The host gate streams code in with `git archive` on stdin; this script is baked into the image, so a PR cannot change it.
#   prepare-tree.sh base     stdin = target-branch tree tar: unpack into /work/src, git init, commit as "base"
#   prepare-tree.sh merged   stdin = merged tree tar: empty the worktree (keep .git), unpack, git add -A
set -eu
SRC=/work/src
G="git -c core.hooksPath=/dev/null -c core.fsmonitor=false -c core.autocrlf=false -c user.name=phaseleap-gate -c user.email=gate@localhost -c commit.gpgsign=false -c init.defaultBranch=base"
mkdir -p "$SRC" /work/out /work/.home
case "${1:-}" in
  base)
    tar -x -C "$SRC" -f -
    cd "$SRC"
    $G init -q
    $G add -A
    $G commit -q --no-verify --allow-empty -m "gate: base"
    ;;
  merged)
    cd "$SRC"
    find "$SRC" -mindepth 1 -maxdepth 1 ! -name .git -exec rm -rf {} +
    tar -x -C "$SRC" -f -
    $G add -A
    ;;
  *)
    echo "usage: prepare-tree.sh base|merged" >&2
    exit 2
    ;;
esac
