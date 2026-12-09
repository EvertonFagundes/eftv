# tests/test_admin_subscriptions.py - Gerencia de assinaturas pelo painel admin
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from uuid import uuid4

import pytest
from fastapi import HTTPException

from app.models.subscription import Subscription
from app.routes import admin


class FakeResult:
    def __init__(self, value=None) -> None:
        self.value = value

    def scalar_one(self):
        return self.value

    def scalar_one_or_none(self):
        return self.value

    def scalars(self):
        return self

    def all(self):
        return self.value

    def first(self):
        return self.value


class FakeSession:
    """Entrega resultados na ordem em que as consultas chegam na rota."""

    def __init__(self, *results) -> None:
        self.results = list(results)
        self.commits = 0

    async def execute(self, *args, **kwargs):
        if self.results:
            return FakeResult(self.results.pop(0))
        return FakeResult(None)

    async def commit(self) -> None:
        self.commits += 1

    async def refresh(self, obj) -> None:
        return None

    def add(self, obj) -> None:
        self.added = getattr(self, "added", [])
        self.added.append(obj)


def make_user(email="cliente@example.com") -> SimpleNamespace:
    return SimpleNamespace(
        id=uuid4(),
        email=email,
        full_name="Cliente Teste",
        is_active=True,
        is_admin=False,
        email_verified=True,
        created_at=datetime.now(UTC),
    )


def make_plan() -> SimpleNamespace:
    return SimpleNamespace(id=uuid4(), name="Mensal")


def make_subscription(user, plan, *, days=10, status="active", **kwargs) -> Subscription:
    agora = datetime.now(UTC)
    return Subscription(
        id=kwargs.pop("id", uuid4()),
        user_id=user.id,
        plan_id=plan.id,
        status=status,
        current_period_start=agora - timedelta(days=30),
        current_period_end=agora + timedelta(days=days) - timedelta(minutes=1),
        **kwargs,
    )


async def test_list_subscriptions_returns_summary_and_filters():
    user = make_user()
    plan = make_plan()
    sub = make_subscription(user, plan, days=7)
    session = FakeSession(1, [(sub, user, plan)])

    payload = await admin.list_subscriptions(
        page=1,
        page_size=20,
        search="cliente",
        subscription_status="active",
        expiring_days=10,
        db=session,
        _=None,
    )

    assert payload["total"] == 1
    entry = payload["subscriptions"][0]
    assert entry["email"] == "cliente@example.com"
    assert entry["plan_name"] == "Mensal"
    assert entry["has_access"] is True
    assert entry["days_remaining"] == 6


async def test_list_subscriptions_rejects_unknown_status():
    session = FakeSession()

    with pytest.raises(HTTPException) as exc:
        await admin.list_subscriptions(
            page=1,
            page_size=20,
            search=None,
            subscription_status="banana",
            expiring_days=None,
            db=session,
            _=None,
        )

    assert exc.value.status_code == 400


async def test_extend_expired_subscription_reactivates_access():
    user = make_user()
    plan = make_plan()
    sub = make_subscription(user, plan, days=-3, status="expired")
    session = FakeSession((sub, user, plan))

    payload = await admin.extend_subscription(
        sub.id,
        admin.ExtendRequest(days=30),
        admin=SimpleNamespace(email="dono@eftv.com"),
        db=session,
    )

    assert session.commits == 1
    assert sub.status == "active"
    assert payload["subscription"]["has_access"] is True
    assert payload["subscription"]["days_remaining"] >= 29


async def test_cancel_immediate_revokes_devices_and_mp(monkeypatch):
    user = make_user()
    plan = make_plan()
    sub = make_subscription(user, plan, mercadopago_subscription_id="pre-1")
    session = FakeSession((sub, user, plan))
    chamadas = {}

    async def fake_cancel(preapproval_id):
        chamadas["mp"] = preapproval_id
        return {"status": "cancelled"}

    async def fake_revoke(db, ids):
        chamadas["devices"] = list(ids)
        return 2

    monkeypatch.setattr(admin, "cancel_preapproval", fake_cancel)
    monkeypatch.setattr(admin, "revoke_all_devices", fake_revoke)

    payload = await admin.cancel_subscription(
        sub.id,
        admin.CancelRequest(immediate=True),
        admin=SimpleNamespace(email="dono@eftv.com"),
        db=session,
    )

    assert chamadas["mp"] == "pre-1"
    assert chamadas["devices"] == [sub.id]
    assert sub.status == "cancelled"
    assert sub.cancelled_at is not None
    assert payload["subscription"]["has_access"] is False
    assert payload["mercadopago"] == {"attempted": True, "ok": True}


async def test_cancel_at_period_end_keeps_access_until_end():
    user = make_user()
    plan = make_plan()
    sub = make_subscription(user, plan, days=15)
    session = FakeSession((sub, user, plan))

    payload = await admin.cancel_subscription(
        sub.id,
        admin.CancelRequest(immediate=False, cancel_mercadopago=False),
        admin=SimpleNamespace(email="dono@eftv.com"),
        db=session,
    )

    assert sub.cancel_at_period_end is True
    assert sub.auto_renew is False
    assert sub.status == "active"
    assert payload["subscription"]["has_access"] is True


async def test_cancel_reports_mercadopago_failure_without_blocking(monkeypatch):
    user = make_user()
    plan = make_plan()
    sub = make_subscription(user, plan, mercadopago_subscription_id="pre-2")
    session = FakeSession((sub, user, plan))

    async def fake_cancel(preapproval_id):
        raise RuntimeError("mp fora do ar")

    async def fake_revoke(db, ids):
        return 0

    monkeypatch.setattr(admin, "cancel_preapproval", fake_cancel)
    monkeypatch.setattr(admin, "revoke_all_devices", fake_revoke)

    payload = await admin.cancel_subscription(
        sub.id,
        admin.CancelRequest(immediate=True),
        admin=SimpleNamespace(email="dono@eftv.com"),
        db=session,
    )

    assert payload["mercadopago"]["ok"] is False
    assert "mp fora do ar" in payload["mercadopago"]["error"]
    assert sub.status == "cancelled"


async def test_reactivate_expired_requires_days():
    user = make_user()
    plan = make_plan()
    sub = make_subscription(user, plan, days=-5, status="expired")
    session = FakeSession((sub, user, plan))

    with pytest.raises(HTTPException) as exc:
        await admin.reactivate_subscription(
            sub.id,
            admin.ReactivateRequest(days=None),
            admin=SimpleNamespace(email="dono@eftv.com"),
            db=session,
        )

    assert exc.value.status_code == 400


async def test_reactivate_expired_with_days():
    user = make_user()
    plan = make_plan()
    sub = make_subscription(user, plan, days=-5, status="expired")
    session = FakeSession((sub, user, plan))

    payload = await admin.reactivate_subscription(
        sub.id,
        admin.ReactivateRequest(days=30),
        admin=SimpleNamespace(email="dono@eftv.com"),
        db=session,
    )

    assert sub.status == "active"
    assert sub.cancel_at_period_end is False
    assert payload["subscription"]["has_access"] is True


async def test_patch_future_date_reactivates_expired():
    user = make_user()
    plan = make_plan()
    sub = make_subscription(user, plan, days=-1, status="expired")
    session = FakeSession((sub, user, plan))
    novo_fim = datetime.now(UTC) + timedelta(days=20)

    payload = await admin.update_subscription(
        sub.id,
        admin.SubscriptionUpdateRequest(current_period_end=novo_fim),
        admin=SimpleNamespace(email="dono@eftv.com"),
        db=session,
    )

    assert sub.status == "active"
    assert sub.current_period_end == novo_fim
    assert payload["subscription"]["has_access"] is True


async def test_patch_active_with_past_date_is_rejected():
    user = make_user()
    plan = make_plan()
    sub = make_subscription(user, plan, days=10)
    session = FakeSession((sub, user, plan))

    with pytest.raises(HTTPException) as exc:
        await admin.update_subscription(
            sub.id,
            admin.SubscriptionUpdateRequest(
                status="active", current_period_end=datetime.now(UTC) - timedelta(days=1)
            ),
            admin=SimpleNamespace(email="dono@eftv.com"),
            db=session,
        )

    assert exc.value.status_code == 400
    assert sub.status == "active"


async def test_patch_explicit_cancelled_keeps_status_even_with_future_date():
    user = make_user()
    plan = make_plan()
    sub = make_subscription(user, plan, days=10)
    session = FakeSession((sub, user, plan))

    await admin.update_subscription(
        sub.id,
        admin.SubscriptionUpdateRequest(
            status="cancelled", current_period_end=datetime.now(UTC) + timedelta(days=10)
        ),
        admin=SimpleNamespace(email="dono@eftv.com"),
        db=session,
    )

    assert sub.status == "cancelled"
    assert sub.cancelled_at is not None


async def test_grant_creates_subscription_when_user_has_none(monkeypatch):
    user = make_user()
    plan = make_plan()
    session = FakeSession(user, None)

    async def fake_plan(db):
        return plan

    monkeypatch.setattr(admin, "get_or_create_plan", fake_plan)

    payload = await admin.grant_user_subscription(
        user.id,
        admin.GrantRequest(days=15),
        admin=SimpleNamespace(email="dono@eftv.com"),
        db=session,
    )

    assert session.commits == 1
    assert payload["subscription"]["status"] == "active"
    assert payload["subscription"]["days_remaining"] >= 14
    assert payload["subscription"]["auto_renew"] is False
