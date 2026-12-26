#!/usr/bin/env bash
# Everything that has to be green before a review: types, all node tests, all bun tests, the build.
cd "$(dirname "$0")/../../.." || exit 1
npx tsc --noEmit; echo "types $?"
node --test tests/*.test.mjs > /tmp/node-tests.log 2>&1; grep -E "^# (tests|pass|fail)|^not ok" /tmp/node-tests.log
for f in tests/*.test.ts tests/*.test.tsx; do bun test "./$f" > /tmp/bun.log 2>&1 && echo "ok $f" || { echo "BUN FAIL $f"; tail -20 /tmp/bun.log; }; done
npx vite build > /tmp/build.log 2>&1; echo "build $?"
