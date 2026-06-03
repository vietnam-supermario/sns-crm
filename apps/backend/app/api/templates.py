"""Template endpoints: team-shared outbound message templates (A/B variants).

テンプレ本文 (`body`) は自社の文面であり、Zalo の会話内容ではない。保存して問題ない。
"""

from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, status
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.infra.database import get_db
from app.infra.models import TemplateModel
from app.schemas.activity_schema import (
    TemplateCreateRequest,
    TemplateResponse,
    TemplateUpdateRequest,
)

router = APIRouter(prefix="/templates", tags=["Templates"])


@router.get("", response_model=list[TemplateResponse])
async def list_templates(
    include_inactive: bool = False,
    channel: Optional[str] = None,
    db: AsyncSession = Depends(get_db),
):
    """List templates (active only by default), newest first. `channel` filters
    by linkedin / zalo so each surface only shows its own templates."""
    stmt = select(TemplateModel).order_by(TemplateModel.id.desc())
    if not include_inactive:
        stmt = stmt.where(TemplateModel.active.is_(True))
    if channel:
        stmt = stmt.where(TemplateModel.channel == channel)
    return (await db.execute(stmt)).scalars().all()


@router.post("", response_model=TemplateResponse)
async def create_template(
    payload: TemplateCreateRequest,
    db: AsyncSession = Depends(get_db),
):
    tpl = TemplateModel(
        name=payload.name, body=payload.body, variant=payload.variant, channel=payload.channel
    )
    db.add(tpl)
    await db.commit()
    await db.refresh(tpl)
    return tpl


@router.patch("/{template_id}", response_model=TemplateResponse)
async def update_template(
    template_id: int,
    payload: TemplateUpdateRequest,
    db: AsyncSession = Depends(get_db),
):
    tpl = (
        await db.execute(select(TemplateModel).where(TemplateModel.id == template_id))
    ).scalar_one_or_none()
    if tpl is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, detail="Template not found")
    for f, v in payload.model_dump(exclude_unset=True).items():
        setattr(tpl, f, v)
    await db.commit()
    await db.refresh(tpl)
    return tpl


@router.delete("/{template_id}", response_model=TemplateResponse)
async def delete_template(template_id: int, db: AsyncSession = Depends(get_db)):
    """Soft-delete (active=false) so historical activity attribution is preserved."""
    tpl = (
        await db.execute(select(TemplateModel).where(TemplateModel.id == template_id))
    ).scalar_one_or_none()
    if tpl is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, detail="Template not found")
    tpl.active = False
    await db.commit()
    await db.refresh(tpl)
    return tpl
