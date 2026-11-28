"""Perfis de exibição por conta (nome, avatar e foto)

Cada conta pode ter vários perfis. A assinatura e os aparelhos continuam
sendo da conta; o perfil separa a experiência e, no cliente, favoritos,
histórico e progresso.

Revision ID: 008
Revises: 007
Create Date: 2026-11-28

"""

from typing import Sequence, Union

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

# revision identifiers, used by Alembic.
revision: str = "008"
down_revision: Union[str, None] = "007"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.create_table(
        "viewer_profiles",
        sa.Column("id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("user_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("name", sa.String(30), nullable=False),
        sa.Column("avatar", sa.String(30), nullable=False, server_default="star"),
        sa.Column("avatar_image", sa.Text(), nullable=True),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            nullable=False,
            server_default=sa.text("now()"),
        ),
        sa.Column(
            "updated_at",
            sa.DateTime(timezone=True),
            nullable=False,
            server_default=sa.text("now()"),
        ),
        sa.ForeignKeyConstraint(["user_id"], ["users.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index("ix_viewer_profiles_user_id", "viewer_profiles", ["user_id"])
    op.create_index(
        "ix_viewer_profiles_user_created",
        "viewer_profiles",
        ["user_id", "created_at"],
    )


def downgrade() -> None:
    op.drop_index("ix_viewer_profiles_user_created", table_name="viewer_profiles")
    op.drop_index("ix_viewer_profiles_user_id", table_name="viewer_profiles")
    op.drop_table("viewer_profiles")
