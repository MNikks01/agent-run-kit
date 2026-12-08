#!/usr/bin/env bash
# Smoke test a deployed stack: health, readiness, and (with an API key) the main flow end to end: a run with a plan
# (created twice with one Idempotency-Key), tool calls, an approval gate that refuses the agent, a human approval,
# completion, a replayed past state, the SSE stream, and an audit export whose hash chain verifies.
# Usage: scripts/smoke.sh <base-url> [api-key]
set -euo pipefail
BASE="${1:?usage: smoke.sh <base-url> [api-key]}"
KEY="${2:-}"
fail() { echo "SMOKE FAIL: $*" >&2; exit 1; }
status() { curl -s -o /dev/null -w '%{http_code}' "$@"; }

[ "$(status "$BASE/healthz")" = 200 ] || fail "healthz"
[ "$(status "$BASE/readyz")" = 200 ] || fail "readyz"

if [ -n "$KEY" ]; then
  AUTH=(-H "authorization: Bearer $KEY" -H "content-type: application/json")
  get() { curl -sf "$BASE$1" "${AUTH[@]}"; }
  post() { curl -s -X POST "$BASE$1" "${AUTH[@]}" "${@:3}" -d "$2"; }
  events() { post "/v1/runs/$RUN/events" "{\"events\":[$1]}"; }

  BODY='{"title":"Smoke refund","agent":"smoke-bot","plan":[{"id":"lookup","title":"Look up"},{"id":"refund","title":"Refund"}]}'
  IDEM="smoke-$RANDOM-$RANDOM"
  RUN=$(post /v1/runs "$BODY" -H "idempotency-key: $IDEM" | sed -n 's/^{"id":\([0-9]*\).*/\1/p')
  [ -n "$RUN" ] || fail "create run"
  [ "$(post /v1/runs "$BODY" -H "idempotency-key: $IDEM" | sed -n 's/^{"id":\([0-9]*\).*/\1/p')" = "$RUN" ] || fail "idempotent retry created a second run"

  events '{"id":"s1","type":"step.started","stepId":"lookup"},{"id":"s2","type":"tool.call","stepId":"lookup","callId":"c1","tool":"lookup_order","input":{"orderId":"ORD-1"}},{"id":"s3","type":"tool.result","stepId":"lookup","callId":"c1","output":{"amount":499}},{"id":"s4","type":"step.completed","stepId":"lookup"}' \
    | grep -q '"lastSeq":5' || fail "append events"
  events '{"id":"s4","type":"step.completed","stepId":"lookup"}' | grep -q '"duplicates":1' || fail "resent event was not deduplicated"
  events '{"type":"approval.requested","stepId":"refund","title":"Refund 499","risk":"high"}' | grep -q waiting_approval || fail "approval request"
  [ "$(post "/v1/runs/$RUN/events" '{"events":[{"type":"step.started","stepId":"refund"}]}' -o /dev/null -w '%{http_code}')" = 409 ] || fail "gate let the agent through"
  post "/v1/runs/$RUN/approvals/refund" '{"decision":"approved","by":"smoke","reason":"ok"}' | grep -q '"status":"running"' || fail "approve"
  events '{"type":"step.started","stepId":"refund"},{"type":"step.completed","stepId":"refund"},{"type":"run.completed","output":{"refunded":true}}' \
    | grep -q '"status":"completed"' || fail "complete run"

  get "/v1/runs/$RUN/state?at=6" | grep -q '"status":"waiting_approval"' || fail "replay"
  STREAM=$(curl -sN --max-time 5 "$BASE/v1/runs/$RUN/stream" "${AUTH[@]}")
  echo "$STREAM" | grep -q '^event: run.completed' || fail "stream did not deliver the run's events"
  [ "$(get "/v1/runs/$RUN/audit" | wc -l | tr -d ' ')" = 10 ] || fail "audit export"
  get "/v1/runs/$RUN/verify" | grep -q '"valid":true' || fail "hash chain does not verify"
fi
echo "smoke ok: $BASE"
