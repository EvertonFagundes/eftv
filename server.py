#!/usr/bin/env python3
"""EFTV - servidor local.

Serve os arquivos estáticos da pasta, guarda playlists .m3u/.m3u8 adicionadas
pelo usuário e faz proxy dos streams HLS/DASH para que eles toquem no player
mesmo quando o servidor de origem não envia cabeçalhos CORS.

Uso:
    python3 server.py            # http://127.0.0.1:8124
    PORT=9000 python3 server.py  # outra porta
    python3 server.py --abrir    # abre o navegador ao subir
    python3 server.py --parar    # encerra o servidor que estiver rodando
    python3 server.py "eftv://iniciar?port=8124"   # chamado pelo protocolo
"""

from __future__ import annotations

import gzip
import hashlib
import ipaddress
import json
import mimetypes
import os
import platform
import re
import shutil
import socket
import subprocess
import sys
import threading
import time
import unicodedata
import uuid
import webbrowser
from collections import Counter
from datetime import datetime, timezone
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qs, quote, unquote, urljoin, urlsplit, urlunsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

def _diretorio_base() -> str:
    env = os.environ.get("EFTV_ROOT", "").strip()
    if env:
        return os.path.abspath(env)
    return os.path.dirname(os.path.abspath(__file__))


def _diretorio_dados(root: str) -> str:
    env = os.environ.get("EFTV_DATA_DIR", "").strip()
    if env:
        return os.path.abspath(env)
    return os.path.join(root, "data")


ROOT = _diretorio_base()
DATA_DIR = _diretorio_dados(ROOT)
STORE_PATH = os.path.join(DATA_DIR, "playlists.json")
PORT = int(os.environ.get("PORT", "8124"))
HOST = os.environ.get("HOST", "127.0.0.1")

MAX_PLAYLIST_MB = int(os.environ.get("MAX_PLAYLIST_MB", "128"))
MAX_PLAYLIST_BYTES = max(1, MAX_PLAYLIST_MB) * 1024 * 1024
# A playlist licenciada tem ~333 mil itens. O limite antigo (50 mil) cortava
# o catalogo no meio: series ficavam com temporadas incompletas e faltavam
# canais. O teto agora cobre a lista inteira e continua ajustavel por env.
MAX_CHANNELS = int(os.environ.get("MAX_CHANNELS", "400000"))
FETCH_TIMEOUT = 25
# Baixar uma lista inteira (dezenas de milhares de canais) pode levar bem mais
# que abrir um stream: o timeout é separado para não truncar o catálogo.
PLAYLIST_TIMEOUT = int(os.environ.get("EFTV_PLAYLIST_TIMEOUT", "90"))

# O site publico que pode ler as rotas do servidor local. Qualquer outra
# origem recebe a resposta sem Access-Control-Allow-Origin (o navegador
# bloqueia a leitura), inclusive paginas maliciosas na mesma rede.
ORIGEM_PUBLICA = "https://evertonfagundes.github.io"

# Hosts de backend que o servidor local pode consultar ao importar a playlist
# (POST /api/playlists/from-backend). Sem allowlist o endpoint viraria SSRF.
BACKEND_HOSTS_PERMITIDOS = {"eftv.onrender.com", "app.eftv.com.br"}


def backend_url_permitida(api_url: str) -> bool:
    """Só HTTPS e um host conhecido: impede o endpoint de virar SSRF."""
    partes = urlsplit(str(api_url or "").strip())
    return partes.scheme == "https" and (partes.hostname or "").lower() in BACKEND_HOSTS_PERMITIDOS


def eh_url_do_backend(url: str) -> bool:
    """Reconhece a playlist autenticada do EFTV (/player/playlist-text).

    Essa URL só responde com o token da sessão. Colada no campo de link o
    usuário recebe 401; o caminho certo é /api/playlists/from-backend.
    """
    partes = urlsplit(str(url or "").strip())
    if (partes.hostname or "").lower() not in BACKEND_HOSTS_PERMITIDOS:
        return False
    return (partes.path or "").lower().startswith("/player/playlist")


# Sessão da conta guardada no aparelho. Permite reimportar a playlist do
# backend mesmo sem o navegador aberto (útil quando o catálogo foi apagado ou
# o servidor reiniciou). O arquivo fica 0600 e nunca aparece em log.
SESSAO_PATH = os.path.join(DATA_DIR, "sessao.json")


def carregar_sessao() -> dict:
    try:
        with open(SESSAO_PATH, encoding="utf-8-sig") as fh:
            dados = json.load(fh)
    except (OSError, ValueError):
        return {}
    return dados if isinstance(dados, dict) else {}


def salvar_sessao(dados: dict) -> None:
    if not dados:
        return
    os.makedirs(DATA_DIR, exist_ok=True)
    tmp = SESSAO_PATH + ".tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(dados, fh)
    try:
        os.chmod(tmp, 0o600)
    except OSError:
        pass
    os.replace(tmp, SESSAO_PATH)


def remover_sessao() -> None:
    try:
        os.unlink(SESSAO_PATH)
    except OSError:
        pass


def _cabecalhos_backend(access: str, device_id: str) -> dict:
    return {
        "Authorization": "Bearer " + access,
        "X-Device-Id": device_id,
        "Accept": "application/vnd.apple.mpegurl, text/plain, */*",
        "User-Agent": USER_AGENT,
        "Accept-Encoding": "identity",
    }


def baixar_playlist_backend(api_url: str, access: str, device_id: str) -> tuple[bytes, str]:
    """Baixa a M3U autenticada. Levanta HTTPError (401 quando o token venceu)."""
    req = Request(
        api_url + "/player/playlist-text",
        headers=_cabecalhos_backend(access, device_id),
    )
    with abrir_url_resiliente(req, timeout=PLAYLIST_TIMEOUT) as resp:
        return resp.read(MAX_PLAYLIST_BYTES + 1), resp.geturl()


def renovar_sessao_backend(api_url: str, refresh: str) -> tuple[str, str] | None:
    """Troca o refresh token por um access novo. None quando não dá."""
    if not refresh:
        return None
    corpo = json.dumps({"refresh_token": refresh}).encode("utf-8")
    req = Request(
        api_url + "/auth/refresh",
        data=corpo,
        method="POST",
        headers={
            "Content-Type": "application/json",
            "Accept": "application/json",
            "User-Agent": USER_AGENT,
            "Accept-Encoding": "identity",
        },
    )
    try:
        with abrir_url_resiliente(req, timeout=FETCH_TIMEOUT) as resp:
            dados = json.loads(resp.read(MAX_PLAYLIST_BYTES).decode("utf-8", "replace"))
    except Exception:  # noqa: BLE001 - qualquer falha aqui invalida o refresh
        return None
    if not isinstance(dados, dict):
        return None
    acesso = str(dados.get("access_token") or "").strip()
    if not acesso:
        return None
    return acesso, str(dados.get("refresh_token") or refresh).strip()


def _detalhe_erro_backend(exc: HTTPError) -> str:
    """Lê a mensagem do JSON de erro do backend (ex.: e-mail não confirmado)."""
    try:
        texto = exc.read().decode("utf-8", "replace")
    except Exception:  # noqa: BLE001 - sem corpo legível
        return ""
    try:
        dados = json.loads(texto)
    except ValueError:
        return texto.strip()[:300]
    if not isinstance(dados, dict):
        return ""
    detalhe = dados.get("detail")
    if isinstance(detalhe, dict):
        return str(detalhe.get("message") or detalhe.get("code") or "").strip()
    if isinstance(detalhe, str):
        return detalhe.strip()
    return ""


def importar_do_backend(sessao: dict) -> dict:
    """Baixa a playlist da conta e substitui a "Backend EFTV" salva.

    Devolve {"playlist", "message", "canais"}. Renova o token sozinho quando o
    backend responde 401 e existe refresh token guardado.
    """
    access = str(sessao.get("access") or "").strip()
    refresh = str(sessao.get("refresh") or "").strip()
    device_id = str(sessao.get("device_id") or "").strip()
    api_url = str(sessao.get("api_url") or "https://eftv.onrender.com").strip().rstrip("/")

    if not backend_url_permitida(api_url):
        raise ValueError("Endereço de backend não permitido.")
    if not access and not refresh:
        raise BackendAuthError("Sessão ausente. Entre na conta novamente.")

    tentou_refresh = False
    while True:
        if not access:
            raise BackendAuthError("Sessão expirada. Entre na conta novamente.")
        try:
            raw, final_url = baixar_playlist_backend(api_url, access, device_id)
            break
        except HTTPError as exc:
            if exc.code == 401 and refresh and not tentou_refresh:
                tentou_refresh = True
                novo = renovar_sessao_backend(api_url, refresh)
                if not novo:
                    remover_sessao()
                    raise BackendAuthError(
                        "Sessão expirada. Entre na conta novamente."
                    ) from exc
                access, refresh = novo
                salvar_sessao(
                    {
                        **sessao,
                        "access": access,
                        "refresh": refresh,
                        "device_id": device_id,
                        "api_url": api_url,
                    }
                )
                continue
            if exc.code == 401:
                remover_sessao()
                raise BackendAuthError("Sessão expirada. Entre na conta novamente.") from exc
            detalhe = _detalhe_erro_backend(exc)
            if exc.code == 403:
                raise ValueError(
                    detalhe
                    or "O backend recusou o acesso (HTTP 403). "
                    "Confirme o e-mail da conta e verifique se a assinatura está ativa."
                ) from exc
            raise ValueError(
                detalhe or f"O backend respondeu HTTP {exc.code}. Entre novamente na conta."
            ) from exc
        except (URLError, TimeoutError, OSError) as exc:
            raise ValueError(f"Não foi possível falar com o backend: {exc}") from exc

    if len(raw) > MAX_PLAYLIST_BYTES:
        raise ValueError("A playlist do backend é grande demais.")
    try:
        text = raw.decode("utf-8-sig")
    except UnicodeDecodeError:
        text = raw.decode("latin-1")
    if not text.lstrip().startswith("#EXTM3U") and "#EXTINF" not in text:
        raise ValueError("O backend não devolveu uma playlist válida.")

    _, channels, truncada = parse_playlist_text(text, final_url, "Backend EFTV")
    if not channels:
        raise ValueError("A playlist do backend veio vazia.")

    nome = "Backend EFTV"
    with STORE_LOCK:
        store = load_store()
        store["playlists"] = [p for p in store["playlists"] if p.get("name") != nome]
        playlist = make_playlist(nome, api_url + "/player/playlist-text", channels)
        playlist["user_agent"] = USER_AGENT
        playlist["origem"] = "backend"
        store["playlists"].append(playlist)
        save_store(store)

    salvar_sessao(
        {
            **sessao,
            "access": access,
            "refresh": refresh,
            "device_id": device_id,
            "api_url": api_url,
        }
    )
    return {
        "playlist": summarize(playlist),
        "message": mensagem_importacao(len(channels), truncada, nome),
        "canais": len(channels),
    }


def tentar_importar_backend_automatico() -> bool:
    """Reimporta a playlist da conta quando o catálogo local está vazio.

    Roda na subida do servidor: após uma sessão ter sido usada uma vez, o
    aparelho volta a ter catálogo sozinho mesmo que a playlist tenha sido
    apagada ou o servidor reiniciado.
    """
    if load_store().get("playlists"):
        return False
    sessao = carregar_sessao()
    if not sessao.get("access") and not sessao.get("refresh"):
        return False
    try:
        resultado = importar_do_backend(sessao)
    except BackendAuthError:
        print("  A sessao salva venceu. Entre na conta para reimportar.", flush=True)
        return False
    except Exception as exc:  # noqa: BLE001 - subir sem catalogo e melhor que travar
        print(f"  Aviso: nao consegui reimportar a playlist da conta ({exc}).", flush=True)
        return False
    print(
        f"  Playlist da conta importada automaticamente: {resultado['canais']} canais",
        flush=True,
    )
    return True

# Por padrao o proxy recusa alvos privados/loopback: sem isso uma pagina
# qualquer conseguia usar o servidor local como ponte para a rede de casa
# (roteador, cameras, 169.254.169.254 de nuvem). Quem tem provedor na LAN
# pode liberar explicitamente com EFTV_PROXY_ALLOW_PRIVATE=1.
PROXY_ALLOW_PRIVATE = os.environ.get("EFTV_PROXY_ALLOW_PRIVATE", "").strip().lower() in (
    "1",
    "true",
    "sim",
    "yes",
)

# HTTP_PROXY/HTTPS_PROXY do sistema nao devem valer para playlist/streams.
# Um proxy morto herdado de outro programa (ou de uma sessao antiga) fazia
# toda requisicao externa travar ate o timeout. Quem realmente precisa de
# proxy pode ligar explicitamente com EFTV_USE_ENV_PROXY=1.
USE_ENV_PROXY = os.environ.get("EFTV_USE_ENV_PROXY", "").strip().lower() in (
    "1",
    "true",
    "sim",
    "yes",
)

# Hosts publicos extras aceitos no cabecalho Host. O padrao recusa qualquer
# dominio publico para impedir DNS rebinding; com um tunel Cloudflare o Host
# chega como "algo.trycloudflare.com" e precisa ser liberado explicitamente.
HOSTS_EXTRAS = tuple(
    item.strip().lower()
    for item in os.environ.get("EFTV_ALLOWED_HOSTS", "").split(",")
    if item.strip()
)

USER_AGENT = (
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
)

import logging
import sys

# Configuração mínima de logging ao iniciar o servidor (apenas um handler,
# sem formatação pesada para não atrapalhar o uso no Termux).
if not logging.getLogger().hasHandlers():
    handler = logging.StreamHandler(sys.stdout)
    handler.setLevel(logging.INFO)
    formatter = logging.Formatter("[dns] %(message)s")
    handler.setFormatter(formatter)
    logging.getLogger().addHandler(handler)
    logging.getLogger().setLevel(logging.INFO)

STORE_LOCK = threading.Lock()
CATALOGO_LOCK = threading.Lock()
STORE_CACHE: dict = {"chave": None, "dados": {"playlists": []}}
CATALOGO_CACHE: dict = {"chave": None, "json": b"", "gzip": b""}
# Catálogo leve (um card por série) e o índice de episódios usado por
# /api/series.json. Compartilham a chave e o lock do catálogo completo.
CATALOGO_LEVE_CACHE: dict = {"chave": None, "variantes": {}}
# Tipos do catálogo leve. O app web abre só com "canal" e pede os outros
# quando a aba de filmes/séries é aberta (12 MB -> 0,5 MB na abertura).
TIPOS_CATALOGO = ("canal", "filme", "serie")
SERIES_CACHE: dict = {"chave": None, "series": {}}


def playlists_readonly() -> bool:
    """True quando as playlists sao fixas (APK Android).

    A versao web (server.py rodando no PC) permite adicionar, trocar e
    remover playlists. Dentro do APK o eftv_runner.py define
    EFTV_PLAYLIST_READONLY=1 e as rotas de escrita respondem 403.
    """
    valor = os.environ.get("EFTV_PLAYLIST_READONLY", "").strip().lower()
    return valor in ("1", "true", "yes", "on")


def configure_paths(root: str | None = None, data_dir: str | None = None) -> None:
    """Redefine ROOT/DATA_DIR. No Android/Chaquopy o APK e somente leitura."""
    global ROOT, DATA_DIR, STORE_PATH
    if root:
        ROOT = os.path.abspath(root)
    escolhido = (data_dir or os.environ.get("EFTV_DATA_DIR", "")).strip()
    DATA_DIR = os.path.abspath(escolhido) if escolhido else os.path.join(ROOT, "data")
    STORE_PATH = os.path.join(DATA_DIR, "playlists.json")
    STORE_CACHE["chave"] = None
    STORE_CACHE["dados"] = {"playlists": []}
    CATALOGO_CACHE["chave"] = None
    CATALOGO_CACHE["json"] = b""
    CATALOGO_CACHE["gzip"] = b""
    CATALOGO_LEVE_CACHE["chave"] = None
    CATALOGO_LEVE_CACHE["variantes"] = {}
    SERIES_CACHE["chave"] = None
    SERIES_CACHE["series"] = {}

# --------------------------------------------------------------- DNS (saída)
# Algumas operadoras não resolvem certos nomes: o Chromium nem percebe, porque
# ele usa DNS criptografado, mas o servidor depende do resolvedor do sistema e
# recebe "No address associated with hostname" — nenhum stream abre. Aconteceu
# de verdade no celular com dados móveis (o domínio do provedor não resolvia na
# operadora, mas resolvia no Wi-Fi). Se o resolvedor local falhar, o nome é
# perguntado no DoH da Cloudflare/Google e o IP de lá é usado: o nome continua
# o mesmo no cabeçalho Host e no SNI do TLS, muda só quem responde a consulta.
_DNS_CACHE: dict = {}
_DNS_CACHE_TTL = 600  # segundos
_DNS_LOCAL = threading.local()
_LOG_DNS: dict = {}
_getaddrinfo_sistema = socket.getaddrinfo
# Endereços por IP literal primeiro: continuam valendo mesmo quando o
# resolvedor da operadora está morto ou bloqueado, porque o próprio DoH não
# precisa de DNS para ser alcançado.
_URLS_DOH = (
    "https://1.1.1.1/dns-query?name={nome}&type={tipo}",
    "https://8.8.8.8/resolve?name={nome}&type={tipo}",
    "https://cloudflare-dns.com/dns-query?name={nome}&type={tipo}",
    "https://dns.google/resolve?name={nome}&type={tipo}",
)

# Em dados móveis o resolvedor da operadora às vezes devolve um IP de bloqueio
# *sem erro* (não lança gaierror), então esperar a falha não basta: o DoH é
# consultado primeiro. O resultado fica em cache por 10 minutos.
_DNS_DOH_FIRST = os.environ.get("EFTV_DNS_DOH_FIRST", "1").strip().lower() not in (
    "0",
    "false",
    "nao",
    "não",
    "no",
)


def _eh_ip_literal(valor: str) -> bool:
    try:
        ipaddress.ip_address(valor.strip("[]"))
        return True
    except ValueError:
        return False


def _consulta_doh(nome: str, tipo: str, force: bool = False) -> list:
    """Pergunta o nome no DoH da Cloudflare/Google.

    ``force=True`` ignora o cache (usado quando a conexão com o IP cacheado
    falhou: pode ser um IP de bloqueio da operadora ou um registro que mudou).
    """
    chave = f"{tipo}:{nome}"
    if not force:
        guardado = _DNS_CACHE.get(chave)
        if guardado and guardado[0] > time.time():
            return guardado[1]
    # A própria consulta DoH precisa resolver o nome do provedor de DoH. A
    # trava evita recursão infinita: dentro dela vale só o resolvedor local.
    if getattr(_DNS_LOCAL, "consultando", False):
        return []
    _DNS_LOCAL.consultando = True
    try:
        ips: list = []
        for modelo in _URLS_DOH:
            try:
                requisicao = Request(
                    modelo.format(nome=quote(nome), tipo=tipo),
                    headers={"Accept": "application/dns-json", "User-Agent": USER_AGENT},
                )
                with novo_opener().open(requisicao, timeout=4) as resposta:
                    dados = json.loads(resposta.read(16384).decode("utf-8", "replace"))
                ips = [
                    str(item.get("data", "")).strip()
                    for item in dados.get("Answer") or []
                    if item.get("type") in (1, 28) and str(item.get("data", "")).strip()
                ]
            except Exception:  # noqa: BLE001 - tenta o próximo provedor
                ips = []
            if ips:
                break
    finally:
        _DNS_LOCAL.consultando = False
    if ips:
        _DNS_CACHE[chave] = (time.time() + _DNS_CACHE_TTL, ips)
    return ips


def _anotar_fallback(host: str, ip: str) -> None:
    # Log via o módulo já configurado no topo do arquivo; se der erro, ignora.
    try:
        logging.info("resolvedor local nao resolveu %s; usei DoH (%s)", host, ip)
    except Exception:
        pass


def getaddrinfo_resiliente(host, port, family=0, type=0, proto=0, flags=0):
    """getaddrinfo do sistema com apoio (ou prioridade) de DNS-over-HTTPS.

    O resolvedor da operadora falha de dois jeitos nos dados móveis:

    * lança ``gaierror`` (domínio não existe/bloqueado);
    * devolve um IP de bloqueio **sem erro** — o pior caso, porque a conexão
      só falha depois e não há como saber que o DNS mentiu.

    Por isso o DoH é consultado primeiro para nomes públicos. Se ele não
    responder, o resolvedor do sistema assume: a rede local continua
    funcionando e nada fica dependente da Cloudflare/Google.
    """
    if getattr(_DNS_LOCAL, "consultando", False) or not isinstance(host, str) or not host:
        return _getaddrinfo_sistema(host, port, family, type, proto, flags)

    nome = host.strip()
    publico = (
        not _eh_ip_literal(nome)
        and nome.lower() != "localhost"
        and "." in nome
        and not nome.lower().endswith((".local", ".internal"))
    )
    tipo = "AAAA" if family == socket.AF_INET6 else "A"

    if _DNS_DOH_FIRST and publico:
        for ip in _consulta_doh(nome, tipo):
            try:
                return _getaddrinfo_sistema(ip, port, family, type, proto, flags)
            except socket.gaierror:
                continue

    try:
        return _getaddrinfo_sistema(host, port, family, type, proto, flags)
    except socket.gaierror as erro:
        if not publico:
            raise
        # O sistema falhou: tenta o DoH de novo forçando uma consulta nova.
        ultimo_erro = erro
        for ip in _consulta_doh(nome, tipo, force=True):
            try:
                _anotar_fallback(nome, ip)
                return _getaddrinfo_sistema(ip, port, family, type, proto, flags)
            except socket.gaierror as exc2:
                ultimo_erro = exc2
        raise ultimo_erro from erro


socket.getaddrinfo = getaddrinfo_resiliente

mimetypes.add_type("application/vnd.apple.mpegurl", ".m3u8")
mimetypes.add_type("audio/x-mpegurl", ".m3u")
mimetypes.add_type("application/dash+xml", ".mpd")
mimetypes.add_type("image/svg+xml", ".svg")
mimetypes.add_type("text/javascript", ".js")
mimetypes.add_type("application/manifest+json", ".webmanifest")

VERSAO = "1.1"
# Identificador do processo atual. As referências de stream (ref=...) vivem
# apenas na memória do servidor: depois de um restart elas deixam de existir.
# O app usa isso para saber que o catálogo em cache precisa ser baixado de novo.
INSTANCIA = uuid.uuid4().hex[:12]


def versao_web() -> str:
    """Versao do app web (web/app/assets/js/config.js) que esta no disco.

    Serve de diagnostico: mostra na hora se a copia do Termux realmente foi
    atualizada, sem depender do cache do navegador.
    """
    caminho = os.path.join(ROOT, "web", "app", "assets", "js", "config.js")
    try:
        with open(caminho, encoding="utf-8") as arquivo:
            texto = arquivo.read()
    except OSError:
        return ""
    achado = re.search(r'APP_VERSION:\s*"([^"]+)"', texto)
    return achado.group(1) if achado else ""
PROTOCOLO = "eftv"

# Extensões de mídia em streaming: o proxy não precisa espiar o começo
# dessas respostas (faria o navegador esperar antes de receber os headers).
EXTENSOES_MIDIA = (
    ".ts",
    ".mp4",
    ".m4v",
    ".webm",
    ".mkv",
    ".avi",
    ".mov",
    ".mpd",
    ".aac",
    ".mp3",
    ".m4a",
    ".mpg",
    ".mpeg",
    ".flv",
)


# --------------------------------------------------------------------------- #
# Protocolo eftv://
# --------------------------------------------------------------------------- #
def eh_android() -> bool:
    """Diz se estamos no Android (Termux, Pydroid, ...)."""
    if os.environ.get("ANDROID_ROOT") or os.environ.get("ANDROID_DATA"):
        return True
    if "com.termux" in os.environ.get("PREFIX", ""):
        return True
    return os.path.isdir("/data/data/com.termux/files")


def enderecos_locais() -> list[str]:
    """IPs IPv4 da máquina, para acessar o servidor de outros aparelhos.

    A ideia é usar o celular como servidor e abrir a EFTV na smart TV, no
    tablet ou no notebook pela rede Wi-Fi. Preferimos a interface de Wi-Fi
    (wlan0) e ignoramos interfaces virtuais (VPN, Docker, WSL, bridges).
    """
    achados: list[tuple[int, str]] = []
    vistos: set[str] = set()

    def add(ip: str, interface: str = "") -> None:
        if not ip or ip in vistos:
            return
        if ip.startswith("127.") or ip.startswith("169.254."):
            return
        vistos.add(ip)
        achados.append((_prioridade_interface(interface), ip))

    # 1) Socket UDP "conectado": não envia nada, mas revela o IP de saída
    #    (ou seja, o da interface que realmente sai para a internet).
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
            sock.settimeout(0.3)
            sock.connect(("8.8.8.8", 80))
            add(sock.getsockname()[0])
    except OSError:
        pass

    # 2) Nome da máquina.
    try:
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            add(info[4][0])
    except OSError:
        pass

    # 3) "ip addr" (Linux, Termux, Android): funciona mesmo sem internet.
    if shutil.which("ip"):
        try:
            saida = subprocess.run(
                ["ip", "-4", "-o", "addr", "show"],
                check=False,
                capture_output=True,
                text=True,
                timeout=4,
            ).stdout
            for linha in saida.splitlines():
                partes = linha.split()
                if "inet" not in partes:
                    continue
                interface = partes[1] if len(partes) > 1 else ""
                add(partes[partes.index("inet") + 1].split("/")[0], interface)
        except (OSError, subprocess.SubprocessError, IndexError):
            pass

    achados.sort(key=lambda par: par[0])
    return [ip for _, ip in achados]


def _prioridade_interface(interface: str) -> int:
    """Ordena as interfaces: Wi-Fi primeiro, virtuais por último."""
    nome = (interface or "").lower()
    if not nome:
        return 1
    if any(x in nome for x in ("wlan", "wifi", "wlp", "eth", "en", "ap")):
        return 0
    if any(
        x in nome
        for x in ("docker", "veth", "br-", "virbr", "tun", "tap", "rmnet", "wsl", "vsock", "lo")
    ):
        return 3
    return 2


def urls_de_acesso(porta: int, escuta: str = "") -> list[str]:
    """Endereços para abrir a EFTV: loopback e os IPs da rede local.

    Os IPs da rede só aparecem quando o servidor está escutando além do
    loopback (--lan); caso contrário, o endereço announced não funcionaria.
    """
    urls = [f"http://127.0.0.1:{porta}/"]
    if escuta in ("127.0.0.1", "localhost", "::1"):
        return urls
    for ip in enderecos_locais():
        urls.append(f"http://{ip}:{porta}/")
    return urls


def abrir_navegador_android(url: str) -> bool:
    """Abre o navegador do Android a partir do Termux. True se conseguiu."""
    if not eh_android():
        return False
    for comando in (
        ["termux-open-url", url],
        ["am", "start", "-a", "android.intent.action.VIEW", "-d", url],
    ):
        if shutil.which(comando[0]):
            try:
                subprocess.Popen(
                    comando,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                )
                return True
            except OSError:
                continue
    return False


def abrir_navegador(url: str) -> None:
    """Abre a URL no navegador padrão sem quebrar o servidor se falhar."""
    if abrir_navegador_android(url):
        return
    try:
        webbrowser.open(url, new=2)
    except Exception:  # noqa: BLE001 - o servidor continua mesmo sem navegador
        pass


def analisar_protocolo(argumento: str) -> dict:
    """Interpreta eftv://acao?porta=8124&lan=1.

    Devolve {"acao": ..., "porta": ..., "lan": ...}. Ações conhecidas:
    "iniciar" e "parar". Com lan=1 o servidor escuta também na rede local.
    """
    texto = str(argumento or "").strip()
    if not texto.lower().startswith(PROTOCOLO + "://"):
        return {"acao": "", "porta": "", "lan": False}

    partes = urlsplit(texto)
    acao = (partes.netloc or partes.path.lstrip("/") or "iniciar").lower()
    if acao not in ("iniciar", "parar"):
        acao = "iniciar"
    consulta = parse_qs(partes.query)
    porta = (consulta.get("porta") or consulta.get("port") or [""])[0].strip()
    lan = (consulta.get("lan") or ["0"])[0].strip().lower() in ("1", "true", "sim", "yes")
    return {"acao": acao, "porta": porta, "lan": lan}


def servidor_rodando(porta: int) -> bool:
    """Diz se já existe um EFTV escutando na porta."""
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.settimeout(0.6)
        return sock.connect_ex(("127.0.0.1", porta)) == 0


def encerrar_servidor(porta: int) -> int:
    """Pede ao servidor rodando que encerre. Devolve o código de saída."""
    url = f"http://127.0.0.1:{porta}/api/servidor?acao=parar"
    requisicao = Request(url, method="POST")
    requisicao.add_header("X-EFTV-Local", "1")
    try:
        with novo_opener().open(requisicao, timeout=5) as resposta:
            print(resposta.read().decode("utf-8", "replace").strip(), flush=True)
        return 0
    except HTTPError as exc:
        print(f"Não foi possível encerrar o servidor (HTTP {exc.code}).", flush=True)
    except OSError:
        print(f"Nenhum servidor EFTV rodando na porta {porta}.", flush=True)
    return 1


# --------------------------------------------------------------------------- #
# Armazenamento
# --------------------------------------------------------------------------- #
def chave_store() -> tuple:
    """Identifica o arquivo de playlists sem precisar lê-lo."""
    try:
        info = os.stat(STORE_PATH)
        return (info.st_mtime_ns, info.st_size)
    except OSError:
        return (0, 0)


def load_store() -> dict:
    """Lê as playlists salvas, reaproveitando o cache.

    Com uma lista grande o arquivo passa de 30 MB: ler e interpretar o JSON
    a cada requisição custava meio segundo.
    """
    chave = chave_store()
    if STORE_CACHE["chave"] == chave:
        return STORE_CACHE["dados"]

    if not os.path.exists(STORE_PATH):
        data = {"playlists": []}
    else:
        try:
            with open(STORE_PATH, "r", encoding="utf-8") as fh:
                data = json.load(fh)
        except (OSError, ValueError):
            data = {"playlists": []}
        if not isinstance(data, dict) or not isinstance(data.get("playlists"), list):
            data = {"playlists": []}

    STORE_CACHE["chave"] = chave
    STORE_CACHE["dados"] = data
    return data


def save_store(data: dict) -> None:
    os.makedirs(DATA_DIR, exist_ok=True)
    tmp = STORE_PATH + ".tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(data, fh, ensure_ascii=False, indent=2)
    try:
        os.chmod(tmp, 0o600)
    except OSError:
        pass
    os.replace(tmp, STORE_PATH)


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


# --------------------------------------------------------------------------- #
# Playlists M3U / M3U8
# --------------------------------------------------------------------------- #
ATTR_RE = re.compile(r'([A-Za-z0-9_-]+)="([^"]*)"')
URI_RE = re.compile(r'(URI=")([^"]*)(")')


class FetchError(Exception):
    pass


class BackendAuthError(Exception):
    """O backend recusou o token: o navegador deve renovar a sessao."""

    pass


def is_http_url(value: str) -> bool:
    try:
        parts = urlsplit(value)
    except ValueError:
        return False
    return parts.scheme in ("http", "https") and bool(parts.netloc)


def filename_from_url(url: str) -> str:
    try:
        name = unquote(os.path.basename(urlsplit(url).path))
    except ValueError:
        name = ""
    name = re.sub(r"\.(m3u8?|mpd|mp4|ts)$", "", name, flags=re.I)
    name = name.replace("_", " ").replace("-", " ").strip()
    return name or "Playlist"


def fetch_text(
    url: str, user_agent: str = "", timeout: int = FETCH_TIMEOUT
) -> tuple[str, str]:
    headers = {
        "User-Agent": user_agent or USER_AGENT,
        "Accept": "application/x-mpegURL, application/vnd.apple.mpegurl, audio/x-mpegurl, text/plain, */*",
        "Accept-Encoding": "identity",
    }
    try:
        req = Request(url, headers=headers)
        with novo_opener().open(req, timeout=timeout) as resp:
            data = resp.read(MAX_PLAYLIST_BYTES + 1)
            if len(data) > MAX_PLAYLIST_BYTES:
                raise FetchError(f"A playlist é maior que o limite de {MAX_PLAYLIST_MB} MB.")
            charset = resp.headers.get_content_charset()
            if charset:
                text = data.decode(charset, "replace")
            else:
                try:
                    text = data.decode("utf-8")
                except UnicodeDecodeError:
                    text = data.decode("latin-1")
            return text, resp.geturl()
    except HTTPError as exc:
        raise FetchError(f"O servidor respondeu HTTP {exc.code} ao buscar a playlist.") from exc
    except URLError as exc:
        raise FetchError(f"Não foi possível acessar a playlist: {exc.reason}") from exc
    except TimeoutError as exc:
        raise FetchError("Tempo esgotado ao buscar a playlist.") from exc
    except OSError as exc:
        raise FetchError(f"Falha de rede ao buscar a playlist: {exc}") from exc


def looks_like_hls_manifest(text: str) -> bool:
    head = text[:4096].lstrip("\ufeff \t\r\n")
    if not head.startswith("#EXTM3U"):
        return False
    return any(
        tag in text
        for tag in ("#EXT-X-STREAM-INF", "#EXT-X-TARGETDURATION", "#EXT-X-MEDIA-SEQUENCE")
    )


def parse_m3u(text: str, base_url: str = "") -> tuple[str, list[dict], bool]:
    """Extrai canais de uma lista M3U/M3U8.

    Aceita o formato IPTV (#EXTINF com tvg-logo/group-title) e listas simples
    (uma URL por linha). Devolve (nome_da_playlist, canais, truncada).
    """
    text = text.lstrip("\ufeff")
    playlist_name = ""
    channels: list[dict] = []
    pending: dict | None = None
    truncated = False

    for raw in text.splitlines():
        line = raw.strip().lstrip("\ufeff")
        if not line:
            continue

        if line.startswith("#EXTM3U"):
            continue

        if line.startswith("#PLAYLIST:"):
            playlist_name = line.split(":", 1)[1].strip()
            continue

        if line.startswith("#EXTINF:"):
            info = line[len("#EXTINF:"):]
            meta, _, title = info.partition(",")
            attrs = {k.lower(): v for k, v in ATTR_RE.findall(meta)}
            name = title.strip() or attrs.get("tvg-name", "").strip()
            logo = attrs.get("tvg-logo", "").strip()
            if logo and base_url and not is_http_url(logo) and not logo.startswith("data:"):
                logo = urljoin(base_url, logo)
            pending = {
                "name": name,
                "group": attrs.get("group-title", "").strip(),
                "logo": logo,
                "tvg_id": attrs.get("tvg-id", "").strip(),
            }
            continue

        if line.startswith("#EXTGRP:"):
            if pending is not None:
                pending["group"] = line.split(":", 1)[1].strip()
            continue

        # Diretivas que não interessam para a lista de canais.
        if line.startswith("#"):
            continue

        url = urljoin(base_url, line) if base_url else line
        if not is_http_url(url):
            continue

        if pending is None:
            pending = {"name": "", "group": "", "logo": "", "tvg_id": ""}
        pending["url"] = url
        pending["name"] = pending.get("name") or filename_from_url(url)
        channels.append(pending)
        pending = None

        if len(channels) >= MAX_CHANNELS:
            truncated = True
            break

    return playlist_name, channels, truncated


def parse_playlist_text(text: str, source_url: str, fallback_name: str = "") -> tuple[str, list[dict], bool]:
    """Interpreta o conteúdo de uma playlist e devolve (nome, canais, truncada).

    Se o conteúdo for um manifesto HLS (um único stream), devolve um único
    canal apontando para a URL do manifesto.
    """
    if looks_like_hls_manifest(text):
        name = fallback_name or (filename_from_url(source_url) if source_url else "Stream HLS")
        return (
            name,
            [
                {
                    "name": name,
                    "group": "",
                    "logo": "",
                    "tvg_id": "",
                    "url": source_url,
                }
            ],
            False,
        )

    playlist_name, channels, truncated = parse_m3u(text, source_url)
    return fallback_name or playlist_name, channels, truncated


def infer_tipo(url: str, partes=None) -> str:
    path = (partes.path if partes is not None else urlsplit(url).path).lower()
    if path.endswith(".mpd"):
        return "dash"
    if path.endswith(".ts"):
        return "ts"
    if path.endswith((".mp4", ".m4v", ".webm", ".mkv", ".avi", ".mov", ".mpeg", ".mpg")):
        return "mp4"
    return "hls"


def variante_hls(url: str, partes=None) -> str:
    """Deriva a variante HLS de um link Xtream Codes terminado em .ts.

    O mesmo servidor costuma expor /usuario/senha/12345.m3u8, que é um HLS
    contínuo, enquanto o .ts é entregue em blocos finitos. Só derivamos quando
    o "nome" do canal é numérico, para não alterar links genéricos de outros
    provedores.
    """
    if partes is None:
        partes = urlsplit(url)
    caminho = partes.path
    if not caminho.lower().endswith(".ts"):
        return ""
    nome = caminho.rsplit("/", 1)[-1]
    if not nome[:-3].isdigit():
        return ""
    return urlunsplit(
        (partes.scheme, partes.netloc, caminho[:-3] + ".m3u8", partes.query, partes.fragment)
    )


# Tabela de escapes para query string: bem mais rápida que urllib.quote,
# que importa bastante ao montar o catálogo de uma lista com 50 mil canais.
_CARACTERES_SEGUROS = frozenset(
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_.-~"
)
_TABELA_ESCAPE = {
    i: (chr(i) if chr(i) in _CARACTERES_SEGUROS else "%%%02X" % i) for i in range(256)
}


def escapar_url(valor: str) -> str:
    """Escapa um endereço para uso como valor de query string.

    Equivale a urllib.parse.quote(valor, safe=""), mas bem mais rápido.
    """
    return valor.encode("utf-8").decode("latin-1").translate(_TABELA_ESCAPE)


# Referências opacas de stream: o navegador recebe só o hash, nunca a URL do
# provedor (que carrega usuário/senha). O mapa vive só na memória do processo.
_URL_REFS: dict[str, str] = {}
_URL_REFS_LOCK = threading.Lock()


def url_ref(url: str) -> str:
    """Cria (ou reaproveita) uma referência opaca para uma URL de stream."""
    ref = hashlib.sha256(("eftv:" + url).encode("utf-8")).hexdigest()[:32]
    with _URL_REFS_LOCK:
        _URL_REFS[ref] = url
    return ref


def ref_url(ref: str) -> str:
    """Resolve uma referência opaca de volta para a URL real (só no servidor)."""
    with _URL_REFS_LOCK:
        return _URL_REFS.get(ref, "")


# Extensões que o proxy mantém no caminho. TVs (Tizen/webOS) escolhem o motor
# de mídia pela extensão da URL: sem .mp4/.m3u8 o <video> recebia a resposta e
# ficava carregando para sempre, mesmo com o Content-Type correto.
EXTENSOES_PROXY = {
    "m3u8", "m3u", "mpd", "ts", "mp4", "m4v", "m4s", "mkv", "avi", "mov",
    "webm", "flv", "mp3", "aac", "m4a", "ogg", "opus",
    "png", "jpg", "jpeg", "webp", "gif", "avif", "svg", "ico",
}

EXT_POR_TIPO = {"hls": "m3u8", "dash": "mpd", "ts": "ts", "mp4": "mp4"}

TIPOS_POR_EXTENSAO = {
    "mp4": "video/mp4",
    "m4v": "video/mp4",
    "m4s": "video/iso.segment",
    "ts": "video/mp2t",
    "m3u8": "application/vnd.apple.mpegurl",
    "mpd": "application/dash+xml",
    "webm": "video/webm",
    "mkv": "video/x-matroska",
    "mp3": "audio/mpeg",
    "aac": "audio/aac",
    "m4a": "audio/mp4",
}


def extensao_proxy(url: str, tipo: str = "") -> str:
    """Extensão que o proxy deve mostrar na URL para este stream."""
    caminho = urlsplit(url).path
    nome = caminho.rsplit("/", 1)[-1]
    ext = nome.rsplit(".", 1)[-1].lower() if "." in nome else ""
    if ext in EXTENSOES_PROXY:
        return ext
    return EXT_POR_TIPO.get((tipo or "").strip().lower(), "")


def proxy_url(url: str, tipo: str = "") -> str:
    """URL do proxy local sem expor o endereço do provedor ao navegador.

    A referência vai no caminho, com extensão: ``/api/v/<ref>.mp4``. TVs
    escolhem o motor de mídia pela extensão e algumas recusam URL de vídeo com
    query string (``?ref=...``); o caminho puro é o formato mais compatível.
    As rotas antigas ``/api/proxy?ref=`` e ``/api/proxy.mp4?ref=`` continuam
    valendo para links já abertos.
    """
    ext = extensao_proxy(url, tipo)
    sufixo = "." + ext if ext else ""
    return f"/api/v/{url_ref(url)}{sufixo}"


def make_playlist(name: str, url: str, channels: list[dict]) -> dict:
    return {
        "id": uuid.uuid4().hex[:10],
        "name": name or "Playlist",
        "url": url,
        "channels": channels,
        "imported_at": now_iso(),
        "updated_at": now_iso(),
    }


_CHAVES_SEGREDAS = {
    "username",
    "user",
    "password",
    "pass",
    "senha",
    "token",
    "key",
    "auth",
    "access_token",
}


def mascarar_url(valor: str) -> str:
    """Remove usuario/senha de uma URL antes de devolve-la na API.

    A URL da playlist e uma credencial do provedor: quem a copia assiste sem
    pagar. A tela ainda mostra o endereco (util para conferir a origem), mas
    sem o segredo. O servidor continua usando a URL completa internamente.
    """
    try:
        partes = urlsplit(valor)
    except ValueError:
        return valor
    if not partes.scheme or not partes.netloc:
        return valor

    netloc = partes.netloc
    if partes.username or partes.password:
        host = partes.hostname or ""
        if partes.port:
            host = f"{host}:{partes.port}"
        credencial = "***" if partes.username else ""
        if partes.password:
            credencial = f"{credencial}:***"
        netloc = f"{credencial}@{host}"

    consulta = partes.query
    if consulta:
        itens = []
        for item in consulta.split("&"):
            chave, separador, _valor = item.partition("=")
            if separador and unquote(chave).lower() in _CHAVES_SEGREDAS:
                itens.append(f"{chave}=***")
            else:
                itens.append(item)
        consulta = "&".join(itens)

    return urlunsplit((partes.scheme, netloc, partes.path, consulta, partes.fragment))


def proxy_alvo_permitido(url: str) -> bool:
    """Diz se o proxy pode buscar esta URL (bloqueia SSRF para a rede local)."""
    if PROXY_ALLOW_PRIVATE:
        return True
    if not is_http_url(url):
        return False
    partes = urlsplit(url)
    host = (partes.hostname or "").strip().lower()
    if not host:
        return False
    if host == "localhost" or host.endswith(".local") or host.endswith(".internal"):
        return False
    try:
        infos = socket.getaddrinfo(host, None)
    except OSError:
        return False
    for info in infos:
        try:
            ip = ipaddress.ip_address(info[4][0])
        except ValueError:
            return False
        if (
            ip.is_private
            or ip.is_loopback
            or ip.is_link_local
            or ip.is_multicast
            or ip.is_reserved
            or ip.is_unspecified
        ):
            return False
    return True


class _RedirecionamentoSeguro(HTTPRedirectHandler):
    """Valida cada salto do redirect: a origem pode apontar para 127.0.0.1."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        if not proxy_alvo_permitido(newurl):
            raise URLError("Redirecionamento para endereco nao permitido.")
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def novo_opener():
    """Opener das requisicoes externas (playlist, stream, DoH).

    Por padrao ignora HTTP_PROXY/HTTPS_PROXY do ambiente: o servidor local
    fala direto com o provedor. Sem isso, um proxy de sistema morto vira
    timeout em tudo. Para usar o proxy do ambiente, defina
    EFTV_USE_ENV_PROXY=1 antes de iniciar.
    """
    if USE_ENV_PROXY:
        return build_opener(_RedirecionamentoSeguro())
    return build_opener(ProxyHandler({}), _RedirecionamentoSeguro())


def abrir_url_resiliente(req: Request, timeout: int = FETCH_TIMEOUT):
    """Abre a URL; se a conexão falhar, refaz o DNS pelo DoH e tenta de novo.

    Cobre o caso em que o resolvedor da operadora devolveu (sem erro) um IP de
    bloqueio: a conexão com ele morre e uma nova resposta do DoH costuma
    apontar para o IP verdadeiro.
    """
    opener = novo_opener()
    try:
        return opener.open(req, timeout=timeout)
    except HTTPError:
        raise
    except (URLError, TimeoutError, OSError):
        host = (urlsplit(req.full_url).hostname or "").strip()
        if not host or _eh_ip_literal(host):
            raise
        _consulta_doh(host, "A", force=True)
        opener = novo_opener()
        return opener.open(req, timeout=timeout)


def summarize(playlist: dict) -> dict:
    return {
        "id": playlist.get("id", ""),
        "name": playlist.get("name", "Playlist"),
        "url": mascarar_url(playlist.get("url", "")),
        "count": len(playlist.get("channels", [])),
        "importedAt": playlist.get("imported_at", ""),
        "updatedAt": playlist.get("updated_at", ""),
        "uploaded": not bool(playlist.get("url")),
    }


def contagem_canais(total: int) -> str:
    return f"{total} canal" if total == 1 else f"{total} canais"


def mensagem_importacao(total: int, truncada: bool, nome: str) -> str:
    texto = f"{contagem_canais(total)} {'importado' if total == 1 else 'importados'} de {nome}."
    if truncada:
        texto += f" A lista foi limitada aos primeiros {MAX_CHANNELS} canais."
    return texto


# --------------------------------------------------------------------------- #
# Catálogo consumido pelo site
# --------------------------------------------------------------------------- #
# Classificação de tipo igual ao backend/Android. A ordem importa:
# "Canais | [24H] Series" é canal ao vivo, não série.
LIVE_STRONG = ("canal", "canais", "ao vivo", "live", "24h", "24 horas", "ppv")
SERIES_GROUP = (
    "serie",
    "series",
    "novela",
    "novelas",
    "anime",
    "animes",
    "dorama",
    "doramas",
    "sitcom",
    "sitcoms",
    "temporada",
    "temporadas",
)
MOVIE_GROUP = (
    "filme",
    "filmes",
    "movie",
    "movies",
    "cinema",
    "cinemas",
    "vod",
    "lancamento",
    "lancamentos",
    "legendado",
    "legendados",
    "dublado",
    "dublados",
    "oscar",
    "premiado",
    "premiados",
    "classico",
    "classicos",
)
GENRE_HINTS = (
    "acao",
    "comedia",
    "terror",
    "suspense",
    "drama",
    "romance",
    "ficcao",
    "aventura",
    "animacao",
    "guerra",
    "faroeste",
    "policial",
    "misterio",
    "fantasia",
    "familia",
)
LIVE_WEAK = (
    "esporte",
    "esportes",
    "noticia",
    "noticias",
    "aberto",
    "abertos",
    "religioso",
    "religiosos",
    "musica",
    "variedade",
    "variedades",
    "documentario",
    "documentarios",
    "infantil",
    "desenho",
    "desenhos",
)

_SERIES_NAME = re.compile(
    r"(\bS\d{1,2}\s*E\d{1,4}\b|\b\d{1,2}x\d{1,3}\b"
    r"|\b(?:ep|episodio|episode|cap|capitulo)\s*\.?\s*\d{1,4}\b"
    r"|\btemporada\s*\d{1,2}\b)",
    re.IGNORECASE,
)
_VOD_EXT = re.compile(
    r"\.(mkv|mp4|avi|mov|wmv|flv|webm|m4v|3gp|mpg|mpeg)(?:\?|$)", re.IGNORECASE
)


def normalizar_grupo(valor: str) -> str:
    texto = unicodedata.normalize("NFD", valor or "")
    texto = "".join(ch for ch in texto if unicodedata.category(ch) != "Mn")
    return re.sub(r"\s+", " ", texto).strip().lower()


CACHE_TIPO_GRUPO: dict = {}


def _classificar_grupo(grupo: str) -> str | None:
    """Tipo pelos sinais fortes do grupo (None quando o grupo é ambíguo)."""
    g = normalizar_grupo(grupo)
    if any(chave in g for chave in LIVE_STRONG):
        return "canal"
    if any(chave in g for chave in SERIES_GROUP):
        return "serie"
    if any(chave in g for chave in MOVIE_GROUP):
        return "filme"
    return None


def classificar_tipo(grupo: str, nome: str, url: str) -> str:
    """Classifica em canal, filme ou série (mesma regra do backend/Android)."""
    if grupo not in CACHE_TIPO_GRUPO:
        CACHE_TIPO_GRUPO[grupo] = _classificar_grupo(grupo)
    tipo = CACHE_TIPO_GRUPO[grupo]
    if tipo is not None:
        return tipo

    g = normalizar_grupo(grupo)
    n = normalizar_grupo(nome)
    if _SERIES_NAME.search(n):
        return "serie"
    if _VOD_EXT.search(url or ""):
        return "filme"
    if "filme" in n or "movie" in n:
        return "filme"
    if any(chave in g for chave in GENRE_HINTS):
        return "filme"
    if any(chave in g for chave in LIVE_WEAK):
        return "canal"
    return "canal"


def _rotulo_grupo(grupo: str) -> str:
    """Tira o prefixo repetido "Canais | " do texto exibido (como o Android)."""
    limpo = re.sub(r"(?i)^\s*canais\s*[|\-–:]\s*", "", grupo or "").strip()
    return limpo or (grupo or "Sem categoria")


def categorias_do_catalogo(canais: list[dict]) -> list[dict]:
    """Uma categoria por grupo real da playlist, como no backend.

    O site mostrava uma lista fixa (Séries, Novelas, ...) e perdia os grupos
    reais da playlist ("Series | Netflix", "Series | Legendadas"). O Render já
    entregava um grupo por categoria; o servidor local agora faz o mesmo.
    """
    contagem = Counter(str(canal.get("grupo") or "") for canal in canais)
    categorias = [{"id": "todos", "nome": "Todos", "total": len(canais)}]
    for grupo, total in contagem.most_common():
        categorias.append(
            {
                "id": "g:" + normalizar_grupo(grupo),
                "nome": _rotulo_grupo(grupo),
                "grupo": grupo,
                "total": total,
            }
        )
    return categorias


CACHE_CATEGORIA: dict = {}


def categorizar_grupo(grupo: str) -> str:
    """Mapeia o group-title da playlist para uma categoria visível no site.

    O resultado fica em cache: numa lista grande existem poucos grupos
    distintos, mas a mesma regra rodaria dezenas de milhares de vezes.
    """
    if grupo in CACHE_CATEGORIA:
        return CACHE_CATEGORIA[grupo]
    resultado = _categorizar_grupo(grupo)
    CACHE_CATEGORIA[grupo] = resultado
    return resultado


def _categorizar_grupo(grupo: str) -> str:
    g = normalizar_grupo(grupo)
    if not g:
        return "outros"
    if any(chave in g for chave in ("adult", "xxx", "bella da semana", "18+")):
        return "adultos"
    if g.startswith("filme"):
        return "infantil" if "infantil" in g else "filmes"
    if g.startswith("serie"):
        return "animes" if ("crunchyroll" in g or "anime" in g) else "series"
    if g.startswith("canais"):
        if re.search(
            r"(esport|espn|sportv|premiere|jogos do dia|campeonatos estaduais|ppv|nba|dazn|liga futsal)",
            g,
        ):
            return "esportes"
        if "noticia" in g:
            return "noticias"
        if "abertos" in g or "globos" in g or "recordtv" in g:
            return "abertos"
        if re.search(r"(hbo|telecine|paramount|max|prime video|disney|apple tv)", g):
            return "streaming"
        if "[24h] series" in g:
            return "series"
        if "[24h] desenhos" in g:
            return "infantil"
        if "[24h] animes" in g:
            return "animes"
        if "[24h] musicas" in g:
            return "musica"
        if "[24h] outros" in g:
            return "24h"
        if "24 horas" in g:
            return "24h"
        if "infantis" in g:
            return "infantil"
        if "religiosos" in g:
            return "religiosos"
        if "documentarios" in g:
            return "documentarios"
        if "variedades" in g or "reality" in g or "[24h] youtube" in g or "[24h] pegadinhas" in g:
            return "variedades"
        if "filmes e series" in g or "legendados" in g:
            return "filmes"
        if "adultos" in g:
            return "adultos"
        return "outros"
    if "esport" in g:
        return "esportes"
    if "noticia" in g:
        return "noticias"
    if "documentari" in g:
        return "documentarios"
    if "novela" in g:
        return "novelas"
    if "anime" in g:
        return "animes"
    if "infantil" in g or "desenho" in g:
        return "infantil"
    if "religios" in g:
        return "religiosos"
    if "musica" in g:
        return "musica"
    if re.search(r"(show|stand up|programas de tv|reels|shorts)", g):
        return "variedades"
    return "outros"


def chave_catalogo() -> tuple:
    """Identifica o estado do catálogo sem montar o catálogo inteiro."""
    return chave_store()


def catalogo_bytes() -> tuple[bytes, bytes]:
    """Devolve (json, gzip) do catálogo, reaproveitando o cache.

    Com uma lista grande (50 mil canais) reconstruir o catálogo a cada
    requisição levava vários segundos; o cache deixa isso acontecer uma vez.
    """
    chave = chave_catalogo()
    with CATALOGO_LOCK:
        if CATALOGO_CACHE["chave"] == chave:
            return CATALOGO_CACHE["json"], CATALOGO_CACHE["gzip"]

        # A construção fica dentro do lock para que duas requisições
        # simultâneas não montem o catálogo duas vezes.
        dados = build_catalog()
        bruto = json.dumps(
            {"ok": True, **dados}, ensure_ascii=False, separators=(",", ":")
        ).encode("utf-8")
        comprimido = gzip.compress(bruto, compresslevel=5)
        CATALOGO_CACHE["chave"] = chave
        CATALOGO_CACHE["json"] = bruto
        CATALOGO_CACHE["gzip"] = comprimido
        return bruto, comprimido


def fontes_do_canal(stream: str, name: str) -> list[dict]:
    """Monta as opções de transmissão de um canal.

    Fica fora do catálogo porque essa parte só é usada na página do canal:
    num catálogo grande ela multiplicaria o tamanho do JSON.
    """
    partes = urlsplit(stream)
    tipo_stream = infer_tipo(stream, partes)
    hls = variante_hls(stream, partes)
    if hls:
        # HLS contínuo como fonte principal; o .ts fica como alternativa
        # caso o provedor não tenha a variante .m3u8.
        return [
            {
                "label": "HLS",
                "nome": name,
                "tipo": "hls",
                "demo": False,
                "url": proxy_url(hls, "hls"),
                "fallbackTipo": "ts",
                "fallbackUrl": proxy_url(stream, "ts"),
            }
        ]
    return [
        {
            "label": "Opção 1",
            "nome": name,
            "tipo": tipo_stream,
            "demo": False,
            "url": proxy_url(stream, tipo_stream),
        }
    ]


def build_catalog() -> dict:
    store = load_store()
    canais = []
    playlists = []

    for playlist in store.get("playlists", []):
        playlists.append(summarize(playlist))
        pid = playlist.get("id", "")
        pname = playlist.get("name", "Playlist")
        # Os logos se repetem muito; guardar o resultado evita repetir o
        # trabalho de escape e de validação para cada canal.
        cache_logo: dict = {}

        for index, canal in enumerate(playlist.get("channels", [])):
            stream = canal.get("url", "")
            if not stream:
                continue
            name = (canal.get("name") or f"Canal {index + 1}").strip()
            group = (canal.get("group") or "").strip()
            logo = (canal.get("logo") or "").strip()
            partes = urlsplit(stream)
            tipo_stream = infer_tipo(stream, partes)
            tipo = classificar_tipo(group, name, stream)

            logo_proxy = cache_logo.get(logo)
            if logo_proxy is None:
                logo_proxy = proxy_url(logo) if is_http_url(logo) else logo
                cache_logo[logo] = logo_proxy

            canais.append(
                {
                    "slug": f"ext-{pid}-{index}",
                    "nome": name,
                    # Categoria = grupo real da playlist (id "g:..."), igual ao
                    # backend. Antes era só a categoria genérica ("series") e a
                    # tela de categorias perdia "Series | Netflix" etc.
                    "categoria": "g:" + normalizar_grupo(group),
                    "grupo": group,
                    "tipo": tipo,
                    "streamType": tipo_stream,
                    "logo": logo_proxy,
                    "aoVivo": tipo == "canal",
                    "origem": {"playlist": pname, "playlistId": pid},
                }
            )

    return {
        "playlists": playlists,
        "categorias": categorias_do_catalogo(canais) if canais else [],
        "canais": canais,
    }


# --------------------------------------------------------------------------- #
# Catálogo leve: um card por série, episódios só quando a série é aberta.
#
# A lista crua do provedor tem ~333 mil itens e o catálogo completo passa de
# 90 MB de JSON (6 MB gzip). Num navegador de TV isso estoura a memória e a
# aba morre com a tela branca depois de minutos "importando". O catálogo leve
# agrupa os episódios como a tela já fazia no navegador: sobram ~57 mil itens
# (~8 MB) e os episódios chegam em /api/series.json ao abrir a série.
# As regras de nome são as mesmas de web/app/assets/js/playlist.js.
# --------------------------------------------------------------------------- #
_RE_SEASON_EPISODE = re.compile(r"\b[st](\d{1,2})\s*[-_. ]?\s*e(\d{1,4})\b", re.I)
_RE_SEASON_WORD_EPISODE = re.compile(
    r"\b(?:temporada|temp|season)\s*\.?\s*(\d{1,2})\s*[-,._ ]*\s*"
    r"(?:epis[oó]dio|episode|ep|cap[ií]tulo|cap|e)\s*\.?\s*(\d{1,4})\b",
    re.I,
)
_RE_CROSS = re.compile(r"\b(\d{1,2})x(\d{1,3})\b", re.I)
_RE_EPISODE_ONLY = re.compile(
    r"\b(?:epis[oó]dio|episode|ep|cap[ií]tulo|cap)\s*\.?\s*(\d{1,4})\b", re.I
)
_RE_DASH_NUMBER = re.compile(r"^(.+?)\s+[-\u2013]\s+(\d{1,4})$")
_RE_LEADING_JUNK = re.compile(r"^[\s\-\u2013\u2014_.:|]+")
_RE_TRAILING_JUNK = re.compile(r"[\s\-\u2013\u2014_.:|,(\[]+$")
_RE_TRAILING_YEAR = re.compile(r"\s*[(\[]\s*(?:19|20)\d{2}\s*[)\]]\s*$")
_RE_TRAILING_TAG = re.compile(
    r"(?:\s*\[[^\]]*\]|\s*\((?:fhd|hd|sd|4k|uhd|h\.?26[45]|hevc|\d{3,4}p)\)"
    r"|(?:^|\s+)(?:fhd|hd|sd|4k|uhd|h\.?26[45]|hevc|\d{3,4}p))\s*$",
    re.I,
)
_RE_NAO_ALNUM = re.compile(r"[^a-z0-9]+")
_RE_MARCAS = re.compile(r"[\u0300-\u036f]")


def _texto_serie(valor: str) -> str:
    """normalizar() do playlist.js: sem acento, minúsculo, sem espaços nas pontas."""
    texto = unicodedata.normalize("NFD", str(valor or ""))
    return _RE_MARCAS.sub("", texto).lower().strip()


def _limpar_titulo_serie(bruto: str) -> str:
    texto = _RE_LEADING_JUNK.sub("", str(bruto or ""))
    texto = _RE_TRAILING_JUNK.sub("", texto)
    texto = _RE_TRAILING_YEAR.sub("", texto)
    texto = _RE_TRAILING_JUNK.sub("", texto)
    return texto.strip()


def _limpar_titulo_episodio(bruto: str) -> str:
    texto = _RE_LEADING_JUNK.sub("", str(bruto or ""))
    for _ in range(3):
        proximo = _RE_TRAILING_TAG.sub("", texto)
        if proximo == texto:
            break
        texto = proximo
    texto = _RE_TRAILING_JUNK.sub("", texto).strip()
    return texto[:90].rstrip() if len(texto) > 90 else texto


def _chave_serie(titulo: str) -> str:
    chave = _RE_NAO_ALNUM.sub(" ", _texto_serie(titulo)).strip()
    return chave or _texto_serie(titulo)


def _slug_serie(texto: str) -> str:
    return _RE_NAO_ALNUM.sub("-", _texto_serie(texto)).strip("-")[:64]


def _finalizar_serie(
    titulo: str, temporada: int, episodio: int, titulo_episodio: str
) -> dict | None:
    limpo = _limpar_titulo_serie(titulo)
    if not limpo:
        return None
    return {
        "title": limpo,
        "key": _chave_serie(limpo),
        "season": temporada,
        "episode": episodio,
        "episodeTitle": _limpar_titulo_episodio(titulo_episodio),
    }


def parse_serie(nome: str) -> dict | None:
    """Separa 'Título S01E02' em título/temporada/episódio, como o app web."""
    texto = str(nome or "").strip()
    if not texto:
        return None

    m = _RE_SEASON_EPISODE.search(texto)
    if m:
        return _finalizar_serie(
            texto[: m.start()], int(m.group(1)), int(m.group(2)), texto[m.end() :]
        )

    m = _RE_SEASON_WORD_EPISODE.search(texto)
    if m:
        return _finalizar_serie(
            texto[: m.start()], int(m.group(1)), int(m.group(2)), texto[m.end() :]
        )

    m = _RE_CROSS.search(texto)
    if m:
        return _finalizar_serie(
            texto[: m.start()], int(m.group(1)), int(m.group(2)), texto[m.end() :]
        )

    m = _RE_EPISODE_ONLY.search(texto)
    if m:
        return _finalizar_serie(texto[: m.start()], 1, int(m.group(1)), texto[m.end() :])

    m = _RE_DASH_NUMBER.match(texto)
    if m:
        return _finalizar_serie(m.group(1), 1, int(m.group(2)), "")

    return None


def build_catalog_leve() -> tuple[dict, dict]:
    """Catálogo sem episódios + índice de séries para /api/series.json.

    Os cards de série guardam apenas o necessário para a tela; os episódios
    ficam no índice (por ``serieKey``) e são entregues sob demanda.
    """
    store = load_store()
    ordem: list = []  # canais livres (dict) e chaves de série (str), na ordem da playlist
    playlists = []
    series: dict[str, dict] = {}
    slugs_cards: set[str] = set()
    categorias_grupo: dict[str, str] = {}

    for playlist in store.get("playlists", []):
        playlists.append(summarize(playlist))
        pid = playlist.get("id", "")
        cache_logo: dict = {}

        for index, canal in enumerate(playlist.get("channels", [])):
            stream = canal.get("url", "")
            if not stream:
                continue
            name = (canal.get("name") or f"Canal {index + 1}").strip()
            group = (canal.get("group") or "").strip()
            logo = (canal.get("logo") or "").strip()
            tipo = classificar_tipo(group, name, stream)
            logo_proxy = cache_logo.get(logo)
            if logo_proxy is None:
                # A checagem de esquema evita um urlsplit por logo (são
                # milhares e o catálogo já demora para montar no celular).
                http = logo.startswith("http://") or logo.startswith("https://")
                logo_proxy = proxy_url(logo) if http else logo
                cache_logo[logo] = logo_proxy
            slug = f"ext-{pid}-{index}"
            categoria = categorias_grupo.get(group)
            if categoria is None:
                categoria = "g:" + normalizar_grupo(group)
                categorias_grupo[group] = categoria

            info = parse_serie(name) if tipo == "serie" else None
            if not info:
                ordem.append(
                    {
                        "slug": slug,
                        "nome": name,
                        "categoria": categoria,
                        "grupo": group,
                        "tipo": tipo,
                        "logo": logo_proxy,
                    }
                )
                continue

            chave = "l:" + hashlib.sha1(info["key"].encode("utf-8")).hexdigest()[:16]
            serie = series.get(chave)
            if serie is None:
                slug_card = _slug_serie(info["title"]) or "serie"
                if slug_card in slugs_cards:
                    slug_card = f"{slug_card}-{len(series)}"
                slugs_cards.add(slug_card)
                serie = {
                    "slug": slug_card,
                    "nome": info["title"],
                    "grupo": group,
                    "categoria": categoria,
                    "logo": logo_proxy,
                    "serieKey": chave,
                    "episodios": [],
                    "_vistos": set(),
                    "_temporadas": set(),
                }
                series[chave] = serie
                ordem.append(chave)

            marcador = (info["season"], info["episode"])
            if marcador in serie["_vistos"]:
                continue
            serie["_vistos"].add(marcador)
            serie["_temporadas"].add(info["season"])
            serie["episodios"].append(
                (slug, info["season"], info["episode"], info["episodeTitle"])
            )
            if not serie["logo"] and logo_proxy:
                serie["logo"] = logo_proxy

    indice: dict[str, dict] = {}
    canais: list[dict] = []
    for item in ordem:
        if isinstance(item, str):
            serie = series[item]
            serie["episodios"].sort(key=lambda ep: (ep[1], ep[2]))
            canais.append(
                {
                    "slug": serie["slug"],
                    "nome": serie["nome"],
                    "categoria": serie["categoria"],
                    "grupo": serie["grupo"],
                    "tipo": "serie",
                    "logo": serie["logo"],
                    "serieKey": serie["serieKey"],
                    "totalEpisodios": len(serie["episodios"]),
                    "temporadas": len(serie["_temporadas"]),
                }
            )
            indice[serie["serieKey"]] = {
                "nome": serie["nome"],
                "grupo": serie["grupo"],
                "categoria": serie["categoria"],
                "logo": serie["logo"],
                "episodios": serie["episodios"],
            }
        else:
            canais.append(item)
    return (
        {
            "playlists": playlists,
            "categorias": categorias_do_catalogo(canais) if canais else [],
            "canais": canais,
        },
        indice,
    )


def _catalogo_leve_variante(dados: dict, total: int, tipo: str | None) -> bytes:
    """JSON gzip de uma variante do catálogo leve (inteiro ou por tipo).

    O celular tem pouca memória: guardamos só o gzip de cada variante e
    descomprimimos na hora apenas se o cliente não aceitar gzip (raro).
    """
    if tipo:
        canais = [canal for canal in dados["canais"] if canal.get("tipo") == tipo]
        conteudo = {
            "ok": True,
            "parcial": True,
            "tipo": tipo,
            "total": total,
            "playlists": dados.get("playlists", []),
            "categorias": categorias_do_catalogo(canais) if canais else [],
            "canais": canais,
        }
    else:
        conteudo = {"ok": True, "total": total, **dados}
    bruto = json.dumps(conteudo, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    return gzip.compress(bruto, compresslevel=5)


def catalogo_leve_bytes(tipo: str | None = None) -> tuple[bytes, bytes]:
    """Devolve (json, gzip) do catálogo leve, com o índice de séries em cache.

    ``tipo`` ("canal", "filme" ou "serie") devolve só os cards daquele tipo,
    com ``parcial: true``; sem tipo devolve o catálogo inteiro (clientes
    antigos). As quatro variantes são geradas juntas na primeira chamada: o
    app web abre com os canais e baixa filmes/séries só ao abrir a aba.
    """
    escolhido = tipo if tipo in TIPOS_CATALOGO else None
    chave = chave_catalogo()
    with CATALOGO_LOCK:
        if CATALOGO_LEVE_CACHE["chave"] != chave:
            dados, indice = build_catalog_leve()
            total = len(dados["canais"])
            variantes = {None: _catalogo_leve_variante(dados, total, None)}
            for cada in TIPOS_CATALOGO:
                variantes[cada] = _catalogo_leve_variante(dados, total, cada)
            CATALOGO_LEVE_CACHE["chave"] = chave
            CATALOGO_LEVE_CACHE["variantes"] = variantes
            SERIES_CACHE["chave"] = chave
            SERIES_CACHE["series"] = indice
        comprimido = CATALOGO_LEVE_CACHE["variantes"].get(escolhido)
        if comprimido is None:
            comprimido = CATALOGO_LEVE_CACHE["variantes"][None]
        # O bruto é descompactado sob demanda por _servir_catalogo.
        return b"", comprimido


def serie_do_indice(serie_key: str) -> dict | None:
    """Episódios de uma série do catálogo leve (None se a chave não existir)."""
    chave = chave_catalogo()
    if SERIES_CACHE["chave"] != chave or not SERIES_CACHE["series"]:
        catalogo_leve_bytes()
    serie = SERIES_CACHE["series"].get(serie_key)
    if not serie:
        return None
    # O índice guarda tuplas (slug, temporada, episódio, título) para gastar
    # menos memória no celular; o JSON é montado só na resposta.
    return {
        "nome": serie["nome"],
        "grupo": serie["grupo"],
        "categoria": serie["categoria"],
        "logo": serie["logo"],
        "episodios": [
            {
                "slug": slug,
                "temporada": temporada,
                "episodio": episodio,
                "episodioTitulo": titulo,
            }
            for slug, temporada, episodio, titulo in serie["episodios"]
        ],
    }


# --------------------------------------------------------------------------- #
# Proxy de streams e imagens
# --------------------------------------------------------------------------- #
def rewrite_playlist(text: str, base_url: str) -> str:
    out = []
    for raw in text.splitlines():
        line = raw
        if line.lstrip().startswith("#"):
            def troca(match: re.Match) -> str:
                uri = match.group(2).strip()
                if not uri or uri.startswith("data:"):
                    return match.group(0)
                return match.group(1) + proxy_url(urljoin(base_url, uri)) + match.group(3)

            out.append(URI_RE.sub(troca, line))
            continue

        stripped = line.strip()
        if not stripped:
            out.append(line)
            continue

        out.append(proxy_url(urljoin(base_url, stripped)))

    return "\n".join(out)


def host_local_permitido(nome: str) -> bool:
    """True para nomes locais ou hosts extras liberados explicitamente.

    O padrao continua bloqueando dominios publicos (DNS rebinding). Para usar
    um tunel Cloudflare, defina ``EFTV_ALLOWED_HOSTS=algo.trycloudflare.com``.
    """
    nome = (nome or "").strip().lower()
    if not nome:
        return False
    if nome in ("localhost", "127.0.0.1", "::1", "0.0.0.0"):
        return True
    if nome.endswith(".local") or "." not in nome:
        return True
    if nome in HOSTS_EXTRAS:
        return True
    try:
        ip = ipaddress.ip_address(nome)
    except ValueError:
        return False
    return ip.is_loopback or ip.is_private or ip.is_link_local


def caminho_estatico_bloqueado(route: str) -> bool:
    """Impede que o tunel publico sirva arquivos locais sensiveis.

    O server.py e um servidor de arquivos da raiz do repositorio. Sem esta
    lista, ``/data/playlists.json`` entregaria a URL do provedor (com usuario e
    senha), e ``/android/local.properties`` poderia entregar credenciais de
    build. O app usa apenas ``/``, ``/assets`` e ``/web``; os caminhos com
    dados locais e credenciais ficam bloqueados quando o servidor esta exposto
    por um tunel.

    O caminho chega codificado (``%2e``, ``%64ata``) e, no Windows, pastas como
    ``data.`` ou ``DATA~1`` apontam para a mesma pasta. Por isso a comparacao e
    feita depois de decodificar e de remover pontos/espaços finais.
    """
    caminho = route or ""
    for _ in range(3):
        decodificado = unquote(caminho)
        if decodificado == caminho:
            break
        caminho = decodificado
    caminho = caminho.replace("\\", "/")
    partes = [
        parte.rstrip(" .")
        for parte in caminho.split("/")
        if parte not in ("", ".", "..")
    ]
    if not partes:
        return False
    if any(parte.startswith(".") for parte in partes):
        return True
    if partes[0].lower() in ("data", "android", "backend"):
        return True
    if any(parte.lower().startswith("backup-playlist") for parte in partes):
        return True
    nome = partes[-1].lower()
    if nome in ("local.properties", "playlists.json"):
        return True
    return nome.endswith(
        (
            ".m3u",
            ".m3u8",
            ".jks",
            ".keystore",
            ".enc",
            ".dump",
            ".gpg",
            ".log",
            ".tmp",
            ".db",
            ".sqlite",
            ".sqlite3",
            ".pem",
            ".key",
            ".p12",
            ".pfx",
        )
    )


class Handler(SimpleHTTPRequestHandler):
    server_version = "EFTV/1.0"
    protocol_version = "HTTP/1.1"

    def end_headers(self) -> None:
        """Cabecalhos de seguranca e cache em toda resposta do servidor local."""
        # HTML/JS/CSS do app local mudam quando o Termux e atualizado. Sem isso,
        # o navegador pode reaproveitar a copia antiga por dias e o celular fica
        # preso na versao anterior mesmo com os arquivos novos no disco.
        try:
            rota_cache = urlsplit(getattr(self, "path", "") or "").path
        except ValueError:
            rota_cache = getattr(self, "path", "") or ""
        extensao_cache = os.path.splitext(rota_cache)[1].lower()
        if not rota_cache.startswith(("/api/", "/player/")) and (
            rota_cache in ("", "/")
            or extensao_cache in (".html", ".js", ".css", ".webmanifest")
        ):
            self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Permissions-Policy", "camera=(), microphone=(), geolocation=()")
        self.send_header("Cross-Origin-Opener-Policy", "same-origin")
        self.send_header(
            "Content-Security-Policy",
            "default-src 'self'; "
            "img-src 'self' data: blob: https:; "
            "media-src 'self' blob: http: https:; "
            "connect-src 'self' http: https:; "
            "style-src 'self' 'unsafe-inline'; "
            "script-src 'self' 'unsafe-inline'; "
            "font-src 'self' data:; "
            "frame-ancestors 'none'; base-uri 'self'; form-action 'self'; object-src 'none'",
        )
        super().end_headers()

    def _negar_estatico(self):
        """Resposta 404 sem corpo para arquivos locais sensiveis."""
        self.send_response(404)
        self.send_header("Content-Type", "text/plain; charset=utf-8")
        self.send_header("Content-Length", "0")
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        return None

    def send_head(self):
        """Nao serve arquivos locais sensiveis quando exposto por tunel."""
        try:
            route = urlsplit(self.path).path
        except ValueError:
            route = "/"
        if caminho_estatico_bloqueado(route):
            return self._negar_estatico()
        # Confere o caminho real: no Windows, "data." e "DATA~1" podem abrir a
        # mesma pasta, e links simbolicos podem apontar para fora da raiz.
        try:
            alvo = os.path.realpath(self.translate_path(self.path))
            raiz = os.path.realpath(getattr(self, "directory", None) or os.getcwd())
            for sensivel in (
                os.path.realpath(DATA_DIR),
                os.path.join(raiz, "android"),
                os.path.join(raiz, "backend"),
            ):
                sensivel = os.path.realpath(sensivel)
                if alvo == sensivel or alvo.startswith(sensivel + os.sep):
                    return self._negar_estatico()
            relativo = os.path.relpath(alvo, raiz)
            if relativo not in (".", "") and any(
                parte.startswith(".") for parte in relativo.split(os.sep)
            ):
                return self._negar_estatico()
        except (OSError, ValueError):
            pass
        return super().send_head()

    # ------------------------------------------------------------------ util
    def _servir_catalogo(self, fabrica) -> None:
        """Entrega o JSON do catálogo (com gzip quando o cliente aceita).

        ``fabrica`` é ``catalogo_bytes`` (completo) ou ``catalogo_leve_bytes``
        (um card por série). O PWA publicado no GitHub Pages pode usar este
        servidor por um túnel HTTPS; sem CORS o catálogo local não carrega.
        """
        bruto, comprimido = fabrica()
        aceita_gzip = "gzip" in (self.headers.get("Accept-Encoding") or "").lower()
        if aceita_gzip:
            corpo = comprimido
        else:
            # O catálogo leve guarda só o gzip; descomprime para clientes que
            # não aceitam compressão.
            corpo = bruto or gzip.decompress(comprimido)
        self.send_response(200)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        if aceita_gzip:
            self.send_header("Content-Encoding", "gzip")
        self.send_header("Content-Length", str(len(corpo)))
        self.send_header("Cache-Control", "no-store")
        self._cors_publico()
        self.end_headers()
        self.wfile.write(corpo)

    def _send_json(self, payload, status: int = 200, cors: str = "") -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        if cors == "publico":
            self._cors_publico()
        self.end_headers()
        self.wfile.write(body)

    def _cors_publico(self) -> None:
        """Libera apenas a pagina oficial (e a propria origem local).

        Antes era ``*``: qualquer site aberto no navegador podia ler a lista de
        playlists (com usuario/senha do provedor) e o catalogo do servidor
        local. O navegador agora so entrega a resposta para a origem oficial.
        """
        origem = self.headers.get("Origin", "")
        if origem and not self._origem_permitida(origem):
            return
        self.send_header("Access-Control-Allow-Origin", origem or ORIGEM_PUBLICA)
        self.send_header("Vary", "Origin")
        self.send_header("Access-Control-Allow-Methods", "GET, HEAD, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, X-EFTV-Local, Range")
        self.send_header("Access-Control-Expose-Headers", "Content-Length, Content-Range, Accept-Ranges")
        self.send_header("Access-Control-Max-Age", "600")

    def _origem_permitida(self, origem: str) -> bool:
        if not origem:
            return True
        if origem == ORIGEM_PUBLICA:
            return True
        host = self.headers.get("Host", "")
        return origem in (f"http://{host}", f"https://{host}")

    def _host_permitido(self) -> bool:
        """Bloqueia DNS rebinding: ``evil.com`` resolvendo para 127.0.0.1.

        O navegador manda no Host o nome usado na URL. O servidor local so
        atende nomes locais (localhost, IP da maquina, hostname sem dominio e
        ``*.local``); um dominio publico apontando para a maquina e recusado.
        """
        host = (self.headers.get("Host") or "").strip().lower()
        if not host:
            return False
        if host.startswith("["):
            fim = host.find("]")
            nome = host[1:fim] if fim > 0 else host
        elif host.count(":") == 1:
            nome = host.rsplit(":", 1)[0]
        else:
            nome = host

        return host_local_permitido(nome)

    def _same_origin(self) -> bool:
        """Bloqueia POST/DELETE disparados por outras páginas (CSRF local)."""
        origin = self.headers.get("Origin")
        if not origin:
            return True  # curl / requisições fora do navegador
        # A página oficial (PWA do GitHub Pages) é a mesma aplicação e pode
        # usar o servidor local para importar o catálogo, como a página
        # servida em 127.0.0.1. Qualquer outro site continua bloqueado.
        return self._origem_permitida(origin)

    def _error(self, message: str, status: int = 400) -> None:
        # CORS também no erro: o PWA publicado precisa ler a mensagem em vez de
        # ver apenas "Failed to fetch" ao resolver um canal.
        self._send_json({"ok": False, "error": message}, status, cors="publico")

    def _read_json(self) -> dict:
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            length = 0
        if length <= 0 or length > 2 * 1024 * 1024:
            raise ValueError("Corpo da requisição inválido.")
        raw = self.rfile.read(length)
        try:
            data = json.loads(raw.decode("utf-8"))
        except (ValueError, UnicodeDecodeError) as exc:
            raise ValueError("JSON inválido.") from exc
        if not isinstance(data, dict):
            raise ValueError("JSON inválido.")
        return data

    def _read_body(self, limit: int = MAX_PLAYLIST_BYTES) -> bytes:
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            length = 0
        if length <= 0:
            raise ValueError("Arquivo vazio.")
        if length > limit:
            raise ValueError(f"O arquivo é maior que o limite de {MAX_PLAYLIST_MB} MB.")
        return self.rfile.read(length)

    # ------------------------------------------------------------------- API
    def do_GET(self) -> None:  # noqa: N802
        if not self._host_permitido():
            self._error("Host não permitido.", 403)
            return
        parts = urlsplit(self.path)
        route = parts.path

        if route == "/api/playlists":
            store = load_store()
            self._send_json(
                {"ok": True, "playlists": [summarize(p) for p in store.get("playlists", [])]}
            )
            return

        if route == "/api/modo.js":
            data = b'window.CANAIS_MODO = "local";\n'
            self.send_response(200)
            self.send_header("Content-Type", "text/javascript; charset=utf-8")
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-store")
            self._cors_publico()
            self.end_headers()
            self.wfile.write(data)
            return

        if route in ("/health", "/api/health"):
            self._send_json(
                {
                    "ok": True,
                    "versao": VERSAO,
                    "web": versao_web(),
                    "processo": INSTANCIA,
                },
                cors="publico",
            )
            return

        if route == "/api/status":
            # Used by the page to know if the local server is running, even
            # when the page itself was opened on the GitHub Pages.
            store = load_store()
            playlists = store.get("playlists", [])
            total_canais = sum(len(p.get("channels", [])) for p in playlists)
            # Versao do catalogo local: o PWA usa isso para reaproveitar o
            # IndexedDB sem baixar os 12 MB de novo quando nada mudou.
            atualizado_em = ""
            for playlist in playlists:
                valor = playlist.get("updated_at") or playlist.get("imported_at") or ""
                if valor > atualizado_em:
                    atualizado_em = valor
            escuta = self.server.server_address[0]
            urls = urls_de_acesso(self.server.server_address[1], escuta)
            self._send_json(
                {
                    "ok": True,
                    "modo": "local",
                    "versao": VERSAO,
                    "web": versao_web(),
                    "processo": INSTANCIA,
                    "host": escuta,
                    "porta": self.server.server_address[1],
                    "urls": urls,
                    "rede": len(urls) > 1,
                    "playlists": len(playlists),
                    "canais": total_canais,
                    "readonly": playlists_readonly(),
                    "atualizadoEm": atualizado_em,
                    "python": platform.python_version(),
                    "plataforma": platform.system(),
                    "android": eh_android(),
                },
                cors="publico",
            )
            return

        if route == "/api/canal":
            # Detalhes de um canal: as fontes de transmissão não vão no
            # catálogo (que pode ter dezenas de milhares de canais) e chegam
            # aqui só quando a página do canal é aberta.
            query = parse_qs(parts.query)
            slug = (query.get("slug") or [""])[0].strip()
            canal = self._canal_por_slug(slug)
            if not canal:
                self._error("Canal não encontrado.", 404)
                return
            self._send_json({"ok": True, "canal": canal}, cors="publico")
            return

        if route == "/api/catalogo.json":
            self._servir_catalogo(catalogo_bytes)
            return

        if route == "/api/catalogo-leve.json":
            # Catálogo com um card por série. ?tipo=canal|filme|serie entrega
            # só aquele tipo: o app web abre com os canais (~450 KB) e baixa
            # filmes/séries sob demanda, em vez de parsear 12 MB na TV.
            query = parse_qs(parts.query)
            tipo = (query.get("tipo") or [""])[0].strip().lower()
            if tipo in TIPOS_CATALOGO:
                self._servir_catalogo(lambda: catalogo_leve_bytes(tipo))
            else:
                self._servir_catalogo(catalogo_leve_bytes)
            return

        if route == "/api/series.json":
            # Episódios de uma série agrupada do catálogo leve. As fontes de
            # transmissão continuam vindo em /api/canal?slug=.
            query = parse_qs(parts.query)
            key = (query.get("key") or [""])[0].strip()
            if not key:
                self._error("Série não informada.", 400)
                return
            serie = serie_do_indice(key)
            if not serie:
                self._error("Série não encontrada.", 404)
                return
            self._send_json({"ok": True, **serie}, cors="publico")
            return

        if route == "/api/playlist.m3u":
            # Playlist gerada na hora para o app Android: os streams apontam
            # para o proxy local, entao o aparelho nao precisa conhecer a URL
            # original nem os cabecalhos exigidos pelo provedor.
            self._send_playlist()
            return

        if route == "/api/playlist-remote":
            # Playlist original do provedor, baixada pelo servidor local (DoH +
            # User-Agent/Referer). Diferente de /api/playlist.m3u, o texto não é
            # reescrito: o app guarda as URLs e decide o que passa pelo proxy.
            self._handle_playlist_remote(parts.query)
            return

        if route == "/api/proxy" or route.startswith("/api/proxy."):
            self._handle_proxy(parts.query)
            return

        if route.startswith("/api/v/"):
            self._handle_proxy("", ref_direto=route[len("/api/v/"):].rsplit(".", 1)[0])
            return

        if route.startswith("/data/"):
            self._error("Rota não encontrada.", 404)
            return

        if route.startswith("/api/"):
            self._error("Rota não encontrada.", 404)
            return

        super().do_GET()

    def do_HEAD(self) -> None:  # noqa: N802
        """Cabeçalhos de mídia.

        Vários navegadores de TV pedem HEAD (ou um Range de 1 byte) antes de
        abrir o <video>. Sem isso o servidor respondia 501 e a TV ficava
        carregando. Para o proxy respondemos só os cabeçalhos, com o tamanho
        total quando o provedor informa.
        """
        if not self._host_permitido():
            self.send_response(403)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        parts = urlsplit(self.path)
        route = parts.path
        if route == "/api/proxy" or route.startswith("/api/proxy."):
            self._handle_proxy(parts.query, somente_cabecalhos=True)
            return
        if route.startswith("/api/v/"):
            self._handle_proxy(
                "", somente_cabecalhos=True, ref_direto=route[len("/api/v/"):].rsplit(".", 1)[0]
            )
            return
        if route.startswith("/api/"):
            self.send_response(200)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", "0")
            self._cors_publico()
            self.end_headers()
            return
        super().do_HEAD()

    def do_OPTIONS(self) -> None:  # noqa: N802
        """Preflight de CORS.

        Só a própria página local passa: um site qualquer não consegue
        disparar rotas do servidor local (proteção contra CSRF).
        """
        origem = self.headers.get("Origin", "")
        if origem and not self._origem_permitida(origem):
            self.send_response(403)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        self.send_response(200)
        self.send_header("Access-Control-Allow-Origin", origem or ORIGEM_PUBLICA)
        self.send_header("Vary", "Origin")
        self.send_header("Access-Control-Allow-Methods", "GET, HEAD, POST, DELETE, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, X-EFTV-Local, Range")
        self.send_header("Access-Control-Expose-Headers", "Content-Length, Content-Range, Accept-Ranges")
        self.send_header("Access-Control-Max-Age", "600")
        # Chrome pode exigir esta permissao para uma pagina publica (GitHub
        # Pages) acessar a rede local. Só respondemos quando o navegador pede.
        if (self.headers.get("Access-Control-Request-Private-Network") or "").lower() == "true":
            self.send_header("Access-Control-Allow-Private-Network", "true")
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_POST(self) -> None:  # noqa: N802
        if not self._host_permitido():
            self._error("Host não permitido.", 403)
            return
        parts = urlsplit(self.path)
        route = parts.path

        if not self._same_origin():
            self._error("Origem não permitida.", 403)
            return

        try:
            # Rotas de escrita ficam bloqueadas quando o servidor roda
            # dentro do APK (EFTV_PLAYLIST_READONLY=1): la a playlist e fixa.
            if playlists_readonly() and route in (
                "/api/playlists",
                "/api/playlists/upload",
                "/api/playlists/from-backend",
                "/api/playlists/auto",
                "/api/playlists/refresh",
                "/api/playlists/clear",
            ):
                self._error("Somente leitura: a playlist fixa do app nao pode ser alterada.", 403)
                return

            if route == "/api/diag":
                self._handle_diag()
                return

            if route == "/api/playlists":
                payload = self._read_json()
                self._add_from_url(payload)
                return

            if route == "/api/playlists/from-backend":
                payload = self._read_json()
                self._importar_backend(payload)
                return

            if route == "/api/playlists/auto":
                self._importar_backend_auto()
                return

            if route == "/api/playlists/upload":
                query = parse_qs(parts.query)
                name = (query.get("name") or [""])[0].strip()
                raw = self._read_body()
                try:
                    text = raw.decode("utf-8-sig")
                except UnicodeDecodeError:
                    text = raw.decode("latin-1")
                self._add_from_text(text, name or "Playlist enviada")
                return

            if route == "/api/playlists/refresh":
                payload = self._read_json()
                self._refresh_playlist(payload.get("id", ""))
                return

            if route == "/api/playlists/clear":
                with STORE_LOCK:
                    save_store({"playlists": []})
                self._send_json({"ok": True})
                return

            if route == "/api/servidor":
                # Só a página local (mesma origem) chega aqui: o preflight
                # bloqueia qualquer outro site.
                if self.headers.get("X-EFTV-Local") != "1":
                    raise ValueError("Ação não autorizada.")
                query = parse_qs(parts.query)
                acao = (query.get("acao") or [""])[0].strip()
                if acao != "parar":
                    raise ValueError("Ação desconhecida.")
                self._send_json({"ok": True, "mensagem": "Servidor encerrado."})
                threading.Thread(target=self.server.shutdown, daemon=True).start()
                return

            self._error("Rota não encontrada.", 404)
        except ValueError as exc:
            self._error(str(exc), 400)
        except BackendAuthError as exc:
            self._error(str(exc), 401)
        except FetchError as exc:
            self._error(str(exc), 502)
        except BrokenPipeError:
            pass
        except Exception as exc:  # noqa: BLE001 - resposta de erro para o cliente
            self._error(f"Erro inesperado: {exc}", 500)

    def do_DELETE(self) -> None:  # noqa: N802
        if not self._host_permitido():
            self._error("Host não permitido.", 403)
            return
        parts = urlsplit(self.path)
        if not self._same_origin():
            self._error("Origem não permitida.", 403)
            return
        # No app Android a playlist fixa e somente leitura; na versao web o
        # usuario pode remover e trocar. Veja playlists_readonly().
        if playlists_readonly() and parts.path == "/api/playlists":
            self._error("Somente leitura: a playlist fixa do app nao pode ser alterada.", 403)
            return
        if parts.path != "/api/playlists":
            self._error("Rota não encontrada.", 404)
            return
        query = parse_qs(parts.query)
        pid = (query.get("id") or [""])[0].strip()
        if not pid:
            self._error("Informe o id da playlist.", 400)
            return
        with STORE_LOCK:
            store = load_store()
            antes = len(store["playlists"])
            store["playlists"] = [p for p in store["playlists"] if p.get("id") != pid]
            save_store(store)
        if len(store["playlists"]) == antes:
            self._error("Playlist não encontrada.", 404)
            return
        self._send_json({"ok": True})

    # --------------------------------------------------------- manipuladores
    def _handle_diag(self) -> None:
        """Grava uma linha de diagnóstico enviada pelo app (TV, celular).

        Serve para descobrir à distância por que um aparelho não abre o vídeo:
        navegador, código de erro do <video>, suporte a codecs. O app manda só
        o caminho da mídia, nunca a URL do provedor nem tokens.
        """
        try:
            tamanho = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            tamanho = 0
        if tamanho <= 0 or tamanho > 4096:
            self._error("Diagnóstico inválido.", 400)
            return
        bruto = self.rfile.read(tamanho)
        texto = bruto.decode("utf-8", "replace").strip()
        if not texto:
            self._error("Diagnóstico vazio.", 400)
            return
        # Uma linha por diagnóstico: nenhuma quebra de linha vinda do cliente.
        texto = " ".join(texto.split())[:3000]
        sys.stderr.write(f"[diag] {texto}\n")
        self._send_json({"ok": True})

    def _add_from_url(self, payload: dict) -> None:
        url = str(payload.get("url", "")).strip()
        nome = str(payload.get("name", "")).strip()
        if not url:
            raise ValueError("Informe o link da playlist .m3u ou .m3u8.")
        if not is_http_url(url):
            raise ValueError("O link precisa começar com http:// ou https://.")
        if eh_url_do_backend(url):
            raise ValueError(
                "Essa é a playlist da sua conta no EFTV e ela exige login. "
                'Entre na conta e use "Importar da minha conta".'
            )

        text, final_url = fetch_text(
            url,
            str(payload.get("user_agent", "")).strip(),
            timeout=PLAYLIST_TIMEOUT,
        )
        nome_playlist, channels, truncada = parse_playlist_text(text, final_url, nome)
        if not channels:
            raise ValueError(
                "Nenhum canal foi encontrado nessa playlist. "
                "Verifique se o link aponta para uma lista .m3u/.m3u8 válida."
            )

        playlist = make_playlist(nome or nome_playlist or filename_from_url(final_url), final_url, channels)
        playlist["user_agent"] = str(payload.get("user_agent", "")).strip()
        with STORE_LOCK:
            store = load_store()
            store["playlists"].append(playlist)
            save_store(store)

        self._send_json(
            {
                "ok": True,
                "playlist": summarize(playlist),
                "message": mensagem_importacao(len(channels), truncada, playlist["name"]),
            }
        )

    def _add_from_text(self, text: str, nome: str) -> None:
        if not text.strip():
            raise ValueError("O arquivo está vazio.")
        if looks_like_hls_manifest(text):
            raise ValueError(
                "Esse arquivo é um manifesto HLS de um único stream. "
                "Para adicionar esse canal, use o link http(s) do .m3u8 no campo de URL."
            )

        _, channels, truncada = parse_m3u(text)
        if not channels:
            raise ValueError(
                "Nenhum canal foi encontrado no arquivo. "
                "Envie uma lista .m3u/.m3u8 com linhas #EXTINF ou uma URL por linha."
            )

        playlist = make_playlist(nome, "", channels)
        with STORE_LOCK:
            store = load_store()
            store["playlists"].append(playlist)
            save_store(store)

        self._send_json(
            {
                "ok": True,
                "playlist": summarize(playlist),
                "message": mensagem_importacao(len(channels), truncada, playlist["name"]),
            }
        )

    def _importar_backend(self, payload: dict) -> None:
        """Importa a playlist do backend sem passar a M3U pelo navegador.

        O navegador envia apenas o token da sessão (curto) e o id do aparelho;
        o servidor local busca a lista no backend e guarda as URLs reais só
        aqui. Assim o navegador nunca vê a URL da playlist nem as credenciais
        do provedor. A sessão fica salva em data/sessao.json para o servidor
        reimportar sozinho depois.
        """
        token = str(payload.get("access_token", "")).strip()
        refresh = str(payload.get("refresh_token", "")).strip()
        device_id = str(payload.get("device_id", "")).strip()
        api_url = str(payload.get("api_url", "") or "https://eftv.onrender.com").strip().rstrip("/")
        if not token and not refresh:
            raise ValueError("Sessão ausente. Entre na conta novamente.")

        resultado = importar_do_backend(
            {
                "access": token,
                "refresh": refresh,
                "device_id": device_id,
                "api_url": api_url,
            }
        )
        self._send_json(
            {
                "ok": True,
                "playlist": resultado["playlist"],
                "message": resultado["message"],
            }
        )

    def _importar_backend_auto(self) -> None:
        """Reimporta com a sessão salva no aparelho, sem o navegador.

        Chamado pela página quando o servidor está sem playlist: assim o
        catálogo volta sozinho depois de uma limpeza, desde que a conta já
        tenha sido usada neste aparelho alguma vez.
        """
        if load_store().get("playlists"):
            self._send_json({"ok": True, "importado": False})
            return
        sessao = carregar_sessao()
        if not sessao.get("access") and not sessao.get("refresh"):
            raise ValueError("Nenhuma sessão salva. Entre na conta para importar.")
        resultado = importar_do_backend(sessao)
        self._send_json(
            {
                "ok": True,
                "importado": True,
                "playlist": resultado["playlist"],
                "message": resultado["message"],
            }
        )

    def _refresh_playlist(self, pid: str) -> None:
        pid = str(pid or "").strip()
        if not pid:
            raise ValueError("Informe o id da playlist.")

        with STORE_LOCK:
            store = load_store()
            playlist = next((p for p in store["playlists"] if p.get("id") == pid), None)
            if playlist is None:
                raise ValueError("Playlist não encontrada.")
            url = playlist.get("url", "")
            if not is_http_url(url):
                raise ValueError("Esta playlist foi enviada por arquivo e não tem URL para atualizar.")
            if eh_url_do_backend(url):
                raise ValueError(
                    "Esta é a playlist da conta no EFTV: entre na conta e use "
                    '"Importar da minha conta" para atualizar.'
                )

            text, final_url = fetch_text(
                url,
                str(playlist.get("user_agent", "")).strip(),
                timeout=PLAYLIST_TIMEOUT,
            )
            _, channels, truncada = parse_playlist_text(text, final_url, playlist.get("name", ""))
            if not channels:
                raise ValueError("A playlist não tem mais canais válidos.")
            playlist["channels"] = channels
            playlist["url"] = final_url
            playlist["updated_at"] = now_iso()
            save_store(store)

        self._send_json(
            {
                "ok": True,
                "playlist": summarize(playlist),
                "message": f"Playlist atualizada: {contagem_canais(len(channels))}."
                + (f" Limitada aos primeiros {MAX_CHANNELS} canais." if truncada else ""),
            }
        )

    # ---------------------------------------------------------------- proxy
    def _espiar(self, resp, tamanho: int, timeout: float = 5.0) -> tuple[bytes, bool]:
        """Lei o começo da resposta sem esperar demais.

        Devolve (dados, conseguiu). Se a origem demora, devolve (b"", False)
        e o caller repassa a resposta como stream normal.
        """
        sock = None
        try:
            sock = resp.fp.raw._sock
            sock.settimeout(timeout)
        except (AttributeError, OSError):
            sock = None
        try:
            return resp.read(tamanho), True
        except (socket.timeout, TimeoutError, OSError):
            return b"", False
        finally:
            if sock is not None:
                try:
                    sock.settimeout(FETCH_TIMEOUT)
                except OSError:
                    pass

    def _canal_por_slug(self, slug: str) -> dict:
        """Monta o canal completo (com as fontes) a partir do slug."""
        if not slug.startswith("ext-"):
            return {}
        resto = slug[4:]
        separador = resto.rfind("-")
        if separador <= 0:
            return {}
        pid = resto[:separador]
        try:
            indice = int(resto[separador + 1 :])
        except ValueError:
            return {}

        store = load_store()
        for playlist in store.get("playlists", []):
            if playlist.get("id") != pid:
                continue
            canais = playlist.get("channels", [])
            if indice < 0 or indice >= len(canais):
                return {}
            original = canais[indice]
            stream = original.get("url", "")
            if not stream:
                return {}
            name = (original.get("name") or f"Canal {indice + 1}").strip()
            group = (original.get("group") or "").strip()
            logo = (original.get("logo") or "").strip()
            tipo_stream = infer_tipo(stream)
            eh_ao_vivo = tipo_stream in ("hls", "ts", "dash")
            pname = playlist.get("name", "Playlist")
            return {
                "slug": slug,
                "nome": name,
                "categoria": "g:" + normalizar_grupo(group),
                "grupo": group,
                "tipo": classificar_tipo(group, name, stream),
                "logo": proxy_url(logo) if is_http_url(logo) else logo,
                "aoVivo": eh_ao_vivo,
                "agora": {
                    "titulo": group
                    or ("Transmissão ao vivo" if eh_ao_vivo else "Conteúdo sob demanda"),
                    "inicio": "--:--",
                    "fim": "--:--",
                    "descricao": (
                        f"Canal importado da playlist {pname}."
                        if eh_ao_vivo
                        else f"Vídeo sob demanda da playlist {pname}."
                    ),
                },
                "aSeguir": "Programação não disponível",
                "origem": {"playlist": pname, "playlistId": pid},
                "fontes": fontes_do_canal(stream, name),
            }
        return {}

    def _send_playlist(self) -> None:
        """Devolve todas as playlists salvas em um unico .m3u.

        Cada canal aponta para /api/proxy?url=..., assim o app Android fala
        somente com 127.0.0.1:8124. Isso resolve CORS, User-Agent e Referer
        exigidos por muitos provedores de IPTV.
        """
        store = load_store()
        host = self.headers.get("Host") or "%s:%s" % self.server.server_address[:2]
        base = f"http://{host}"
        linhas = ["#EXTM3U"]
        total = 0
        for playlist in store.get("playlists", []):
            for canal in playlist.get("channels", []):
                url = (canal.get("url") or "").strip()
                if not is_http_url(url):
                    continue
                nome = (canal.get("name") or "Sem nome").replace('"', "'")
                grupo = (canal.get("group") or "").replace('"', "'")
                logo = (canal.get("logo") or "").replace('"', "'")
                tvg_id = (canal.get("tvg_id") or "").replace('"', "'")
                linhas.append(
                    '#EXTINF:-1 tvg-id="%s" tvg-name="%s" tvg-logo="%s" '
                    'group-title="%s",%s'
                    % (tvg_id, nome, logo, grupo, nome)
                )
                linhas.append(base + proxy_url(url))
                total += 1

        data = ("\n".join(linhas) + "\n").encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "audio/x-mpegurl; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-EFTV-Channels", str(total))
        self._cors_publico()
        self.end_headers()
        self.wfile.write(data)

    def _handle_playlist_remote(self, query: str) -> None:
        """Baixa a playlist real do provedor e devolve o texto sem reescrever.

        O app usa esta rota (em vez de baixar direto do provedor) para herdar o
        DNS-over-HTTPS e os cabeçalhos User-Agent/Referer do servidor local.
        Sem isso, nos dados móveis de algumas operadoras a lista simplesmente
        não abre — o catálogo fica vazio e o app parece "sem internet".

        O texto volta igual ao do provedor: o player continua passando pelo
        /api/proxy na hora de tocar, e as capas também.
        """
        params = parse_qs(query)
        target = (params.get("url") or [""])[0].strip()
        if not target:
            self._error("Parâmetro url ausente.", 400)
            return
        if not is_http_url(target):
            self._error("Somente URLs http(s) podem ser baixadas.", 400)
            return
        # Segunda tentativa do app: descarta o IP em cache (que pode ser um
        # bloqueio da operadora) e resolve o host de novo no DoH antes de abrir.
        if (params.get("doh") or [""])[0].strip().lower() in ("1", "true", "sim"):
            host = (urlsplit(target).hostname or "").strip()
            if host and not _eh_ip_literal(host):
                _consulta_doh(host, "A", force=True)
        if not proxy_alvo_permitido(target):
            self._error("Endereco de destino nao permitido.", 403)
            return

        headers = {
            "User-Agent": (self.headers.get("User-Agent") or "").strip() or USER_AGENT,
            "Accept": "*/*",
            "Accept-Encoding": "identity",
        }
        partes = urlsplit(target)
        referer = (self.headers.get("Referer") or "").strip()
        # Quando o PWA usa um tunel, o Referer recebido e o do GitHub Pages,
        # nao o do provedor. Usa a origem do proprio alvo para nao entregar um
        # Referer estranho ao CDN; um Referer do mesmo host e preservado.
        if not referer or not referer.startswith(f"{partes.scheme}://{partes.netloc}"):
            referer = f"{partes.scheme}://{partes.netloc}/"
        headers["Referer"] = referer

        respondeu = False
        try:
            req = Request(target, headers=headers)
            with abrir_url_resiliente(req, timeout=PLAYLIST_TIMEOUT) as resp:
                # Com tamanho declarado, recusa antes de iniciar a resposta.
                try:
                    declarado = int(resp.headers.get("Content-Length") or 0)
                except ValueError:
                    declarado = 0
                comprimido = "gzip" in (
                    resp.headers.get("Content-Encoding") or ""
                ).lower()
                if declarado > MAX_PLAYLIST_BYTES and not comprimido:
                    self._error("Playlist muito grande.", 502)
                    return

                ctype = resp.headers.get("Content-Type") or "audio/x-mpegurl; charset=utf-8"
                respondeu = True
                self.send_response(200)
                self.send_header("Content-Type", ctype)
                self.send_header("Cache-Control", "no-store")
                # Sem Content-Length: a lista e repassada conforme chega, em
                # blocos. Antes o corpo inteiro (ate 128 MB) era lido para a
                # memoria do processo, o que derrubava a importacao em listas grandes.
                self.send_header("Transfer-Encoding", "chunked")
                self._cors_publico()
                self.end_headers()

                origem = gzip.GzipFile(fileobj=resp) if comprimido else resp
                enviados = 0
                while True:
                    bloco = origem.read(64 * 1024)
                    if not bloco:
                        break
                    enviados += len(bloco)
                    if enviados > MAX_PLAYLIST_BYTES:
                        # A resposta ja comecou: encerra a conexao para o app
                        # nao tratar uma lista truncada como valida.
                        self.close_connection = True
                        return
                    self.wfile.write(b"%X\r\n" % len(bloco))
                    self.wfile.write(bloco)
                    self.wfile.write(b"\r\n")
                self.wfile.write(b"0\r\n\r\n")
        except (BrokenPipeError, ConnectionResetError):
            self.close_connection = True
        except HTTPError as exc:
            if respondeu:
                self.close_connection = True
            else:
                self._error(f"A origem respondeu HTTP {exc.code}.", 502)
        except (URLError, TimeoutError, OSError) as exc:
            if respondeu:
                self.close_connection = True
            else:
                self._error(f"Nao foi possivel baixar a playlist: {exc}", 502)

    def _abrir_origem(self, target: str, headers: dict, method: str | None = None):
        """Abre o stream no provedor, trocando o User-Agent se ele recusar.

        Navegadores de TV mandam um User-Agent próprio; alguns provedores
        bloqueiam esses agentes (anti-leech) e só liberam com um UA comum do
        servidor. A segunda tentativa cobre exatamente esse caso.
        """

        def abrir(cabecalhos: dict):
            return abrir_url_resiliente(
                Request(target, headers=cabecalhos, method=method), timeout=FETCH_TIMEOUT
            )

        try:
            return abrir(headers)
        except HTTPError as exc:
            agente = (headers.get("User-Agent") or "").strip()
            if exc.code not in (401, 403) or agente == USER_AGENT:
                raise
            copia = dict(headers)
            copia["User-Agent"] = USER_AGENT
            return abrir(copia)

    def _responder_cabecalhos_midia(self, target: str, headers: dict) -> None:
        """Resposta de HEAD para um stream: tipo e tamanho, sem corpo.

        TVs usam essa consulta para saber se o vídeo abre antes de começar a
        baixar. O tamanho vem de um Range de 1 byte (Content-Range), porque
        muitos provedores respondem HEAD com Content-Length 0.
        """
        nome = urlsplit(self.path).path.rsplit("/", 1)[-1]
        ext = nome.rsplit(".", 1)[-1].lower() if "." in nome else ""
        if ext not in EXTENSOES_PROXY:
            ext = extensao_proxy(target)
        ctype = TIPOS_POR_EXTENSAO.get(ext, "application/octet-stream")
        tamanho = ""
        try:
            sondagem = dict(headers)
            sondagem["Range"] = "bytes=0-0"
            resp = self._abrir_origem(target, sondagem)
            try:
                ctype = resp.headers.get("Content-Type") or ctype
                faixa = (resp.headers.get("Content-Range") or "").strip()
                if "/" in faixa:
                    total = faixa.rsplit("/", 1)[-1].strip()
                    if total.isdigit():
                        tamanho = total
                elif getattr(resp, "status", 200) == 200:
                    total = (resp.headers.get("Content-Length") or "").strip()
                    if total.isdigit() and total != "0":
                        tamanho = total
            finally:
                resp.close()
        except Exception:  # noqa: BLE001
            tamanho = ""
        if not tamanho:
            # Provedor recusou o Range: tenta HEAD como último recurso.
            try:
                resp = self._abrir_origem(target, headers, method="HEAD")
                try:
                    ctype = resp.headers.get("Content-Type") or ctype
                    total = (resp.headers.get("Content-Length") or "").strip()
                    if total.isdigit() and total != "0":
                        tamanho = total
                finally:
                    resp.close()
            except Exception:  # noqa: BLE001
                tamanho = ""
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        if tamanho:
            self.send_header("Content-Length", tamanho)
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Connection", "close")
        self.close_connection = True
        self._cors_publico()
        self.end_headers()

    def _handle_proxy(
        self, query: str, somente_cabecalhos: bool = False, ref_direto: str = ""
    ) -> None:
        params = parse_qs(query)
        ref = (ref_direto or (params.get("ref") or [""])[0]).strip()
        if ref:
            target = ref_url(ref)
            if not target:
                # Referência de outro processo/restart: o app recarrega o
                # catálogo e recebe referências novas.
                self._error("Referência de stream expirada. Recarregue a lista.", 404)
                return
        else:
            # Compatibilidade com o app Android antigo, que ainda manda a URL.
            target = (params.get("url") or [""])[0].strip()
        if not target:
            self._error("Parâmetro ref ausente.", 400)
            return
        if not is_http_url(target):
            self._error("Somente URLs http(s) podem ser reproduzidas.", 400)
            return
        if not proxy_alvo_permitido(target):
            # Sem isso o proxy virava uma ponte para a rede local (roteador,
            # cameras, metadados de nuvem) a partir de qualquer pagina.
            self._error("Endereco de destino nao permitido.", 403)
            return

        headers = {
            # O app envia o User-Agent configurado (VLC, por exemplo); o
            # navegador envia o dele. Repassar evita bloqueio de provedores.
            "User-Agent": (self.headers.get("User-Agent") or "").strip() or USER_AGENT,
            "Accept": "*/*",
            "Accept-Encoding": "identity",
        }
        parts = urlsplit(target)
        referer = (self.headers.get("Referer") or "").strip()
        # Ver _handle_playlist_remote: com tunel o Referer do PWA nao serve.
        if not referer or not referer.startswith(f"{parts.scheme}://{parts.netloc}"):
            referer = f"{parts.scheme}://{parts.netloc}/"
        headers["Referer"] = referer
        range_header = self.headers.get("Range")
        if range_header:
            headers["Range"] = range_header

        if somente_cabecalhos:
            self._responder_cabecalhos_midia(target, headers)
            return

        try:
            resp = self._abrir_origem(target, headers)
        except HTTPError as exc:
            sys.stderr.write(f"[stream] origem HTTP {exc.code}\n")
            self._error(f"A origem respondeu HTTP {exc.code}.", 502)
            return
        except (URLError, TimeoutError, OSError) as exc:
            sys.stderr.write(f"[stream] origem falhou: {type(exc).__name__}\n")
            self._error(f"Não foi possível acessar o stream: {exc}", 502)
            return

        enviados = 0
        status_origem = getattr(resp, "status", 200)
        try:
            final_url = resp.geturl()
            ctype = (resp.headers.get("Content-Type") or "").lower()
            path = urlsplit(final_url).path.lower()

            is_playlist = path.endswith((".m3u8", ".m3u")) or "mpegurl" in ctype
            first = b""

            if not is_playlist and not path.endswith(EXTENSOES_MIDIA):
                # Só espia o começo quando o tipo é desconhecido: pode ser uma
                # playlist sem extensão. Para streams (.ts, .mp4, ...) espiar
                # atrasaria o navegador, porque a resposta só sairia depois
                # de 1 KB chegarem da origem.
                first, espiou = self._espiar(resp, 1024)
                if espiou and first.lstrip().startswith(b"#EXTM3U"):
                    is_playlist = True
                elif not espiou:
                    # A origem demorou: seguimos repassando como stream.
                    first = b""

            if is_playlist:
                data = first + resp.read(MAX_PLAYLIST_BYTES + 1)
                if len(data) > MAX_PLAYLIST_BYTES:
                    self._error("Manifesto muito grande.", 502)
                    return
                text = data.decode("utf-8", "replace")
                rewritten = rewrite_playlist(text, final_url).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/vnd.apple.mpegurl")
                self.send_header("Content-Length", str(len(rewritten)))
                self.send_header("Cache-Control", "no-store")
                self._cors_publico()
                self.end_headers()
                self.wfile.write(rewritten)
                enviados = len(rewritten)
                return

            ctype_origem = (resp.headers.get("Content-Type") or "").strip()
            if not ctype_origem or ctype_origem.lower().startswith("application/octet-stream"):
                nome_rota = urlsplit(self.path).path.rsplit("/", 1)[-1]
                ext_rota = nome_rota.rsplit(".", 1)[-1].lower() if "." in nome_rota else ""
                ctype_origem = TIPOS_POR_EXTENSAO.get(
                    ext_rota, ctype_origem or "application/octet-stream"
                )
            self.send_response(getattr(resp, "status", 200))
            self.send_header("Content-Type", ctype_origem)
            content_length = resp.headers.get("Content-Length")
            for header in ("Content-Length", "Content-Range", "Accept-Ranges", "ETag", "Last-Modified"):
                value = resp.headers.get(header)
                if value:
                    self.send_header(header, value)
            if not resp.headers.get("Accept-Ranges"):
                # TVs consultam esse cabeçalho para liberar o seek; sem ele
                # alguns players desistem do arquivo no meio.
                self.send_header("Accept-Ranges", "bytes")
            if not content_length:
                # Sem Content-Length não há como delimitar o corpo em HTTP/1.1.
                self.send_header("Connection", "close")
                self.close_connection = True
            self.send_header("Access-Control-Expose-Headers", "Content-Length, Content-Range, Accept-Ranges")
            # Logos e capas não mudam a cada abertura: deixar o navegador
            # cachear evita baixar a mesma imagem do provedor a cada rolagem.
            # Streams e manifests continuam sem cache.
            is_image = ctype.startswith("image/") or path.endswith(
                (".png", ".jpg", ".jpeg", ".webp", ".gif", ".avif", ".svg")
            )
            self.send_header(
                "Cache-Control",
                "public, max-age=86400, immutable" if is_image else "no-store",
            )
            self._cors_publico()
            self.end_headers()
            if first:
                self.wfile.write(first)
                enviados += len(first)
            # Repassa em blocos pequenos e assim que chegam: um stream ao vivo
            # não pode esperar juntar 64 KB antes de seguir para o navegador.
            while True:
                bloco = resp.read1(16 * 1024)
                if not bloco:
                    break
                self.wfile.write(bloco)
                self.wfile.flush()
                enviados += len(bloco)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            # A TV fechou a conexão (seek, troca de fonte): normal.
            pass
        except Exception as exc:  # noqa: BLE001
            sys.stderr.write(f"[stream] falha: {type(exc).__name__}: {str(exc)[:120]}\n")
            try:
                self._error(f"Falha ao repassar o stream: {exc}", 502)
            except Exception:  # noqa: BLE001
                pass
        finally:
            try:
                resp.close()
            except Exception:  # noqa: BLE001
                pass
            # Diagnóstico para quem está longe: mostra se a TV pediu o vídeo,
            # qual faixa pediu e quanto saiu. Sem URL nem token.
            sys.stderr.write(
                f"[stream] status={status_origem} range={range_header or '-'} "
                f"enviado={enviados}\n"
            )

    def log_message(self, fmt: str, *args) -> None:
        # Não registra a query string: URLs de playlists podem conter usuário,
        # senha ou tokens de acesso.
        try:
            caminho = urlsplit(self.path).path
        except ValueError:
            caminho = "/"
        sys.stderr.write("%s - %s %s\n" % (self.address_string(), self.command, caminho))


class Servidor(ThreadingHTTPServer):
    """Servidor que nao reclama quando o navegador fecha a conexao."""

    daemon_threads = True

    def handle_error(self, request, client_address) -> None:  # noqa: D102
        exc = sys.exc_info()[1]
        if isinstance(exc, (ConnectionResetError, BrokenPipeError, ConnectionAbortedError)):
            return
        super().handle_error(request, client_address)


def banner_inicial(host: str, porta: int) -> None:
    """Mostra os endereços para usar a EFTV, inclusive em outros aparelhos."""
    urls = urls_de_acesso(porta, host)
    print("", flush=True)
    print("  EFTV no ar!", flush=True)
    print(f"  Neste aparelho:  {urls[0]}", flush=True)
    for url in urls[1:]:
        print(f"  Na rede Wi-Fi:   {url}", flush=True)
    if len(urls) > 1:
        print(
            "  Smart TV: digite no navegador o endereço \"Na rede Wi-Fi\"",
            flush=True,
        )
        print(
            "  (as duas máquinas precisam estar na mesma rede Wi-Fi).",
            flush=True,
        )
        print(
            f"  Celular/notebook: use \"{urls[0]}\"",
            flush=True,
        )
        print(
            "  — ele vale no Wi-Fi e também nos dados móveis.",
            flush=True,
        )
    else:
        print(
            "  Para usar no celular ou na smart TV, inicie com --lan.",
            flush=True,
        )
    print(f"  Playlists: {STORE_PATH}", flush=True)
    print("  Deixe esta janela aberta. Para encerrar, pressione Ctrl+C.", flush=True)
    print("", flush=True)


def main() -> None:
    argumentos = sys.argv[1:]
    protocolo = {"acao": "", "porta": "", "lan": False}
    for argumento in argumentos:
        if argumento.lower().startswith(PROTOCOLO + "://"):
            protocolo = analisar_protocolo(argumento)

    porta = int(os.environ.get("PORT", "8124"))
    host = os.environ.get("HOST", "127.0.0.1")
    abrir = False

    for argumento in argumentos:
        baixo = argumento.lower()
        if baixo in ("--abrir", "--open", "-a"):
            abrir = True
        elif baixo in ("--sem-navegador", "--sem-abrir"):
            # Util para TV Box e servidores headless: nao abre o navegador.
            abrir = False
        elif baixo in ("--parar", "--stop"):
            protocolo["acao"] = "parar"
        elif baixo.startswith("--porta=") or baixo.startswith("--port="):
            porta = int(baixo.split("=", 1)[1])
        elif baixo.startswith("--host="):
            host = baixo.split("=", 1)[1]
        elif baixo in ("--lan", "--rede"):
            host = "0.0.0.0"

    if protocolo["lan"]:
        host = "0.0.0.0"

    if protocolo["porta"]:
        try:
            porta = int(protocolo["porta"])
        except ValueError:
            pass

    if protocolo["acao"] == "parar":
        sys.exit(encerrar_servidor(porta))

    os.makedirs(DATA_DIR, exist_ok=True)
    os.chdir(ROOT)
    store = load_store()
    if not store.get("playlists"):
        save_store(store)

    endereco = f"http://127.0.0.1:{porta}/"

    if servidor_rodando(porta):
        print(f"A EFTV já está rodando em {endereco}", flush=True)
        if abrir or protocolo["acao"] == "iniciar":
            abrir_navegador(endereco)
        sys.exit(0)

    httpd = Servidor((host, porta), Handler)
    httpd.daemon_threads = True
    banner_inicial(host, porta)

    # Monta o catálogo em segundo plano: com uma lista grande isso leva
    # alguns segundos e a primeira página não deve esperar por isso. Aquece o
    # catálogo leve (um card por série): é o que o app web pede, e montar o
    # completo guardaria ~96 MB de JSON na memória do celular sem uso.
    def aquecer() -> None:
        try:
            inicio = time.time()
            tentar_importar_backend_automatico()
            catalogo_leve_bytes()
            print(f"  Catálogo pronto em {time.time() - inicio:.1f}s", flush=True)
        except Exception as exc:  # noqa: BLE001
            print(f"  Aviso: não foi possível preparar o catálogo: {exc}", flush=True)

    threading.Thread(target=aquecer, daemon=True).start()

    if abrir or protocolo["acao"] == "iniciar":
        threading.Timer(0.6, abrir_navegador, args=(endereco,)).start()

    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\nEncerrando...", flush=True)
    finally:
        httpd.server_close()


if __name__ == "__main__":
    main()
