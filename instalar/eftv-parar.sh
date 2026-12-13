#!/data/data/com.termux/files/usr/bin/bash
# Encerra a EFTV que estiver rodando neste aparelho.
set -u

AQUI="$(cd "$(dirname "$0")/.." && pwd)"
PY="${PYTHON:-python3}"

"$PY" "$AQUI/server.py" --parar "$@" || true

if command -v pkill >/dev/null 2>&1; then
  pkill -f "server.py" >/dev/null 2>&1 || true
fi

echo "EFTV parada."
