#!/data/data/com.termux/files/usr/bin/bash
# Atualiza a copia do codigo da EFTV e mostra a versao que ficou no disco.
#
# - Instalacao com git: baixa o main e alinha a copia local (git reset --hard).
#   E o caminho que nao deixa a atualizacao "presa" por causa de alteracao
#   local, clone raso ou pull recusado.
# - Instalacao pelo .zip: baixa o pacote publicado. A pasta data/ (playlists)
#   nunca e tocada.
set -u

AQUI="$(cd "$(dirname "$0")/.." && pwd)"
cd "$AQUI" || exit 1
PY="${PYTHON:-python3}"

echo "Pasta: $AQUI"

if [ -d "$AQUI/.git" ] && command -v git >/dev/null 2>&1; then
  # O Termux roda como outro usuario do point of view do git; sem isso o git
  # recusa o repositorio com "dubious ownership".
  git config --global --add safe.directory "$AQUI" >/dev/null 2>&1 || true
  echo "Baixando a versao nova do GitHub..."
  if ! git -C "$AQUI" fetch --depth=1 origin main; then
    echo "[ERRO] Nao consegui baixar. Confira a internet e tente de novo."
    exit 1
  fi
  git -C "$AQUI" reset --hard FETCH_HEAD || exit 1
else
  echo "Atualizando pelo pacote publicado..."
  "$PY" "$AQUI/instalar/atualizar.py" "$AQUI" || exit 1
fi

versao="$(grep -o 'APP_VERSION: "[^"]*"' "$AQUI/web/app/assets/js/config.js" 2>/dev/null | head -n 1)"
echo "Versao no disco: ${versao:-desconhecida}"

# Encerra o servidor velho para a proxima vez ja subir com o codigo novo.
"$PY" "$AQUI/server.py" --parar >/dev/null 2>&1 || true
if command -v pkill >/dev/null 2>&1; then
  pkill -f "server.py" >/dev/null 2>&1 || true
fi

echo
echo "Pronto. Rode \"eftv\" para iniciar na versao nova."
