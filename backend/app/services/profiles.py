# services/profiles.py - Regras dos perfis de exibição
import base64
import binascii
import re
import unicodedata
from uuid import UUID

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.models.user import User
from app.models.viewer_profile import ViewerProfile

MAX_PROFILES = 5
MAX_NAME_LENGTH = 30
MAX_AVATAR_IMAGE_BYTES = 160 * 1024
MAX_AVATAR_IMAGE_CHARS = 240_000

# Avatares embutidos. As chaves são as mesmas no Android e no PWA; cada
# cliente desenha o ícone/cor correspondente. A foto opcional tem prioridade.
AVATAR_KEYS = (
    "star",
    "movie",
    "series",
    "live",
    "sports",
    "music",
    "kids",
    "news",
)
DEFAULT_AVATAR = "star"

_DATA_URI_RE = re.compile(r"^data:image/(jpeg|jpg|png|webp);base64,([A-Za-z0-9+/=]+)$")
_CONTROL_CHARS_RE = re.compile(r"[\x00-\x1f\x7f]")


class ProfileValidationError(ValueError):
    """Mensagem segura para devolver ao cliente."""


def normalize_profile_name(raw: str | None) -> str:
    """Limpa o nome e recusa vazio/controle/caracteres de controle."""
    value = unicodedata.normalize("NFC", str(raw or ""))
    value = " ".join(value.split())
    if not value:
        raise ProfileValidationError("Informe um nome para o perfil.")
    if len(value) > MAX_NAME_LENGTH:
        raise ProfileValidationError(
            f"O nome do perfil pode ter no máximo {MAX_NAME_LENGTH} caracteres."
        )
    if _CONTROL_CHARS_RE.search(value):
        raise ProfileValidationError("O nome do perfil contém caracteres inválidos.")
    return value


def normalize_avatar(raw: str | None) -> str:
    value = str(raw or "").strip().lower()
    if not value:
        return DEFAULT_AVATAR
    if value not in AVATAR_KEYS:
        raise ProfileValidationError("Avatar inválido.")
    return value


def _matches_image_type(header: bytes, kind: str) -> bool:
    if kind == "png":
        return header.startswith(b"\x89PNG\r\n\x1a\n")
    if kind == "webp":
        return len(header) >= 12 and header[:4] == b"RIFF" and header[8:12] == b"WEBP"
    return header.startswith(b"\xff\xd8\xff")  # jpeg/jpg


def normalize_avatar_image(raw: str | None) -> str | None:
    """Valida uma foto pequena em data URI e devolve o valor canônico.

    Guardar a foto no próprio banco evita um serviço de arquivos e faz o
    perfil continuar disponível offline. O limite é baixo de propósito:
    a foto é redimensionada no cliente antes de subir.
    """
    if raw is None:
        return None
    value = str(raw).strip()
    if not value:
        return None
    if len(value) > MAX_AVATAR_IMAGE_CHARS:
        raise ProfileValidationError("A foto do perfil é grande demais.")

    match = _DATA_URI_RE.fullmatch(value)
    if not match:
        raise ProfileValidationError("Formato de foto inválido. Use JPEG, PNG ou WebP.")

    kind = "jpg" if match.group(1) == "jpeg" else match.group(1)
    try:
        decoded = base64.b64decode(match.group(2), validate=True)
    except (binascii.Error, ValueError) as exc:
        raise ProfileValidationError("A foto do perfil está corrompida.") from exc

    if not decoded:
        raise ProfileValidationError("A foto do perfil está vazia.")
    if len(decoded) > MAX_AVATAR_IMAGE_BYTES:
        raise ProfileValidationError("A foto do perfil é grande demais.")
    if not _matches_image_type(decoded[:16], kind):
        raise ProfileValidationError("O conteúdo da foto não corresponde ao formato.")

    # Normaliza jpeg -> jpg no prefixo; o conteúdo já foi validado.
    return f"data:image/{kind};base64,{match.group(2)}"


def default_profile_name(user: User) -> str:
    """Nome amigável do primeiro perfil, sem expor o e-mail inteiro."""
    full_name = normalize_optional_name(user.full_name)
    if full_name:
        return full_name.split(" ")[0][:MAX_NAME_LENGTH]
    email = (user.email or "").split("@")[0]
    email = re.sub(r"[._-]+", " ", email).strip()
    if email:
        return email[:1].upper() + email[1:MAX_NAME_LENGTH]
    return "Perfil 1"


def normalize_optional_name(raw: str | None) -> str | None:
    if not raw:
        return None
    value = " ".join(str(raw).split())
    return value or None


async def profiles_for_user(db: AsyncSession, user_id: UUID) -> list[ViewerProfile]:
    result = await db.execute(
        select(ViewerProfile)
        .where(ViewerProfile.user_id == user_id)
        .order_by(ViewerProfile.created_at, ViewerProfile.id)
    )
    return list(result.scalars().all())


async def ensure_default_profile(db: AsyncSession, user: User) -> list[ViewerProfile]:
    """Lista os perfis e cria o primeiro para contas antigas, sem migração de dados."""
    profiles = await profiles_for_user(db, user.id)
    if profiles:
        return profiles

    profile = ViewerProfile(
        user_id=user.id,
        name=default_profile_name(user),
        avatar=DEFAULT_AVATAR,
    )
    db.add(profile)
    await db.commit()
    await db.refresh(profile)
    return [profile]


async def profile_name_exists(
    db: AsyncSession,
    user_id: UUID,
    name: str,
    *,
    exclude_id: UUID | None = None,
) -> bool:
    query = (
        select(func.count())
        .select_from(ViewerProfile)
        .where(
            ViewerProfile.user_id == user_id,
            func.lower(ViewerProfile.name) == name.lower(),
        )
    )
    if exclude_id is not None:
        query = query.where(ViewerProfile.id != exclude_id)
    result = await db.execute(query)
    return bool(result.scalar_one())


async def profile_count(db: AsyncSession, user_id: UUID) -> int:
    result = await db.execute(
        select(func.count()).select_from(ViewerProfile).where(ViewerProfile.user_id == user_id)
    )
    return int(result.scalar_one())
