# routes/profiles.py - CRUD dos perfis de exibição
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, status
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.database import get_db
from app.models.user import User
from app.models.viewer_profile import ViewerProfile
from app.schemas.profiles import (
    ViewerProfileCreate,
    ViewerProfileList,
    ViewerProfileResponse,
    ViewerProfileUpdate,
)
from app.security.dependencies import get_current_user
from app.services.profiles import (
    MAX_PROFILES,
    ensure_default_profile,
    profile_count,
    profile_name_exists,
)

router = APIRouter(prefix="/profiles", tags=["Perfis"])


async def _owned_profile(
    db: AsyncSession,
    user: User,
    profile_id: UUID,
) -> ViewerProfile:
    result = await db.execute(
        select(ViewerProfile).where(
            ViewerProfile.id == profile_id,
            ViewerProfile.user_id == user.id,
        )
    )
    profile = result.scalar_one_or_none()
    if profile is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Perfil não encontrado.",
        )
    return profile


async def _validate_name(
    db: AsyncSession,
    user: User,
    name: str,
    *,
    exclude_id: UUID | None = None,
) -> None:
    if await profile_name_exists(db, user.id, name, exclude_id=exclude_id):
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Já existe um perfil com esse nome.",
        )


@router.get("", response_model=ViewerProfileList)
async def list_profiles(
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    """Lista os perfis da conta e cria o primeiro se a conta for antiga."""
    profiles = await ensure_default_profile(db, user)
    return ViewerProfileList(
        profiles=[ViewerProfileResponse.model_validate(item) for item in profiles],
        max_profiles=MAX_PROFILES,
    )


@router.post(
    "",
    response_model=ViewerProfileResponse,
    status_code=status.HTTP_201_CREATED,
)
async def create_profile(
    data: ViewerProfileCreate,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    total = await profile_count(db, user.id)
    if total >= MAX_PROFILES:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"A conta pode ter no máximo {MAX_PROFILES} perfis.",
        )
    await _validate_name(db, user, data.name)

    profile = ViewerProfile(
        user_id=user.id,
        name=data.name,
        avatar=data.avatar,
        avatar_image=data.avatar_image,
    )
    db.add(profile)
    await db.commit()
    await db.refresh(profile)
    return profile


@router.patch("/{profile_id}", response_model=ViewerProfileResponse)
@router.put("/{profile_id}", response_model=ViewerProfileResponse)
async def update_profile(
    profile_id: UUID,
    data: ViewerProfileUpdate,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    profile = await _owned_profile(db, user, profile_id)

    if data.name is not None:
        await _validate_name(db, user, data.name, exclude_id=profile.id)
        profile.name = data.name
    if data.avatar is not None:
        profile.avatar = data.avatar
    if "avatar_image" in data.model_fields_set:
        # null limpa a foto; string troca. A validação já normalizou o data URI.
        profile.avatar_image = data.avatar_image

    await db.commit()
    await db.refresh(profile)
    return profile


@router.delete("/{profile_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_profile(
    profile_id: UUID,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    profile = await _owned_profile(db, user, profile_id)
    if await profile_count(db, user.id) <= 1:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="A conta precisa ter pelo menos um perfil.",
        )

    await db.delete(profile)
    await db.commit()
    return None
