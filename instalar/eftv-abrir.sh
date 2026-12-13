#!/data/data/com.termux/files/usr/bin/bash
# Sobe a EFTV e garante que o processo em execucao e o do codigo atual.
#
# O comando "eftv" chama este script quando ele existe. A vantagem sobre
# rodar server.py direto: se ja houver um servidor velho na porta 8124, ele e
# encerrado antes. Sem isso, o server.py novo desiste ("ja esta rodando") e o
# navegador continua falando com a versao antiga que estava em memoria.
set -u

AQUI="$(cd "$(dirname "$0")/.." && pwd)"
cd "$AQUI" || exit 1
PY="${PYTHON:-python3}"

# 1) Pedido educado de encerramento (funciona em qualquer versao recente).
"$PY" "$AQUI/server.py" --parar >/dev/null 2>&1 || true

# 2) Garantia: derruba qualquer server.py da EFTV que tenha sobrado.
if command -v pkill >/dev/null 2>&1; then
  pkill -f "server.py" >/dev/null 2>&1 || true
  sleep 1
fi

exec "$PY" "$AQUI/server.py" --lan --abrir "$@"
