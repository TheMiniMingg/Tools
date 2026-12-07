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
# ls-remote --exit-code: 0 = the branch exists, 2 = it doesn't; anything
# else (network, auth, an expired token) is an error, never "missing".
set +e
git ls-remote --exit-code --heads origin "$branch" >/dev/null
found=$?
set -e
if [ "$found" -ne 0 ] && [ "$found" -ne 2 ]; then
  echo "could not reach the data repository to look for the $branch branch (git ls-remote exit $found)" >&2
  exit 1
fi
if [ "$found" -eq 0 ]; then
  git fetch origin "$branch"
  git checkout -B "$branch" "origin/$branch"
elif [ "$existing_only" = "--existing-only" ]; then
  # Callers that must not create the branch: say it is missing and stop.
  echo "the $branch branch doesn't exist yet; nothing to do" >&2
  if [ -n "${GITHUB_OUTPUT:-}" ]; then echo "missing=true" >> "$GITHUB_OUTPUT"; fi
  if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then echo "No report: the data repository has no \`$branch\` branch yet." >> "$GITHUB_STEP_SUMMARY"; fi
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
