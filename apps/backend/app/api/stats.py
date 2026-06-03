"""A/B stats: per-template sent / replied / reply_rate / avg_response_seconds.

集計は SQL (GROUP BY) で BE 側に集約する。チーム横断データは BE にしかないため、
拡張・view.html では計算しない。
"""

from typing import Optional

from fastapi import APIRouter, Depends
from sqlalchemy import distinct, func, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import aliased

from app.infra.database import get_db
from app.infra.models import ActivityModel, TemplateModel
from app.schemas.activity_schema import TemplateStat

router = APIRouter(prefix="/stats", tags=["Stats"])


@router.get("/templates", response_model=list[TemplateStat])
async def template_stats(channel: Optional[str] = None, db: AsyncSession = Depends(get_db)):
    """Per-template A/B metrics, optionally scoped to a channel (linkedin / zalo).

    返信は replied_to_activity_id で sent に明示リンクされ、かつ **DB に保存済みの人
    （reply.contact_id IS NOT NULL）からの返信だけ** をカウントする。
    """
    # A/B 盤面は現役テンプレのみ（soft-delete された過去テンプレは出さない）。
    tpl_stmt = select(TemplateModel).where(TemplateModel.active.is_(True)).order_by(TemplateModel.id.desc())
    if channel:
        tpl_stmt = tpl_stmt.where(TemplateModel.channel == channel)
    templates = (await db.execute(tpl_stmt)).scalars().all()

    # sent 件数（テンプレ別）。
    sent_rows = (
        await db.execute(
            select(ActivityModel.template_id, func.count(ActivityModel.id))
            .where(
                ActivityModel.event_type == "sent",
                ActivityModel.template_id.isnot(None),
            )
            .group_by(ActivityModel.template_id)
        )
    ).all()
    sent_by_tpl = {tid: cnt for tid, cnt in sent_rows}

    # reply を親 sent に join し、親の template_id で集計。
    parent = aliased(ActivityModel)  # 親 = sent activity
    reply = aliased(ActivityModel)   # 子 = reply activity
    reply_rows = (
        await db.execute(
            select(
                parent.template_id,
                func.count(distinct(parent.id)),       # 返信が付いた sent の数
                func.avg(reply.response_seconds),      # 信頼できる反応時間の平均
            )
            .select_from(reply)
            .join(parent, reply.replied_to_activity_id == parent.id)
            .where(
                reply.event_type == "reply",
                reply.contact_id.isnot(None),          # ← 保存済みの人からの返信だけ
                parent.event_type == "sent",
                parent.template_id.isnot(None),
            )
            .group_by(parent.template_id)
        )
    ).all()
    reply_by_tpl = {tid: (replied, avg) for tid, replied, avg in reply_rows}

    out = []
    for t in templates:
        sent = sent_by_tpl.get(t.id, 0)
        replied, avg = reply_by_tpl.get(t.id, (0, None))
        out.append(
            TemplateStat(
                template_id=t.id,
                name=t.name,
                variant=t.variant,
                channel=t.channel,
                sent=sent,
                replied=replied,
                reply_rate=(replied / sent) if sent else 0.0,
                avg_response_seconds=float(avg) if avg is not None else None,
            )
        )
    return out
