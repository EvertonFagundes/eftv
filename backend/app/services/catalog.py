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
import io
import logging
import re
import time
import unicodedata
from collections import Counter
from collections.abc import Iterable, Iterator
from datetime import UTC, datetime, timedelta
from functools import lru_cache
from typing import Any
from urllib.parse import urljoin, urlsplit

from jose import jwt
from sqlalchemy.ext.asyncio import AsyncSession

from app.config import settings
from app.models.subscription import Subscription
from app.services.playlist_cache import PlaylistCacheError, clear_memory_cache, load_cached_playlist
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

# Classificacao de tipo igual ao ChannelKind.kt do Android. A ordem importa:
# "Canais | [24H] Series" e canal ao vivo, nao serie.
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
_VOD_EXT = re.compile(r"\.(mkv|mp4|avi|mov|wmv|flv|webm|m4v|3gp|mpg|mpeg)(?:\?|$)", re.IGNORECASE)

# Um unico regex para achar o marcador de episodio. A ordem das alternativas
# preserva a prioridade do SeriesParser.kt do Android.
_SERIES_MARK = re.compile(
    r"(?i)(?:\b[st](?P<s1>\d{1,2})\s*[-_. ]?\s*e(?P<e1>\d{1,4})\b)"
    r"|(?:\b(?P<s2>\d{1,2})x(?P<e2>\d{1,3})\b)"
    r"|(?:\b(?:temporada|temp|season)\s*\.?\s*(?P<s3>\d{1,2})\s*[-,._ ]*\s*"
    r"(?:epis[oó]dio|episode|ep|cap[ií]tulo|cap|e)\s*\.?\s*(?P<e3>\d{1,4})\b)"
    r"|(?:\b(?:epis[oó]dio|episode|ep|cap[ií]tulo|cap)\s*\.?\s*(?P<e4>\d{1,4})\b)"
)
_SEASON_ONLY = re.compile(r"\b(?:temporada|temp|season)\s*\.?\s*(\d{1,2})\b", re.IGNORECASE)
_DASH_NUMBER = re.compile(r"^(.+?)\s+[-–]\s+(\d{1,4})$")
_LEADING_JUNK = re.compile(r"^[\s\-–—_.:|]+")
_TRAILING_JUNK = re.compile(r"[\s\-–—_.:|,(\[]+$")
_TRAILING_YEAR = re.compile(r"\s*[(\[]\s*(?:19|20)\d{2}\s*[)\]]\s*$")
_TRAILING_TAG = re.compile(
    r"(?:\s*\[[^\]]*\]"
    r"|\s*\((?:fhd|hd|sd|4k|uhd|h\.?26[45]|hevc|\d{3,4}p)\)"
    r"|(?:^|\s+)(?:fhd|hd|sd|4k|uhd|h\.?26[45]|hevc|\d{3,4}p))\s*$",
    re.IGNORECASE,
)
_NON_ALNUM = re.compile(r"[^a-z0-9]+")
_ACCENTS = str.maketrans(
    "áàâãäéèêëíìîïóòôõöúùûüçÁÀÂÃÄÉÈÊËÍÌÎÏÓÒÔÕÖÚÙÛÜÇ",
    "aaaaaeeeeiiiiooooouuuucAAAAAEEEEIIIIOOOOOUUUUC",
)


def _sem_acento(texto: str) -> str:
    return re.sub(r"\s+", " ", (texto or "").translate(_ACCENTS).lower()).strip()


def _limpar_titulo(bruto: str) -> str:
    titulo = _LEADING_JUNK.sub("", bruto or "")
    titulo = _TRAILING_JUNK.sub("", titulo)
    titulo = _TRAILING_YEAR.sub("", titulo)
    titulo = _TRAILING_JUNK.sub("", titulo)
    return titulo.strip()


def _limpar_titulo_episodio(bruto: str) -> str:
    titulo = _LEADING_JUNK.sub("", bruto or "")
    for _ in range(3):
        proximo = _TRAILING_TAG.sub("", titulo)
        if proximo == titulo:
            break
        titulo = proximo
    titulo = _TRAILING_JUNK.sub("", titulo).strip()
    return titulo[:90].rstrip() if len(titulo) > 90 else titulo


def chave_serie(titulo: str) -> str:
    """Chave normalizada igual ao SeriesParser.keyOf do Android/web."""
    chave = _NON_ALNUM.sub(" ", _sem_acento(titulo)).strip()
    return chave or _sem_acento(titulo)


def parse_series(nome: str) -> tuple[str, str, int, int, str] | None:
    """Separa serie, temporada e episodio do nome, como o Android.

    Devolve ``(titulo, chave, temporada, episodio, titulo_episodio)`` ou None.
    Item de grupo de serie sem marcador continua solto e tocavel.
    """
    texto = (nome or "").strip()
    if not texto:
        return None

    # Um nome como "4X4 Sob Medida S02E10" tem dois marcadores: "4X4" (que
    # parece 4x4) e "S02E10". O primeiro nao deixa titulo e por isso e
    # descartado; o proximo marcador valido agrupa o episodio corretamente.
    for achado in _SERIES_MARK.finditer(texto):
        grupos = achado.groupdict()
        if grupos.get("s1"):
            temporada, episodio = int(grupos["s1"]), int(grupos["e1"])
        elif grupos.get("s2"):
            temporada, episodio = int(grupos["s2"]), int(grupos["e2"])
        elif grupos.get("s3"):
            temporada, episodio = int(grupos["s3"]), int(grupos["e3"])
        else:
            temporada, episodio = 1, int(grupos["e4"])
        titulo = _limpar_titulo(texto[: achado.start()])
        if not titulo:
            continue
        return (
            titulo,
            chave_serie(titulo),
            temporada,
            episodio,
            _limpar_titulo_episodio(texto[achado.end() :]),
        )

    # "Serie X - Temporada 2" (temporada completa, sem episodio).
    match = _SEASON_ONLY.search(texto)
    if match:
        titulo = _limpar_titulo(texto[: match.start()])
        if titulo:
            return (
                titulo,
                chave_serie(titulo),
                int(match.group(1)),
                0,
                "Temporada completa",
            )

    match = _DASH_NUMBER.match(texto)
    if match:
        titulo = _limpar_titulo(match.group(1))
        if titulo:
            return (titulo, chave_serie(titulo), 1, int(match.group(2)), "")
    return None


def _classificar_grupo(grupo: str) -> str | None:
    """Tipo pelos sinais fortes do grupo (None quando o grupo e ambiguo)."""
    g = _sem_acento(grupo)
    if any(chave in g for chave in LIVE_STRONG):
        return "canal"
    if any(chave in g for chave in SERIES_GROUP):
        return "serie"
    if any(chave in g for chave in MOVIE_GROUP):
        return "filme"
    return None


_TIPO_GRUPO_CACHE: dict[str, str | None] = {}


def _tipo_do_grupo(grupo: str) -> str | None:
    """Cache do tipo por group-title.

    A maioria dos 334k itens pertence a poucos grupos com sinal forte
    ("Canais | ...", "Filmes | ...", "Series | ..."). Evita refazer a
    classificacao e o strip de acento item a item no Render free.
    """
    if grupo not in _TIPO_GRUPO_CACHE:
        _TIPO_GRUPO_CACHE[grupo] = _classificar_grupo(grupo)
    return _TIPO_GRUPO_CACHE[grupo]


def classificar_tipo(grupo: str, nome: str, url: str) -> str:
    """Classifica em canal, filme ou serie (mesma regra do Android)."""
    tipo = _tipo_do_grupo(grupo)
    if tipo is not None:
        return tipo

    g = _sem_acento(grupo)
    n = _sem_acento(nome)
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


def _montar_categorias(canais: list[dict[str, object]]) -> list[dict[str, object]]:
    """Uma categoria por grupo real da playlist (nao uma lista fixa)."""
    contagem = Counter(str(canal.get("grupo") or "Sem categoria") for canal in canais)
    categorias: list[dict[str, object]] = [{"id": "todos", "nome": "Todos", "total": len(canais)}]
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


_LOCK = asyncio.Lock()
_STATE: dict[str, object] = {
    "sha": None,
    "canais": [],
    "series": {},
    "categorias": [],
    "atualizadoEm": "",
    "verificadoEm": 0.0,
    "chaveAssinatura": "",
}
# Evita sondar o provedor a cada abertura do app quando o catalogo ja esta
# montado. Com o catalogo completo (300k+ itens) a montagem e cara; 6 horas
# alinham com o cache do PWA e aliviam o Render free.
CATALOG_RECHECK_SECONDS = 6 * 3600
_REFS: dict[str, str] = {}
# Segmentos/manifestos filhos: mudam a cada bloco no ao vivo. Ficam num mapa
# separado e limitado para nao crescer sem parar numa instancia de 512 MB.
_REFS_TEMP: dict[str, str] = {}
MAX_REFS_TEMP = 100_000
_CACHE_CATEGORIA: dict[str, str] = {}
_BUILDING = False
_LOADING = False


def limpar_cache() -> None:
    """Limpa o catalogo em memoria (testes e troca de playlist)."""
    global _BUILDING, _LOADING
    _BUILDING = False
    _LOADING = False
    _STATE["sha"] = None
    _STATE["canais"] = []
    _STATE["series"] = {}
    _STATE["categorias"] = []
    _STATE["atualizadoEm"] = ""
    _STATE["verificadoEm"] = 0.0
    _STATE["chaveAssinatura"] = ""
    _REFS.clear()
    _REFS_TEMP.clear()
    _CACHE_CATEGORIA.clear()
    _TIPO_GRUPO_CACHE.clear()
    normalizar_grupo.cache_clear()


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


@lru_cache(maxsize=8192)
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


def iter_m3u(source: str | bytes, base_url: str = "") -> Iterator[dict[str, str]]:
    """Gera os itens da M3U sem manter a lista inteira na memoria.

    Aceita o texto ou os bytes crus: com bytes, a leitura e feita linha a
    linha, sem decodificar os ~80 MB de uma vez (o Render free tem 512 MB).
    """
    limite = max(1, int(settings.CATALOG_MAX_CHANNELS))
    total = 0
    pendente: dict[str, str] | None = None
    if isinstance(source, bytes):
        linhas: Iterator[str] = io.TextIOWrapper(
            io.BytesIO(source), encoding="utf-8", errors="replace"
        )
    else:
        texto = source[1:] if source.startswith("\ufeff") else source
        linhas = io.StringIO(texto)

    for raw in linhas:
        linha = raw.strip().lstrip("\ufeff")
        if not linha or linha.startswith("#EXTM3U") or linha.startswith("#PLAYLIST:"):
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
        yield pendente
        total += 1
        pendente = None
        if total >= limite:
            logger.info("Catalogo limitado a %s canais (CATALOG_MAX_CHANNELS)", limite)
            return


def parse_m3u(text: str, base_url: str = "") -> list[dict[str, str]]:
    """Extrai canais (nome, grupo, logo, url) da M3U, com limite de memoria."""
    return list(iter_m3u(text, base_url))


def montar_catalogo(
    itens: Iterable[dict[str, str]],
) -> tuple[
    list[dict[str, object]],
    dict[str, dict[str, Any]],
    list[dict[str, object]],
    dict[str, str],
]:
    """Monta o catalogo agrupado: canais/filmes soltos, series e categorias.

    Cada serie vira **um** card (sem os episodios no payload). Os episodios
    ficam no indice ``series`` e sao entregues sob demanda por
    ``/player/series``. O mesmo vale para as categorias: uma por grupo real
    da playlist, como a tela de categorias do Android.
    """
    canais: list[dict[str, object]] = []
    series: dict[str, dict[str, Any]] = {}
    refs: dict[str, str] = {}
    total = 0
    por_tipo: dict[str, int] = {}

    for item in itens:
        url = item.get("url", "")
        if not url:
            continue
        total += 1
        grupo = (item.get("group") or "").strip()
        nome = (item.get("name") or f"Canal {total}").strip()
        tipo = classificar_tipo(grupo, nome, url)
        por_tipo[tipo] = por_tipo.get(tipo, 0) + 1
        tipo_stream = inferir_tipo_stream(url)
        ref = url_ref(url)
        refs.setdefault(ref, url)
        logo = (item.get("logo") or "").strip()

        if tipo == "serie":
            info = parse_series(nome)
            if info is not None:
                titulo, chave, temporada, episodio, _titulo_episodio = info
                serie = series.get(chave)
                if serie is None:
                    serie = {
                        "title": titulo,
                        "group": grupo,
                        "logo": logo,
                        "eps": {},
                        "seen": set(),
                    }
                    series[chave] = serie
                elif not serie["logo"] and logo:
                    serie["logo"] = logo

                chave_episodio = (temporada, episodio)
                vistos = serie["seen"]
                if chave_episodio not in vistos:  # type: ignore[operator]
                    vistos.add(chave_episodio)  # type: ignore[attr-defined]
                    # Sem o titulo do episodio: economiza ~60 MB no Render free
                    # e o app mostra "T1 E1" quando nao ha nome.
                    serie["eps"][chave_episodio] = (  # type: ignore[index]
                        temporada,
                        episodio,
                        ref,
                        tipo_stream,
                    )
                continue

        canais.append(
            {
                "slug": f"r-{total}",
                "nome": nome,
                "grupo": grupo,
                "categoria": "g:" + normalizar_grupo(grupo),
                "tipo": tipo,
                "aoVivo": tipo == "canal",
                "streamType": tipo_stream,
                "logo": logo,
                "ref": ref,
            }
        )

    for chave, serie in series.items():
        episodios = sorted(serie["eps"].values())
        canais.append(
            {
                "slug": "s" + hashlib.sha256(chave.encode("utf-8")).hexdigest()[:10],
                "nome": serie["title"],
                "grupo": serie["group"],
                "categoria": "g:" + normalizar_grupo(str(serie["group"])),
                "tipo": "serie",
                "aoVivo": False,
                "streamType": "hls",
                "logo": serie["logo"],
                "serieKey": chave,
                "totalEpisodios": len(episodios),
                "temporadas": len({episodio[0] for episodio in episodios}),
            }
        )
        serie["eps"] = episodios
        serie.pop("seen", None)

    _registrar_resumo(total, por_tipo)
    return canais, series, _montar_categorias(canais), refs


_RESUMO: dict[str, object] = {"itens": 0, "por_tipo": {}}


def _registrar_resumo(total: int, por_tipo: dict[str, int]) -> None:
    """Guarda o total processado para o diagnostico do painel admin."""
    _RESUMO["itens"] = total
    _RESUMO["por_tipo"] = dict(por_tipo)


def resumo_catalogo() -> dict[str, object]:
    """Contagens do catalogo atual (sem nomes nem URLs do provedor)."""
    canais = _STATE.get("canais") or []
    series = _STATE.get("series") or {}
    categorias = _STATE.get("categorias") or []

    episodios = 0
    if isinstance(series, dict):
        for serie in series.values():
            eps = serie.get("eps") if isinstance(serie, dict) else None
            if isinstance(eps, list):
                episodios += len(eps)

    soltos = 0
    if isinstance(canais, list):
        soltos = sum(
            1
            for card in canais
            if isinstance(card, dict) and card.get("tipo") == "serie" and not card.get("serieKey")
        )

    return {
        "itens": _RESUMO.get("itens", 0),
        "cards": len(canais) if isinstance(canais, list) else 0,
        "series": len(series) if isinstance(series, dict) else 0,
        "episodios": episodios,
        "episodios_soltos": soltos,
        "categorias": max(0, len(categorias) - 1) if isinstance(categorias, list) else 0,
        "por_tipo": _RESUMO.get("por_tipo", {}),
        "atualizado_em": _STATE.get("atualizadoEm") or "",
        "montado": bool(canais),
    }


def montar_canais(itens: Iterable[dict[str, str]]) -> list[dict[str, object]]:
    """Compatibilidade: devolve os cards de topo e atualiza o indice."""
    canais, series, categorias, refs = montar_catalogo(itens)
    _STATE["canais"] = canais
    _STATE["series"] = series
    _STATE["categorias"] = categorias
    _REFS.update(refs)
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


def _resposta_catalogo() -> dict[str, object]:
    """Payload do catalogo atual (sem expor URLs do provedor)."""
    return {
        "canais": _STATE["canais"],
        "categorias": _STATE["categorias"],
        "atualizadoEm": _STATE["atualizadoEm"],
    }


async def get_catalogo(db: AsyncSession, subscription: Subscription | None) -> dict[str, object]:
    """Catalogo magro (sem URLs) com refs opacas para o proxy.

    As series viram um unico card e os episodios ficam no indice interno. A
    montagem roda numa thread para nao travar o event loop do Render free.
    """
    global _STATE, _BUILDING, _LOADING, _REFS
    # Catalogo recem-verificado: nao sonda o provedor de novo a cada abertura.
    chave = (subscription.provider_playlist_url or "") if subscription else ""
    verificado = _STATE.get("verificadoEm")
    if (
        _STATE["canais"]
        and _STATE.get("chaveAssinatura") == chave
        and isinstance(verificado, float)
        and time.monotonic() - verificado < CATALOG_RECHECK_SECONDS
    ):
        return _resposta_catalogo()
    # O aquecimento no boot pode estar baixando/montando o catalogo completo.
    # Melhor responder rapido do que segurar o primeiro request por minutos.
    if not _STATE["canais"] and (_BUILDING or _LOADING):
        return {"canais": [], "categorias": [], "atualizadoEm": "", "erro": "montando"}
    primeira_carga = not _STATE["canais"]
    if primeira_carga:
        _LOADING = True
    try:
        carregado = await _carregar_bruto(db, subscription)
    finally:
        if primeira_carga:
            _LOADING = False
    if not carregado:
        return {"canais": [], "categorias": [], "atualizadoEm": "", "erro": "sem_playlist"}
    bruto, atualizado_em = carregado

    sha = hashlib.sha256(bruto).hexdigest()
    async with _LOCK:
        if _STATE["sha"] == sha and _STATE["canais"]:
            _STATE["verificadoEm"] = time.monotonic()
            _STATE["chaveAssinatura"] = chave
            return _resposta_catalogo()
        if not _STATE["canais"] and _BUILDING:
            return {"canais": [], "categorias": [], "atualizadoEm": "", "erro": "montando"}
        _BUILDING = True
        try:
            canais, series, categorias, refs = await asyncio.to_thread(
                montar_catalogo, iter_m3u(bruto)
            )
        finally:
            _BUILDING = False
        _REFS = refs
        _STATE = {
            "sha": sha,
            "canais": canais,
            "series": series,
            "categorias": categorias,
            "atualizadoEm": atualizado_em,
            "verificadoEm": time.monotonic(),
            "chaveAssinatura": chave,
        }
        resumo = resumo_catalogo()
        logger.info(
            "Catalogo montado: %s itens -> %s cards (%s series, %s episodios, %s soltos), %s grupos",
            resumo["itens"],
            resumo["cards"],
            resumo["series"],
            resumo["episodios"],
            resumo["episodios_soltos"],
            resumo["categorias"],
        )
        # O catalogo agrupado ja tem tudo o que o PWA precisa. Libera os ~80 MB
        # da M3U crua para o Render free nao operar no limite de memoria; o
        # /playlist-text volta a carregar do banco quando o app pedir.
        clear_memory_cache()
        return _resposta_catalogo()


def get_serie(serie_key: str) -> dict[str, object] | None:
    """Episodios de uma serie ja montada (chave = chave_serie do Android)."""
    series = _STATE.get("series") or {}
    if not isinstance(series, dict):
        return None
    serie = series.get(serie_key)
    return serie if isinstance(serie, dict) else None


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
