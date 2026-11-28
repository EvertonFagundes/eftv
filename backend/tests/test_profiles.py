# tests/test_profiles.py - Regras dos perfis de exibição
import base64
from types import SimpleNamespace

import pytest

from app.services.profiles import (
    MAX_PROFILES,
    ProfileValidationError,
    default_profile_name,
    normalize_avatar,
    normalize_avatar_image,
    normalize_profile_name,
)

PNG_1X1 = base64.b64encode(
    b"\x89PNG\r\n\x1a\n"
    b"\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01\x08\x06\x00\x00\x00"
    b"\x1f\x15\xc4\x89\x00\x00\x00\nIDATx\x9cc\x00\x01\x00\x00\x05\x00\x01"
    b"\r\n-\xb4\x00\x00\x00\x00IEND\xaeB`\x82"
).decode()


def test_profile_name_is_trimmed_and_spaces_collapsed():
    assert normalize_profile_name("  Ana   Clara  ") == "Ana Clara"


@pytest.mark.parametrize("value", ["", "   ", "\x00", "x" * 31])
def test_invalid_profile_names_are_rejected(value):
    with pytest.raises(ProfileValidationError):
        normalize_profile_name(value)


def test_avatar_uses_known_keys_and_defaults_to_star():
    assert normalize_avatar(None) == "star"
    assert normalize_avatar(" MOVIE ") == "movie"
    with pytest.raises(ProfileValidationError):
        normalize_avatar("desconhecido")


def test_avatar_image_accepts_small_png_data_uri():
    uri = "data:image/png;base64," + PNG_1X1
    assert normalize_avatar_image(uri) == uri
    assert normalize_avatar_image("") is None
    assert normalize_avatar_image(None) is None


def test_avatar_image_rejects_wrong_content_and_big_files():
    with pytest.raises(ProfileValidationError):
        normalize_avatar_image("data:image/png;base64," + base64.b64encode(b"nao e png").decode())

    grande = (
        "data:image/jpeg;base64," + base64.b64encode(b"\xff\xd8\xff" + b"x" * (170 * 1024)).decode()
    )
    with pytest.raises(ProfileValidationError):
        normalize_avatar_image(grande)


def test_default_profile_name_prefers_first_name():
    user = SimpleNamespace(full_name="Everton Fagundes", email="everton@example.com")
    assert default_profile_name(user) == "Everton"


def test_default_profile_name_falls_back_to_email():
    user = SimpleNamespace(full_name=None, email="ana.clara@example.com")
    assert default_profile_name(user) == "Ana clara"


def test_max_profiles_is_five():
    assert MAX_PROFILES == 5
