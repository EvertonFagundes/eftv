# services/catalog.py - Catalogo sem URLs e proxy de streams no Render
"""Monta o catalogo da playlist licenciada sem expor a URL do provedor.

O PWA publicado (GitHub Pages) nao consegue falar com o server.py local em
todos os aparelhos. Para a lista funcionar sem instalar nada, o proprio Render
baixa a M3U, monta um catalogo "magro" (sem URLs) e faz o proxy dos streams por
uma referencia opaca (hash). A URL real do canal nunca chega ao navegador.

O download usa os mesmos fallbacks do /player/playlist-text e, quando o
provedor bloqueia o Render, reaproveita a copia valida do cache.
"""

from __future__ import annotations

import asyncio
import hashlib
import logging
import re
import time
import unicodedata
from datetime import UTC, datetime, timedelta
from urllib.parse import urljoin, urlsplit

from jose import jwt
from sqlalchemy.ext.asyncio import AsyncSession

from app.config import settings
from app.models.subscription import Subscription
from app.services.playlist_cache import PlaylistCacheError, load_cached_playlist
from app.services.playlist_fetch import fetch_playlist, looks_like_m3u, playlist_headers

logger = logging.getLogger(__name__)

ATTR_RE = re.compile(r'([\w-]+)="([^"]*)"')
URI_RE = re.compile(r'(URI=")([^"]*)(")')
VIDEO_EXT = (".mp4", ".m4v", ".webm", ".mkv", ".avi", ".mov", ".mpeg", ".mpg")

CATEGORIAS = [
    {"id": "esportes", "nome": "Esportes"},
    {"id": "noticias", "nome": "Notícias"},
    {"id": "abertos", "nome": "Abertos"},
    {"id": "filmes", "nome": "Filmes"},
    {"id": "series", "nome": "Séries"},
    {"id": "novelas", "nome": "Novelas"},
    {"id": "documentarios", "nome": "Documentários"},
    {"id": "infantil", "nome": "Infantil"},
    {"id": "animes", "nome": "Animes"},
    {"id": "variedades", "nome": "Variedades"},
    {"id": "musica", "nome": "Música"},
    {"id": "religiosos", "nome": "Religiosos"},
    {"id": "24h", "nome": "24 Horas"},
    {"id": "streaming", "nome": "Streaming"},
    {"id": "adultos", "nome": "Adultos"},
    {"id": "outros", "nome": "Outros"},
]

_LOCK = asyncio.Lock()
_STATE: dict[str, object] = {
    "sha": None,
    "canais": [],
    "categorias": [],
    "atualizadoEm": "",
    "verificadoEm": 0.0,
    "chaveAssinatura": "",
}
# Evita sondar o provedor a cada abertura do app quando o catalogo ja esta
# montado. A lista muda pouco; 5 minutos e suficiente e alivia o Render free.
CATALOG_RECHECK_SECONDS = 300
_REFS: dict[str, str] = {}
# Segmentos/manifestos filhos: mudam a cada bloco no ao vivo. Ficam num mapa
# separado e limitado para nao crescer sem parar numa instancia de 512 MB.
_REFS_TEMP: dict[str, str] = {}
MAX_REFS_TEMP = 100_000
_CACHE_CATEGORIA: dict[str, str] = {}


def limpar_cache() -> None:
    """Limpa o catalogo em memoria (testes e troca de playlist)."""
    _STATE["sha"] = None
    _STATE["canais"] = []
    _STATE["categorias"] = []
    _STATE["atualizadoEm"] = ""
    _STATE["verificadoEm"] = 0.0
    _STATE["chaveAssinatura"] = ""
    _REFS.clear()
    _REFS_TEMP.clear()
    _CACHE_CATEGORIA.clear()


def create_stream_token(user_id: str, ttl_seconds: int | None = None) -> tuple[str, int]:
    """Token curto que so abre o proxy do catalogo (nao abre a API).

    Vai na URL do stream porque o hls.js precisa buscar o manifesto e os
    segmentos sem cabecalho Authorization. O ``scope`` impede que ele seja
    aceito como access token em qualquer rota autenticada.
    """
    agora = datetime.now(UTC)
    ttl = max(60, int(ttl_seconds or settings.CATALOG_STREAM_TOKEN_TTL_SECONDS))
    expira = agora + timedelta(seconds=ttl)
    claims = {
        "sub": user_id,
        "type": "stream",
        "scope": "catalog",
        "iat": int(agora.timestamp()),
        "exp": int(expira.timestamp()),
        "iss": settings.STREAM_TOKEN_ISSUER,
    }
    token = jwt.encode(claims, settings.SECRET_KEY, algorithm=settings.ALGORITHM)
    return token, int(expira.timestamp())


def url_ref(url: str) -> str:
    """Referencia opaca e estavel para uma URL (nao reversivel no cliente)."""
    return hashlib.sha256(("eftv-cat:" + url).encode("utf-8")).hexdigest()[:32]


def _registrar_ref(url: str) -> str:
    ref = url_ref(url)
    if ref not in _REFS:
        _REFS[ref] = url
    return ref


def _registrar_ref_temporaria(url: str) -> str:
    """Ref de segmento/manifesto filho, com limite de memoria."""
    ref = url_ref(url)
    if ref not in _REFS_TEMP:
        if len(_REFS_TEMP) >= MAX_REFS_TEMP:
            # Descarta os mais antigos (o player ja consumiu esses blocos).
            for chave in list(_REFS_TEMP)[: MAX_REFS_TEMP // 10]:
                _REFS_TEMP.pop(chave, None)
        _REFS_TEMP[ref] = url
    return ref


def normalizar_grupo(valor: str) -> str:
    texto = unicodedata.normalize("NFD", valor or "")
    texto = "".join(ch for ch in texto if unicodedata.category(ch) != "Mn")
    return re.sub(r"\s+", " ", texto).strip().lower()


def categorizar_grupo(grupo: str) -> str:
    if grupo in _CACHE_CATEGORIA:
        return _CACHE_CATEGORIA[grupo]
    g = normalizar_grupo(grupo)
    if not g:
        resultado = "outros"
    elif any(chave in g for chave in ("adult", "xxx", "bella da semana", "18+")):
        resultado = "adultos"
    elif g.startswith("filme"):
        resultado = "infantil" if "infantil" in g else "filmes"
    elif g.startswith("serie"):
        resultado = "animes" if ("crunchyroll" in g or "anime" in g) else "series"
    elif g.startswith("canais"):
        if re.search(
            r"(esport|espn|sportv|premiere|jogos do dia|campeonatos estaduais|ppv|nba|dazn|liga futsal)",
            g,
        ):
            resultado = "esportes"
        elif "noticia" in g:
            resultado = "noticias"
        elif "abertos" in g or "globos" in g or "recordtv" in g:
            resultado = "abertos"
        elif re.search(r"(hbo|telecine|paramount|max|prime video|disney|apple tv)", g):
            resultado = "streaming"
        elif "[24h] series" in g:
            resultado = "series"
        elif "[24h] desenhos" in g:
            resultado = "infantil"
        elif "[24h] animes" in g:
            resultado = "animes"
        elif "[24h] musicas" in g:
            resultado = "musica"
        elif "[24h] outros" in g or "24 horas" in g:
            resultado = "24h"
        elif "infantis" in g:
            resultado = "infantil"
        elif "religiosos" in g:
            resultado = "religiosos"
        elif "documentarios" in g:
            resultado = "documentarios"
        elif "variedades" in g or "reality" in g or "[24h] youtube" in g or "[24h] pegadinhas" in g:
            resultado = "variedades"
        elif "filmes e series" in g or "legendados" in g:
            resultado = "filmes"
        elif "adultos" in g:
            resultado = "adultos"
        else:
            resultado = "outros"
    elif "esport" in g:
        resultado = "esportes"
    elif "noticia" in g:
        resultado = "noticias"
    elif "documentari" in g:
        resultado = "documentarios"
    elif "novela" in g:
        resultado = "novelas"
    elif "anime" in g:
        resultado = "animes"
    elif "infantil" in g or "desenho" in g:
        resultado = "infantil"
    elif "religios" in g:
        resultado = "religiosos"
    elif "musica" in g:
        resultado = "musica"
    elif re.search(r"(show|stand up|programas de tv|reels|shorts)", g):
        resultado = "variedades"
    else:
        resultado = "outros"
    _CACHE_CATEGORIA[grupo] = resultado
    return resultado


def inferir_tipo_stream(url: str) -> str:
    path = urlsplit(url).path.lower()
    if path.endswith(".mpd"):
        return "dash"
    if path.endswith(".ts"):
        return "ts"
    if path.endswith(VIDEO_EXT):
        return "mp4"
    return "hls"


def _is_http(url: str) -> bool:
    return url.startswith("http://") or url.startswith("https://")


def _nome_do_arquivo(url: str) -> str:
    try:
        nome = urlsplit(url).path.rsplit("/", 1)[-1]
    except ValueError:
        return ""
    return nome.rsplit(".", 1)[0].replace("_", " ").replace("-", " ").strip()


def parse_m3u(text: str, base_url: str = "") -> list[dict[str, str]]:
    """Extrai canais (nome, grupo, logo, url) da M3U, com limite de memoria."""
    limite = max(1, int(settings.CATALOG_MAX_CHANNELS))
    text = text.lstrip("\ufeff")
    canais: list[dict[str, str]] = []
    pendente: dict[str, str] | None = None

    for raw in text.splitlines():
        linha = raw.strip().lstrip("\ufeff")
        if not linha or linha.startswith("#EXTM3U"):
            continue
        if linha.startswith("#PLAYLIST:"):
            continue
        if linha.startswith("#EXTINF:"):
            info = linha[len("#EXTINF:") :]
            meta, _, titulo = info.partition(",")
            attrs = {k.lower(): v for k, v in ATTR_RE.findall(meta)}
            logo = attrs.get("tvg-logo", "").strip()
            if logo and base_url and not _is_http(logo) and not logo.startswith("data:"):
                logo = urljoin(base_url, logo)
            pendente = {
                "name": titulo.strip() or attrs.get("tvg-name", "").strip(),
                "group": attrs.get("group-title", "").strip(),
                "logo": logo,
            }
            continue
        if linha.startswith("#EXTGRP:"):
            if pendente is not None:
                pendente["group"] = linha.split(":", 1)[1].strip()
            continue
        if linha.startswith("#"):
            continue

        url = urljoin(base_url, linha) if base_url else linha
        if not _is_http(url):
            continue
        if pendente is None:
            pendente = {"name": "", "group": "", "logo": ""}
        pendente["url"] = url
        pendente["name"] = pendente.get("name") or _nome_do_arquivo(url)
        canais.append(pendente)
        pendente = None
        if len(canais) >= limite:
            logger.info("Catalogo limitado a %s canais (CATALOG_MAX_CHANNELS)", limite)
            break
    return canais


def montar_canais(itens: list[dict[str, str]]) -> list[dict[str, object]]:
    canais: list[dict[str, object]] = []
    for indice, item in enumerate(itens):
        url = item.get("url", "")
        if not url:
            continue
        grupo = (item.get("group") or "").strip()
        nome = (item.get("name") or f"Canal {indice + 1}").strip()
        tipo = inferir_tipo_stream(url)
        ref = _registrar_ref(url)
        canais.append(
            {
                "slug": f"r-{indice}",
                "nome": nome,
                "grupo": grupo,
                "categoria": categorizar_grupo(grupo),
                "aoVivo": tipo in ("hls", "ts", "dash"),
                "streamType": tipo,
                "logo": (item.get("logo") or "").strip(),
                "ref": ref,
            }
        )
    return canais


def _fontes_playlist(subscription: Subscription | None) -> list[tuple[str, str]]:
    fontes: list[tuple[str, str]] = []
    propria = None
    if (
        subscription is not None
        and subscription.provider_playlist_url
        and subscription.provider_revoked_at is None
    ):
        propria = subscription.provider_playlist_url.strip() or None
    if propria:
        fontes.append(("linha do assinante", propria))
    compartilhada = (settings.IPTV_PLAYLIST_URL or "").strip()
    if compartilhada and all(compartilhada != url for _, url in fontes):
        fontes.append(("playlist compartilhada", compartilhada))
    return fontes


async def _baixar_playlist(subscription: Subscription | None) -> bytes | None:
    headers = playlist_headers()
    for rotulo, url in _fontes_playlist(subscription):
        try:
            resultado = await fetch_playlist(
                url,
                headers,
                max_bytes=settings.IPTV_PLAYLIST_MAX_BYTES,
            )
        except Exception as exc:  # noqa: BLE001
            logger.warning("Catalogo: %s falhou (%s)", rotulo, exc.__class__.__name__)
            continue
        if resultado.ok and looks_like_m3u(resultado.content):
            logger.info("Catalogo: %s OK (%s bytes)", rotulo, len(resultado.content))
            return resultado.content
        logger.warning("Catalogo: %s nao entregou M3U", rotulo)
    return None


async def _carregar_bruto(
    db: AsyncSession, subscription: Subscription | None
) -> tuple[bytes, str] | None:
    bruto = await _baixar_playlist(subscription)
    if bruto:
        return bruto, datetime.now(UTC).isoformat()
    try:
        cache = await load_cached_playlist(db)
    except PlaylistCacheError as exc:
        logger.warning("Catalogo: cache invalido (%s)", exc)
        return None
    except Exception as exc:  # noqa: BLE001
        logger.warning("Catalogo: cache indisponivel (%s)", exc.__class__.__name__)
        return None
    if cache is None:
        return None
    conteudo, info = cache
    logger.warning(
        "Catalogo: usando cache de %s (%s bytes)", info.updated_at.isoformat(), len(conteudo)
    )
    return conteudo, info.updated_at.isoformat()


async def get_catalogo(db: AsyncSession, subscription: Subscription | None) -> dict[str, object]:
    """Catalogo magro (sem URLs) com refs opacas para o proxy."""
    global _STATE
    # Catalogo recem-verificado: nao sonda o provedor de novo a cada abertura.
    chave = (subscription.provider_playlist_url or "") if subscription else ""
    verificado = _STATE.get("verificadoEm")
    if (
        _STATE["canais"]
        and _STATE.get("chaveAssinatura") == chave
        and isinstance(verificado, float)
        and time.monotonic() - verificado < CATALOG_RECHECK_SECONDS
    ):
        return {
            "canais": _STATE["canais"],
            "categorias": _STATE["categorias"],
            "atualizadoEm": _STATE["atualizadoEm"],
        }
    carregado = await _carregar_bruto(db, subscription)
    if not carregado:
        return {"canais": [], "categorias": [], "atualizadoEm": "", "erro": "sem_playlist"}
    bruto, atualizado_em = carregado

    sha = hashlib.sha256(bruto).hexdigest()
    async with _LOCK:
        if _STATE["sha"] == sha and _STATE["canais"]:
            _STATE["verificadoEm"] = time.monotonic()
            _STATE["chaveAssinatura"] = chave
            return {
                "canais": _STATE["canais"],
                "categorias": _STATE["categorias"],
                "atualizadoEm": _STATE["atualizadoEm"],
            }
        texto = bruto.decode("utf-8", errors="replace")
        itens = parse_m3u(texto)
        canais = montar_canais(itens)
        _STATE = {
            "sha": sha,
            "canais": canais,
            "categorias": CATEGORIAS if canais else [],
            "atualizadoEm": atualizado_em,
            "verificadoEm": time.monotonic(),
            "chaveAssinatura": chave,
        }
        logger.info("Catalogo montado: %s canais", len(canais))
        return {
            "canais": canais,
            "categorias": _STATE["categorias"],
            "atualizadoEm": _STATE["atualizadoEm"],
        }


async def resolver_ref(db: AsyncSession, ref: str) -> str | None:
    """Resolve a referencia opaca. Reconstroi o mapa se o processo reiniciou."""
    if ref in _REFS:
        return _REFS[ref]
    if ref in _REFS_TEMP:
        return _REFS_TEMP[ref]
    # Primeira chamada apos o boot: monta o catalogo a partir do cache/lista.
    await get_catalogo(db, None)
    return _REFS.get(ref)


def reescrever_manifesto(
    texto: str, base_url: str, token: str, prefixo: str = "/player/proxy"
) -> str:
    """Reescreve um manifesto HLS para os segmentos passarem pelo proxy.

    ``prefixo`` e a URL publica do proxy no backend (ex.:
    ``https://eftv.onrender.com/player/proxy``). Sem ele, o hls.js no GitHub
    Pages tentaria buscar os segmentos na origem errada.
    """
    separador = "&" if "?" in prefixo else "?"

    def url_proxy(url: str) -> str:
        return f"{prefixo}{separador}ref={_registrar_ref_temporaria(url)}&token={token}"

    saida: list[str] = []
    for linha in texto.splitlines():
        if linha.lstrip().startswith("#"):

            def troca(match: re.Match[str]) -> str:
                uri = match.group(2).strip()
                if not uri or uri.startswith("data:"):
                    return match.group(0)
                return match.group(1) + url_proxy(urljoin(base_url, uri)) + match.group(3)

            saida.append(URI_RE.sub(troca, linha))
            continue
        limpa = linha.strip()
        if not limpa:
            saida.append(linha)
            continue
        saida.append(url_proxy(urljoin(base_url, limpa)))
    return "\n".join(saida)
