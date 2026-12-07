# routes/subscriptions.py - Rotas de assinaturas e webhooks
import logging
from datetime import UTC, datetime, timedelta
from uuid import UUID, uuid4

from fastapi import APIRouter, Depends, HTTPException, Request, status
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.config import settings
from app.database import get_db
from app.models.payment import Payment
from app.models.plan import Plan
from app.models.subscription import Subscription
from app.models.user import User
from app.schemas.payment import (
    CheckoutRequest,
    CheckoutResponse,
    PaymentHistoryItem,
    PaymentHistoryResponse,
    SubscriptionOverview,
    SubscriptionResponse,
)
from app.security.dependencies import get_current_user
from app.services.email_service import email_service
from app.services.mercadopago import (
    cancel_preapproval,
    create_checkout_preference,
    create_pix_preference,
    get_account_info,
    process_webhook,
    sync_preapproval,
    validate_webhook_signature,
)
from app.services.plans import get_or_create_plan

router = APIRouter(prefix="/subscriptions", tags=["Assinaturas"])

logger = logging.getLogger(__name__)


def _card_last_four(payment: Payment) -> str | None:
    """Ultimos 4 digitos do cartao, quando o Mercado Pago informa."""
    meta = payment.extra_metadata or {}
    payment_info = meta.get("payment") or {}
    sources = [payment_info, meta, payment_info.get("card") or {}]
    for source in sources:
        last_four = source.get("last_four_digits") or source.get("card_last_four_digits")
        if last_four:
            return str(last_four)
    return None


def _is_pix_subscription(subscription: Subscription) -> bool:
    """Diz se a linha nasceu de um Pix avulso (sem recorrencia)."""
    return (subscription.extra_metadata or {}).get("kind") == "pix_30d"


@router.get("", response_model=list[SubscriptionResponse])
async def list_my_subscriptions(
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    """Lista assinaturas do usuário logado."""
    result = await db.execute(
        select(Subscription)
        .where(Subscription.user_id == user.id)
        .order_by(Subscription.created_at.desc())
    )
    subscriptions = result.scalars().all()

    response = []
    for sub in subscriptions:
        plan_result = await db.execute(select(Plan).where(Plan.id == sub.plan_id))
        plan = plan_result.scalar_one()
        response.append(
            SubscriptionResponse(
                id=sub.id,
                plan_id=sub.plan_id,
                plan_name=plan.name,
                status=sub.status,
                current_period_start=sub.current_period_start,
                current_period_end=sub.current_period_end,
                trial_end=sub.trial_end,
                cancel_at_period_end=sub.cancel_at_period_end,
                auto_renew=sub.auto_renew,
                days_remaining=sub.days_remaining,
                is_active=sub.is_active,
                is_trial=sub.is_trial,
            )
        )
    return response


@router.get("/current", response_model=SubscriptionOverview)
async def current_subscription(
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    """Resumo da assinatura do usuário para a tela "Minha assinatura".

    Antes de responder, tenta sincronizar um checkout pendente direto no
    Mercado Pago. Assim o botão "Atualizar status" do app resolve mesmo se o
    webhook atrasar ou falhar, sem depender de suporte.
    """
    plan = await get_or_create_plan(db)

    result = await db.execute(
        select(Subscription)
        .where(Subscription.user_id == user.id)
        .order_by(Subscription.created_at.desc())
    )
    subscriptions = list(result.scalars().all())

    # Pendente: o pagamento pode ter sido aprovado sem o webhook chegar.
    # Varre todos os pendentes: com trial ativo a tela mostra outra
    # assinatura, e o checkout pago ficaria parado ate a proxima tarefa.
    for pending_sub in subscriptions:
        if pending_sub.status == "pending" and await sync_preapproval(pending_sub.id):
            await db.refresh(pending_sub)

    subscription = next(
        (sub for sub in subscriptions if sub.has_access),
        subscriptions[0] if subscriptions else None,
    )

    if subscription is not None:
        plan_result = await db.execute(select(Plan).where(Plan.id == subscription.plan_id))
        subscription_plan = plan_result.scalar_one_or_none()
        if subscription_plan is not None:
            plan = subscription_plan

    # Ultima cobranca aprovada: mostra a forma de pagamento no app para o
    # cliente nao precisar abrir suporte para saber o cartao usado.
    payment_method = None
    payment_last_four = None
    if subscription is not None:
        payment_result = await db.execute(
            select(Payment)
            .where(
                Payment.subscription_id == subscription.id,
                Payment.status == "approved",
            )
            .order_by(Payment.created_at.desc())
            .limit(1),
        )
        last_payment = payment_result.scalar_one_or_none()
        if last_payment is not None:
            payment_method = last_payment.payment_method
            payment_last_four = _card_last_four(last_payment)

    return SubscriptionOverview(
        subscription_id=subscription.id if subscription is not None else None,
        plan_id=plan.id,
        plan_name=plan.name,
        plan_description=plan.description,
        price_cents=plan.price_cents,
        currency=plan.currency,
        interval=plan.interval,
        max_devices=plan.max_devices,
        max_streams=plan.max_simultaneous_streams,
        status=subscription.status if subscription is not None else "none",
        days_remaining=subscription.days_remaining if subscription is not None else 0,
        current_period_end=subscription.current_period_end if subscription is not None else None,
        trial_end=subscription.trial_end if subscription is not None else None,
        cancel_at_period_end=(
            subscription.cancel_at_period_end if subscription is not None else False
        ),
        auto_renew=subscription.auto_renew if subscription is not None else False,
        has_access=subscription.has_access if subscription is not None else False,
        payment_method=payment_method,
        payment_last_four=payment_last_four,
    )


@router.get("/me/payments", response_model=PaymentHistoryResponse)
async def list_my_payments(
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    """Historico de cobrancas do proprio usuario (aba Pagamentos do app).

    Somente as linhas ligadas a conta autenticada. O metadata bruto fica de
    fora da resposta para nao expor detalhes internos do Mercado Pago.
    """
    result = await db.execute(
        select(Payment)
        .where(Payment.user_id == user.id)
        .order_by(Payment.created_at.desc())
        .limit(100)
    )
    payments = result.scalars().all()
    return PaymentHistoryResponse(
        payments=[
            PaymentHistoryItem(
                id=payment.id,
                amount_cents=payment.amount_cents,
                currency=payment.currency,
                status=payment.status,
                payment_method=payment.payment_method,
                paid_at=payment.paid_at,
                created_at=payment.created_at,
            )
            for payment in payments
        ]
    )


@router.get("/{subscription_id}", response_model=SubscriptionResponse)
async def get_subscription(
    subscription_id: UUID,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    """Obtém detalhes de uma assinatura específica."""
    result = await db.execute(
        select(Subscription)
        .where(Subscription.id == subscription_id)
        .where(Subscription.user_id == user.id)
    )
    subscription = result.scalar_one_or_none()

    if not subscription:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="Assinatura não encontrada"
        )

    plan_result = await db.execute(select(Plan).where(Plan.id == subscription.plan_id))
    plan = plan_result.scalar_one()

    return SubscriptionResponse(
        id=subscription.id,
        plan_id=subscription.plan_id,
        plan_name=plan.name,
        status=subscription.status,
        current_period_start=subscription.current_period_start,
        current_period_end=subscription.current_period_end,
        trial_end=subscription.trial_end,
        cancel_at_period_end=subscription.cancel_at_period_end,
        auto_renew=subscription.auto_renew,
        days_remaining=subscription.days_remaining,
        is_active=subscription.is_active,
        is_trial=subscription.is_trial,
    )


@router.post("/checkout", response_model=CheckoutResponse)
async def create_checkout(
    data: CheckoutRequest,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    """
    Cria preferência de checkout no Mercado Pago.
    Retorna URL para redirecionar usuário ao pagamento.
    """
    # Verifica plano
    plan_result = await db.execute(select(Plan).where(Plan.id == data.plan_id))
    plan = plan_result.scalar_one_or_none()

    if not plan or not plan.is_active:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Plano não encontrado")

    # Um usuario pode ter o trial antigo e a assinatura paga ao mesmo tempo.
    # Nao abre outro checkout para quem ja tem assinatura paga valida.
    existing_result = await db.execute(
        select(Subscription)
        .where(Subscription.user_id == user.id)
        .order_by(Subscription.created_at.desc())
    )
    existing_subscriptions = existing_result.scalars().all()
    paid_active = next(
        (sub for sub in existing_subscriptions if sub.status == "active" and sub.has_access),
        None,
    )
    if paid_active is not None:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail={
                "code": "already_active",
                "message": "Sua assinatura já está ativa.",
            },
        )

    # Conta coletora de teste nao consegue cobrar cliente real: o Mercado
    # Pago recusa no fim do checkout com "Both payer and collector must be
    # real or test users". Melhor avisar agora do que mandar o cliente para
    # uma tela de pagamento que sempre falha.
    account = await get_account_info()
    if account is not None and account.get("is_test_user"):
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail={
                "code": "payments_unavailable",
                "message": "O pagamento esta temporariamente indisponivel. "
                "Tente novamente mais tarde ou fale com o suporte.",
            },
        )

    # O app Android precisa voltar para a pagina com app=1; nela o
    # checkout.html reabre o app pelo deep link eftv://open. Sem isso o
    # cliente terminava o pagamento no navegador e nao voltava.
    back_urls = data.back_urls
    if data.app_platform == "android":
        frontend = settings.FRONTEND_URL.rstrip("/")
        back_urls = {"success": f"{frontend}/checkout.html?app=1"}

    now = datetime.now(UTC)

    if data.payment_method == "pix":
        # Pix nao existe na assinatura recorrente. E um pagamento avulso de
        # 30 dias, sem renovacao automatica, conciliado pelo webhook.
        payment_id = uuid4()
        reference = f"{user.id}:{payment_id}"

        subscription = next(
            (
                sub
                for sub in existing_subscriptions
                if sub.status == "pending" and _is_pix_subscription(sub)
            ),
            None,
        )
        if subscription is not None:
            subscription.plan_id = plan.id
            subscription.current_period_start = now
            subscription.current_period_end = now
            subscription.extra_metadata = {
                **(subscription.extra_metadata or {}),
                "kind": "pix_30d",
            }
        else:
            subscription = Subscription(
                user_id=user.id,
                plan_id=plan.id,
                status="pending",
                current_period_start=now,
                current_period_end=now,
                auto_renew=False,
                extra_metadata={"kind": "pix_30d"},
            )
            db.add(subscription)
            await db.flush()

        # Grava a linha ANTES de criar o link: se o Mercado Pago aprovar o
        # pagamento e a resposta se perder, o webhook ainda acha o checkout
        # pelo external_reference ``usuario:pagamento``.
        payment = Payment(
            id=payment_id,
            user_id=user.id,
            subscription_id=subscription.id,
            plan_id=plan.id,
            amount_cents=plan.price_cents,
            currency=plan.currency or "BRL",
            status="pending",
            payment_method="pix",
            extra_metadata={
                "kind": "pix_30d",
                "external_reference": reference,
            },
        )
        db.add(payment)
        await db.commit()

        try:
            preference = await create_pix_preference(
                user=user,
                plan=plan,
                payer_email=data.payer_email or user.email,
                back_urls=back_urls,
                external_reference=reference,
            )
        except RuntimeError as exc:
            payment.status = "cancelled"
            await db.commit()
            logger.error("Mercado Pago recusou o checkout Pix: %s", exc)
            raise HTTPException(
                status_code=status.HTTP_502_BAD_GATEWAY,
                detail={
                    "code": "checkout_failed",
                    "message": "Nao foi possivel iniciar o pagamento agora. "
                    f"Detalhe tecnico: {str(exc)[:280]}",
                },
            ) from exc

        payment.mercadopago_preference_id = preference["id"]
        payment.extra_metadata = {
            **(payment.extra_metadata or {}),
            "preference_id": preference["id"],
        }
        await db.commit()

        return CheckoutResponse(
            preference_id=preference["id"],
            init_point=preference["init_point"],
            sandbox_init_point=preference.get("sandbox_init_point"),
            # O Pix e pago em minutos; 24h e um teto pratico para o link.
            expires_at=now + timedelta(days=1),
        )

    # Cartao: assinatura recorrente (preapproval).
    try:
        preference = await create_checkout_preference(
            user=user,
            plan=plan,
            payer_email=data.payer_email or user.email,
            payer_name=data.payer_name or user.full_name,
            payer_phone=data.payer_phone or user.phone,
            payer_cpf=data.payer_cpf,
            back_urls=back_urls,
            db=db,
        )
    except RuntimeError as exc:
        # Antes o cliente via "erro interno" e o suporte nao sabia o motivo.
        # A mensagem do Mercado Pago e de validacao, nao tem segredo, e evita
        # ida e volta para descobrir o que recusou a assinatura.
        logger.error("Mercado Pago recusou o checkout: %s", exc)
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail={
                "code": "checkout_failed",
                "message": "Nao foi possivel iniciar o pagamento agora. "
                f"Detalhe tecnico: {str(exc)[:280]}",
            },
        ) from exc

    # Reaproveita um checkout pendente em vez de acumular linhas. Um checkout
    # Pix pendente nao serve para o cartao (e vice-versa): sao fluxos
    # diferentes, com ciclos de vida diferentes.
    preapproval_id = preference.get("preapproval_id")
    subscription = next(
        (
            sub
            for sub in existing_subscriptions
            if sub.status == "pending" and not _is_pix_subscription(sub)
        ),
        None,
    )
    if subscription is not None:
        subscription.plan_id = plan.id
        subscription.mercadopago_subscription_id = preapproval_id
        subscription.current_period_start = now
        subscription.current_period_end = now
    else:
        subscription = Subscription(
            user_id=user.id,
            plan_id=plan.id,
            status="pending",
            mercadopago_subscription_id=preapproval_id,
            current_period_start=now,
            current_period_end=now,
        )
        db.add(subscription)
    await db.commit()

    return CheckoutResponse(
        preference_id=preference["id"],
        init_point=preference["init_point"],
        sandbox_init_point=preference.get("sandbox_init_point"),
        # O preapproval pendente nao informa validade; 24h e um teto pratico.
        expires_at=now + timedelta(days=1),
    )


@router.post("/webhook/mercadopago", status_code=status.HTTP_200_OK)
async def mercadopago_webhook(
    request: Request,
    db: AsyncSession = Depends(get_db),
):
    """
    Webhook do Mercado Pago para eventos de assinatura/pagamento.
    Processa: assinatura autorizada/cancelada e cobranças recorrentes.
    """
    try:
        payload = await request.json()
    except ValueError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Corpo do webhook inválido",
        ) from exc
    if not isinstance(payload, dict):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Corpo do webhook inválido",
        )

    # O id do recurso pode vir na query (?data.id=...) ou no corpo.
    data_id = request.query_params.get("data.id") or request.query_params.get("id")
    if not data_id:
        data = payload.get("data") or {}
        data_id = data.get("id") or payload.get("id")
    data_id = str(data_id) if data_id else None

    # Valida o HMAC do header x-signature (quando o segredo esta configurado).
    if not validate_webhook_signature(request.headers, data_id):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Assinatura do webhook inválida",
        )

    await process_webhook(payload, db, data_id=data_id)

    return {"status": "ok"}


@router.post("/{subscription_id}/cancel", response_model=SubscriptionResponse)
async def cancel_subscription(
    subscription_id: UUID,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    """Cancela assinatura do usuário (cancela no próximo ciclo)."""
    result = await db.execute(
        select(Subscription)
        .where(Subscription.id == subscription_id)
        .where(Subscription.user_id == user.id)
    )
    subscription = result.scalar_one_or_none()

    if not subscription:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="Assinatura não encontrada"
        )

    if subscription.status not in ["active", "trial"]:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST, detail="Assinatura não pode ser cancelada"
        )

    subscription.cancel_at_period_end = True
    subscription.auto_renew = False
    await db.commit()
    await db.refresh(subscription)

    # Corta a recorrencia no Mercado Pago. Sem isso o cartao continuaria
    # sendo cobrado todo mes e o verificador de vencimento reativaria a
    # assinatura. Se a chamada falhar, o cancelamento local segue valendo:
    # o verificador nao renova quem pediu cancelamento e o erro fica nos
    # logs (suporte: /admin/payments mostra se houve cobranca indevida).
    if subscription.mercadopago_subscription_id:
        try:
            await cancel_preapproval(str(subscription.mercadopago_subscription_id))
        except Exception:  # noqa: BLE001
            logger.error(
                "Cancelamento local da assinatura %s, mas falhou ao cancelar " "no Mercado Pago",
                subscription.id,
                exc_info=True,
            )

    plan_result = await db.execute(select(Plan).where(Plan.id == subscription.plan_id))
    plan = plan_result.scalar_one()

    # Confirma o cancelamento por email: o cliente precisa saber ate quando
    # ainda tem acesso e que nao sera cobrado de novo. Falha de email nao
    # desfaz o cancelamento.
    try:
        period_end = subscription.current_period_end
        if period_end.tzinfo is None:
            period_end = period_end.replace(tzinfo=UTC)
        await email_service.send_cancellation_email(
            user.email,
            period_end.strftime("%d/%m/%Y"),
            user.full_name,
        )
    except Exception:  # noqa: BLE001
        logger.warning(
            "Cancelamento da assinatura %s feito, mas o email nao saiu",
            subscription.id,
            exc_info=True,
        )

    return SubscriptionResponse(
        id=subscription.id,
        plan_id=subscription.plan_id,
        plan_name=plan.name,
        status=subscription.status,
        current_period_start=subscription.current_period_start,
        current_period_end=subscription.current_period_end,
        trial_end=subscription.trial_end,
        cancel_at_period_end=subscription.cancel_at_period_end,
        auto_renew=subscription.auto_renew,
        days_remaining=subscription.days_remaining,
        is_active=subscription.is_active,
        is_trial=subscription.is_trial,
    )
