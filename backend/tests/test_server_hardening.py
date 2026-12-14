# tests/test_server_hardening.py - Proxy local e mascaramento de URLs
import http.client
import importlib.util
import json
import socket
import threading
import urllib.error
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest

SERVER_PATH = Path(__file__).resolve().parents[2] / "server.py"
spec = importlib.util.spec_from_file_location("eftv_server", SERVER_PATH)
server = importlib.util.module_from_spec(spec)
spec.loader.exec_module(server)


def test_playlist_url_is_masked_for_the_api():
    """A URL da playlist e uma credencial: nao pode sair crua na API."""
    masked = server.mascarar_url(
        "http://cliente:segredo@provedor.example/live/u/p/1.ts?username=abc&password=xyz&x=1"
    )

    assert "segredo" not in masked
    assert "cliente:" not in masked
    assert "abc" not in masked
    assert "xyz" not in masked
    assert "provedor.example" in masked
    assert masked.endswith("x=1")


def test_playlist_summary_uses_the_masked_url():
    summary = server.summarize(
        {
            "id": "1",
            "name": "Minha lista",
            "url": "http://user:pass@provedor.example/list.m3u?token=abc",
            "channels": [],
        }
    )

    assert "pass" not in summary["url"]
    assert "abc" not in summary["url"]


def test_proxy_blocks_loopback_and_private_targets():
    assert server.proxy_alvo_permitido("http://127.0.0.1:8124/admin") is False
    assert server.proxy_alvo_permitido("http://10.0.0.5/canal") is False
    assert server.proxy_alvo_permitido("http://169.254.169.254/latest/meta-data") is False
    assert server.proxy_alvo_permitido("http://localhost:8080/") is False


def test_host_publico_extra_para_tunel(monkeypatch):
    """O tunel Cloudflare manda um Host publico; so passa se liberado."""
    assert server.host_local_permitido("localhost") is True
    assert server.host_local_permitido("192.168.0.10") is True
    assert server.host_local_permitido("evil.example") is False
    assert server.host_local_permitido("8.8.8.8") is False

    monkeypatch.setattr(server, "HOSTS_EXTRAS", ("abc.trycloudflare.com",))
    assert server.host_local_permitido("abc.trycloudflare.com") is True


def test_proxy_allows_a_public_host(monkeypatch):
    def fake_getaddrinfo(host, port, *args, **kwargs):
        return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", 0))]

    monkeypatch.setattr(server.socket, "getaddrinfo", fake_getaddrinfo)

    assert server.proxy_alvo_permitido("https://provedor.example/live.m3u8") is True


@pytest.mark.parametrize(
    "url",
    ["file:///etc/passwd", "ftp://provedor.example/x", "javascript:alert(1)"],
)
def test_proxy_rejects_non_http_schemes(url):
    assert server.proxy_alvo_permitido(url) is False


def test_arquivos_locais_sensiveis_nao_sao_servidos(monkeypatch, tmp_path):
    """Um tunel publico nao pode entregar playlists.json nem .git/local.properties."""
    dados = tmp_path / "data"
    dados.mkdir()
    (dados / "playlists.json").write_text('{"url": "http://user:pass@example/x"}', encoding="utf-8")
    android = tmp_path / "android"
    android.mkdir()
    (android / "local.properties").write_text("sdk.dir=C:\\Android\n", encoding="utf-8")
    backend = tmp_path / "backend"
    backend.mkdir()
    (backend / ".env").write_text("SECRET=1\n", encoding="utf-8")
    git = tmp_path / ".git"
    git.mkdir()
    (git / "config").write_text("[remote]\n", encoding="utf-8")
    (tmp_path / "index.html").write_text("<!doctype html><title>EFTV</title>", encoding="utf-8")

    monkeypatch.chdir(tmp_path)
    monkeypatch.setattr(server, "DATA_DIR", str(dados))
    monkeypatch.setattr(server, "STORE_PATH", str(dados / "playlists.json"))

    servidor = server.Servidor(("127.0.0.1", 0), server.Handler)
    thread = threading.Thread(target=servidor.serve_forever, daemon=True)
    thread.start()
    try:
        porta = servidor.server_address[1]
        for caminho in (
            "/data/playlists.json",
            "/%64ata/playlists.json",
            "/data./playlists.json",
            "/.git/config",
            "/%2egit/config",
            "/%2Egit/config",
            "/android/local.properties",
            "/%61ndroid/local.properties",
            "/backend/.env",
        ):
            conexao = http.client.HTTPConnection("127.0.0.1", porta, timeout=10)
            conexao.request("GET", caminho)
            resposta = conexao.getresponse()
            try:
                assert resposta.status == 404, caminho
                resposta.read()
            finally:
                conexao.close()

        # A raiz do app continua acessivel.
        conexao = http.client.HTTPConnection("127.0.0.1", porta, timeout=10)
        conexao.request("GET", "/")
        resposta = conexao.getresponse()
        try:
            assert resposta.status == 200
            resposta.read()
        finally:
            conexao.close()
    finally:
        servidor.shutdown()
        servidor.server_close()


def test_caminho_estatico_bloqueado_decodifica_e_normaliza():
    """Codificacao e nomes do Windows nao podem driblar a lista de bloqueio."""
    assert server.caminho_estatico_bloqueado("/%252egit/config") is True
    assert server.caminho_estatico_bloqueado("/DATA./playlists.json") is True
    assert server.caminho_estatico_bloqueado("/backup-playlist-2026/lista.m3u") is True
    assert server.caminho_estatico_bloqueado("/web/app/assets/media/demo.mp4") is False


def test_catalogo_json_tem_cors_para_o_pwa(monkeypatch, tmp_path):
    """O PWA remoto (GitHub Pages) le o catalogo por um tunel HTTPS."""
    monkeypatch.setattr(server, "DATA_DIR", str(tmp_path))
    monkeypatch.setattr(server, "STORE_PATH", str(tmp_path / "playlists.json"))

    servidor = server.Servidor(("127.0.0.1", 0), server.Handler)
    thread = threading.Thread(target=servidor.serve_forever, daemon=True)
    thread.start()
    try:
        porta = servidor.server_address[1]
        conexao = http.client.HTTPConnection("127.0.0.1", porta, timeout=10)
        conexao.request(
            "GET",
            "/api/catalogo.json",
            headers={"Origin": "https://evertonfagundes.github.io"},
        )
        resposta = conexao.getresponse()
        try:
            assert resposta.status == 200
            assert (
                resposta.getheader("Access-Control-Allow-Origin")
                == "https://evertonfagundes.github.io"
            )
            resposta.read()
        finally:
            conexao.close()
    finally:
        servidor.shutdown()
        servidor.server_close()


def test_status_informa_versao_do_catalogo(monkeypatch, tmp_path):
    """O PWA reaproveita o IndexedDB enquanto a versao do servidor nao muda."""
    monkeypatch.setattr(server, "DATA_DIR", str(tmp_path))
    monkeypatch.setattr(server, "STORE_PATH", str(tmp_path / "playlists.json"))
    server.save_store(
        {
            "playlists": [
                {
                    "id": "p1",
                    "name": "Backend EFTV",
                    "url": "https://eftv.onrender.com/player/playlist-text",
                    "channels": [{"name": "Canal 1"}],
                    "imported_at": "2026-11-29T01:00:00+00:00",
                    "updated_at": "2026-11-29T02:00:00+00:00",
                }
            ]
        }
    )

    servidor = server.Servidor(("127.0.0.1", 0), server.Handler)
    thread = threading.Thread(target=servidor.serve_forever, daemon=True)
    thread.start()
    try:
        porta = servidor.server_address[1]
        conexao = http.client.HTTPConnection("127.0.0.1", porta, timeout=10)
        conexao.request("GET", "/api/status")
        resposta = conexao.getresponse()
        try:
            assert resposta.status == 200
            corpo = resposta.read().decode("utf-8")
        finally:
            conexao.close()
    finally:
        servidor.shutdown()
        servidor.server_close()

    dados = json.loads(corpo)
    assert dados["atualizadoEm"] == "2026-11-29T02:00:00+00:00"
    assert dados["playlists"] == 1
    assert dados["canais"] == 1


class _OrigemFalsa(BaseHTTPRequestHandler):
    """Servidor de origem minimo para testar o cache de imagens do proxy."""

    def do_GET(self):  # noqa: N802
        if self.path.startswith("/logo.png"):
            corpo = b"\x89PNG\r\n\x1a\n"
            tipo = "image/png"
        else:
            corpo = b"segmento"
            tipo = "application/octet-stream"
        self.send_response(200)
        self.send_header("Content-Type", tipo)
        self.send_header("Content-Length", str(len(corpo)))
        self.end_headers()
        self.wfile.write(corpo)

    def log_message(self, *args):
        return None


@pytest.mark.parametrize(
    ("caminho", "cache_esperado"),
    [("/logo.png", "max-age=86400"), ("/segmento.ts", "no-store")],
)
def test_proxy_cacheia_imagens_mas_nao_streams(monkeypatch, tmp_path, caminho, cache_esperado):
    monkeypatch.setattr(server, "DATA_DIR", str(tmp_path))
    monkeypatch.setattr(server, "STORE_PATH", str(tmp_path / "playlists.json"))
    monkeypatch.setattr(server, "proxy_alvo_permitido", lambda _url: True)

    origem = ThreadingHTTPServer(("127.0.0.1", 0), _OrigemFalsa)
    thread_origem = threading.Thread(target=origem.serve_forever, daemon=True)
    thread_origem.start()
    ref = server.url_ref(f"http://127.0.0.1:{origem.server_address[1]}{caminho}")

    servidor = server.Servidor(("127.0.0.1", 0), server.Handler)
    thread = threading.Thread(target=servidor.serve_forever, daemon=True)
    thread.start()
    try:
        porta = servidor.server_address[1]
        conexao = http.client.HTTPConnection("127.0.0.1", porta, timeout=10)
        conexao.request("GET", f"/api/proxy?ref={ref}")
        resposta = conexao.getresponse()
        try:
            assert resposta.status == 200
            assert cache_esperado in (resposta.getheader("Cache-Control") or "")
            resposta.read()
        finally:
            conexao.close()
    finally:
        servidor.shutdown()
        servidor.server_close()
        origem.shutdown()
        origem.server_close()


def test_proxy_url_uses_opaque_ref_not_the_stream_url():
    """O navegador recebe so a referencia; a URL do provedor fica no servidor."""
    url = "http://cliente:segredo@provedor.example/live/u/p/1.m3u8?token=abc"
    proxy = server.proxy_url(url)

    assert proxy.startswith("/api/proxy")
    assert "ref=" in proxy
    assert "provedor.example" not in proxy
    assert "segredo" not in proxy
    assert "abc" not in proxy

    ref = proxy.split("ref=", 1)[1]
    assert server.ref_url(ref) == url


def test_ref_desconhecida_nao_resolve():
    assert server.ref_url("inexistente") == ""


@pytest.mark.parametrize(
    ("api_url", "esperado"),
    [
        ("https://eftv.onrender.com", True),
        ("https://app.eftv.com.br/", True),
        ("http://eftv.onrender.com", False),
        ("https://evil.example", False),
        ("https://eftv.onrender.com.evil.example", False),
        ("https://127.0.0.1", False),
    ],
)
def test_backend_url_permitida(api_url, esperado):
    assert server.backend_url_permitida(api_url) is esperado


def test_importar_backend_401_vira_erro_de_sessao(monkeypatch):
    """Token vencido no backend vira 401 no servidor local (o PWA renova)."""

    def falhar(*args, **kwargs):
        raise urllib.error.HTTPError(
            "https://eftv.onrender.com/player/playlist-text",
            401,
            "Unauthorized",
            {},
            None,
        )

    monkeypatch.setattr(server, "abrir_url_resiliente", falhar)
    handler = object.__new__(server.Handler)

    with pytest.raises(server.BackendAuthError):
        handler._importar_backend(
            {
                "access_token": "token",
                "device_id": "device",
                "api_url": "https://eftv.onrender.com",
            }
        )


def test_resposta_do_servidor_local_tem_headers_de_seguranca(monkeypatch, tmp_path):
    monkeypatch.setattr(server, "DATA_DIR", str(tmp_path))
    monkeypatch.setattr(server, "STORE_PATH", str(tmp_path / "playlists.json"))

    servidor = server.Servidor(("127.0.0.1", 0), server.Handler)
    thread = threading.Thread(target=servidor.serve_forever, daemon=True)
    thread.start()
    try:
        porta = servidor.server_address[1]
        conexao = http.client.HTTPConnection("127.0.0.1", porta, timeout=10)
        conexao.request("GET", "/api/status")
        resposta = conexao.getresponse()
        try:
            assert resposta.status == 200
            assert resposta.getheader("X-Content-Type-Options") == "nosniff"
            assert resposta.getheader("X-Frame-Options") == "DENY"
            assert resposta.getheader("Referrer-Policy") == "no-referrer"
            assert "frame-ancestors 'none'" in (resposta.getheader("Content-Security-Policy") or "")
            resposta.read()
        finally:
            conexao.close()
    finally:
        servidor.shutdown()
        servidor.server_close()
