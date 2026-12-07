#!/usr/bin/env bash
# Switch a data repository checkout to a branch, creating it from the default
# branch if it doesn't exist yet (the test-ledger branch on first use), and set
# the commit identity the store uses.
set -euo pipefail
dir="$1"
branch="$2"
existing_only="${3:-}"
cd "$dir"
git config user.name "mingstreet-tools runner"
git config user.email "runner@mingstreet-tools.invalid"
current="$(git rev-parse --abbrev-ref HEAD)"
if [ "$current" = "$branch" ]; then exit 0; fi
if git ls-remote --exit-code --heads origin "$branch" >/dev/null 2>&1; then
  git fetch origin "$branch"
  git checkout -B "$branch" "origin/$branch"
elif [ "$existing_only" = "--existing-only" ]; then
  # Callers that must not create the branch: say it is missing and stop.
  echo "the $branch branch doesn't exist yet; nothing to do" >&2
  if [ -n "${GITHUB_OUTPUT:-}" ]; then echo "missing=true" >> "$GITHUB_OUTPUT"; fi
  exit 0
else
  git checkout -b "$branch"
  # Parallel jobs may create the branch at the same moment: if the push loses
  # that race, use the branch the other job pushed.
  if ! git push -u origin "$branch"; then
    git fetch origin "$branch"
    git checkout -B "$branch" "origin/$branch"
  fi
fi
