# tests/test_pix_checkout.py - Pix avulso (30 dias) via Checkout Pro
#
# A assinatura recorrente do Mercado Pago e cartao-only. O Pix e um pagamento
# unico: a preferencia exclui cartao/boleto, o webhook libera 30 dias e a
# conciliacao cobre o caso de o webhook atrasar.
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from uuid import uuid4

from app.config import settings
from app.models.payment import Payment
from app.models.subscription import Subscription
from app.routes.subscriptions import create_checkout
from app.schemas.payment import CheckoutRequest
from app.services import mercadopago


class FakeResult:
    def __init__(self, value=None) -> None:
        self.value = value

    def scalar_one_or_none(self):
        return self.value

    def scalars(self):
        return self

    def first(self):
        return self.value

    def all(self):
        if self.value is None:
            return []
        if isinstance(self.value, list):
            return self.value
        return [self.value]


class FakeSession:
    """Entrega resultados na ordem e guarda os objetos adicionados."""

    def __init__(self, *results) -> None:
        self.results = list(results)
        self.added = []
        self.committed = False

    async def execute(self, *args, **kwargs):
        if self.results:
            return FakeResult(self.results.pop(0))
        return FakeResult(None)

    def add(self, obj) -> None:
        self.added.append(obj)

    async def flush(self) -> None:
        for obj in self.added:
            if isinstance(obj, Subscription) and obj.id is None:
                obj.id = uuid4()

    async def commit(self) -> None:
        self.committed = True


class FakeDbContext:
    def __init__(self, session) -> None:
        self.session = session

    def __call__(self):
        return self

    async def __aenter__(self):
        return self.session

    async def __aexit__(self, *args) -> bool:
        return False


def make_subscription(**kwargs) -> Subscription:
    now = datetime.now(UTC)
    data = {
        "id": uuid4(),
        "user_id": uuid4(),
        "plan_id": uuid4(),
        "status": "pending",
        "current_period_start": now,
        "current_period_end": now,
        "auto_renew": False,
        "cancel_at_period_end": False,
        "extra_metadata": {"kind": "pix_30d"},
    }
    data.update(kwargs)
    return Subscription(**data)


def make_payment(subscription: Subscription, **kwargs) -> Payment:
    data = {
        "id": uuid4(),
        "user_id": subscription.user_id,
        "subscription_id": subscription.id,
        "plan_id": subscription.plan_id,
        "mercadopago_preference_id": "pref-1",
        "amount_cents": 1990,
        "currency": "BRL",
        "status": "pending",
        "payment_method": "pix",
        "extra_metadata": {"kind": "pix_30d"},
    }
    data.update(kwargs)
    return Payment(**data)


def pix_payment_payload(payment: Payment, **kwargs) -> dict:
    data = {
        "id": "mp-1",
        "status": "approved",
        "payment_method_id": "pix",
        "payment_type_id": "bank_transfer",
        "preference_id": "pref-1",
        "external_reference": f"{payment.user_id}:{payment.id}",
        "transaction_amount": 19.9,
        "currency_id": "BRL",
    }
    data.update(kwargs)
    return data


async def test_pix_preference_allows_only_pix(monkeypatch):
    captured = {}

    class FakeResponse:
        status_code = 200
        text = ""

        def json(self):
            return {"id": "pref-1", "init_point": "https://mp/pix"}

    class FakeClient:
        def __init__(self, *args, **kwargs) -> None:
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *args) -> None:
            return None

        async def post(self, url, json, headers):
            captured["url"] = url
            captured["json"] = json
            return FakeResponse()

    monkeypatch.setattr(mercadopago.httpx, "AsyncClient", FakeClient)
    monkeypatch.setattr(settings, "MERCADOPAGO_ACCESS_TOKEN", "token")
    monkeypatch.setattr(settings, "FRONTEND_URL", "https://site.eftv.test")
    monkeypatch.setattr(settings, "API_BASE_URL", "https://api.eftv.test")

    user = SimpleNamespace(id=uuid4())
    plan = SimpleNamespace(id=uuid4(), name="Mensal", price_cents=1990, currency="BRL")

    result = await mercadopago.create_pix_preference(
        user=user,
        plan=plan,
        payer_email="cliente@example.com",
        back_urls={"success": "https://site.eftv.test/checkout.html?status=success"},
        external_reference=f"{user.id}:{uuid4()}",
    )

    assert result["mode"] == "pix"
    assert result["init_point"] == "https://mp/pix"
    assert captured["url"].endswith("/checkout/preferences")
    payload = captured["json"]
    assert payload["items"][0]["unit_price"] == 19.9
    assert payload["items"][0]["title"] == "EFTV - Mensal (30 dias)"
    assert payload["payer"] == {"email": "cliente@example.com"}
    assert payload["external_reference"].startswith(str(user.id) + ":")
    assert payload["auto_return"] == "approved"
    assert payload["back_urls"]["success"] == "https://site.eftv.test/checkout.html?status=success"
    assert payload["notification_url"] == (
        "https://api.eftv.test/subscriptions/webhook/mercadopago?source_news=webhooks"
    )
    # So Pix: cartao, boleto e caixa eletronico ficam de fora.
    excluded = {item["id"] for item in payload["payment_methods"]["excluded_payment_types"]}
    assert excluded == {"credit_card", "debit_card", "ticket", "atm"}


async def test_pix_approved_activates_subscription_for_30_days(monkeypatch):
    subscription = make_subscription()
    payment = make_payment(subscription)
    session = FakeSession(payment, subscription)

    async def fake_get_payment(payment_id: str) -> dict:
        return pix_payment_payload(payment, id=payment_id)

    monkeypatch.setattr(mercadopago, "get_payment", fake_get_payment)

    await mercadopago.process_webhook({"type": "payment", "data": {"id": "mp-1"}}, session)

    assert payment.status == "approved"
    assert payment.mercadopago_payment_id == "mp-1"
    assert payment.payment_method == "pix"
    assert payment.paid_at is not None
    assert subscription.status == "active"
    assert subscription.auto_renew is False
    assert subscription.cancel_at_period_end is False
    remaining = subscription.current_period_end - datetime.now(UTC)
    assert timedelta(days=29) < remaining <= timedelta(days=30, seconds=5)


async def test_pix_webhook_is_idempotent(monkeypatch):
    subscription = make_subscription()
    payment = make_payment(subscription)
    # 1a chamada: pagamento + assinatura. 2a: so o pagamento ja aprovado.
    session = FakeSession(payment, subscription, payment)

    async def fake_get_payment(payment_id: str) -> dict:
        return pix_payment_payload(payment, id=payment_id)

    monkeypatch.setattr(mercadopago, "get_payment", fake_get_payment)

    await mercadopago.process_webhook({"type": "payment", "data": {"id": "mp-1"}}, session)
    first_end = subscription.current_period_end
    await mercadopago.process_webhook({"type": "payment", "data": {"id": "mp-1"}}, session)

    assert subscription.current_period_end == first_end
    assert len(session.added) == 0


async def test_pix_pending_webhook_preserves_checkout_reference(monkeypatch):
    subscription = make_subscription()
    payment = make_payment(subscription)
    payment.extra_metadata = {
        "kind": "pix_30d",
        "external_reference": "referencia-exata",
        "preference_id": "pref-1",
    }
    session = FakeSession(payment, subscription)

    async def fake_get_payment(payment_id: str) -> dict:
        return pix_payment_payload(payment, id=payment_id, status="pending")

    monkeypatch.setattr(mercadopago, "get_payment", fake_get_payment)

    await mercadopago.process_webhook({"type": "payment", "data": {"id": "mp-1"}}, session)

    assert payment.status == "pending"
    assert payment.extra_metadata["external_reference"] == "referencia-exata"
    assert payment.extra_metadata["preference_id"] == "pref-1"


async def test_card_payment_event_does_not_credit_pending_pix(monkeypatch):
    subscription = make_subscription()
    payment = make_payment(subscription)
    session = FakeSession()

    async def fake_get_payment(payment_id: str) -> dict:
        return pix_payment_payload(
            payment,
            id=payment_id,
            status="approved",
            payment_method_id="credit_card",
            payment_type_id="credit_card",
            preference_id=None,
            external_reference=str(subscription.user_id),
        )

    monkeypatch.setattr(mercadopago, "get_payment", fake_get_payment)

    await mercadopago.process_webhook({"type": "payment", "data": {"id": "mp-card"}}, session)

    assert payment.status == "pending"
    assert subscription.status == "pending"


async def test_pix_rejected_keeps_subscription_pending(monkeypatch):
    subscription = make_subscription()
    payment = make_payment(subscription)
    session = FakeSession(payment, subscription)

    async def fake_get_payment(payment_id: str) -> dict:
        return pix_payment_payload(payment, id=payment_id, status="rejected")

    monkeypatch.setattr(mercadopago, "get_payment", fake_get_payment)

    await mercadopago.process_webhook({"type": "payment", "data": {"id": "mp-2"}}, session)

    assert payment.status == "rejected"
    assert subscription.status == "pending"
    assert subscription.current_period_end <= datetime.now(UTC)


async def test_pix_refund_cancels_subscription(monkeypatch):
    subscription = make_subscription(status="active")
    subscription.current_period_end = datetime.now(UTC) + timedelta(days=20)
    payment = make_payment(subscription, status="approved", mercadopago_payment_id="mp-3")
    session = FakeSession(payment, subscription)

    async def fake_get_payment(payment_id: str) -> dict:
        return pix_payment_payload(payment, id=payment_id, status="refunded")

    monkeypatch.setattr(mercadopago, "get_payment", fake_get_payment)

    await mercadopago.process_webhook({"type": "payment", "data": {"id": "mp-3"}}, session)

    assert payment.status == "refunded"
    assert subscription.status == "cancelled"
    assert subscription.auto_renew is False


async def test_pix_late_pending_does_not_downgrade_approved(monkeypatch):
    subscription = make_subscription(status="active")
    subscription.current_period_end = datetime.now(UTC) + timedelta(days=25)
    payment = make_payment(subscription, status="approved", mercadopago_payment_id="mp-1")
    session = FakeSession(payment)

    async def fake_get_payment(payment_id: str) -> dict:
        return pix_payment_payload(payment, id=payment_id, status="pending")

    monkeypatch.setattr(mercadopago, "get_payment", fake_get_payment)

    await mercadopago.process_webhook({"type": "payment", "data": {"id": "mp-1"}}, session)

    assert payment.status == "approved"
    assert subscription.status == "active"


async def test_pix_late_approved_does_not_revive_refunded(monkeypatch):
    subscription = make_subscription(status="cancelled")
    payment = make_payment(subscription, status="refunded", mercadopago_payment_id="mp-1")
    session = FakeSession(payment)

    async def fake_get_payment(payment_id: str) -> dict:
        return pix_payment_payload(payment, id=payment_id, status="approved")

    monkeypatch.setattr(mercadopago, "get_payment", fake_get_payment)

    await mercadopago.process_webhook({"type": "payment", "data": {"id": "mp-1"}}, session)

    assert payment.status == "refunded"
    assert subscription.status == "cancelled"


async def test_sync_pix_payment_finds_approved_payment_without_webhook(monkeypatch):
    subscription = make_subscription()
    payment = make_payment(subscription)
    payment.extra_metadata = {
        "kind": "pix_30d",
        "external_reference": "referencia-exata",
    }
    session = FakeSession(payment)

    async def fake_search(**params) -> list[dict]:
        assert params["external_reference"] == "referencia-exata"
        return [
            {
                "id": "mp-9",
                "status": "approved",
                "payment_method_id": "pix",
                "payment_type_id": "bank_transfer",
            }
        ]

    async def fake_handle(payment_id: str, db) -> None:
        assert payment_id == "mp-9"
        payment.status = "approved"

    monkeypatch.setattr(mercadopago, "search_payments", fake_search)
    monkeypatch.setattr(mercadopago, "_handle_pix_payment", fake_handle)

    assert await mercadopago.sync_pix_payment(subscription, session) is True


async def test_sync_pix_payment_checks_older_pending_attempts(monkeypatch):
    subscription = make_subscription()
    newest = make_payment(subscription)
    newest.extra_metadata = {"kind": "pix_30d", "external_reference": "ref-nova"}
    older = make_payment(subscription)
    older.extra_metadata = {"kind": "pix_30d", "external_reference": "ref-antiga"}
    session = FakeSession([newest, older])

    calls = []

    async def fake_search(**params) -> list[dict]:
        calls.append(params["external_reference"])
        if params["external_reference"] == "ref-antiga":
            return [{"id": "mp-old", "status": "approved"}]
        return []

    async def fake_handle(payment_id: str, db) -> None:
        assert payment_id == "mp-old"
        older.status = "approved"

    monkeypatch.setattr(mercadopago, "search_payments", fake_search)
    monkeypatch.setattr(mercadopago, "_handle_pix_payment", fake_handle)

    assert await mercadopago.sync_pix_payment(subscription, session) is True
    assert calls == ["ref-nova", "ref-antiga"]


async def test_sync_preapproval_pix_does_not_search_card_preapproval(monkeypatch):
    subscription = make_subscription()
    session = FakeSession(subscription)
    monkeypatch.setattr(settings, "MERCADOPAGO_ACCESS_TOKEN", "token")
    monkeypatch.setattr("app.database.get_db_context", FakeDbContext(session))
    called = {}

    async def fake_sync_pix(sub, db) -> bool:
        called["pix"] = True
        sub.status = "active"
        return True

    async def fake_find(*args, **kwargs):
        called["preapproval"] = True
        return None

    monkeypatch.setattr(mercadopago, "sync_pix_payment", fake_sync_pix)
    monkeypatch.setattr(mercadopago, "find_preapproval_for_user", fake_find)

    assert await mercadopago.sync_preapproval(subscription.id) is True
    assert called == {"pix": True}
    assert session.committed is True


async def test_checkout_pix_creates_pending_payment(monkeypatch):
    plan = SimpleNamespace(
        id=uuid4(),
        name="Mensal",
        price_cents=1990,
        currency="BRL",
        is_active=True,
    )
    user = SimpleNamespace(
        id=uuid4(),
        email="cliente@example.com",
        full_name="Cliente",
        phone=None,
    )
    session = FakeSession(plan, [])
    captured = {}

    async def fake_account() -> dict:
        return {"is_test_user": False}

    async def fake_pix(**kwargs) -> dict:
        captured.update(kwargs)
        return {
            "id": "pref-1",
            "init_point": "https://mp/pix",
            "sandbox_init_point": None,
            "mode": "pix",
        }

    monkeypatch.setattr("app.routes.subscriptions.get_account_info", fake_account)
    monkeypatch.setattr("app.routes.subscriptions.create_pix_preference", fake_pix)

    response = await create_checkout(
        CheckoutRequest(plan_id=plan.id, payment_method="pix"),
        user=user,
        db=session,
    )

    assert response.preference_id == "pref-1"
    assert response.init_point == "https://mp/pix"
    assert captured["external_reference"].startswith(str(user.id) + ":")
    assert session.committed is True

    subscription = session.added[0]
    payment = session.added[1]
    assert isinstance(subscription, Subscription)
    assert subscription.status == "pending"
    assert subscription.auto_renew is False
    assert subscription.extra_metadata["kind"] == "pix_30d"
    assert isinstance(payment, Payment)
    assert payment.status == "pending"
    assert payment.payment_method == "pix"
    assert payment.subscription_id == subscription.id
    assert payment.mercadopago_preference_id == "pref-1"
    assert payment.amount_cents == 1990
    assert payment.extra_metadata["external_reference"] == captured["external_reference"]
