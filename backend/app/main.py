# main.py - FastAPI app, middleware, lifespan, routers
import asyncio
import logging
from contextlib import asynccontextmanager, suppress

import httpx
from apscheduler.schedulers.asyncio import AsyncIOScheduler
from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import JSONResponse

from app.config import settings
from app.database import close_db, get_db_context, init_db
from app.routes import (
    admin_router,
    app_router,
    auth_router,
    categories_router,
    channels_router,
    plans_router,
    player_router,
    profiles_router,
    subscriptions_router,
)
from app.routes.app_client import apk_download
from app.security.middleware import BodySizeLimitMiddleware, SecurityHeadersMiddleware
from app.services.mercadopago import sync_pending_subscriptions
from app.services.playlist_fetch import probe_playlist
from app.services.release_info import peek as peek_release
from app.tasks.lifecycle_emails import send_lifecycle_emails
from app.tasks.subscription_checker import (
    check_expired_subscriptions,
    cleanup_stale_playback_sessions,
)

scheduler = AsyncIOScheduler()
logger = logging.getLogger(__name__)


async def self_ping() -> None:
    """Pinga o /ping publico para manter a instancia do Render acordada.

    O ping interno e apenas um reforco: quando o Render desliga o processo, o
    agendador morre junto e nao ha como se acordar sozinho. Por isso a linha
    principal e o keepalive externo (GitHub Actions). Usar a URL publica faz a
    requisicao passar pela borda (Cloudflare/Render), que e o trafego que conta
    como atividade; falhas ficam registradas para diagnostico.
    """
    url = f"{settings.API_BASE_URL.rstrip('/')}/ping"
    try:
        async with httpx.AsyncClient(timeout=15.0) as client:
            response = await client.get(url)
        if response.status_code != 200:
            logger.warning("self-ping respondeu HTTP %s", response.status_code)
    except Exception as exc:  # noqa: BLE001
        logger.warning("Falha no self-ping (%s): %s", url, exc)


async def _probe_playlist_once(app: FastAPI) -> None:
    """Atualiza o diagnostico seguro da playlist no /health."""
    try:
        result = await probe_playlist()
    except Exception as exc:  # noqa: BLE001
        logger.warning("Probe da playlist falhou: %s", exc.__class__.__name__)
        result = {
            "state": "error",
            "error": exc.__class__.__name__,
        }
    app.state.playlist_probe = result
    logger.info(
        "Probe da playlist: estado=%s fonte=%s bytes=%s total=%s",
        result.get("state"),
        result.get("source"),
        result.get("bytes_read"),
        result.get("content_length"),
    )


async def _run_playlist_probe(app: FastAPI) -> None:
    """Diagnostico seguro da playlist, sem bloquear o startup.

    Baixa apenas o cabecalho + 2 MiB; o resultado fica no /health e e
    atualizado a cada 10 min. Nunca registra URL, usuario ou senha.
    """
    await asyncio.sleep(5)
    await _probe_playlist_once(app)


async def _warm_catalog() -> None:
    """Monta o catalogo agrupado em segundo plano apos o boot.

    A playlist completa tem ~334k itens e o Render free tem 0.1 CPU: montar
    isso dentro do primeiro request estouraria o tempo do navegador. Aqui a
    montagem roda uma vez, numa thread, e os requests seguintes reaproveitam
    o catalogo em memoria.
    """
    await asyncio.sleep(3)
    try:
        from app.services import catalog as catalog_service

        async with get_db_context() as db:
            dados = await catalog_service.get_catalogo(db, None)
        canais = dados.get("canais")
        categorias = dados.get("categorias")
        logger.info(
            "Catalogo aquecido: %s cards, %s grupos",
            len(canais) if isinstance(canais, list) else 0,
            (len(categorias) - 1) if isinstance(categorias, list) else 0,
        )
    except Exception as exc:  # noqa: BLE001
        logger.warning("Falha ao aquecer o catalogo (%s)", exc.__class__.__name__)


@asynccontextmanager
async def lifespan(app: FastAPI):
    # Startup
    await init_db()

    probe_enabled = settings.IPTV_PLAYLIST_PROBE_ENABLED and bool(
        (settings.IPTV_PLAYLIST_URL or "").strip()
    )
    probe_task = None
    if probe_enabled:
        app.state.playlist_probe = {"state": "pending"}
        probe_task = asyncio.create_task(_run_playlist_probe(app))
    else:
        app.state.playlist_probe = {"state": "not_configured"}

    # Aquece o catalogo agrupado assim que a instancia sobe (fora do request).
    warm_task = None
    if (settings.IPTV_PLAYLIST_URL or "").strip():
        warm_task = asyncio.create_task(_warm_catalog())

    # Agenda tasks periódicas
    scheduler.add_job(check_expired_subscriptions, "interval", minutes=30, id="check_expired")
    scheduler.add_job(cleanup_stale_playback_sessions, "interval", hours=1, id="cleanup_sessions")
    # Conciliacao do Mercado Pago: libera assinatura paga mesmo se o webhook
    # atrasar ou nao estiver cadastrado no painel.
    scheduler.add_job(sync_pending_subscriptions, "interval", minutes=5, id="sync_pending")
    # Avisos por email: teste acabando e cartao recusado.
    scheduler.add_job(send_lifecycle_emails, "interval", hours=6, id="lifecycle_emails")
    # Self-ping: mantem a instancia acordada (backup do keepalive externo).
    scheduler.add_job(self_ping, "interval", minutes=5, id="self_ping")
    # O provedor alterna entre playlist e pagina do nginx; o diagnostico
    # precisa refletir o estado atual sem exigir um novo deploy.
    if probe_enabled:
        scheduler.add_job(
            _probe_playlist_once,
            "interval",
            minutes=10,
            args=[app],
            id="playlist_probe",
        )
    scheduler.start()

    yield

    # Shutdown
    if probe_task is not None:
        probe_task.cancel()
        with suppress(asyncio.CancelledError):
            await probe_task
    if warm_task is not None:
        warm_task.cancel()
        with suppress(asyncio.CancelledError):
            await warm_task
    scheduler.shutdown()
    await close_db()


app = FastAPI(
    title=settings.APP_NAME,
    version=settings.APP_VERSION,
    description="EFTV - Plataforma de Streaming por Assinatura",
    docs_url="/docs" if settings.DEBUG else None,
    redoc_url="/redoc" if settings.DEBUG else None,
    lifespan=lifespan,
)

# GZip compression
app.add_middleware(GZipMiddleware, minimum_size=1000, compresslevel=6)

# Corpo maximo antes de qualquer parsing (webhook/JSON). Fica dentro do CORS
# para a resposta 413 tambem sair com os cabecalhos de origem.
app.add_middleware(
    BodySizeLimitMiddleware,
    max_bytes=settings.MAX_REQUEST_BODY_BYTES,
    # Upload do cache da playlist chega comprimido e e bem maior que JSON.
    large_paths={"/admin/playlist/cache": settings.PLAYLIST_CACHE_MAX_UPLOAD_BYTES},
)

# CORS. Wildcard com credenciais e proibido pelo navegador e permitiria
# qualquer site ler a resposta autenticada; nesse caso desliga credentials.
_origins = settings.cors_origins
_cors_regex = (settings.CORS_ORIGIN_REGEX or "").strip() or None
app.add_middleware(
    CORSMiddleware,
    allow_origins=_origins,
    allow_origin_regex=_cors_regex,
    allow_credentials="*" not in _origins,
    allow_methods=["*"],
    allow_headers=["*"],
)

# Por ultimo = mais externo: ate as respostas de erro/413 saem com os
# cabecalhos de seguranca.
app.add_middleware(SecurityHeadersMiddleware)


# Global exception handler
@app.exception_handler(Exception)
async def global_exception_handler(request: Request, exc: Exception):
    if settings.DEBUG:
        import traceback

        traceback.print_exc()

    return JSONResponse(
        status_code=500,
        content={"detail": "Erro interno do servidor"},
    )


# Health check
def mercadopago_token_kind() -> str:
    """Classifica o token do Mercado Pago sem expor o segredo.

    O preapproval de teste (``TEST-...``) so aceita pagador que tambem seja
    usuario de teste. Saber isso no /health evita horas de diagnostico.
    """
    token = settings.MERCADOPAGO_ACCESS_TOKEN or ""
    if not token:
        return "missing"
    if token.startswith("TEST-"):
        return "test"
    if token.startswith("APP_USR-"):
        return "production"
    return "unknown"


async def mercadopago_account_info() -> dict | None:
    """Identidade da conta coletora (com cache) para o /health."""
    from app.services.mercadopago import get_account_info

    info = await get_account_info()
    return info


@app.get("/ping")
async def ping() -> dict:
    # Endpoint leve (sem banco/MP) para keepalive e self-ping.
    return {"status": "ok"}


@app.get("/health")
async def health_check(request: Request):
    # Diagnostico publico: so o que ajuda monitoramento, sem expor IP do
    # chamador, URLs internas ou id da conta do Mercado Pago.
    account = await mercadopago_account_info()
    # Versao publicada do app (atualizacao por APK). O feed da release do
    # GitHub, quando ja consultado, e mais fiel que as env vars do Render -
    # exceto quando as env vars anunciam um hotfix mais novo.
    release = peek_release()
    if release is not None and release.version_code < settings.APP_LATEST_VERSION_CODE:
        release = None
    return {
        "status": "ok",
        "version": settings.APP_VERSION,
        "environment": settings.ENVIRONMENT,
        "mercadopago_configured": bool(settings.MERCADOPAGO_ACCESS_TOKEN),
        "mercadopago_token_kind": mercadopago_token_kind(),
        "mercadopago_sandbox": settings.MERCADOPAGO_SANDBOX,
        "mercadopago_test_account": bool(account and account.get("is_test_user")),
        # Diagnostico do limite comercial (nao e segredo): plano de 2 aparelhos.
        "max_devices_per_subscription": settings.MAX_DEVICES_PER_SUBSCRIPTION,
        "max_streams_per_subscription": settings.MAX_STREAMS_PER_SUBSCRIPTION,
        "app_version_code": (release.version_code if release else settings.APP_LATEST_VERSION_CODE),
        "app_version_name": (release.version_name if release else settings.APP_LATEST_VERSION_NAME),
        "app_update_configured": bool(
            release or (settings.APP_APK_URL.strip() and settings.APP_LATEST_VERSION_CODE > 0)
        ),
        # Diagnostico seguro da playlist: estado, tamanho, IPs e tentativas.
        # Nunca inclui a URL nem credenciais do provedor.
        "playlist_probe": getattr(request.app.state, "playlist_probe", {"state": "pending"}),
    }


# API Routes
app.include_router(auth_router)
app.include_router(plans_router)
app.include_router(channels_router)
app.include_router(categories_router)
app.include_router(subscriptions_router)
app.include_router(player_router)
app.include_router(profiles_router)
app.include_router(admin_router)
app.include_router(app_router)

# Alias curto (`/tv`) para digitar no controle remoto: mesma resposta de
# /app/tv, o 302 que entrega o APK.
app.add_api_route("/tv", apk_download, include_in_schema=False)


if __name__ == "__main__":
    import uvicorn

    uvicorn.run(
        "app.main:app",
        host=settings.HOST,
        port=settings.PORT,
        reload=settings.DEBUG,
    )
