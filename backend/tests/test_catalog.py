"""Catalogo sem URLs e proxy de streams do PWA publicado."""

from datetime import UTC, datetime, timedelta

import pytest
from fastapi import FastAPI, HTTPException, status
from fastapi.testclient import TestClient

from app.database import get_db
from app.routes import player
from app.routes.player import router
from app.security.dependencies import get_current_active_subscription
from app.services import catalog

DEVICE_HEADERS = {"X-Device-Id": "test-device-0001"}

PLAYLIST = """#EXTM3U
#EXTINF:-1 tvg-logo="https://cdn.example/globo.png" group-title="Canais | Abertos",Globo
https://provider.example/live/globo.m3u8
#EXTINF:-1 group-title="Filmes | Ação",John Wick 4
https://provider.example/movie/123.mp4
#EXTINF:-1 group-title="Séries | Drama",The Walking Dead S01E01
https://provider.example/serie/1.mkv
"""


class FakeSubscription:
    id = "sub-1"
    user_id = "user-1"
    status = "active"
    current_period_end = datetime.now(UTC) + timedelta(days=20)
    provider_playlist_url = None
    provider_revoked_at = None


async def fake_db():
    yield object()


def build_client() -> TestClient:
    app = FastAPI()
    app.include_router(router)
    app.dependency_overrides[get_current_active_subscription] = FakeSubscription
    app.dependency_overrides[get_db] = fake_db
    return TestClient(app)


@pytest.fixture(autouse=True)
def limpar_catalogo():
    catalog.limpar_cache()
    yield
    catalog.limpar_cache()


def test_parse_m3u_extrai_canais():
    itens = catalog.parse_m3u(PLAYLIST)

    assert len(itens) == 3
    assert itens[0]["name"] == "Globo"
    assert itens[0]["group"] == "Canais | Abertos"
    assert itens[0]["logo"] == "https://cdn.example/globo.png"
    assert itens[0]["url"] == "https://provider.example/live/globo.m3u8"


def test_catalogo_nao_expoe_url_e_usa_ref_estavel():
    canais = catalog.montar_canais(catalog.parse_m3u(PLAYLIST))

    assert len(canais) == 3
    assert all("url" not in canal for canal in canais)
    assert all(canal["ref"] for canal in canais)
    assert canais[0]["categoria"] == "abertos"
    assert canais[0]["aoVivo"] is True
    assert canais[1]["categoria"] == "filmes"
    assert canais[1]["streamType"] == "mp4"
    assert canais[2]["categoria"] == "series"

    # A ref e estavel e resolve de volta no servidor.
    assert catalog.url_ref("https://provider.example/live/globo.m3u8") == canais[0]["ref"]
    assert catalog._REFS[canais[0]["ref"]] == "https://provider.example/live/globo.m3u8"


def test_categorizar_grupo():
    assert catalog.categorizar_grupo("Canais | Esportes") == "esportes"
    assert catalog.categorizar_grupo("Filmes | Infantil") == "infantil"
    assert catalog.categorizar_grupo("Séries | Crunchyroll") == "animes"
    assert catalog.categorizar_grupo("") == "outros"


def test_token_do_catalogo_so_abre_o_proxy():
    from app.services.auth_service import decode_token

    token, expira = catalog.create_stream_token("user-1")

    payload = decode_token(token)
    assert payload is not None
    assert payload["type"] == "stream"
    assert payload["scope"] == "catalog"
    assert payload["sub"] == "user-1"
    assert expira > datetime.now(UTC).timestamp()


def test_reescrever_manifesto_usa_prefixo_absoluto():
    manifesto = (
        "#EXTM3U\n"
        "#EXT-X-STREAM-INF:BANDWIDTH=800000\n"
        "720p/index.m3u8\n"
        "#EXTINF:6.0,\n"
        "segmento-1.ts\n"
    )

    saida = catalog.reescrever_manifesto(
        manifesto,
        "https://provider.example/live/globo.m3u8",
        "token-teste",
        "https://eftv.onrender.com/player/proxy",
    )

    assert "https://eftv.onrender.com/player/proxy?ref=" in saida
    assert "&token=token-teste" in saida
    assert "720p/index.m3u8" not in saida
    assert "segmento-1.ts" not in saida
    assert saida.startswith("#EXTM3U")


def test_catalogo_render_devolve_canais_sem_url(monkeypatch):
    async def fake_catalogo(db, subscription):
        return {
            "canais": catalog.montar_canais(catalog.parse_m3u(PLAYLIST)),
            "categorias": catalog.CATEGORIAS,
            "atualizadoEm": "2026-11-29T02:44:59+00:00",
        }

    monkeypatch.setattr(catalog, "get_catalogo", fake_catalogo)

    response = build_client().get("/player/catalogo", headers=DEVICE_HEADERS)

    assert response.status_code == status.HTTP_200_OK
    body = response.json()
    assert len(body["canais"]) == 3
    assert body["atualizadoEm"] == "2026-11-29T02:44:59+00:00"
    assert body["streamToken"]
    assert body["proxy"].endswith("/player/proxy")
    assert all("url" not in canal for canal in body["canais"])


def test_catalogo_vazio_responde_503(monkeypatch):
    async def sem_canais(db, subscription):
        return {"canais": [], "categorias": [], "atualizadoEm": "", "erro": "sem_playlist"}

    monkeypatch.setattr(catalog, "get_catalogo", sem_canais)

    response = build_client().get("/player/catalogo", headers=DEVICE_HEADERS)

    assert response.status_code == status.HTTP_503_SERVICE_UNAVAILABLE


def test_catalogo_exige_assinatura_ativa():
    app = FastAPI()
    app.include_router(router)

    def deny():
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Assinatura expirada")

    app.dependency_overrides[get_current_active_subscription] = deny
    app.dependency_overrides[get_db] = fake_db

    response = TestClient(app).get("/player/catalogo", headers=DEVICE_HEADERS)

    assert response.status_code == status.HTTP_403_FORBIDDEN


def test_proxy_rejeita_token_invalido():
    response = build_client().get("/player/proxy", params={"ref": "a" * 32, "token": "invalido"})

    assert response.status_code == status.HTTP_401_UNAUTHORIZED


def test_proxy_resolve_ref_e_reescreve_manifesto(monkeypatch):
    url = "https://provider.example/live/globo.m3u8"
    ref = catalog._registrar_ref(url)

    async def resolver(db, pedido):
        return catalog._REFS.get(pedido)

    monkeypatch.setattr(catalog, "resolver_ref", resolver)

    class FakeUpstream:
        status_code = 200
        url = "https://provider.example/live/globo.m3u8"
        headers = {"content-type": "application/vnd.apple.mpegurl"}

        async def aread(self):
            return b"#EXTM3U\n#EXTINF:6.0,\nsegmento-1.ts\n"

        async def aclose(self):
            return None

    class FakeClient:
        def __init__(self, *args, **kwargs):
            pass

        def build_request(self, method, target, headers=None):
            return {"method": method, "url": target, "headers": headers}

        async def send(self, request, stream=False):
            assert request["url"] == url
            return FakeUpstream()

        async def aclose(self):
            return None

    monkeypatch.setattr(player.httpx, "AsyncClient", FakeClient)

    token, _ = catalog.create_stream_token("user-1")
    response = build_client().get("/player/proxy", params={"ref": ref, "token": token})

    assert response.status_code == status.HTTP_200_OK
    texto = response.text
    assert "http://testserver/player/proxy?ref=" in texto
    assert "segmento-1.ts" not in texto
    assert response.headers["content-type"].startswith("application/vnd.apple.mpegurl")


def test_proxy_ref_desconhecida_responde_404(monkeypatch):
    async def resolver(db, pedido):
        return None

    monkeypatch.setattr(catalog, "resolver_ref", resolver)

    token, _ = catalog.create_stream_token("user-1")
    response = build_client().get("/player/proxy", params={"ref": "b" * 32, "token": token})

    assert response.status_code == status.HTTP_404_NOT_FOUND
