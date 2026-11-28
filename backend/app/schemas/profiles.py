# schemas/profiles.py - Contrato dos perfis de exibição
from datetime import datetime
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, field_validator

from app.services.profiles import (
    MAX_AVATAR_IMAGE_CHARS,
    MAX_NAME_LENGTH,
    normalize_avatar,
    normalize_avatar_image,
    normalize_profile_name,
)


class ViewerProfileCreate(BaseModel):
    name: str = Field(..., min_length=1, max_length=MAX_NAME_LENGTH)
    avatar: str = Field(default="star", max_length=30)
    avatar_image: str | None = Field(default=None, max_length=MAX_AVATAR_IMAGE_CHARS)

    @field_validator("name")
    @classmethod
    def _clean_name(cls, value: str) -> str:
        return normalize_profile_name(value)

    @field_validator("avatar")
    @classmethod
    def _clean_avatar(cls, value: str) -> str:
        return normalize_avatar(value)

    @field_validator("avatar_image")
    @classmethod
    def _clean_avatar_image(cls, value: str | None) -> str | None:
        return normalize_avatar_image(value)


class ViewerProfileUpdate(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=MAX_NAME_LENGTH)
    avatar: str | None = Field(default=None, max_length=30)
    # Presente e null = remove a foto; ausente = mantém a foto atual.
    avatar_image: str | None = Field(default=None, max_length=MAX_AVATAR_IMAGE_CHARS)

    @field_validator("name")
    @classmethod
    def _clean_name(cls, value: str | None) -> str | None:
        if value is None:
            return None
        return normalize_profile_name(value)

    @field_validator("avatar")
    @classmethod
    def _clean_avatar(cls, value: str | None) -> str | None:
        if value is None:
            return None
        return normalize_avatar(value)

    @field_validator("avatar_image")
    @classmethod
    def _clean_avatar_image(cls, value: str | None) -> str | None:
        return normalize_avatar_image(value)


class ViewerProfileResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: UUID
    name: str
    avatar: str
    avatar_image: str | None
    created_at: datetime
    updated_at: datetime


class ViewerProfileList(BaseModel):
    profiles: list[ViewerProfileResponse]
    max_profiles: int
