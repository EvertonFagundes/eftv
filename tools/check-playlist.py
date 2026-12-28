#!/usr/bin/env python3
"""Testador local de playlist IPTV (M3U / Xtream).

Uso basico (Python 3.10+, sem dependencias externas):

    python tools/check-playlist.py "https://provedor/get.php?username=...&password=..."
    python tools/check-playlist.py --file playlist.m3u
    python tools/check-playlist.py --url "$IPTV_PLAYLIST_URL"

O que ele faz:

1. Baixa (ou le) a playlist e confirma que o conteudo comeca com #EXTM3U.
2. Conta canais, streams e hosts, sem exibir a URL completa nem credenciais.
3. Testa os primeiros N streams com Range (procura HTTP 200/206 + MPEG-TS,
   HLS, MP4 ou FLV) e mostra o status real de cada um.
4. Se reconhecer credenciais Xtream (get.php ou /live/<user>/<pass>/...),
   consulta player_api.php e mostra status, vencimento e conexoes da conta.
5. Mascara usuario/senha em toda a saida (inclusive mensagens de erro).

Nao envia nada para servidores de terceiros: so fala com o proprio provedor
do link (ou com os hosts dos streams da lista). Nao usa proxy do ambiente,
para testar a rede de verdade.

Codigos de saida: 0 quando a playlist e valida e ao menos um stream responde
midia (ou quando --streams 0); 1 caso contrario.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import re
import ssl
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from collections import Counter
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

DEFAULT_UA = "VLC/3.0.20 LibVLC/3.0.20"
DEFAULT_STREAMS = 3
DEFAULT_TIMEOUT = 15.0
DEFAULT_DOWNLOAD_TIMEOUT = 300.0
MAX_PLAYLIST_BYTES = 256 * 1024 * 1024
STREAM_READ_BYTES = 64 * 1024
STREAM_RANGE_BYTES = 2048
API_READ_BYTES = 512 * 1024
MAX_API_ATTEMPTS = 3

SENSITIVE_KEYS = frozenset(
    {
        "username",
        "user",
        "password",
        "pass",
        "passwd",
        "pwd",
        "token",
        "key",
        "auth",
        "senha",
    }
)
XTREAM_KINDS = frozenset({"live", "movie", "series"})


# ---------------------------------------------------------------------------
# Mascara de credenciais
# ---------------------------------------------------------------------------


class Sanitizer:
    """Remove credenciais conhecidas de URLs e de texto livre."""

    def __init__(self) -> None:
        self._all: set[str] = set()
        self._text: set[str] = set()

    def add(self, value: str | None) -> None:
        if not value:
            return
        v = str(value)
        variants = {
            v,
            urllib.parse.quote(v, safe=""),
            urllib.parse.quote_plus(v),
        }
        self._all.update(x for x in variants if x)
        if len(v) >= 3:
            self._text.update(x for x in variants if len(x) >= 3)

    def _is_secret(self, value: str) -> bool:
        if not value:
            return False
        return value in self._all or urllib.parse.unquote(value) in self._all

    def text(self, value: object) -> str:
        out = str(value)
        for secret in sorted(self._text, key=len, reverse=True):
            out = out.replace(secret, "***")
        return out

    def url(self, url: str) -> str:
        try:
            parts = urllib.parse.urlsplit(url)
        except ValueError:
            return "***"
        netloc = parts.netloc
        if "@" in netloc:
            netloc = "***@" + netloc.rsplit("@", 1)[1]

        segs = [s for s in parts.path.split("/") if s]
        out_segs: list[str] = []
        i = 0
        while i < len(segs):
            seg = segs[i]
            if self._is_secret(seg):
                out_segs.append("***")
                i += 1
            elif seg.lower() in XTREAM_KINDS and i + 2 < len(segs):
                # /live/<usuario>/<senha>/<id>...
                out_segs.extend([seg, "***", "***"])
                i += 3
            else:
                out_segs.append(seg)
                i += 1

        query_pairs: list[tuple[str, str]] = []
        for chave, valor in urllib.parse.parse_qsl(parts.query, keep_blank_values=True):
            if chave.lower() in SENSITIVE_KEYS or self._is_secret(valor):
                query_pairs.append((chave, "***"))
            else:
                query_pairs.append((chave, valor))
        query = urllib.parse.urlencode(query_pairs, doseq=True, safe="*")

        path = "/" + "/".join(out_segs)
        if parts.path.endswith("/") and not path.endswith("/"):
            path += "/"
        masked = urllib.parse.urlunsplit((parts.scheme, netloc, path, query, ""))
        return self.text(masked)


# ---------------------------------------------------------------------------
# HTTP (sem proxy do ambiente, somente stdlib)
# ---------------------------------------------------------------------------


@dataclass
class HttpResult:
    status: int | None
    headers: dict[str, str]
    body: bytes
    final_url: str
    error: str = ""


def _opener(insecure: bool = False) -> urllib.request.OpenerDirector:
    handlers: list[Any] = [urllib.request.ProxyHandler({})]
    if insecure:
        ctx = ssl.create_default_context()
        ctx.check_hostname = False
        ctx.verify_mode = ssl.CERT_NONE
        handlers.append(urllib.request.HTTPSHandler(context=ctx))
    return urllib.request.build_opener(*handlers)


def _read_limited(resp: Any, limit: int) -> bytes:
    chunks: list[bytes] = []
    total = 0
    while total < limit:
        chunk = resp.read(min(65536, limit - total))
        if not chunk:
            break
        chunks.append(chunk)
        total += len(chunk)
    return b"".join(chunks)


def _describe_error(exc: BaseException) -> str:
    if isinstance(exc, urllib.error.URLError):
        reason = exc.reason
        if isinstance(reason, BaseException):
            return f"{type(reason).__name__}: {reason}"
        return f"URLError: {reason}"
    return f"{type(exc).__name__}: {exc}"


def _request(
    opener: urllib.request.OpenerDirector,
    url: str,
    *,
    headers: dict[str, str],
    timeout: float,
    read_limit: int,
) -> HttpResult:
    req = urllib.request.Request(url, headers=headers, method="GET")
    try:
        resp = opener.open(req, timeout=timeout)
        status = getattr(resp, "status", None) or resp.getcode()
        hdrs = {k.lower(): v for k, v in resp.headers.items()}
        final_url = resp.geturl()
        try:
            body = _read_limited(resp, read_limit)
        finally:
            resp.close()
        return HttpResult(status=status, headers=hdrs, body=body, final_url=final_url)
    except urllib.error.HTTPError as exc:
        hdrs = {k.lower(): v for k, v in (exc.headers or {}).items()}
        try:
            body = _read_limited(exc, read_limit)
        except Exception:  # noqa: BLE001 - corpo de erro e opcional
            body = b""
        finally:
            try:
                exc.close()
            except Exception:  # noqa: BLE001
                pass
        return HttpResult(
            status=exc.code,
            headers=hdrs,
            body=body,
            final_url=getattr(exc, "url", url),
        )
    except (urllib.error.URLError, OSError, ValueError) as exc:
        return HttpResult(
            status=None,
            headers={},
            body=b"",
            final_url=url,
            error=_describe_error(exc),
        )


# ---------------------------------------------------------------------------
# Playlist M3U
# ---------------------------------------------------------------------------


def _extinf_attr(line: str, key: str) -> str:
    match = re.search(rf'{re.escape(key)}=["\']([^"\']*)["\']', line, re.IGNORECASE)
    return match.group(1) if match else ""


def _extinf_name(line: str) -> str:
    if "," not in line:
        return ""
    return line.rsplit(",", 1)[1].strip()


def parse_playlist(text: str) -> dict[str, Any]:
    streams: list[dict[str, str]] = []
    extinf = 0
    current_name = ""
    current_group = ""
    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        if line.startswith("#EXTINF"):
            extinf += 1
            current_group = _extinf_attr(line, "group-title")
            current_name = _extinf_name(line)
            continue
        if line.startswith("#"):
            continue
        url = line.split("|", 1)[0].strip()
        if url.startswith("http://") or url.startswith("https://"):
            streams.append(
                {
                    "url": url,
                    "nome": current_name[:80],
                    "grupo": current_group[:80],
                }
            )
            current_name = ""
            current_group = ""
    return {"extinf": extinf, "streams": streams}


# ---------------------------------------------------------------------------
# Credenciais Xtream e player_api.php
# ---------------------------------------------------------------------------


def _query_creds(url: str) -> tuple[str, str] | None:
    try:
        query = urllib.parse.parse_qs(urllib.parse.urlsplit(url).query)
    except ValueError:
        return None
    user = ""
    for key in ("username", "user"):
        values = query.get(key)
        if values and values[0]:
            user = values[0]
            break
    pw = ""
    for key in ("password", "pass", "passwd"):
        values = query.get(key)
        if values and values[0]:
            pw = values[0]
            break
    if user and pw:
        return user, pw
    return None


def _stream_creds(url: str) -> tuple[str, str] | None:
    creds = _query_creds(url)
    if creds:
        return creds
    try:
        path = urllib.parse.urlsplit(url).path
    except ValueError:
        return None
    segs = [urllib.parse.unquote(s) for s in path.split("/") if s]
    for i, seg in enumerate(segs):
        if seg.lower() in XTREAM_KINDS and len(segs) > i + 2:
            return segs[i + 1], segs[i + 2]
    if len(segs) >= 3:
        # Formato /<usuario>/<senha>/<id>.ts (visto em alguns provedores).
        return segs[0], segs[1]
    return None


def _origin(url: str) -> str:
    parts = urllib.parse.urlsplit(url)
    return f"{parts.scheme}://{parts.netloc}"


def _api_candidates(
    source_url: str | None, streams: list[dict[str, str]]
) -> list[tuple[str, str, str]]:
    seen: set[tuple[str, str, str]] = set()
    out: list[tuple[str, str, str]] = []

    def add(url: str, creds: tuple[str, str] | None) -> None:
        if not creds:
            return
        item = (_origin(url), creds[0], creds[1])
        if item not in seen:
            seen.add(item)
            out.append(item)

    if source_url:
        add(source_url, _query_creds(source_url))
    for entry in streams:
        url = entry["url"]
        add(url, _query_creds(url))
        add(url, _stream_creds(url))
    return out


def _scalar(value: object, sanitizer: Sanitizer) -> str | None:
    if value is None:
        return None
    if isinstance(value, bool):
        return "1" if value else "0"
    return sanitizer.text(str(value))[:80]


def _dias_restantes(exp_dt: datetime, agora: datetime) -> int:
    """Dias ate vencer (para tras > 0, arredondando para cima) ou desde vencer."""
    delta = (exp_dt - agora).total_seconds() / 86400
    if delta >= 0:
        return math.ceil(delta)
    return -max(1, math.floor(-delta))


def _texto_dias(dias: int) -> str:
    if dias < 0:
        qtd = -dias
        return f"vencida há {qtd} {'dia' if qtd == 1 else 'dias'}"
    return f"{dias} {'dia restante' if dias == 1 else 'dias restantes'}"


def _api_error_text(res: HttpResult, sanitizer: Sanitizer) -> str:
    if res.error:
        return sanitizer.text(res.error)
    ctype = (res.headers.get("content-type") or "").split(";")[0].strip().lower()
    parts = [f"HTTP {res.status}", ctype or "tipo desconhecido", f"{len(res.body)} bytes"]
    if res.body:
        label, detail = _classify(res.body)
        extras = label + (f": {detail}" if detail else "")
        parts.append(extras)
    return sanitizer.text(" | ".join(parts))


def query_player_api(
    candidates: list[tuple[str, str, str]],
    *,
    opener: urllib.request.OpenerDirector,
    ua: str,
    timeout: float,
    sanitizer: Sanitizer,
) -> dict[str, Any]:
    result: dict[str, Any] = {"consultado": False, "ok": False, "erro": "", "tentativas": 0}
    if not candidates:
        result["erro"] = "credenciais Xtream não reconhecidas na playlist"
        return result

    result["consultado"] = True
    erros: list[str] = []
    for origin, user, pw in candidates[:MAX_API_ATTEMPTS]:
        query = urllib.parse.urlencode({"username": user, "password": pw})
        api_url = f"{origin}/player_api.php?{query}"
        res = _request(
            opener,
            api_url,
            headers={
                "User-Agent": ua,
                "Accept": "application/json, */*",
                "Connection": "close",
            },
            timeout=timeout,
            read_limit=API_READ_BYTES,
        )
        result["tentativas"] += 1
        if res.error:
            erros.append(sanitizer.text(res.error))
            continue

        ctype = (res.headers.get("content-type") or "").split(";")[0].strip().lower()
        data: Any = None
        if "json" in ctype or res.body.lstrip().startswith(b"{"):
            try:
                data = json.loads(res.body.decode("utf-8", "replace"))
            except ValueError:
                data = None
        if isinstance(data, dict) and isinstance(data.get("user_info"), dict):
            info = data["user_info"]
            exp_dt: datetime | None = None
            exp_raw = info.get("exp_date")
            if exp_raw not in (None, "", 0, "0"):
                try:
                    ts = int(float(str(exp_raw)))
                    if ts > 0:
                        exp_dt = datetime.fromtimestamp(ts, tz=UTC)
                except (ValueError, OverflowError, OSError):
                    exp_dt = None
            dias: int | None = None
            if exp_dt is not None:
                dias = _dias_restantes(exp_dt, datetime.now(tz=UTC))
            auth = _scalar(info.get("auth"), sanitizer)
            status_raw = _scalar(info.get("status"), sanitizer)
            result.update(
                {
                    "ok": True,
                    "auth": auth,
                    "status": status_raw,
                    "exp_date": exp_dt.strftime("%Y-%m-%dT%H:%M:%SZ")
                    if exp_dt
                    else _scalar(exp_raw, sanitizer),
                    "exp_date_local": exp_dt.astimezone().strftime("%d/%m/%Y %H:%M")
                    if exp_dt
                    else "",
                    "dias_restantes": dias,
                    "is_trial": _scalar(info.get("is_trial"), sanitizer),
                    "max_connections": _scalar(info.get("max_connections"), sanitizer),
                    "active_cons": _scalar(info.get("active_cons"), sanitizer),
                }
            )
            return result

        erros.append(_api_error_text(res, sanitizer))

    if erros:
        result["erro"] = "; ".join(dict.fromkeys(erros))
    else:
        result["erro"] = "player_api.php não devolveu user_info"
    return result


# ---------------------------------------------------------------------------
# Classificacao de conteudo
# ---------------------------------------------------------------------------


def _classify(body: bytes) -> tuple[str, str]:
    """Devolve (rotulo, detalhe) a partir dos primeiros bytes."""
    if not body:
        return "vazio", ""
    start = body.lstrip(b"\xef\xbb\xbf \t\r\n")
    if start.startswith(b"#EXTM3U") or start.startswith(b"#EXTINF"):
        return "HLS", "manifesto M3U8"
    head = start[:1024].lower()
    if (
        head.startswith(b"<!doctype html")
        or head.startswith(b"<html")
        or b"<title>" in head
        or b"<head>" in head
    ):
        match = re.search(rb"<title[^>]*>(.*?)</title>", start[:8192], re.IGNORECASE | re.DOTALL)
        title = ""
        if match:
            title = re.sub(rb"\s+", b" ", match.group(1)).decode("utf-8", "replace").strip()
        return "HTML", (f"página: {title[:60]}" if title else "página HTML")
    if body[0] == 0x47 and (
        len(body) < 189
        or body[188] == 0x47
        or (len(body) > 376 and body[376] == 0x47)
    ):
        return "MPEG-TS", "fluxo TS"
    if len(body) >= 12 and body[4:8] == b"ftyp":
        return "MP4", "vídeo MP4"
    if body[:3] == b"FLV":
        return "FLV", "vídeo FLV"
    return "desconhecido", ""


def _is_media(label: str) -> bool:
    return label in ("HLS", "MPEG-TS", "MP4", "FLV")


# ---------------------------------------------------------------------------
# Relatorio
# ---------------------------------------------------------------------------


def _verdict(report: dict[str, Any], streams_requested: int) -> str:
    playlist = report["playlist"]
    if not playlist["ok"]:
        return "Playlist inválida: o link não devolveu uma lista M3U."
    streams = report["streams"]
    ok_count = sum(1 for s in streams if s.get("ok"))
    if streams_requested <= 0:
        return "Playlist válida (nenhum stream testado por --streams 0)."
    if ok_count > 0:
        return f"OK: playlist válida e {ok_count} de {len(streams)} streams responderam mídia."

    conta = report["conta"]
    if conta.get("ok"):
        motivos: list[str] = []
        status = str(conta.get("status") or "")
        if status and status.lower() != "active":
            motivos.append(f"status {status}")
        if str(conta.get("auth") if conta.get("auth") is not None else "") == "0":
            motivos.append("auth=0")
        dias = conta.get("dias_restantes")
        if isinstance(dias, int) and dias < 0:
            motivos.append("vencida")
        if motivos:
            return (
                "Nenhum stream respondeu mídia e a conta do provedor não está ativa ("
                + ", ".join(motivos)
                + ")."
            )
    statuses = [s.get("status") for s in streams]
    if statuses and all(st in (403, 404, 410) for st in statuses):
        return (
            "O servidor do provedor recusou os streams (403/404/410): "
            "linha vencida, endereço trocado ou painel migrado."
        )
    return "Nenhum stream testado respondeu mídia; veja os detalhes acima."


def _finish(
    report: dict[str, Any], streams_requested: int = 0
) -> tuple[dict[str, Any], int]:
    playlist_ok = bool(report["playlist"]["ok"])
    streams_ok = streams_requested <= 0 or any(s.get("ok") for s in report["streams"])
    report["resultado"] = {
        "ok": playlist_ok and streams_ok,
        "resumo": _verdict(report, streams_requested),
    }
    return report, 0 if report["resultado"]["ok"] else 1


def build_report(args: argparse.Namespace) -> tuple[dict[str, Any], int]:
    sanitizer = Sanitizer()

    source_url: str | None = None
    source_file: Path | None = None
    if args.file:
        source_file = Path(args.file)
    elif args.url:
        source_url = args.url.strip()
    elif args.origem:
        raw = args.origem.strip()
        if raw.lower().startswith(("http://", "https://")):
            source_url = raw
        else:
            source_file = Path(raw)
    elif os.getenv("IPTV_PLAYLIST_URL", "").strip():
        source_url = os.getenv("IPTV_PLAYLIST_URL", "").strip()
    else:
        raise SystemExit(
            "Informe a URL (posicional ou --url), --file ou defina IPTV_PLAYLIST_URL. "
            "Use --help para ver as opcoes."
        )

    src_host = ""
    src_fp = ""
    host_fp = ""
    if source_url:
        creds = _query_creds(source_url)
        if creds:
            sanitizer.add(creds[0])
            sanitizer.add(creds[1])
        src_fp = hashlib.sha256(source_url.encode("utf-8")).hexdigest()[:12]
        try:
            src_host = urllib.parse.urlsplit(source_url).hostname or ""
        except ValueError:
            src_host = ""
        if src_host:
            host_fp = hashlib.sha256(src_host.encode("utf-8")).hexdigest()[:12]

    report: dict[str, Any] = {
        "origem": {
            "tipo": "url" if source_url else "arquivo",
            "host": src_host,
            "url_fingerprint": src_fp,
            "host_fingerprint": host_fp,
            "arquivo": source_file.name if source_file else "",
        },
        "playlist": {
            "ok": False,
            "erro": "",
            "bytes": 0,
            "extinf": 0,
            "streams": 0,
            "hosts": [],
        },
        "conta": {"consultado": False, "ok": False, "erro": ""},
        "streams": [],
        "resultado": {"ok": False, "resumo": ""},
    }

    opener = _opener(args.insecure)
    raw = b""
    if source_url:
        started = time.monotonic()
        res = _request(
            opener,
            source_url,
            headers={
                "User-Agent": args.user_agent,
                "Accept": "audio/x-mpegurl, application/vnd.apple.mpegurl, text/plain, */*",
                "Accept-Encoding": "identity",
                "Connection": "close",
            },
            timeout=args.download_timeout,
            read_limit=MAX_PLAYLIST_BYTES,
        )
        if res.error:
            report["playlist"]["erro"] = (
                f"falha ao baixar a playlist: {sanitizer.text(res.error)}"
            )
            return _finish(report)
        raw = res.body
        status = res.status or 0
        if status not in (200, 206):
            rotulo, detalhe = _classify(raw)
            extra = ""
            if raw:
                extra = f" ({rotulo}{': ' + detalhe if detalhe else ''}, {len(raw)} bytes)"
            report["playlist"]["bytes"] = len(raw)
            report["playlist"]["erro"] = (
                f"HTTP {status}{extra}; o link não devolveu uma playlist M3U"
            )
            return _finish(report)
        report["playlist"]["download_ms"] = int((time.monotonic() - started) * 1000)
    else:
        try:
            assert source_file is not None
            raw = source_file.read_bytes()
        except OSError as exc:
            report["playlist"]["erro"] = f"não foi possível ler o arquivo: {exc}"
            return _finish(report)

    text = raw.decode("utf-8-sig", errors="replace")
    stripped = text.lstrip("\ufeff \t\r\n")
    if not stripped:
        report["playlist"]["bytes"] = len(raw)
        report["playlist"]["erro"] = "o conteúdo está vazio"
        return _finish(report)

    first_line = stripped.splitlines()[0].strip().upper()
    if not (first_line.startswith("#EXTM3U") or first_line.startswith("#EXTINF")):
        report["playlist"]["bytes"] = len(raw)
        rotulo, detalhe = _classify(raw)
        extra = f" ({rotulo}{': ' + detalhe if detalhe else ''})" if raw else ""
        report["playlist"]["erro"] = (
            f"o conteúdo não começa com #EXTM3U{extra}"
        )
        return _finish(report)

    parsed = parse_playlist(text)
    streams: list[dict[str, str]] = parsed["streams"]
    host_counts: Counter[str] = Counter()
    for entry in streams:
        try:
            host = urllib.parse.urlsplit(entry["url"]).hostname or ""
        except ValueError:
            host = ""
        if host:
            host_counts[host] += 1
        creds = _stream_creds(entry["url"])
        if creds:
            sanitizer.add(creds[0])
            sanitizer.add(creds[1])

    hosts = [
        {"host": host, "streams": count}
        for host, count in sorted(host_counts.items(), key=lambda kv: (-kv[1], kv[0]))
    ]
    report["playlist"].update(
        {
            "ok": True,
            "bytes": len(raw),
            "extinf": parsed["extinf"],
            "streams": len(streams),
            "hosts": hosts,
        }
    )

    candidates = _api_candidates(source_url, streams)
    report["conta"] = query_player_api(
        candidates,
        opener=opener,
        ua=args.user_agent,
        timeout=args.timeout,
        sanitizer=sanitizer,
    )

    requested = max(0, int(args.streams))
    for indice, entry in enumerate(streams[:requested], start=1):
        res = _request(
            opener,
            entry["url"],
            headers={
                "User-Agent": args.user_agent,
                "Accept": "*/*",
                "Range": f"bytes=0-{STREAM_RANGE_BYTES - 1}",
                "Connection": "close",
            },
            timeout=args.timeout,
            read_limit=STREAM_READ_BYTES,
        )
        item: dict[str, Any] = {
            "indice": indice,
            "nome": sanitizer.text(entry["nome"]),
            "url": sanitizer.url(entry["url"]),
            "status": res.status,
            "content_type": (res.headers.get("content-type") or "").split(";")[0].strip(),
            "bytes": len(res.body),
            "tipo": "",
            "detalhe": "",
            "erro": "",
            "ok": False,
        }
        if res.error:
            item["erro"] = sanitizer.text(res.error)
        else:
            rotulo, detalhe = _classify(res.body)
            item["tipo"] = rotulo
            item["detalhe"] = sanitizer.text(detalhe)
            item["ok"] = bool(res.status in (200, 206) and _is_media(rotulo))
        report["streams"].append(item)

    return _finish(report, requested)


def render_human(report: dict[str, Any]) -> list[str]:
    lines = ["== EFTV - testador de playlist =="]
    origem = report["origem"]
    if origem["tipo"] == "url":
        lines.append(
            "Origem: URL "
            f"(host {origem['host']}; url_fingerprint {origem['url_fingerprint']}; "
            f"host_fingerprint {origem['host_fingerprint']})"
        )
    else:
        lines.append(f"Origem: arquivo {origem.get('arquivo') or ''}".rstrip())

    playlist = report["playlist"]
    if not playlist["ok"]:
        lines.append(f"Playlist: FALHOU - {playlist['erro']}")
    else:
        lines.append(
            f"Playlist: OK - {playlist['extinf']} canais (#EXTINF), "
            f"{playlist['streams']} URLs de stream, {playlist['bytes']} bytes"
        )
        for host in playlist["hosts"][:8]:
            lines.append(f"  host {host['host']}: {host['streams']} streams")
        restantes = len(playlist["hosts"]) - 8
        if restantes > 0:
            lines.append(f"  ... mais {restantes} host(s)")

    conta = report["conta"]
    if conta.get("consultado"):
        if conta.get("ok"):
            partes: list[str] = []
            if conta.get("status"):
                partes.append(str(conta["status"]))
            if conta.get("auth") is not None:
                partes.append(f"auth={conta['auth']}")
            if conta.get("exp_date_local"):
                exp = str(conta["exp_date_local"])
                dias = conta.get("dias_restantes")
                if isinstance(dias, int):
                    exp += f" ({_texto_dias(dias)})"
                partes.append(f"vence {exp}")
            if conta.get("max_connections") is not None:
                partes.append(f"max_connections={conta['max_connections']}")
            if conta.get("active_cons") is not None:
                partes.append(f"active_cons={conta['active_cons']}")
            if str(conta.get("is_trial") or "0") not in ("0", ""):
                partes.append(f"is_trial={conta['is_trial']}")
            lines.append("Conta (player_api.php): " + " | ".join(partes))
        else:
            lines.append(f"Conta (player_api.php): SEM RESPOSTA - {conta.get('erro', '')}")
    elif playlist["ok"]:
        lines.append(
            "Conta (player_api.php): não testada - credenciais Xtream não reconhecidas"
        )

    streams = report["streams"]
    if streams:
        lines.append(f"Streams testados ({len(streams)}):")
        for item in streams:
            status = item["status"] if item["status"] is not None else "sem resposta"
            nome = item["nome"] or "sem nome"
            if item["erro"]:
                lines.append(
                    f"  {item['indice']}. [{nome}] {item['url']} -> {status} ({item['erro']})"
                )
                continue
            tipo = item["tipo"] or "desconhecido"
            detalhe = f" - {item['detalhe']}" if item["detalhe"] else ""
            ctype = f", {item['content_type']}" if item["content_type"] else ""
            status_ok = " [OK]" if item["ok"] else " [FALHOU]"
            lines.append(
                f"  {item['indice']}. [{nome}] {item['url']} -> HTTP {status} "
                f"({tipo}{ctype}, {item['bytes']} bytes){detalhe}{status_ok}"
            )

    lines.append("Resultado: " + report["resultado"]["resumo"])
    return lines


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="check-playlist.py",
        description=(
            "Testa localmente uma playlist M3U/IPTV: valida o link, testa alguns "
            "streams e consulta o status/vencimento da conta (Xtream). "
            "Mascara usuario/senha em toda a saida."
        ),
        epilog=(
            "Exemplos:\n"
            '  python tools/check-playlist.py "http://provedor/get.php?username=...&password=..."\n'
            "  python tools/check-playlist.py --file playlist.m3u --streams 5\n"
            "  python tools/check-playlist.py --url \"%IPTV_PLAYLIST_URL%\" --json\n"
        ),
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    parser.add_argument("origem", nargs="?", help="URL da playlist ou caminho do arquivo .m3u")
    parser.add_argument("--url", help="URL da playlist (get.php?username=...&password=...)")
    parser.add_argument("--file", help="arquivo .m3u local")
    parser.add_argument(
        "--streams",
        type=int,
        default=DEFAULT_STREAMS,
        help=f"quantos streams testar no inicio da lista (padrao {DEFAULT_STREAMS})",
    )
    parser.add_argument(
        "--timeout",
        type=float,
        default=DEFAULT_TIMEOUT,
        help=f"timeout em segundos para streams e player_api (padrao {DEFAULT_TIMEOUT})",
    )
    parser.add_argument(
        "--download-timeout",
        type=float,
        default=DEFAULT_DOWNLOAD_TIMEOUT,
        help=(
            "timeout em segundos para baixar a playlist "
            f"(padrao {DEFAULT_DOWNLOAD_TIMEOUT})"
        ),
    )
    parser.add_argument(
        "--user-agent",
        default=DEFAULT_UA,
        help="User-Agent das requisicoes (padrao: VLC/3.0.20 LibVLC/3.0.20)",
    )
    parser.add_argument(
        "--insecure",
        action="store_true",
        help="nao validar certificado TLS (provedor com certificado invalido)",
    )
    parser.add_argument(
        "--json",
        action="store_true",
        help="imprimir o resultado em JSON (sem credenciais)",
    )
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = _parser()
    args = parser.parse_args(argv)
    if args.url and args.file:
        parser.error("use --url ou --file, nao os dois")
    if args.url and args.origem:
        parser.error("informe a origem por posicional ou --url, nao os dois")
    if args.streams < 0:
        parser.error("--streams deve ser >= 0")
    if args.timeout <= 0 or args.download_timeout <= 0:
        parser.error("timeout deve ser > 0")

    reconfigure = getattr(sys.stdout, "reconfigure", None)
    if reconfigure is not None:
        try:
            reconfigure(encoding="utf-8", errors="replace")
        except Exception:  # noqa: BLE001
            pass

    report, code = build_report(args)
    if args.json:
        print(json.dumps(report, ensure_ascii=False, indent=2))
    else:
        for line in render_human(report):
            print(line)
    return code


if __name__ == "__main__":
    sys.exit(main())
