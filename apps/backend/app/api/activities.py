"""Activity endpoints: metadata-only activity log (NO message body).

dedup は client_key の UNIQUE 制約のみ。重複 POST（リトライ等）は saved=False で返す。
"""

from fastapi import APIRouter, Depends
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.infra.database import get_db
from app.infra.models import ActivityModel
from app.schemas.activity_schema import ActivityCreateRequest, ActivityCreateResponse

router = APIRouter(prefix="/activities", tags=["Activities"])


@router.post("", response_model=ActivityCreateResponse)
async def create_activity(
    payload: ActivityCreateRequest,
    db: AsyncSession = Depends(get_db),
):
    """Record one activity event (sent / reply). Idempotent via client_key."""
    existing = (
        await db.execute(
            select(ActivityModel.id).where(
                ActivityModel.client_key == payload.client_key
            )
        )
    ).scalar_one_or_none()
    if existing is not None:
        return ActivityCreateResponse(id=existing, saved=False)

    # response_seconds の負値ガード（reply が sent より前なら破棄）。
    response_seconds = payload.response_seconds
    if response_seconds is not None and response_seconds < 0:
        response_seconds = None

    activity = ActivityModel(
        client_key=payload.client_key,
        event_type=payload.event_type,
        occurred_at=payload.occurred_at,
        contact_id=payload.contact_id,
        zalo_name=payload.zalo_name,
        template_id=payload.template_id,
        replied_to_activity_id=payload.replied_to_activity_id,
        response_seconds=response_seconds,
        source=payload.source,
        # チャネルは拡張が明示。未指定でも zalo_name があれば zalo と分かる。
        channel=payload.channel or ("zalo" if payload.zalo_name else None),
    )
    db.add(activity)
    await db.commit()
    await db.refresh(activity)
    return ActivityCreateResponse(id=activity.id, saved=True)
