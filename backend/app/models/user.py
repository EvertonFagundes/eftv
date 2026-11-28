# models/user.py - Modelo de usuário
import hashlib
import hmac
import secrets
import uuid
from datetime import UTC, datetime, timedelta
from typing import TYPE_CHECKING

from sqlalchemy import (
    Boolean,
    DateTime,
    Index,
    String,
)
from sqlalchemy.dialects.postgresql import UUID
from sqlalchemy.orm import Mapped, mapped_column, relationship

from app.config import settings
from app.database import Base

if TYPE_CHECKING:
    from app.models.payment import Payment
    from app.models.playback_session import PlaybackSession
    from app.models.subscription import Subscription
    from app.models.viewer_profile import ViewerProfile


def _hash_reset_code(code: str) -> str:
    """HMAC do codigo de recuperacao (o codigo em si nunca vai ao banco).

    Usa a SECRET_KEY: so o hash SHA-256 de um codigo de 6 digitos seria
    trivial de reverter por forca bruta se o banco vazasse.
    """
    return hmac.new(
        settings.SECRET_KEY.encode("utf-8"),
        ("eftv-reset:" + code).encode("utf-8"),
        hashlib.sha256,
    ).hexdigest()


def _legacy_hash_reset_code(code: str) -> str:
    """Formato anterior (SHA-256 sem segredo), aceito ate o codigo expirar."""
    return hashlib.sha256(("eftv-reset:" + code).encode("utf-8")).hexdigest()


def _is_in_the_future(value: datetime | None) -> bool:
    """Compara em UTC mesmo quando o banco devolve datetime sem timezone."""
    if value is None:
        return False
    if value.tzinfo is None:
        value = value.replace(tzinfo=UTC)
    return datetime.now(UTC) < value


class User(Base):
    __tablename__ = "users"

    id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    email: Mapped[str] = mapped_column(String(255), unique=True, nullable=False, index=True)
    password_hash: Mapped[str] = mapped_column(String(255), nullable=False)
    full_name: Mapped[str | None] = mapped_column(String(255), nullable=True)
    phone: Mapped[str | None] = mapped_column(String(20), nullable=True)  # Para PIX/WhatsApp
    is_active: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    is_admin: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    email_verified: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    # Token de verificacao de email (enviado por email ao registrar)
    email_verification_token: Mapped[str | None] = mapped_column(
        String(255), nullable=True, index=True
    )
    email_verification_expires_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), nullable=True
    )
    # Codigo de recuperacao de senha (enviado por email)
    password_reset_token: Mapped[str | None] = mapped_column(String(255), nullable=True, index=True)
    password_reset_expires_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), nullable=True
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=lambda: datetime.now(UTC), nullable=False
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True),
        default=lambda: datetime.now(UTC),
        onupdate=lambda: datetime.now(UTC),
        nullable=False,
    )

    # Relacionamentos
    subscriptions: Mapped[list["Subscription"]] = relationship(
        "Subscription", back_populates="user", lazy="selectin"
    )
    payments: Mapped[list["Payment"]] = relationship(
        "Payment", back_populates="user", lazy="selectin"
    )
    playback_sessions: Mapped[list["PlaybackSession"]] = relationship(
        "PlaybackSession", back_populates="user", lazy="selectin"
    )
    viewer_profiles: Mapped[list["ViewerProfile"]] = relationship(
        "ViewerProfile",
        back_populates="user",
        cascade="all, delete-orphan",
        order_by="ViewerProfile.created_at",
    )

    __table_args__ = (Index("ix_users_email_active", "email", "is_active"),)

    def __repr__(self) -> str:
        return f"<User(id={self.id}, email={self.email}, active={self.is_active})>"

    def generate_email_verification_token(self) -> str:
        """Gera e armazena um token de verificacao de email valido por 24h."""

        token = secrets.token_urlsafe(32)
        self.email_verification_token = token
        self.email_verification_expires_at = datetime.now(UTC) + timedelta(
            hours=settings.EMAIL_VERIFICATION_EXPIRE_HOURS
        )
        return token

    def is_email_verification_token_valid(self, token: str) -> bool:
        """Verifica se o token corresponde e nao expirou."""
        if not self.email_verification_token or not self.email_verification_expires_at:
            return False
        if not hmac.compare_digest(self.email_verification_token, token):
            return False
        return _is_in_the_future(self.email_verification_expires_at)

    def generate_password_reset_code(self) -> str:
        """Gera um codigo numerico de 6 digitos valido por 30 minutos.

        O banco guarda apenas o hash: um vazamento de leitura no banco nao
        entrega o codigo que troca a senha.
        """

        code = f"{secrets.randbelow(900000) + 100000}"
        self.password_reset_token = _hash_reset_code(code)
        self.password_reset_expires_at = datetime.now(UTC) + timedelta(minutes=30)
        return code

    def is_password_reset_code_valid(self, code: str) -> bool:
        """Verifica se o codigo de recuperacao corresponde e nao expirou."""

        if not self.password_reset_token or not self.password_reset_expires_at:
            return False
        typed = (code or "").strip()
        if not typed:
            return False
        matches = hmac.compare_digest(self.password_reset_token, _hash_reset_code(typed))
        if not matches:
            # Compatibilidade: hashes gerados antes do HMAC (validade 30 min).
            matches = hmac.compare_digest(self.password_reset_token, _legacy_hash_reset_code(typed))
        if not matches:
            # Compatibilidade: codigos gerados antes do hash (validade 30 min).
            matches = hmac.compare_digest(self.password_reset_token, typed)
        if not matches:
            return False
        return _is_in_the_future(self.password_reset_expires_at)
