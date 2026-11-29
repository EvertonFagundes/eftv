"""Versao publicada do APK, lida da release mais recente do GitHub.

O Render nao atualiza variaveis de ambiente sozinho a cada release, e o
cliente ficava preso na versao antiga do aviso de atualizacao. Este servico
consulta ``GET /repos/{repo}/releases/latest`` e o asset ``version.json``
publicado junto do APK. As variaveis ``APP_LATEST_*`` continuam valendo como
fallback e como override manual.

A consulta e cacheada em memoria: sucesso por 10 min e falha por 5 min. Se o
GitHub estiver fora do ar ou bloquear a saida do Render, o app volta para as
env vars sem quebrar.
"""

from __future__ import annotations

import asyncio
import logging
import time
from dataclasses import dataclass

import httpx

from app.config import settings

logger = logging.getLogger(__name__)

GITHUB_LATEST_RELEASE = "https://api.github.com/repos/{repo}/releases/latest"
SUCCESS_TTL_SECONDS = 10 * 60
FAILURE_TTL_SECONDS = 5 * 60
METADATA_ASSET = "version.json"

_lock = asyncio.Lock()
_cached: ReleaseInfo | None = None
_expires_at = 0.0


@dataclass(frozen=True)
class ReleaseInfo:
    """Metadados publicados junto do APK."""

    version_code: int
    version_name: str
    apk_url: str
    notes: str = ""
    mandatory: bool = False


def peek() -> ReleaseInfo | None:
    """Ultimo resultado valido, sem fazer rede (para /health)."""
    if _cached is not None and time.monotonic() < _expires_at:
        return _cached
    return None


async def latest_release(*, force: bool = False) -> ReleaseInfo | None:
    """Release mais recente, com cache. ``None`` quando nao ha metadados."""
    global _cached, _expires_at

    if not settings.APP_RELEASE_FEED_ENABLED:
        return None

    now = time.monotonic()
    if not force and now < _expires_at:
        return _cached

    async with _lock:
        now = time.monotonic()
        if not force and now < _expires_at:
            return _cached

        info = await _fetch_release()
        _cached = info
        _expires_at = time.monotonic() + (
            SUCCESS_TTL_SECONDS if info is not None else FAILURE_TTL_SECONDS
        )
        return info


async def _fetch_release() -> ReleaseInfo | None:
    repo = settings.APP_RELEASE_REPO.strip()
    if not repo:
        return None

    headers = {
        "Accept": "application/vnd.github+json",
        "User-Agent": "EFTV-Backend",
    }
    try:
        async with httpx.AsyncClient(timeout=6.0, follow_redirects=True) as client:
            response = await client.get(
                GITHUB_LATEST_RELEASE.format(repo=repo),
                headers=headers,
            )
            if response.status_code != 200:
                logger.info("GitHub releases respondeu HTTP %s", response.status_code)
                return None

            assets = response.json().get("assets") or []
            metadata_url = next(
                (
                    asset.get("browser_download_url")
                    for asset in assets
                    if asset.get("name") == METADATA_ASSET
                ),
                None,
            )
            if not metadata_url:
                logger.info("Release mais recente nao tem %s", METADATA_ASSET)
                return None

            metadata_response = await client.get(metadata_url, headers=headers)
            if metadata_response.status_code != 200:
                logger.info(
                    "Download do %s respondeu HTTP %s",
                    METADATA_ASSET,
                    metadata_response.status_code,
                )
                return None
            metadata = metadata_response.json()
    except Exception as exc:  # noqa: BLE001 - fallback para env vars
        logger.info("Falha ao consultar a release do app (%s)", exc.__class__.__name__)
        return None

    return parse_metadata(metadata)


def _as_bool(value: object) -> bool:
    """Converte booleanos do JSON sem tratar a string "false" como True."""
    if isinstance(value, bool):
        return value
    if isinstance(value, int | float):
        return value != 0
    if isinstance(value, str):
        return value.strip().lower() in {"1", "true", "yes", "sim", "on"}
    return False


def parse_metadata(payload: dict) -> ReleaseInfo | None:
    """Valida o JSON publicado na release; nunca confia em campos soltos."""
    if not isinstance(payload, dict):
        return None
    try:
        version_code = int(payload["version_code"])
        version_name = str(payload["version_name"]).strip()
        apk_url = str(payload["apk_url"]).strip()
    except (KeyError, TypeError, ValueError):
        logger.warning("version.json da release invalido")
        return None

    if version_code <= 0 or not version_name:
        return None
    if not apk_url.startswith("https://"):
        logger.warning("version.json com URL de APK que nao e HTTPS")
        return None

    notes = str(payload.get("notes") or "").strip()[:1000]
    return ReleaseInfo(
        version_code=version_code,
        version_name=version_name,
        apk_url=apk_url,
        notes=notes,
        mandatory=_as_bool(payload.get("mandatory", False)),
    )
