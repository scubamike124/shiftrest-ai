#!/usr/bin/env bash
# The browser runs against stand-ins: run.sh <conversations> [script]   (START, SCENE, DB, LONG, SHOTS as in README.md)
# Needs node, the installed packages, and Playwright with Chromium: PLAYWRIGHT_MODULE=<path to playwright/index.mjs>
# Nothing real is contacted. One run at a time: two of them spoil each other's times and share the ports.
set -u
here=$(cd "$(dirname "$0")" && pwd); root=$(cd "$here/../../.." && pwd); cd "$root" || exit 1
count=${1:-3}; script=${2:-tests/live-voice/companion.e2e.mjs}
db=59998; voice=${VOICE_PORT:-5401}; site=5297; log=${LOG:-/tmp/live-voice-site.log}
PORT=$db node "$here/database-standin.cjs" & a=$!
VITE_PAYMENTS_CLIENT_TOKEN=pk_test_x VITE_SUPABASE_URL=http://127.0.0.1:$db SUPABASE_URL=http://127.0.0.1:$db \
VITE_SUPABASE_PUBLISHABLE_KEY=x SUPABASE_PUBLISHABLE_KEY=x SUPABASE_SERVICE_ROLE_KEY=service \
OPENAI_BASE_URL=http://127.0.0.1:$voice/v1 LOVABLE_AI_GATEWAY_URL=http://127.0.0.1:$voice \
OPENAI_API_KEY=standin LOVABLE_API_KEY=standin \
  node node_modules/vite/bin/vite.js dev --host 127.0.0.1 --port $site > "$log" 2>&1 & b=$!
trap 'kill $a $b 2>/dev/null' EXIT
for _ in $(seq 90); do curl -s -o /dev/null http://127.0.0.1:$site/ && break; sleep 1; done
node "$script" http://127.0.0.1:$site http://127.0.0.1:$db "$here/consent.json" "$count" $voice
