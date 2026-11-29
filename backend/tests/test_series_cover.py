# tests/test_series_cover.py - Capa de serie (IMDb/TVMaze) igual ao Android
import asyncio

import pytest

from app.routes import app_client
from app.services import series_cover


def imdb_item(
    title: str,
    *,
    kind: str = "TV series",
    image: str | None = "https://m.media-amazon.com/images/M/abc.jpg",
) -> dict:
    if "mini" in kind.lower():
        qid = "tvMiniSeries"
    elif "series" in kind.lower():
        qid = "tvSeries"
    else:
        qid = "movie"
    payload = {"l": title, "q": kind, "qid": qid}
    if image is not None:
        payload["i"] = {"imageUrl": image}
    return payload


def tvmaze_item(
    title: str,
    *,
    image: str | None = "https://static.tvmaze.com/uploads/images/original/abc.jpg",
) -> dict:
    show = {"name": title}
    if image is not None:
        show["image"] = {"original": image, "medium": image}
    return {"show": show}


def test_parse_imdb_escolhe_serie_com_melhor_titulo():
    payload = {
        "d": [
            imdb_item("Round 6"),
            imdb_item("Round 6: O Desafio"),
            imdb_item("Round 6", kind="movie"),
        ]
    }

    assert (
        series_cover.parse_imdb(payload, "Round 6") == "https://m.media-amazon.com/images/M/abc.jpg"
    )


def test_parse_imdb_aceita_titulo_traduzido_com_score_zero():
    """O IMDb sugere "Wednesday" para "Wandinha"; a relevancia vale."""
    payload = {"d": [imdb_item("Wednesday")]}

    assert series_cover.parse_imdb(payload, "Wandinha") is not None


def test_parse_imdb_ignora_filme_sem_imagem_e_http():
    payload = {
        "d": [
            imdb_item("Round 6", kind="movie"),
            imdb_item("Round 6", image=None),
            imdb_item("Round 6", image="http://inseguro/imagem.jpg"),
        ]
    }

    assert series_cover.parse_imdb(payload, "Round 6") is None


def test_parse_imdb_rejeita_casamento_fraco_com_varios_resultados():
    """Score entre 1 e 19 com mais de um resultado nao pode escolher no chute."""
    payload = {
        "d": [
            imdb_item("Alpha Beta Gamma Delta Epsilon"),
            imdb_item("Zeta Eta Theta Beta Iota"),
        ]
    }

    assert series_cover.parse_imdb(payload, "Kappa Lambda Beta Mu Nu") is None


def test_parse_tvmaze_aceita_unico_resultado():
    assert series_cover.parse_tvmaze([tvmaze_item("Wednesday")], "Wandinha")


def test_parse_tvmaze_rejeita_casamento_fraco_com_varios_resultados():
    payload = [tvmaze_item("Programa Holandes"), tvmaze_item("Outra Serie")]

    assert series_cover.parse_tvmaze(payload, "Round 6") is None


def test_parse_tvmaze_ignora_sem_imagem():
    assert series_cover.parse_tvmaze([tvmaze_item("Round 6", image=None)], "Round 6") is None


async def test_fetch_series_cover_cacheia_sucesso(monkeypatch):
    chamadas = 0

    async def fake_remote(title: str) -> str | None:
        nonlocal chamadas
        chamadas += 1
        return "https://exemplo/capa.jpg"

    monkeypatch.setattr(series_cover, "_fetch_remote", fake_remote)
    monkeypatch.setattr(series_cover, "_cache", {})
    monkeypatch.setattr(series_cover, "_inflight", {})

    assert await series_cover.fetch_series_cover("Round 6") == "https://exemplo/capa.jpg"
    assert await series_cover.fetch_series_cover("  round   6  ") == "https://exemplo/capa.jpg"
    assert chamadas == 1


async def test_fetch_series_cover_cacheia_sem_capa(monkeypatch):
    chamadas = 0

    async def fake_remote(title: str) -> str | None:
        nonlocal chamadas
        chamadas += 1
        return None

    monkeypatch.setattr(series_cover, "_fetch_remote", fake_remote)
    monkeypatch.setattr(series_cover, "_cache", {})
    monkeypatch.setattr(series_cover, "_inflight", {})

    assert await series_cover.fetch_series_cover("Serie Inexistente") is None
    assert await series_cover.fetch_series_cover("Serie Inexistente") is None
    assert chamadas == 1


async def test_fetch_series_cover_deduplica_buscas_simultaneas(monkeypatch):
    chamadas = 0

    async def fake_remote(title: str) -> str | None:
        nonlocal chamadas
        chamadas += 1
        return "https://exemplo/capa.jpg"

    monkeypatch.setattr(series_cover, "_fetch_remote", fake_remote)
    monkeypatch.setattr(series_cover, "_cache", {})
    monkeypatch.setattr(series_cover, "_inflight", {})

    resultados = await asyncio.gather(
        series_cover.fetch_series_cover("Round 6"),
        series_cover.fetch_series_cover("Round 6"),
        series_cover.fetch_series_cover("Round 6"),
    )

    assert resultados == ["https://exemplo/capa.jpg"] * 3
    assert chamadas == 1


async def test_rota_devolve_capa(monkeypatch):
    async def fake_cover(title: str) -> str | None:
        assert title == "Round 6"
        return "https://exemplo/capa.jpg"

    monkeypatch.setattr(app_client, "fetch_series_cover", fake_cover)

    resposta = await app_client.series_cover("Round 6")

    assert resposta.cover_url == "https://exemplo/capa.jpg"


async def test_rota_devolve_null_sem_capa(monkeypatch):
    async def fake_cover(title: str) -> str | None:
        return None

    monkeypatch.setattr(app_client, "fetch_series_cover", fake_cover)

    resposta = await app_client.series_cover("Serie Inexistente")

    assert resposta.cover_url is None


@pytest.mark.parametrize(
    ("query", "title", "esperado"),
    [
        ("round 6", "round 6", 100),
        ("round 6", "round 6 o desafio", 90),
        ("round 6 o desafio", "round 6", 80),
        ("011ze", "o11ce", 20),
        ("", "round 6", 0),
    ],
)
def test_score_segue_regras_do_android(query, title, esperado):
    assert series_cover._score(query, title) == esperado
