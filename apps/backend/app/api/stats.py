"""A/B stats: per-template sent / replied / reply_rate / avg_response_seconds.

集計は SQL (GROUP BY) で BE 側に集約する。チーム横断データは BE にしかないため、
拡張・view.html では計算しない。
"""

from datetime import datetime
from typing import Optional

from fastapi import APIRouter, Depends, Query
from sqlalchemy import case, distinct, func, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import aliased

from app.infra.database import get_db
from app.infra.models import ActivityModel, CompanyModel, ContactModel, TemplateModel
from app.schemas.activity_schema import ActivityLogItem, ActivityReport, TemplateStat

router = APIRouter(prefix="/stats", tags=["Stats"])


def _effective_channel(act_channel, tpl_channel, zalo_name):
    """活動の実効チャネル：明示 channel → template.channel → zalo_name 有なら zalo の順で推定。

    旧データ（channel 列が null）でも LinkedIn / Zalo を取りこぼさず集計するための後方互換。
    """
    return func.coalesce(
        act_channel,
        tpl_channel,
        case((zalo_name.isnot(None), "zalo"), else_=None),
    )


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


# =====================================================================
# Activity Report （チーム活動サマリ + ドリルダウン詳細）
# =====================================================================

def _between(col, frm: Optional[datetime], to: Optional[datetime]):
    """SQL の任意な日時範囲フィルタ条件を組む（指定された端だけ適用）。"""
    conds = []
    if frm is not None:
        conds.append(col >= frm)
    if to is not None:
        conds.append(col <= to)
    return conds


@router.get("/activity-report", response_model=ActivityReport)
async def activity_report(
    frm: Optional[datetime] = Query(None, alias="from"),
    to: Optional[datetime] = None,
    db: AsyncSession = Depends(get_db),
):
    """期間内のチーム活動サマリ。

    - contacts_registered : contacts.created_at が範囲内の件数
    - linkedin_connects   : connection_status=connected（範囲内に登録された contact）
    - linkedin_messages / zalo_messages : sent をチャネル別に（channel は推定込み）
    - *_replies           : reply をチャネル別に
    範囲未指定なら全期間。channel は明示列 → template.channel → zalo_name から推定。
    """
    eff = _effective_channel(ActivityModel.channel, TemplateModel.channel, ActivityModel.zalo_name)

    async def count_contacts(*conds) -> int:
        stmt = select(func.count(ContactModel.id)).where(*conds)
        return (await db.execute(stmt)).scalar_one()

    async def count_acts(event_type: str, channel: str) -> int:
        stmt = (
            select(func.count(ActivityModel.id))
            .select_from(ActivityModel)
            .outerjoin(TemplateModel, ActivityModel.template_id == TemplateModel.id)
            .where(ActivityModel.event_type == event_type, eff == channel,
                   *_between(ActivityModel.occurred_at, frm, to))
        )
        return (await db.execute(stmt)).scalar_one()

    c_range = _between(ContactModel.created_at, frm, to)
    return ActivityReport(
        contacts_registered=await count_contacts(*c_range),
        linkedin_connects=await count_contacts(ContactModel.connection_status == "connected", *c_range),
        linkedin_messages=await count_acts("sent", "linkedin"),
        zalo_messages=await count_acts("sent", "zalo"),
        linkedin_replies=await count_acts("reply", "linkedin"),
        zalo_replies=await count_acts("reply", "zalo"),
        contacts_total=await count_contacts(),
    )


@router.get("/activity-log", response_model=list[ActivityLogItem])
async def activity_log(
    frm: Optional[datetime] = Query(None, alias="from"),
    to: Optional[datetime] = None,
    kind: Optional[str] = None,       # "contact" | "sent" | "reply"（カンマ区切り可）
    channel: Optional[str] = None,    # "linkedin" | "zalo"
    limit: int = 300,
    db: AsyncSession = Depends(get_db),
):
    """レポートのドリルダウン：登録・送信・返信を時系列で 1 つのリストに統合して返す（本文なし）。"""
    kinds = {k.strip() for k in kind.split(",")} if kind else {"contact", "sent", "reply"}
    eff = _effective_channel(ActivityModel.channel, TemplateModel.channel, ActivityModel.zalo_name)
    items: list[ActivityLogItem] = []

    # --- 活動（sent / reply） ---
    if {"sent", "reply"} & kinds:
        ev_types = [t for t in ("sent", "reply") if t in kinds]
        stmt = (
            select(
                ActivityModel.id, ActivityModel.event_type, eff.label("channel"),
                ActivityModel.contact_id, ActivityModel.source,
                ActivityModel.response_seconds, ActivityModel.occurred_at,
                ContactModel.name, ContactModel.zalo_name, ContactModel.company,
                CompanyModel.name.label("company_name"), TemplateModel.name.label("template_name"),
            )
            .select_from(ActivityModel)
            .outerjoin(TemplateModel, ActivityModel.template_id == TemplateModel.id)
            .outerjoin(ContactModel, ActivityModel.contact_id == ContactModel.id)
            .outerjoin(CompanyModel, ContactModel.company_id == CompanyModel.id)
            .where(ActivityModel.event_type.in_(ev_types),
                   *_between(ActivityModel.occurred_at, frm, to))
            .order_by(ActivityModel.occurred_at.desc())
            .limit(limit)
        )
        for r in (await db.execute(stmt)).all():
            if channel and r.channel != channel:
                continue
            items.append(ActivityLogItem(
                id=r.id, kind=r.event_type, channel=r.channel, contact_id=r.contact_id,
                name=r.name or r.zalo_name, company=r.company_name or r.company,
                template_name=r.template_name, source=r.source,
                response_seconds=r.response_seconds, occurred_at=r.occurred_at,
            ))

    # --- コンタクト登録 ---
    if "contact" in kinds and channel in (None, "linkedin", "zalo"):
        stmt = (
            select(ContactModel.id, ContactModel.name, ContactModel.zalo_name,
                   ContactModel.company, ContactModel.source, ContactModel.connection_status,
                   ContactModel.created_at, CompanyModel.name.label("company_name"))
            .outerjoin(CompanyModel, ContactModel.company_id == CompanyModel.id)
            .where(*_between(ContactModel.created_at, frm, to))
            .order_by(ContactModel.created_at.desc())
            .limit(limit)
        )
        for r in (await db.execute(stmt)).all():
            # contact の channel は source（linkedin/zalo/manual）を流用。channel 絞り込みに従う。
            ch = r.source if r.source in ("linkedin", "zalo") else None
            if channel and ch != channel:
                continue
            items.append(ActivityLogItem(
                id=r.id, kind="contact", channel=ch, contact_id=r.id,
                name=r.name or r.zalo_name, company=r.company_name or r.company,
                connection_status=r.connection_status, occurred_at=r.created_at,
            ))

    items.sort(key=lambda x: x.occurred_at, reverse=True)
    return items[:limit]
