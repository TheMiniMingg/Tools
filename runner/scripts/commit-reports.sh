#!/usr/bin/env bash
# Commit and push report pages in a data repository checkout, rebasing on a
# rejected push (other jobs append records concurrently; reports never
# conflict with record files).
set -euo pipefail
dir="$1"
msg="$2"
cd "$dir"
git add reports
if git diff --cached --quiet; then
  echo "No report changes to commit."
  exit 0
fi
git commit -q -m "$msg"
for attempt in 1 2 3 4 5; do
  if git push -q origin HEAD; then exit 0; fi
  sleep $((attempt * 3))
  git pull -q --rebase origin "$(git rev-parse --abbrev-ref HEAD)"
done
echo "Could not push the report after 5 attempts." >&2
exit 1
