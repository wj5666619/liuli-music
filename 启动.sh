#!/usr/bin/env sh
cd "$(dirname "$0")" || exit 1
PORT=5173

if command -v node >/dev/null 2>&1; then
  exec node serve.mjs
fi

if command -v python3 >/dev/null 2>&1; then
  PY=python3
elif command -v python >/dev/null 2>&1; then
  PY=python
else
  echo "Node.js or Python 3 is required." >&2
  exit 1
fi

$PY -m http.server $PORT --bind 127.0.0.1 >/dev/null 2>&1 &
SRV=$!
sleep 1
if command -v open >/dev/null 2>&1; then open "http://127.0.0.1:$PORT/index.html"
elif command -v xdg-open >/dev/null 2>&1; then xdg-open "http://127.0.0.1:$PORT/index.html"
else echo "Open http://127.0.0.1:$PORT/index.html manually"; fi
echo "Server running. Press Ctrl+C to stop."
wait $SRV
