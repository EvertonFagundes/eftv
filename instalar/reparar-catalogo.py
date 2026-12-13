#!/usr/bin/env python3
"""Reimporta as playlists salvas a partir da URL do provedor.

Serve para instalacoes antigas que ficaram com o catalogo truncado em 50.000
canais (limite antigo do servidor). Nao precisa de login: usa a URL que ja
esta salva em data/playlists.json. A pasta data/ e preservada e o arquivo
antigo vira playlists.json.antes antes da troca.

Uso:
    python3 instalar/reparar-catalogo.py [pasta_da_instalacao]
"""

from __future__ import annotations

import json
import os
import shutil
import sys
import time

AQUI = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, AQUI)

import server  # noqa: E402


def _salvar(caminho: str, dados: dict) -> None:
    tmp = caminho + ".tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(dados, fh, ensure_ascii=False, indent=2)
    try:
        os.chmod(tmp, 0o600)
    except OSError:
        pass
    os.replace(tmp, caminho)


def _parar_servidor() -> None:
    print("Encerrando o servidor antigo...", flush=True)
    for porta in (8124, 3000):
        try:
            server.encerrar_servidor(porta)
        except Exception:
            pass
    time.sleep(1.5)


def main() -> int:
    raiz = os.path.abspath(sys.argv[1]) if len(sys.argv) > 1 else AQUI
    store_path = os.path.join(raiz, "data", "playlists.json")
    if not os.path.isfile(store_path):
        print("Nao encontrei", store_path)
        print("Abra o app uma vez para importar a playlist e rode de novo.")
        return 1

    _parar_servidor()

    try:
        with open(store_path, encoding="utf-8") as fh:
            store = json.load(fh)
    except Exception as exc:  # noqa: BLE001 - mensagem simples no terminal
        print("Nao consegui ler data/playlists.json:", exc)
        return 1

    playlists = store.get("playlists", [])
    if not playlists:
        print("Nao ha playlists salvas. Abra o app logado e importe a lista.")
        return 1

    atualizadas = 0
    erros = 0
    for playlist in playlists:
        nome = playlist.get("name", "Playlist")
        url = str(playlist.get("url", "") or "").strip()
        antes = len(playlist.get("channels", []))

        if not url or not server.is_http_url(url):
            print(f"- {nome}: sem URL para reimportar ({antes} canais).")
            continue

        # A playlist do backend exige o token da sessao (esta no navegador).
        # Nesse caso o caminho e entrar no app e tocar em atualizar lista.
        if "/player/playlist-text" in url:
            print(f"- {nome}: playlist do backend; pulei (precisa do app logado).")
            continue

        print(f"- {nome}: baixando do provedor ({antes} canais)...", flush=True)
        try:
            texto, final_url = server.fetch_text(
                url,
                str(playlist.get("user_agent", "")).strip(),
                timeout=server.PLAYLIST_TIMEOUT,
            )
            _, canais, truncada = server.parse_playlist_text(
                texto, final_url, nome
            )
        except Exception as exc:  # noqa: BLE001 - continua nas outras playlists
            print(f"  falhou: {exc}")
            erros += 1
            continue

        if not canais:
            print("  o provedor nao devolveu canais; mantendo a lista antiga.")
            erros += 1
            continue

        playlist["channels"] = canais
        playlist["url"] = final_url or url
        playlist["updated_at"] = server.now_iso()
        # A importacao do app pelo backend substitui a playlist chamada
        # "Backend EFTV". Renomear a lista antiga "Provedor" evita ficar com
        # duas copias do mesmo catalogo depois de entrar na conta.
        nomes = {str(p.get("name", "")).strip().lower() for p in playlists}
        if (
            str(playlist.get("name", "")).strip().lower() == "provedor"
            and "backend eftv" not in nomes
        ):
            playlist["name"] = "Backend EFTV"
            print('  renomeada para "Backend EFTV" para nao duplicar no app.')
        print(
            f"  ok: {len(canais)} canais"
            + (f" (limitada a {server.MAX_CHANNELS})" if truncada else "")
        )
        atualizadas += 1

    if not atualizadas:
        print()
        print("Nenhuma playlist pode ser reimportada pela URL do provedor.")
        if erros:
            print("Confira a internet e tente de novo.")
        else:
            print("Abra o app logado e use o botao de atualizar lista.")
        return 1

    backup = store_path + ".antes"
    if not os.path.exists(backup):
        try:
            shutil.copy2(store_path, backup)
            print("Backup da lista antiga:", backup)
        except OSError as exc:
            print("Aviso: nao consegui criar o backup:", exc)

    _salvar(store_path, store)

    total = sum(len(p.get("channels", [])) for p in playlists)
    print()
    print(f"Pronto: {total} canais em {len(playlists)} playlist(s).")
    print('Agora rode "eftv" para iniciar o servidor novo.')
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
