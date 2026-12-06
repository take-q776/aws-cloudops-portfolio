#!/bin/bash
set -euo pipefail

# 設定不良は起動操作の前に検出し、サービス停止や設定の書き換えは行わない。
timeout 5s apachectl configtest
timeout 20s systemctl start httpd
timeout 5s systemctl is-active --quiet httpd

# プロセスの生存だけでは成功にせず、HTTPコードと本文の両方を検証する。
body=$(mktemp)
trap 'rm -f "$body"' EXIT
for attempt in 1 2 3; do
  if code=$(curl -sS --max-time 3 -o "$body" -w '%{http_code}' http://127.0.0.1/health.txt); then
    if [ "$code" = 200 ] && [ "$(cat "$body")" = OK ]; then
      echo 'Apache recovery verified: active, HTTP 200, body OK'
      exit 0
    fi
  fi
  if [ "$attempt" -lt 3 ]; then
    sleep 2
  fi
done
echo 'Apache recovery failed: HTTP status or body did not match' >&2
exit 1
