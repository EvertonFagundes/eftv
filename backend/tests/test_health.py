# tests/test_health.py - /health com o feed da release do GitHub
import pytest
from fastapi import Request

from app import main as main_module
from app.config import settings
from app.services.release_info import ReleaseInfo


@pytest.fixture(autouse=True)
def _no_mercadopago(monkeypatch):
    """O /health consulta o Mercado Pago; os testes nao podem sair para a rede."""

    async def sem_conta():
        return None

    monkeypatch.setattr(main_module, "mercadopago_account_info", sem_conta)


def make_request() -> Request:
    return Request(
        {
            "type": "http",
            "method": "GET",
            "path": "/health",
            "headers": [],
            "app": main_module.app,
        }
    )


async def test_health_prefere_release_do_github(monkeypatch):
    monkeypatch.setattr(settings, "APP_LATEST_VERSION_CODE", 53)
    monkeypatch.setattr(settings, "APP_LATEST_VERSION_NAME", "1.5.28")
    monkeypatch.setattr(settings, "APP_APK_URL", "")
    monkeypatch.setattr(
        main_module,
        "peek_release",
        lambda: ReleaseInfo(
            version_code=58,
            version_name="1.5.33",
            apk_url="https://github.com/EvertonFagundes/eftv/releases/download/v1.5.33/eftv-v1.5.33.apk",
        ),
    )

    payload = await main_module.health_check(make_request())

    assert payload["app_version_code"] == 58
    assert payload["app_version_name"] == "1.5.33"
    assert payload["app_update_configured"] is True


async def test_health_mantem_hotfix_mais_novo_das_env_vars(monkeypatch):
    """Um hotfix anunciado so nas env vars nao pode ser rebaixado pela release."""
    monkeypatch.setattr(settings, "APP_LATEST_VERSION_CODE", 60)
    monkeypatch.setattr(settings, "APP_LATEST_VERSION_NAME", "1.5.35")
    monkeypatch.setattr(settings, "APP_APK_URL", "https://exemplo/hotfix.apk")
    monkeypatch.setattr(
        main_module,
        "peek_release",
        lambda: ReleaseInfo(
            version_code=58,
            version_name="1.5.33",
            apk_url="https://github.com/EvertonFagundes/eftv/releases/download/v1.5.33/eftv-v1.5.33.apk",
        ),
    )

    payload = await main_module.health_check(make_request())

    assert payload["app_version_code"] == 60
    assert payload["app_version_name"] == "1.5.35"
    assert payload["app_update_configured"] is True


async def test_health_sem_release_nem_env_vars(monkeypatch):
    monkeypatch.setattr(settings, "APP_LATEST_VERSION_CODE", 0)
    monkeypatch.setattr(settings, "APP_LATEST_VERSION_NAME", "")
    monkeypatch.setattr(settings, "APP_APK_URL", "")
    monkeypatch.setattr(main_module, "peek_release", lambda: None)

    payload = await main_module.health_check(make_request())

    assert payload["app_version_code"] == 0
    assert payload["app_version_name"] == ""
    assert payload["app_update_configured"] is False
