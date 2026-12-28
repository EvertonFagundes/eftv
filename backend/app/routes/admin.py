# routes/admin.py - Rotas administrativas
import logging
from datetime import UTC, datetime, timedelta
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query, Request, status
from pydantic import BaseModel, Field
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.config import settings
from app.database import get_db
from app.models.category import Category
from app.models.channel import Channel
from app.models.client_error import ClientError
from app.models.device import SubscriptionDevice
from app.models.payment import Payment
from app.models.plan import Plan
from app.models.stream_session import StreamSession
from app.models.subscription import Subscription
from app.models.user import User
from app.security.dependencies import get_current_user, require_admin
from app.services import catalog as catalog_service
from app.services.devices import revoke_all_devices
from app.services.mercadopago import cancel_preapproval, sync_preapproval
from app.services.plans import get_or_create_plan
from app.services.playlist_cache import (
    PlaylistCacheError,
    cache_metadata,
    clear_playlist,
    decode_upload,
    save_playlist,
)
from app.services.playlist_expiry import check_playlist_expiry

router = APIRouter(prefix="/admin", tags=["Admin"])

logger = logging.getLogger(__name__)


async def _active_admin_count(db: AsyncSession) -> int:
    """Quantos administradores ativos existem (para nao deixar o painel sem dono)."""
    result = await db.execute(
        select(func.count(User.id)).where(User.is_admin.is_(True), User.is_active.is_(True))
    )
    return int(result.scalar_one() or 0)


@router.post("/claim-ownership")
async def claim_ownership(
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """
    Permite que a conta ativa mais antiga assuma o painel quando nao existe
    nenhum administrador (instalacao nova ou recuperacao).

    A checagem nao e so "esta logado": um cadastro recente nao pode tomar o
    painel caso o ultimo admin seja removido.
    """
    try:
        if await _active_admin_count(db) > 0:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Ja existe um administrador cadastrado.",
            )

        if not current_user.email_verified:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Confirme seu email antes de assumir a administracao.",
            )

        oldest_result = await db.execute(
            select(User.id)
            .where(User.is_active.is_(True))
            .order_by(User.created_at.asc(), User.id.asc())
            .limit(1)
        )
        oldest_id = oldest_result.scalar_one_or_none()
        if oldest_id is None or str(oldest_id) != str(current_user.id):
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Apenas a conta ativa mais antiga pode assumir a administracao.",
            )

        current_user.is_admin = True

        # Garante o plano comercial (trial e assinatura usam o mesmo)
        plan = await get_or_create_plan(db)

        # Ativa ou cria subscription
        sub_result = await db.execute(
            select(Subscription).where(Subscription.user_id == current_user.id)
        )
        subscription = sub_result.scalar_one_or_none()
        now = datetime.now(UTC)
        period_end = now + timedelta(days=365)
        if subscription is None:
            subscription = Subscription(
                user_id=current_user.id,
                plan_id=plan.id,
                status="active",
                current_period_start=now,
                current_period_end=period_end,
                auto_renew=True,
            )
            db.add(subscription)
        else:
            subscription.plan_id = plan.id
            subscription.status = "active"
            subscription.current_period_start = now
            subscription.current_period_end = period_end
            subscription.auto_renew = True
            subscription.cancelled_at = None

        await db.commit()
        await db.refresh(current_user)
        return {
            "id": current_user.id,
            "email": current_user.email,
            "is_admin": current_user.is_admin,
            "is_active": current_user.is_active,
            "message": "VocÃª Ã© agora o dono do app. Tudo liberado.",
        }
    except HTTPException:
        raise
    except Exception:
        await db.rollback()
        logger.exception("Erro ao processar solicitacao administrativa")
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Erro interno ao processar a solicitacao.",
        ) from None


@router.get("/stats")
async def get_stats(db: AsyncSession = Depends(get_db), _: User = Depends(require_admin)):
    """EstatÃ­sticas gerais para dashboard admin."""
    total_users = (await db.execute(select(func.count(User.id)))).scalar_one()
    active_users = (
        await db.execute(select(func.count(User.id)).where(User.is_active))
    ).scalar_one()
    total_subscriptions = (await db.execute(select(func.count(Subscription.id)))).scalar_one()
    active_subscriptions = (
        await db.execute(select(func.count(Subscription.id)).where(Subscription.status == "active"))
    ).scalar_one()
    total_channels = (await db.execute(select(func.count(Channel.id)))).scalar_one()
    active_channels = (
        await db.execute(select(func.count(Channel.id)).where(Channel.is_active))
    ).scalar_one()
    total_categories = (await db.execute(select(func.count(Category.id)))).scalar_one()

    return {
        "users": {"total": total_users, "active": active_users},
        "subscriptions": {"total": total_subscriptions, "active": active_subscriptions},
        "channels": {"total": total_channels, "active": active_channels},
        "categories": total_categories,
        "catalog": catalog_service.resumo_catalogo(),
    }


@router.get("/playlist/expiry")
async def get_playlist_expiry(
    refresh: bool = Query(False, description="Ignora o cache e consulta o provedor agora"),
    user: User = Depends(require_admin),
):
    """Vencimento da playlist licenciada no provedor.

    Restrito de proposito: a data e a quantidade de conexoes fazem parte do
    contrato do EFTV com o provedor, nao do painel do assinante. Para as
    demais contas admin a rota responde 403. A URL da playlist (com usuario e
    senha) nunca aparece na resposta.
    """
    email = (user.email or "").strip().lower()
    if email not in settings.playlist_expiry_emails:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Vencimento da playlist restrito ao responsavel pela conta",
        )
    if not settings.IPTV_PLAYLIST_URL:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Playlist ainda nao configurada no servidor",
        )

    result = await check_playlist_expiry(
        settings.IPTV_PLAYLIST_URL,
        user_agent=settings.IPTV_PLAYLIST_USER_AGENT,
        referer=settings.IPTV_PLAYLIST_REFERER,
        force=refresh,
    )
    payload = result.to_dict()
    payload["cache_seconds"] = settings.PLAYLIST_EXPIRY_CACHE_SECONDS
    return payload


@router.get("/playlist/cache")
async def get_playlist_cache(
    db: AsyncSession = Depends(get_db),
    _: User = Depends(require_admin),
):
    """Estado do cache local da playlist (sem expor o conteudo)."""
    info = await cache_metadata(db)
    if info is None:
        return {
            "cached": False,
            "max_bytes": settings.PLAYLIST_CACHE_MAX_BYTES,
            "max_upload_bytes": settings.PLAYLIST_CACHE_MAX_UPLOAD_BYTES,
            "stale_hours": settings.PLAYLIST_CACHE_STALE_HOURS,
        }
    return {
        "cached": True,
        **info.to_dict(),
        "max_bytes": settings.PLAYLIST_CACHE_MAX_BYTES,
        "max_upload_bytes": settings.PLAYLIST_CACHE_MAX_UPLOAD_BYTES,
        "stale_hours": settings.PLAYLIST_CACHE_STALE_HOURS,
    }


@router.put("/playlist/cache")
async def upload_playlist_cache(
    request: Request,
    db: AsyncSession = Depends(get_db),
    _: User = Depends(require_admin),
):
    """Recebe a M3U comprimida baixada em uma rede que alcanca o provedor.

    O corpo pode ser gzip (recomendado) ou a M3U crua. O limite descomprimido
    e ``PLAYLIST_CACHE_MAX_BYTES``; o middleware libera ate
    ``PLAYLIST_CACHE_MAX_UPLOAD_BYTES`` para esta rota.
    """
    body = await request.body()
    if len(body) > settings.PLAYLIST_CACHE_MAX_UPLOAD_BYTES:
        raise HTTPException(
            status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
            detail="Upload maior que o limite do cache",
        )
    try:
        raw = decode_upload(body)
        info = await save_playlist(db, raw, source="upload")
    except PlaylistCacheError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(exc),
        ) from exc
    # Trocar a playlist invalida o catalogo montado em memoria: sem isso o
    # PWA/TV continuaria recebendo refs da lista antiga por ate 6 horas.
    catalog_service.limpar_cache()
    return {"cached": True, **info.to_dict()}


@router.delete("/playlist/cache")
async def delete_playlist_cache(
    db: AsyncSession = Depends(get_db),
    _: User = Depends(require_admin),
):
    """Remove o cache; o backend volta a depender so do provedor."""
    await clear_playlist(db)
    catalog_service.limpar_cache()
    return {"cached": False}


@router.get("/users")
async def list_users(
    page: int = Query(1, ge=1),
    page_size: int = Query(20, ge=1, le=100),
    search: str | None = None,
    db: AsyncSession = Depends(get_db),
    _: User = Depends(require_admin),
):
    """Lista usuÃ¡rios (admin)."""
    query = select(User).order_by(User.created_at.desc())
    if search:
        search_term = f"%{search.lower()}%"
        query = query.where((User.email.ilike(search_term)) | (User.full_name.ilike(search_term)))

    count_query = select(func.count()).select_from(query.subquery())
    total = (await db.execute(count_query)).scalar_one()

    query = query.offset((page - 1) * page_size).limit(page_size)
    result = await db.execute(query)
    users = result.scalars().all()

    return {
        "users": [
            {
                "id": u.id,
                "email": u.email,
                "full_name": u.full_name,
                "is_active": u.is_active,
                "is_admin": u.is_admin,
                "email_verified": u.email_verified,
                "created_at": u.created_at,
            }
            for u in users
        ],
        "total": total,
        "page": page,
        "page_size": page_size,
    }


@router.get("/users/{user_id}")
async def get_user(
    user_id: UUID, db: AsyncSession = Depends(get_db), _: User = Depends(require_admin)
):
    """ObtÃ©m detalhes de usuÃ¡rio + assinaturas (admin)."""
    result = await db.execute(select(User).where(User.id == user_id))
    user = result.scalar_one_or_none()

    if not user:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="UsuÃ¡rio nÃ£o encontrado"
        )

    sub_result = await db.execute(select(Subscription).where(Subscription.user_id == user.id))
    subscriptions = sub_result.scalars().all()

    devices_result = await db.execute(
        select(SubscriptionDevice)
        .where(SubscriptionDevice.subscription_id.in_([s.id for s in subscriptions]))
        .where(SubscriptionDevice.revoked_at.is_(None))
        .order_by(SubscriptionDevice.last_seen_at.desc())
    )
    devices = devices_result.scalars().all() if subscriptions else []

    payments_result = await db.execute(
        select(Payment)
        .where(Payment.user_id == user.id)
        .order_by(Payment.created_at.desc())
        .limit(20)
    )
    payments = payments_result.scalars().all()

    return {
        "user": {
            "id": user.id,
            "email": user.email,
            "full_name": user.full_name,
            "phone": user.phone,
            "is_active": user.is_active,
            "is_admin": user.is_admin,
            "email_verified": user.email_verified,
            "created_at": user.created_at,
        },
        "subscriptions": [
            {
                "id": s.id,
                "plan_id": s.plan_id,
                "status": s.status,
                "current_period_end": s.current_period_end,
                "cancel_at_period_end": s.cancel_at_period_end,
            }
            for s in subscriptions
        ],
        "payments": [
            {
                "id": p.id,
                "amount_cents": p.amount_cents,
                "currency": p.currency,
                "status": p.status,
                "payment_method": p.payment_method,
                "mercadopago_payment_id": p.mercadopago_payment_id,
                "paid_at": p.paid_at,
                "created_at": p.created_at,
            }
            for p in payments
        ],
        "devices": [
            {
                "device_id": d.device_id,
                "device_name": d.device_name,
                "bound_at": d.created_at,
                "last_seen_at": d.last_seen_at,
            }
            for d in devices
        ],
    }


@router.get("/payments")
async def list_payments(
    page: int = Query(1, ge=1),
    page_size: int = Query(20, ge=1, le=100),
    payment_status: str | None = Query(None, alias="status"),
    email: str | None = None,
    db: AsyncSession = Depends(get_db),
    _: User = Depends(require_admin),
):
    """Cobrancas registradas (suporte: "o cliente pagou?")."""
    query = (
        select(Payment, User.email)
        .join(User, User.id == Payment.user_id, isouter=True)
        .order_by(Payment.created_at.desc())
    )
    if payment_status:
        query = query.where(Payment.status == payment_status)
    if email:
        query = query.where(User.email.ilike(f"%{email.lower()}%"))

    count_query = select(func.count()).select_from(query.subquery())
    total = (await db.execute(count_query)).scalar_one()

    rows = (await db.execute(query.offset((page - 1) * page_size).limit(page_size))).all()

    return {
        "payments": [
            {
                "id": payment.id,
                "user_id": payment.user_id,
                "email": payer_email,
                "subscription_id": payment.subscription_id,
                "amount_cents": payment.amount_cents,
                "currency": payment.currency,
                "status": payment.status,
                "payment_method": payment.payment_method,
                "mercadopago_payment_id": payment.mercadopago_payment_id,
                "paid_at": payment.paid_at,
                "created_at": payment.created_at,
            }
            for payment, payer_email in rows
        ],
        "total": total,
        "page": page,
        "page_size": page_size,
    }


@router.get("/crashes")
async def list_client_errors(
    page: int = Query(1, ge=1),
    page_size: int = Query(20, ge=1, le=100),
    db: AsyncSession = Depends(get_db),
    _: User = Depends(require_admin),
):
    """Erros e travamentos relatados pelo app ("o app fechou sozinho")."""
    total = (await db.execute(select(func.count()).select_from(ClientError))).scalar_one()
    rows = (
        (
            await db.execute(
                select(ClientError)
                .order_by(ClientError.created_at.desc())
                .offset((page - 1) * page_size)
                .limit(page_size)
            )
        )
        .scalars()
        .all()
    )

    return {
        "errors": [
            {
                "id": error.id,
                "app_version": error.app_version,
                "device": error.device,
                "android": error.android,
                "message": error.message,
                "stacktrace": error.stacktrace,
                "created_at": error.created_at,
            }
            for error in rows
        ],
        "total": total,
        "page": page,
        "page_size": page_size,
    }


@router.get("/streams")
async def list_stream_sessions(
    db: AsyncSession = Depends(get_db),
    _: User = Depends(require_admin),
):
    """Quem esta assistindo agora (limite de telas).

    Suporte usa para responder "esta dizendo que o plano e de 1 tela" sem
    adivinhar: mostra a conta, o aparelho e o canal de cada sessao ativa.
    """
    now = datetime.now(UTC)
    rows = (
        await db.execute(
            select(StreamSession, User)
            .join(User, User.id == StreamSession.user_id)
            .where(StreamSession.ended_at.is_(None))
            .order_by(StreamSession.last_heartbeat.desc())
            .limit(200)
        )
    ).all()

    active = []
    for session, user in rows:
        last_heartbeat = session.last_heartbeat
        if last_heartbeat.tzinfo is None:
            last_heartbeat = last_heartbeat.replace(tzinfo=UTC)
        alive = (now - last_heartbeat).total_seconds() <= settings.STREAM_SESSION_TIMEOUT_SECONDS
        active.append(
            {
                "session_id": session.id,
                "user_id": user.id,
                "email": user.email,
                "device_id": session.device_id,
                "channel": session.channel_name,
                "channel_ref": session.channel_ref,
                "started_at": session.started_at,
                "last_heartbeat": session.last_heartbeat,
                # True = contando para o limite de telas agora.
                "active": alive,
            }
        )

    return {
        "sessions": active,
        "active_count": sum(1 for item in active if item["active"]),
        "limit_seconds": settings.STREAM_SESSION_TIMEOUT_SECONDS,
    }


@router.post("/subscriptions/{subscription_id}/sync")
async def sync_subscription(
    subscription_id: UUID,
    db: AsyncSession = Depends(get_db),
    _: User = Depends(require_admin),
):
    """Concilia uma assinatura com o Mercado Pago na hora (suporte).

    Caminho de emergencia quando o cliente pagou e o acesso nao liberou:
    busca a assinatura na fonte, grava a cobranca e atualiza o periodo.
    """
    result = await db.execute(select(Subscription).where(Subscription.id == subscription_id))
    subscription = result.scalar_one_or_none()
    if subscription is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="Assinatura não encontrada"
        )

    synced = await sync_preapproval(subscription_id)

    await db.refresh(subscription)
    return {
        "synced": synced,
        "id": subscription.id,
        "status": subscription.status,
        "current_period_end": subscription.current_period_end,
        "mercadopago_subscription_id": subscription.mercadopago_subscription_id,
        "has_access": subscription.has_access,
    }


@router.post("/users/{user_id}/devices/revoke")
async def revoke_user_devices(
    user_id: UUID, db: AsyncSession = Depends(get_db), _: User = Depends(require_admin)
):
    """Desvincula todos os aparelhos do usuario (suporte ao cliente)."""
    result = await db.execute(select(User).where(User.id == user_id))
    if result.scalar_one_or_none() is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="UsuÃ¡rio nÃ£o encontrado"
        )

    ids_result = await db.execute(select(Subscription.id).where(Subscription.user_id == user_id))
    subscription_ids = list(ids_result.scalars().all())
    revoked = await revoke_all_devices(db, subscription_ids)
    return {"revoked": revoked}


@router.patch("/users/{user_id}/toggle-admin")
async def toggle_admin(
    user_id: UUID, db: AsyncSession = Depends(get_db), _: User = Depends(require_admin)
):
    """Alterna status admin do usuÃ¡rio."""
    result = await db.execute(select(User).where(User.id == user_id))
    user = result.scalar_one_or_none()

    if not user:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Usuário não encontrado")

    if user.is_admin and user.is_active and await _active_admin_count(db) <= 1:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Nao e possivel remover o ultimo administrador ativo.",
        )

    user.is_admin = not user.is_admin
    await db.commit()
    return {"id": user.id, "is_admin": user.is_admin}


@router.patch("/users/{user_id}/toggle-active")
async def toggle_user_active(
    user_id: UUID, db: AsyncSession = Depends(get_db), _: User = Depends(require_admin)
):
    """Ativa/desativa usuÃ¡rio."""
    result = await db.execute(select(User).where(User.id == user_id))
    user = result.scalar_one_or_none()

    if not user:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Usuário não encontrado")

    if user.is_admin and user.is_active and await _active_admin_count(db) <= 1:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Nao e possivel desativar o ultimo administrador ativo.",
        )

    user.is_active = not user.is_active
    await db.commit()
    return {"id": user.id, "is_active": user.is_active}


@router.post("/users/{user_id}/make-owner")
async def make_user_owner(
    user_id: UUID, db: AsyncSession = Depends(get_db), _: User = Depends(require_admin)
):
    """
    Promove um usuÃ¡rio a dono do app (admin) e ativa sua subscription.
    Ãštil para configurar o proprietÃ¡rio apÃ³s o cadastro.
    """
    try:
        result = await db.execute(select(User).where(User.id == user_id))
        user = result.scalar_one_or_none()
        if not user:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND, detail="UsuÃ¡rio nÃ£o encontrado"
            )

        user.is_admin = True
        user.is_active = True

        # Garante o plano comercial (trial e assinatura usam o mesmo)
        plan = await get_or_create_plan(db)

        # Ativa ou cria subscription
        sub_result = await db.execute(select(Subscription).where(Subscription.user_id == user.id))
        subscription = sub_result.scalar_one_or_none()
        now = datetime.now(UTC)
        period_end = now + timedelta(days=365)
        if subscription is None:
            subscription = Subscription(
                user_id=user.id,
                plan_id=plan.id,
                status="active",
                current_period_start=now,
                current_period_end=period_end,
                auto_renew=True,
            )
            db.add(subscription)
        else:
            subscription.plan_id = plan.id
            subscription.status = "active"
            subscription.current_period_start = now
            subscription.current_period_end = period_end
            subscription.auto_renew = True
            subscription.cancelled_at = None

        await db.commit()
        await db.refresh(user)
        return {
            "id": user.id,
            "email": user.email,
            "is_admin": user.is_admin,
            "is_active": user.is_active,
            "subscription_status": subscription.status,
        }
    except HTTPException:
        raise
    except Exception:
        await db.rollback()
        logger.exception("Erro ao processar solicitacao administrativa")
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Erro interno ao processar a solicitacao.",
        ) from None


# ----------------------------------------------------------------------
# Linha propria do provedor de IPTV (revogacao por assinante)
#
# Sem isso todos os assinantes usam a MESMA URL (IPTV_PLAYLIST_URL) e um
# vazamento nao pode ser revogado sem trocar a credencial de todos. Quando o
# provedor permite subconta, o admin grava aqui a URL da linha do cliente; o
# /player/playlist passa a entrega-la no lugar da compartilhada.
# ----------------------------------------------------------------------


class ProviderLineRequest(BaseModel):
    playlist_url: str
    note: str | None = None


@router.post("/subscriptions/{subscription_id}/line")
async def set_provider_line(
    subscription_id: UUID,
    payload: ProviderLineRequest,
    admin: User = Depends(require_admin),
    db: AsyncSession = Depends(get_db),
):
    """Vincula a linha propria (credencial do provedor) a uma assinatura."""
    result = await db.execute(select(Subscription).where(Subscription.id == subscription_id))
    subscription = result.scalar_one_or_none()
    if subscription is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="Assinatura nao encontrada"
        )

    url = payload.playlist_url.strip()
    if not url.startswith(("http://", "https://")):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="A URL da linha precisa ser http(s)",
        )

    subscription.provider_playlist_url = url[:2000]
    subscription.provider_revoked_at = None
    await db.commit()
    logger.info(
        "Linha propria vinculada: subscription=%s por admin=%s", subscription.id, admin.email
    )
    return {
        "subscription_id": str(subscription.id),
        "configured": True,
        "note": payload.note,
    }


@router.delete("/subscriptions/{subscription_id}/line")
async def revoke_provider_line(
    subscription_id: UUID,
    admin: User = Depends(require_admin),
    db: AsyncSession = Depends(get_db),
):
    """Revoga a linha propria (cliente volta para a playlist compartilhada)."""
    result = await db.execute(select(Subscription).where(Subscription.id == subscription_id))
    subscription = result.scalar_one_or_none()
    if subscription is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="Assinatura nao encontrada"
        )

    subscription.provider_revoked_at = datetime.now(UTC)
    subscription.provider_playlist_url = None
    await db.commit()
    logger.info(
        "Linha propria revogada: subscription=%s por admin=%s", subscription.id, admin.email
    )
    return {"subscription_id": str(subscription.id), "configured": False}


# ----------------------------------------------------------------------
# Gerencia de assinaturas (painel administrativo)
#
# O suporte precisa resolver no dia a dia: "paguei e venceu", "quero
# cancelar", "me da mais uma semana". Sem estas rotas o unico caminho era
# mexer no banco na mao. Tudo aqui exige admin e fica registrado no log.
# ----------------------------------------------------------------------

STATUS_ASSINATURA = {"active", "trial", "past_due", "cancelled", "expired", "pending"}


def _aware(value: datetime | None) -> datetime | None:
    """Normaliza datas do banco (o SQLite dos testes devolve sem timezone)."""
    if value is None:
        return None
    return value if value.tzinfo else value.replace(tzinfo=UTC)


def _tem_acesso(subscription: Subscription) -> bool:
    """Mesma regra de ``Subscription.has_access`` sem estourar com data naive."""
    now = datetime.now(UTC)
    fim = _aware(subscription.current_period_end)
    if fim is None or fim <= now:
        return False
    if subscription.status == "trial":
        trial_end = _aware(subscription.trial_end)
        return trial_end is None or trial_end > now
    if subscription.status != "active":
        return False
    cancelada_em = _aware(subscription.cancelled_at)
    return cancelada_em is None or cancelada_em > now


def _resumo_assinatura(
    subscription: Subscription, user: User | None = None, plan: Plan | None = None
) -> dict:
    now = datetime.now(UTC)
    fim = _aware(subscription.current_period_end)
    dias = int((fim - now).total_seconds() // 86400) if fim else None
    return {
        "id": subscription.id,
        "user_id": subscription.user_id,
        "email": user.email if user is not None else None,
        "full_name": user.full_name if user is not None else None,
        "plan_name": plan.name if plan is not None else None,
        "status": subscription.status,
        "current_period_start": subscription.current_period_start,
        "current_period_end": subscription.current_period_end,
        "trial_end": subscription.trial_end,
        "cancelled_at": subscription.cancelled_at,
        "cancel_at_period_end": subscription.cancel_at_period_end,
        "auto_renew": subscription.auto_renew,
        "days_remaining": dias,
        "has_access": _tem_acesso(subscription),
        "mercadopago_subscription_id": subscription.mercadopago_subscription_id,
        "provider_line": bool(subscription.provider_playlist_url),
        "created_at": subscription.created_at,
    }


async def _carregar_assinatura(db: AsyncSession, subscription_id: UUID):
    result = await db.execute(
        select(Subscription, User, Plan)
        .join(User, User.id == Subscription.user_id)
        .outerjoin(Plan, Plan.id == Subscription.plan_id)
        .where(Subscription.id == subscription_id)
    )
    return result.first()


class SubscriptionUpdateRequest(BaseModel):
    current_period_end: datetime | None = None
    status: str | None = None
    cancel_at_period_end: bool | None = None
    auto_renew: bool | None = None


class ExtendRequest(BaseModel):
    days: int = Field(30, ge=1, le=3650)


class CancelRequest(BaseModel):
    immediate: bool = False
    cancel_mercadopago: bool = True


class ReactivateRequest(BaseModel):
    days: int | None = Field(None, ge=0, le=3650)


class GrantRequest(BaseModel):
    days: int = Field(30, ge=1, le=3650)


@router.get("/subscriptions")
async def list_subscriptions(
    page: int = Query(1, ge=1),
    page_size: int = Query(20, ge=1, le=100),
    search: str | None = None,
    subscription_status: str | None = Query(None, alias="status"),
    expiring_days: int | None = Query(None, ge=1, le=3650),
    db: AsyncSession = Depends(get_db),
    _: User = Depends(require_admin),
):
    """Lista assinaturas com o cliente, ordenada por vencimento.

    ``expiring_days`` mostra o que vence (ou ja venceu) dentro da janela,
    que e a tela que o suporte usa todo dia.
    """
    query = (
        select(Subscription, User, Plan)
        .join(User, User.id == Subscription.user_id)
        .outerjoin(Plan, Plan.id == Subscription.plan_id)
    )

    if search and search.strip():
        termo = f"%{search.strip().lower()}%"
        query = query.where((User.email.ilike(termo)) | (User.full_name.ilike(termo)))
    if subscription_status:
        if subscription_status not in STATUS_ASSINATURA:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Status de assinatura invalido.",
            )
        query = query.where(Subscription.status == subscription_status)
    if expiring_days is not None:
        limite = datetime.now(UTC) + timedelta(days=expiring_days)
        query = query.where(Subscription.current_period_end <= limite)

    total = (
        await db.execute(select(func.count()).select_from(query.order_by(None).subquery()))
    ).scalar_one()

    rows = (
        await db.execute(
            query.order_by(Subscription.current_period_end.asc(), Subscription.id.asc())
            .offset((page - 1) * page_size)
            .limit(page_size)
        )
    ).all()

    return {
        "subscriptions": [
            _resumo_assinatura(subscription, user, plan) for subscription, user, plan in rows
        ],
        "total": total,
        "page": page,
        "page_size": page_size,
    }


@router.patch("/subscriptions/{subscription_id}")
async def update_subscription(
    subscription_id: UUID,
    payload: SubscriptionUpdateRequest,
    admin: User = Depends(require_admin),
    db: AsyncSession = Depends(get_db),
):
    """Ajusta data de vencimento e estado da assinatura.

    Se a data for empurrada para o futuro numa assinatura vencida/cancelada,
    o acesso volta automaticamente (era o efeito esperado no suporte). Se o
    admin mandar um status explicito, ele manda: nada e sobrescrito.
    """
    row = await _carregar_assinatura(db, subscription_id)
    if row is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="Assinatura nao encontrada"
        )
    subscription, user, plan = row

    if payload.status is not None and payload.status not in STATUS_ASSINATURA:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Status de assinatura invalido.",
        )

    agora = datetime.now(UTC)
    novo_fim = (
        _aware(payload.current_period_end)
        if payload.current_period_end is not None
        else _aware(subscription.current_period_end)
    )
    novo_status = payload.status if payload.status is not None else subscription.status

    # Valida antes de mexer no objeto: uma excecao no meio deixaria a sessao
    # com alteracoes pendentes.
    if novo_status == "active" and (novo_fim is None or novo_fim <= agora):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Para deixar como ativa, o vencimento precisa estar no futuro.",
        )

    subscription.current_period_end = novo_fim
    subscription.status = novo_status
    if payload.cancel_at_period_end is not None:
        subscription.cancel_at_period_end = payload.cancel_at_period_end
    if payload.auto_renew is not None:
        subscription.auto_renew = payload.auto_renew

    if subscription.status == "cancelled" and subscription.cancelled_at is None:
        subscription.cancelled_at = agora
    if subscription.status in ("active", "trial"):
        subscription.cancelled_at = None

    if (
        payload.status is None
        and subscription.status in ("expired", "cancelled")
        and novo_fim is not None
        and novo_fim > agora
    ):
        subscription.status = "active"
        subscription.cancelled_at = None
        subscription.cancel_at_period_end = False

    await db.commit()
    logger.info(
        "Assinatura %s ajustada por admin=%s (status=%s fim=%s)",
        subscription.id,
        admin.email,
        subscription.status,
        subscription.current_period_end,
    )
    return {"ok": True, "subscription": _resumo_assinatura(subscription, user, plan)}


@router.post("/subscriptions/{subscription_id}/extend")
async def extend_subscription(
    subscription_id: UUID,
    payload: ExtendRequest,
    admin: User = Depends(require_admin),
    db: AsyncSession = Depends(get_db),
):
    """Soma dias ao vencimento (a partir de hoje ou do fim atual, o que for maior)."""
    row = await _carregar_assinatura(db, subscription_id)
    if row is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="Assinatura nao encontrada"
        )
    subscription, user, plan = row

    agora = datetime.now(UTC)
    base = _aware(subscription.current_period_end) or agora
    if base < agora:
        base = agora
    subscription.current_period_end = base + timedelta(days=payload.days)

    if subscription.status in ("expired", "cancelled", "past_due", "pending"):
        subscription.status = "active"
        subscription.cancelled_at = None
        subscription.cancel_at_period_end = False

    await db.commit()
    logger.info(
        "Assinatura %s estendida em %s dias por admin=%s",
        subscription.id,
        payload.days,
        admin.email,
    )
    return {
        "ok": True,
        "message": f"{payload.days} dias adicionados.",
        "subscription": _resumo_assinatura(subscription, user, plan),
    }


@router.post("/subscriptions/{subscription_id}/cancel")
async def cancel_subscription(
    subscription_id: UUID,
    payload: CancelRequest,
    admin: User = Depends(require_admin),
    db: AsyncSession = Depends(get_db),
):
    """Cancela agora ou no fim do periodo pago.

    Com ``immediate`` os aparelhos sao desvinculados na hora (o cliente perde
    o acesso e nao continua assistindo ate o fim do periodo). A assinatura no
    Mercado Pago tambem e cancelada, senao o cliente seguiria sendo cobrado.
    """
    row = await _carregar_assinatura(db, subscription_id)
    if row is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="Assinatura nao encontrada"
        )
    subscription, user, plan = row

    agora = datetime.now(UTC)
    mercadopago: dict | None = None

    if payload.cancel_mercadopago and subscription.mercadopago_subscription_id:
        try:
            await cancel_preapproval(subscription.mercadopago_subscription_id)
            mercadopago = {"attempted": True, "ok": True}
        except Exception as exc:  # noqa: BLE001 - falha externa nao bloqueia o suporte
            logger.warning(
                "Falha ao cancelar preapproval %s: %s",
                subscription.mercadopago_subscription_id,
                exc,
            )
            mercadopago = {"attempted": True, "ok": False, "error": str(exc)[:200]}

    if payload.immediate:
        subscription.status = "cancelled"
        subscription.cancelled_at = agora
        subscription.cancel_at_period_end = False
        subscription.auto_renew = False
        await revoke_all_devices(db, [subscription.id])
    else:
        subscription.cancel_at_period_end = True
        subscription.auto_renew = False

    await db.commit()
    logger.info(
        "Assinatura %s cancelada (imediato=%s) por admin=%s",
        subscription.id,
        payload.immediate,
        admin.email,
    )
    return {
        "ok": True,
        "message": (
            "Assinatura cancelada agora." if payload.immediate else "Cancelada no fim do periodo."
        ),
        "mercadopago": mercadopago,
        "subscription": _resumo_assinatura(subscription, user, plan),
    }


@router.post("/subscriptions/{subscription_id}/reactivate")
async def reactivate_subscription(
    subscription_id: UUID,
    payload: ReactivateRequest,
    admin: User = Depends(require_admin),
    db: AsyncSession = Depends(get_db),
):
    """Devolve o acesso; ``days`` renova o periodo a partir do maior vencimento."""
    row = await _carregar_assinatura(db, subscription_id)
    if row is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="Assinatura nao encontrada"
        )
    subscription, user, plan = row

    agora = datetime.now(UTC)
    fim = _aware(subscription.current_period_end) or agora
    base = max(fim, agora)

    if payload.days:
        base = base + timedelta(days=payload.days)
    elif fim <= agora:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Assinatura vencida: informe quantos dias liberar.",
        )

    subscription.current_period_end = base
    subscription.status = "active"
    subscription.cancelled_at = None
    subscription.cancel_at_period_end = False
    subscription.auto_renew = True

    await db.commit()
    logger.info("Assinatura %s reativada por admin=%s", subscription.id, admin.email)
    return {
        "ok": True,
        "message": "Assinatura reativada.",
        "subscription": _resumo_assinatura(subscription, user, plan),
    }


@router.post("/users/{user_id}/subscription")
async def grant_user_subscription(
    user_id: UUID,
    payload: GrantRequest,
    admin: User = Depends(require_admin),
    db: AsyncSession = Depends(get_db),
):
    """Cria ou renova a assinatura de um usuario manualmente.

    Usado quando o cliente pagou por fora (Pix, dinheiro) ou quando a conta
    ficou sem nenhuma assinatura. Nao mexe no Mercado Pago.
    """
    result = await db.execute(select(User).where(User.id == user_id))
    user = result.scalar_one_or_none()
    if user is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Usuario nao encontrado")

    plan = await get_or_create_plan(db)
    sub_result = await db.execute(
        select(Subscription)
        .where(Subscription.user_id == user.id)
        .order_by(Subscription.created_at.desc())
        .limit(1)
    )
    subscription = sub_result.scalars().first()

    agora = datetime.now(UTC)
    if subscription is None:
        subscription = Subscription(
            user_id=user.id,
            plan_id=plan.id,
            status="active",
            current_period_start=agora,
            current_period_end=agora + timedelta(days=payload.days),
            auto_renew=False,
        )
        db.add(subscription)
    else:
        base = max(_aware(subscription.current_period_end) or agora, agora)
        subscription.plan_id = plan.id
        subscription.status = "active"
        subscription.current_period_start = agora
        subscription.current_period_end = base + timedelta(days=payload.days)
        subscription.cancelled_at = None
        subscription.cancel_at_period_end = False
        subscription.auto_renew = False

    await db.commit()
    logger.info(
        "Assinatura manual de %s dias: user=%s por admin=%s",
        payload.days,
        user.email,
        admin.email,
    )
    return {
        "ok": True,
        "message": f"Assinatura liberada por {payload.days} dias.",
        "subscription": _resumo_assinatura(subscription, user, plan),
    }
