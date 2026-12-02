# tests/test_release_info.py - Feed da release do GitHub (version.json)
import pytest

from app.services import release_info

VALID = {
    "version_code": 58,
    "version_name": "1.5.33",
    "apk_url": "https://github.com/EvertonFagundes/eftv/releases/download/v1.5.33/eftv-v1.5.33.apk",
    "sha256": "8530ecc9706f20cfa94fb21d772c05ac5eac855142bd6a095da2c6f22c1a162b",
    "notes": "Metadados completos de filmes e series.",
    "mandatory": False,
}


def test_parse_metadata_accepts_version_json():
    info = release_info.parse_metadata(VALID)

    assert info is not None
    assert info.version_code == 58
    assert info.version_name == "1.5.33"
    assert info.apk_url.endswith("eftv-v1.5.33.apk")
    assert info.notes == "Metadados completos de filmes e series."
    assert info.mandatory is False


def test_parse_metadata_trims_and_limits_notes():
    payload = dict(VALID, version_name=" 1.5.33 ", notes="x" * 5000)

    info = release_info.parse_metadata(payload)

    assert info is not None
    assert info.version_name == "1.5.33"
    assert len(info.notes) == 1000


@pytest.mark.parametrize(
    ("value", "expected"),
    [
        (True, True),
        (False, False),
        ("true", True),
        ("false", False),
        ("0", False),
        ("1", True),
        (1, True),
        (0, False),
        (None, False),
    ],
)
def test_parse_metadata_parses_mandatory_safely(value, expected):
    """Uma string "false" nunca pode virar atualização obrigatória."""
    payload = dict(VALID, mandatory=value)

    info = release_info.parse_metadata(payload)

    assert info is not None
    assert info.mandatory is expected


@pytest.mark.parametrize(
    "payload",
    [
        {},
        {"version_code": 0, "version_name": "1.5.33", "apk_url": VALID["apk_url"]},
        {"version_code": 58, "version_name": "", "apk_url": VALID["apk_url"]},
        {"version_code": "abc", "version_name": "1.5.33", "apk_url": VALID["apk_url"]},
        {"version_code": 58, "version_name": "1.5.33", "apk_url": ""},
        {"version_code": 58, "version_name": "1.5.33", "apk_url": "http://inseguro/apk"},
        {"version_code": 58, "version_name": "1.5.33", "apk_url": "ftp://inseguro/apk"},
        "nao e dicionario",
    ],
)
def test_parse_metadata_rejects_invalid_payloads(payload):
    assert release_info.parse_metadata(payload) is None


async def test_latest_release_caches_success(monkeypatch):
    """O GitHub nao pode ser consultado a cada abertura do app."""
    info = release_info.parse_metadata(VALID)
    calls = 0

    async def fake_fetch():
        nonlocal calls
        calls += 1
        return info

    monkeypatch.setattr(release_info, "_cached", None)
    monkeypatch.setattr(release_info, "_expires_at", 0.0)
    monkeypatch.setattr(release_info.settings, "APP_RELEASE_FEED_ENABLED", True)
    monkeypatch.setattr(release_info, "_fetch_release", fake_fetch)

    assert await release_info.latest_release() == info
    assert await release_info.latest_release() == info
    assert calls == 1

    assert await release_info.latest_release(force=True) == info
    assert calls == 2


async def test_latest_release_caches_failure(monkeypatch):
    calls = 0

    async def failing_fetch():
        nonlocal calls
        calls += 1
        return None

    monkeypatch.setattr(release_info, "_cached", None)
    monkeypatch.setattr(release_info, "_expires_at", 0.0)
    monkeypatch.setattr(release_info.settings, "APP_RELEASE_FEED_ENABLED", True)
    monkeypatch.setattr(release_info, "_fetch_release", failing_fetch)

    assert await release_info.latest_release() is None
    assert await release_info.latest_release() is None
    assert calls == 1


async def test_latest_release_respects_switch(monkeypatch):
    monkeypatch.setattr(release_info.settings, "APP_RELEASE_FEED_ENABLED", False)
    monkeypatch.setattr(release_info, "_cached", None)
    monkeypatch.setattr(release_info, "_expires_at", 0.0)

    assert await release_info.latest_release(force=True) is None


async def test_fetch_release_baixa_version_json_direto(monkeypatch):
    """O feed nao pode depender da API /releases (limite por IP do Render)."""
    seen = {}

    class FakeResponse:
        status_code = 200

        def json(self):
            return VALID

    class FakeClient:
        def __init__(self, **_kwargs):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *_args):
            return False

        async def get(self, url, headers=None):
            seen["url"] = url
            seen["headers"] = headers
            return FakeResponse()

    monkeypatch.setattr(release_info.httpx, "AsyncClient", FakeClient)
    monkeypatch.setattr(
        release_info.settings, "APP_RELEASE_REPO", "EvertonFagundes/eftv"
    )

    info = await release_info._fetch_release()

    assert info is not None
    assert info.version_code == 58
    assert seen["url"] == (
        "https://github.com/EvertonFagundes/eftv/releases/latest/download/version.json"
    )
