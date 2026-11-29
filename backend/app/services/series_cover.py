"""Capa de serie por titulo, igual ao app Android.

O logo da playlist costuma apontar para uma imagem aleatoria/trocada. O app
Android ignora esse logo para series e busca a capa em APIs publicas: primeiro
o endpoint de sugestoes do IMDb (melhor cobertura para titulos brasileiros,
novelas e doramas) e, se nao houver resultado, o TVMaze.

O navegador nao consegue chamar o IMDb direto por causa do CORS, entao o PWA
usa este endpoint do backend. O resultado fica em cache em memoria: sucesso por
24 h e "sem capa" por 6 h.
"""

from __future__ import annotations

import asyncio
import logging
import time
import unicodedata
from urllib.parse import quote

import httpx

logger = logging.getLogger(__name__)

IMDB_URL = "https://v3.sg.media-imdb.com/suggestion/x/{query}.json"
TVMAZE_URL = "https://api.tvmaze.com/search/shows?q={query}"
SUCCESS_TTL_SECONDS = 24 * 60 * 60
FAILURE_TTL_SECONDS = 6 * 60 * 60
MAX_TITLE_LENGTH = 200
REQUEST_TIMEOUT_SECONDS = 7.0

_cache: dict[str, tuple[str | None, float]] = {}
_inflight: dict[str, asyncio.Task[str | None]] = {}


def _normalize(value: str) -> str:
    """Minusculas, sem acentos e so letras/numeros separados por espaco."""
    decomposto = unicodedata.normalize("NFD", value or "")
    sem_acento = "".join(ch for ch in decomposto if not unicodedata.combining(ch))
    apenas = "".join(ch if ch.isalnum() else " " for ch in sem_acento.lower())
    return " ".join(apenas.split())


def _levenshtein(a: str, b: str) -> int:
    anterior = list(range(len(b) + 1))
    atual = [0] * (len(b) + 1)
    for i in range(1, len(a) + 1):
        atual[0] = i
        for j in range(1, len(b) + 1):
            custo = 0 if a[i - 1] == b[j - 1] else 1
            atual[j] = min(atual[j - 1] + 1, anterior[j] + 1, anterior[j - 1] + custo)
        anterior, atual = atual, anterior
    return anterior[len(b)]


def _score(query: str, title: str) -> int:
    """Mesma pontuacao do app Android (ver SeriesCoverFetcher.kt)."""
    if not query or not title:
        return 0
    if query == title:
        return 100
    if query in title:
        return 90
    if title in query:
        return 80

    q_lista = [token for token in query.split(" ") if len(token) > 1]
    t_lista = [token for token in title.split(" ") if len(token) > 1]
    if not q_lista or not t_lista:
        return 0

    q_tokens = set(q_lista)
    t_tokens = set(t_lista)
    comum = len(q_tokens & t_tokens)
    uniao = len(q_tokens | t_tokens)
    resultado = int(comum / uniao * 80)

    # Prefixos de provedor (007, O11CE, 011ZE...) costumam virar o primeiro
    # token do titulo oficial.
    q_primeiro = q_lista[0]
    t_primeiro = t_lista[0]
    if q_primeiro == t_primeiro:
        resultado += 25
    elif (
        any(ch.isdigit() for ch in q_primeiro)
        and any(ch.isdigit() for ch in t_primeiro)
        and _levenshtein(q_primeiro, t_primeiro) <= 2
    ):
        resultado += 20
    return resultado


def _melhor(candidatos: list[tuple[int, str]], *, aceitar_zero: bool) -> str | None:
    if not candidatos:
        return None
    melhor = max(candidatos, key=lambda item: item[0])
    if melhor[0] >= 20 or len(candidatos) == 1 or (aceitar_zero and melhor[0] == 0):
        return melhor[1]
    return None


def parse_imdb(payload: object, name: str) -> str | None:
    """Extrai a capa da serie no JSON de sugestoes do IMDb."""
    if not isinstance(payload, dict):
        return None
    itens = payload.get("d")
    if not isinstance(itens, list):
        return None

    query = _normalize(name)
    if not query:
        return None

    candidatos: list[tuple[int, str]] = []
    for item in itens:
        if not isinstance(item, dict):
            continue
        tipo = f"{item.get('q', '')} {item.get('qid', '')}".lower()
        if not any(
            marcador in tipo for marcador in ("tv series", "tv mini", "tvseries", "tvminiseries")
        ):
            continue
        imagem = item.get("i")
        if not isinstance(imagem, dict):
            continue
        url = str(imagem.get("imageUrl") or "").strip()
        if not url.startswith("https://"):
            continue
        titulo = _normalize(str(item.get("l") or ""))
        candidatos.append((_score(query, titulo), url))

    # O IMDb devolve resultados por relevancia; score 0 ainda vale quando e o
    # proprio IMDb que esta sugerindo (titulos traduzidos como "Wandinha").
    return _melhor(candidatos, aceitar_zero=True)


def parse_tvmaze(payload: object, name: str) -> str | None:
    """Extrai a capa da serie no JSON de busca do TVMaze."""
    if not isinstance(payload, list):
        return None

    query = _normalize(name)
    if not query:
        return None

    candidatos: list[tuple[int, str]] = []
    for entrada in payload:
        if not isinstance(entrada, dict):
            continue
        show = entrada.get("show")
        if not isinstance(show, dict):
            continue
        imagem = show.get("image")
        if not isinstance(imagem, dict):
            continue
        url = str(imagem.get("original") or imagem.get("medium") or "").strip()
        if not url.startswith("https://"):
            continue
        titulo = _normalize(str(show.get("name") or ""))
        candidatos.append((_score(query, titulo), url))

    return _melhor(candidatos, aceitar_zero=False)


async def _fetch_imdb(client: httpx.AsyncClient, title: str) -> str | None:
    url = IMDB_URL.format(query=quote(title, safe=""))
    try:
        response = await client.get(
            url,
            headers={
                "Accept": "application/json",
                "User-Agent": "Mozilla/5.0 (Linux; Android)",
            },
        )
        if response.status_code != 200:
            return None
        return parse_imdb(response.json(), title)
    except Exception as exc:  # noqa: BLE001 - fallback para o TVMaze
        logger.info("Falha ao consultar capa no IMDb (%s)", exc.__class__.__name__)
        return None


async def _fetch_tvmaze(client: httpx.AsyncClient, title: str) -> str | None:
    url = TVMAZE_URL.format(query=quote(title, safe=""))
    try:
        response = await client.get(url, headers={"Accept": "application/json"})
        if response.status_code != 200:
            return None
        return parse_tvmaze(response.json(), title)
    except Exception as exc:  # noqa: BLE001 - sem capa e o resultado valido
        logger.info("Falha ao consultar capa no TVMaze (%s)", exc.__class__.__name__)
        return None


async def _fetch_remote(title: str) -> str | None:
    async with httpx.AsyncClient(
        timeout=REQUEST_TIMEOUT_SECONDS,
        follow_redirects=True,
    ) as client:
        capa = await _fetch_imdb(client, title)
        if capa:
            return capa
        return await _fetch_tvmaze(client, title)


async def _fetch_and_cache(key: str, title: str) -> str | None:
    capa = await _fetch_remote(title)
    ttl = SUCCESS_TTL_SECONDS if capa else FAILURE_TTL_SECONDS
    _cache[key] = (capa, time.monotonic() + ttl)
    return capa


async def fetch_series_cover(title: str) -> str | None:
    """Capa da serie pelo titulo, com cache e uma unica busca por titulo."""
    query = " ".join(str(title or "").split())[:MAX_TITLE_LENGTH]
    key = _normalize(query)
    if not key:
        return None

    agora = time.monotonic()
    em_cache = _cache.get(key)
    if em_cache is not None and em_cache[1] > agora:
        return em_cache[0]

    tarefa = _inflight.get(key)
    criada = tarefa is None
    if tarefa is None:
        tarefa = asyncio.create_task(_fetch_and_cache(key, query))
        _inflight[key] = tarefa
    try:
        return await tarefa
    finally:
        if criada and _inflight.get(key) is tarefa:
            _inflight.pop(key, None)
