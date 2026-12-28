import contextlib
import importlib.util
import io
import json
import sys
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit


def _carregar_modulo():
    raiz = Path(__file__).resolve().parent.parent
    caminho = raiz / "tools" / "check-playlist.py"
    spec = importlib.util.spec_from_file_location("check_playlist", caminho)
    assert spec is not None and spec.loader is not None
    modulo = importlib.util.module_from_spec(spec)
    sys.modules["check_playlist"] = modulo
    spec.loader.exec_module(modulo)
    return modulo


check_playlist = _carregar_modulo()

USUARIO = "alice"
SENHA = "segredo123"


class _Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):  # noqa: ARG002
        pass

    def _responder(self, status: int, body: bytes, content_type: str) -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self) -> None:  # noqa: N802
        partes = urlsplit(self.path)
        query = parse_qs(partes.query)
        base = f"http://127.0.0.1:{self.server.server_address[1]}"
        mode = getattr(self.server, "mode", "ok")

        if partes.path == "/get.php":
            u = (query.get("username") or [""])[0]
            p = (query.get("password") or [""])[0]
            corpo = (
                "#EXTM3U\n"
                f'#EXTINF:-1 group-title="Canais",Canal 1\n{base}/live/{u}/{p}/1.ts\n'
                f'#EXTINF:-1 group-title="Canais",Canal 2\n{base}/live/{u}/{p}/2.ts\n'
            ).encode("utf-8")
            self._responder(200, corpo, "audio/x-mpegurl")
            return

        if partes.path.endswith("/1.ts") and mode == "ok":
            corpo = bytearray(1024)
            corpo[0] = 0x47
            corpo[188] = 0x47
            corpo[376] = 0x47
            self._responder(200, bytes(corpo), "video/mp2t")
            return

        if partes.path == "/player_api.php":
            payload = getattr(self.server, "account_payload", {})
            self._responder(200, json.dumps(payload).encode("utf-8"), "application/json")
            return

        html = b"<html><head><title>404 Not Found</title></head><body>404</body></html>"
        self._responder(404, html, "text/html; charset=utf-8")


class CheckPlaylistTest(unittest.TestCase):
    def setUp(self) -> None:
        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
        self.httpd.daemon_threads = True
        self.httpd.mode = "ok"
        self.httpd.account_payload = {
            "user_info": {
                "auth": 1,
                "status": "Active",
                "exp_date": str(int(time.time()) + 31 * 86400),
                "is_trial": "0",
                "max_connections": "2",
                "active_cons": "1",
            }
        }
        self.port = self.httpd.server_address[1]
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self) -> None:
        self.httpd.shutdown()
        self.httpd.server_close()

    def _rodar(self, argv: list[str]) -> tuple[int, str]:
        saida = io.StringIO()
        with contextlib.redirect_stdout(saida):
            codigo = check_playlist.main(argv)
        return codigo, saida.getvalue()

    def _url(self, path: str) -> str:
        return f"http://127.0.0.1:{self.port}{path}"

    def test_mascara_urls_e_texto(self) -> None:
        sanitizer = check_playlist.Sanitizer()
        sanitizer.add(USUARIO)
        sanitizer.add(SENHA)

        url_get = self._url(
            f"/get.php?username={USUARIO}&password={SENHA}&type=m3u_plus"
        )
        mascarada = sanitizer.url(url_get)
        self.assertNotIn(USUARIO, mascarada)
        self.assertNotIn(SENHA, mascarada)
        self.assertIn("type=m3u_plus", mascarada)
        self.assertIn("username=***", mascarada)

        url_stream = self._url(f"/live/{USUARIO}/{SENHA}/90647.ts")
        mascarada_stream = sanitizer.url(url_stream)
        self.assertNotIn(USUARIO, mascarada_stream)
        self.assertNotIn(SENHA, mascarada_stream)
        self.assertTrue(mascarada_stream.endswith("/90647.ts"))

        url_userinfo = f"http://{USUARIO}:{SENHA}@exemplo.test/x"
        mascarada_userinfo = sanitizer.url(url_userinfo)
        self.assertNotIn(USUARIO, mascarada_userinfo)
        self.assertNotIn(SENHA, mascarada_userinfo)

        self.assertNotIn(SENHA, sanitizer.text(f"erro em {url_get}"))

    def test_playlist_valida_stream_ok_e_conta_ativa(self) -> None:
        url = self._url(f"/get.php?username={USUARIO}&password={SENHA}")
        codigo, saida = self._rodar(
            ["--url", url, "--streams", "2", "--timeout", "3"]
        )
        self.assertEqual(codigo, 0, saida)
        self.assertNotIn(USUARIO, saida)
        self.assertNotIn(SENHA, saida)
        self.assertIn("Playlist: OK - 2 canais (#EXTINF)", saida)
        self.assertIn("MPEG-TS", saida)
        self.assertIn("HTTP 404", saida)
        self.assertIn("Active", saida)
        self.assertIn("Conta (player_api.php): Active", saida)
        self.assertIn("1 de 2 streams responderam mídia", saida)
        self.assertIn("***/***", saida)

    def test_saida_json_nao_expoe_credenciais(self) -> None:
        url = self._url(f"/get.php?username={USUARIO}&password={SENHA}")
        codigo, saida = self._rodar(
            ["--url", url, "--streams", "1", "--timeout", "3", "--json"]
        )
        self.assertEqual(codigo, 0, saida)
        self.assertNotIn(USUARIO, saida)
        self.assertNotIn(SENHA, saida)
        dados = json.loads(saida)
        self.assertTrue(dados["resultado"]["ok"])
        self.assertTrue(dados["playlist"]["ok"])
        self.assertEqual(len(dados["origem"]["url_fingerprint"]), 12)
        self.assertEqual(dados["conta"]["status"], "Active")
        self.assertTrue(dados["streams"][0]["ok"])

    def test_link_404_com_credenciais_nao_vaza_senha(self) -> None:
        url = self._url(f"/ruim?username={USUARIO}&password={SENHA}")
        codigo, saida = self._rodar(
            ["--url", url, "--streams", "1", "--timeout", "3"]
        )
        self.assertEqual(codigo, 1)
        self.assertNotIn(USUARIO, saida)
        self.assertNotIn(SENHA, saida)
        self.assertIn("HTTP 404", saida)
        self.assertIn("não devolveu uma playlist M3U", saida)
        self.assertIn("Playlist: FALHOU", saida)

    def test_conta_vencida_e_streams_404(self) -> None:
        self.httpd.mode = "all404"
        self.httpd.account_payload = {
            "user_info": {
                "auth": 0,
                "status": "Expired",
                "exp_date": str(int(time.time()) - 3 * 86400),
            }
        }
        url = self._url(f"/get.php?username={USUARIO}&password={SENHA}")
        codigo, saida = self._rodar(
            ["--url", url, "--streams", "2", "--timeout", "3"]
        )
        self.assertEqual(codigo, 1)
        self.assertNotIn(USUARIO, saida)
        self.assertNotIn(SENHA, saida)
        self.assertIn("Expired", saida)
        self.assertIn("não está ativa", saida)
        self.assertIn("vencida há 3 dias", saida)

    def test_arquivo_local_sem_streams(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            arquivo = Path(tmp) / "lista.m3u"
            arquivo.write_text(
                "#EXTM3U\n"
                '#EXTINF:-1 group-title="Canais",Canal Local\n'
                f"{self._url('/sem-credenciais.ts')}\n",
                encoding="utf-8",
            )
            codigo, saida = self._rodar(
                ["--file", str(arquivo), "--streams", "0"]
            )
        self.assertEqual(codigo, 0, saida)
        self.assertIn("Playlist: OK - 1 canais (#EXTINF)", saida)
        self.assertIn("--streams 0", saida)


if __name__ == "__main__":
    unittest.main()
