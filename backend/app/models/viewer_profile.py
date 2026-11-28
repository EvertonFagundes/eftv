# models/viewer_profile.py - Perfis de quem assiste (estilo Netflix)
import uuid
from datetime import UTC, datetime
from typing import TYPE_CHECKING

from sqlalchemy import DateTime, ForeignKey, Index, String, Text
from sqlalchemy.dialects.postgresql import UUID
from sqlalchemy.orm import Mapped, mapped_column, relationship

from app.database import Base

if TYPE_CHECKING:
    from app.models.user import User


class ViewerProfile(Base):
    """Perfil de exibição dentro de uma conta.

    A conta continua sendo a mesma assinatura/aparelhos; o perfil separa
    apenas a experiência (nome, avatar e, no cliente, favoritos/histórico).
    """

    __tablename__ = "viewer_profiles"

    id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    user_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("users.id", ondelete="CASCADE"),
        nullable=False,
        index=True,
    )
    name: Mapped[str] = mapped_column(String(30), nullable=False)
    # Chave de um avatar embutido (star, movie, series...). Continua salva
    # mesmo quando há foto, para o cliente ter um fallback se a imagem falhar.
    avatar: Mapped[str] = mapped_column(String(30), nullable=False, default="star")
    # Foto opcional em data URI (JPEG/PNG/WebP pequeno). Evita depender de
    # armazenamento externo e mantém a troca de perfil funcionando offline.
    avatar_image: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=lambda: datetime.now(UTC), nullable=False
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True),
        default=lambda: datetime.now(UTC),
        onupdate=lambda: datetime.now(UTC),
        nullable=False,
    )

    user: Mapped["User"] = relationship("User", back_populates="viewer_profiles")

    __table_args__ = (Index("ix_viewer_profiles_user_created", "user_id", "created_at"),)

    def __repr__(self) -> str:
        return f"<ViewerProfile(id={self.id}, user_id={self.user_id}, name={self.name})>"
