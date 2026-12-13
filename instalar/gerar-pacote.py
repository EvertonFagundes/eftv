#!/usr/bin/env python3
"""Gera o pacote eftv-android.zip.

O zip e uma copia do projeto pronta para instalar no Android (Termux) sem
git: e o caminho mais seguro quando o aparelho usa um espelho do GitHub que
esta fora do ar, ou quando a rede bloqueia o github.com.

Uso:
    python3 instalar/gerar-pacote.py            # gera na raiz do projeto
    python3 instalar/gerar-pacote.py saida.zip
"""

from __future__ import annotations

import os
import sys
import zipfile

RAIZ = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
NOME_PADRAO = "eftv-android.zip"

# O que nao entra no pacote: codigo de desenvolvimento, builds e dados.
# O pacote roda no Termux; android/, backend/ e frontend/ so inchariam o zip.
IGNORAR_PASTAS = {
    ".git",
    ".github",
    ".pytest_cache",
    ".ruff_cache",
    "__pycache__",
    ".idea",
    ".vscode",
    ".venv",
    "venv",
    "node_modules",
    "android",
    "backend",
    "frontend",
    "proxy",
    "tests",
    "tools",
    "deploy",
    "docs",
    "data",
}
# Pastas que ficam dentro de algo util (marketing e capturas de tela).
IGNORAR_CAMINHOS = (
    "web/landing",
    "web/app/assets/img/screens",
)
IGNORAR_ARQUIVOS = {".DS_Store", "playlists.json", NOME_PADRAO}


def collected() -> list[tuple[str, str]]:
    """Lista (caminho no zip, caminho no disco) dos arquivos do pacote."""
    arquivos = []
    for base, pastas, nomes in os.walk(RAIZ):
        def relativo_de(pasta: str) -> str:
            return os.path.relpath(os.path.join(base, pasta), RAIZ).replace("\\", "/")

        pastas[:] = [
            p
            for p in pastas
            if p not in IGNORAR_PASTAS and relativo_de(p) not in IGNORAR_CAMINHOS
        ]
        for nome in nomes:
            if nome in IGNORAR_ARQUIVOS or nome.endswith((".pyc", ".log", ".tmp")):
                continue
            caminho = os.path.join(base, nome)
            relativo = os.path.relpath(caminho, RAIZ).replace("\\", "/")
            if any(relativo.startswith(pasta + "/") for pasta in IGNORAR_CAMINHOS):
                continue
            arquivos.append((relativo, caminho))
    return arquivos


def main() -> int:
    destino = sys.argv[1] if len(sys.argv) > 1 else os.path.join(RAIZ, NOME_PADRAO)
    arquivos = collected()
    if not arquivos:
        print("Nenhum arquivo encontrado para empacotar.")
        return 1

    with zipfile.ZipFile(destino, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as pacote:
        for relativo, caminho in arquivos:
            pacote.write(caminho, "eftv/" + relativo)

    tamanho = os.path.getsize(destino)
    print(f"{destino} ({tamanho / 1024:.0f} KB, {len(arquivos)} arquivos)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
