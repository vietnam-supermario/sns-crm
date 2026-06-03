"""Async SQLAlchemy engine / session (scaled-down sales-crm pattern)."""

from collections.abc import AsyncGenerator

from sqlalchemy import text
from sqlalchemy.ext.asyncio import (
    AsyncSession,
    async_sessionmaker,
    create_async_engine,
)
from sqlalchemy.orm import DeclarativeBase

from app.core.config import settings


class Base(DeclarativeBase):
    """Declarative base for all ORM models."""


# Supabase poolers terminate TLS with a self-signed CA that isn't in the system
# trust store, so libpq 'verify-full' fails. 'require' still encrypts the wire
# (a non-SSL server would reject it) without pinning that CA — the connection
# string Supabase itself documents. Only applied for *.supabase.* hosts; local
# Postgres stays plaintext.
_connect_args: dict = {}
if "supabase." in settings.DATABASE_URL:
    _connect_args["ssl"] = "require"

engine = create_async_engine(
    settings.DATABASE_URL,
    pool_pre_ping=True,
    echo=False,
    connect_args=_connect_args,
)

async_session_maker = async_sessionmaker(
    engine,
    class_=AsyncSession,
    expire_on_commit=False,
)


# Idempotent dev migrations. create_all() makes NEW tables but never ALTERs an
# existing one, so when this DB was first created by an older schema these keep
# it in sync without Alembic. All no-ops on a fresh DB (create_all already made
# everything). Safe to run on every startup.
_DEV_ALTERS = [
    "ALTER TABLE contacts ALTER COLUMN phone DROP NOT NULL",
    "ALTER TABLE contacts ADD COLUMN IF NOT EXISTS linkedin_url VARCHAR(500)",
    "ALTER TABLE contacts ADD COLUMN IF NOT EXISTS headline TEXT",
    "ALTER TABLE contacts ADD COLUMN IF NOT EXISTS location VARCHAR(255)",
    "ALTER TABLE contacts ADD COLUMN IF NOT EXISTS education VARCHAR(255)",
    "ALTER TABLE contacts ADD COLUMN IF NOT EXISTS current_company VARCHAR(255)",
    "ALTER TABLE contacts ADD COLUMN IF NOT EXISTS connection_degree VARCHAR(10)",
    "ALTER TABLE contacts ADD COLUMN IF NOT EXISTS connection_status VARCHAR(20) NOT NULL DEFAULT 'unknown'",
    "ALTER TABLE contacts ADD COLUMN IF NOT EXISTS is_connected BOOLEAN NOT NULL DEFAULT false",
    "ALTER TABLE contacts ADD COLUMN IF NOT EXISTS captured_by VARCHAR(255)",
    "ALTER TABLE contacts ADD COLUMN IF NOT EXISTS linkedin_raw JSONB",
    "ALTER TABLE contacts ADD COLUMN IF NOT EXISTS source VARCHAR(20) NOT NULL DEFAULT 'manual'",
    "ALTER TABLE contacts ADD COLUMN IF NOT EXISTS company_id INTEGER REFERENCES companies(id) ON DELETE SET NULL",
    "CREATE UNIQUE INDEX IF NOT EXISTS ix_contacts_linkedin_url ON contacts (linkedin_url)",
    "CREATE INDEX IF NOT EXISTS ix_contacts_company_id ON contacts (company_id)",
    # companies: AI 整形の原文保管 + 調査ステータス
    "ALTER TABLE companies ADD COLUMN IF NOT EXISTS name_original VARCHAR(255)",
    "ALTER TABLE companies ADD COLUMN IF NOT EXISTS status VARCHAR(20) NOT NULL DEFAULT 'unresearched'",
    # templates: A/B を linkedin / zalo で分離するチャネル軸（既存は zalo 既定）
    "ALTER TABLE templates ADD COLUMN IF NOT EXISTS channel VARCHAR(20) NOT NULL DEFAULT 'zalo'",
    # activities: 送信元チャネル（linkedin / zalo）。旧データは null のまま（集計時に推定）。
    "ALTER TABLE activities ADD COLUMN IF NOT EXISTS channel VARCHAR(20)",
]


async def get_db() -> AsyncGenerator[AsyncSession, None]:
    """FastAPI dependency yielding an async DB session."""
    async with async_session_maker() as session:
        yield session


async def init_db() -> None:
    """Create tables on startup (lightweight; no raw SQL migrations) + dev ALTERs + seed."""
    # Import models so they are registered on Base.metadata before create_all.
    from app.infra import models  # noqa: F401

    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
        # companies must exist before the contacts.company_id FK ALTER; create_all
        # above already made it, so the ALTERs below are safe.
        for stmt in _DEV_ALTERS:
            await conn.execute(text(stmt))

    await seed_demo_if_empty()


# 会社マスターのデモ（companies が空のときだけ）。
_DEMO_COMPANIES = [
    dict(name="Nguyen Kim JSC", domain="nguyenkim.vn"),
    dict(name="Thibidi", domain="thibidi.vn"),
]

# CRM マスターのデモ（contacts が空のときだけ）。company 文字列は会社名と一致させ、
# seed 後に company_id を解決して join を試せるようにする。
_DEMO_CONTACTS = [
    dict(phone="0942065408", name="Hieu Le", company="Nguyen Kim JSC", position="Sales Manager", email="hieu.le@nguyenkim.vn", linkedin="https://linkedin.com/in/hieule", source="manual"),
    dict(phone="09020356913", name="Thuy Duong", company="ABC Trading", position="Purchasing Manager", email="duong@abctrading.vn", linkedin="https://linkedin.com/in/thuyduong", source="manual"),
    dict(phone="0901234567", name="Tran Van Long", company="In Bao Nguyen Kim", position="CEO", email="long@innguyenkim.vn", linkedin="https://linkedin.com/in/tranvanlong", source="manual"),
    dict(phone="0912345678", name="Dang Phan Tuong", company="Thibidi", position="Chairman", email="tuong@thibidi.vn", linkedin="https://linkedin.com/in/dangphantuong", source="manual"),
    dict(phone="0987654321", name="Kai Long", company="Oriagent", position="Founder", email="kai@oriagent.com", linkedin="https://linkedin.com/in/kailong", source="manual"),
]

_DEMO_TEMPLATES = [
    dict(name="挨拶A（丁寧）", variant="A", body="Chào {name}, em là ... bên {company} ạ. Rất mong được kết nối ạ."),
    dict(name="挨拶B（簡潔）", variant="B", body="Chào {name}! Em liên hệ về ... ạ."),
]


async def seed_demo_if_empty() -> None:
    from sqlalchemy import func, select

    from app.infra.models import CompanyModel, ContactModel, TemplateModel

    async with async_session_maker() as session:
        company_count = (
            await session.execute(select(func.count(CompanyModel.id)))
        ).scalar()
        if not (company_count and company_count > 0):
            for c in _DEMO_COMPANIES:
                session.add(CompanyModel(**c))
            await session.flush()

        contact_count = (
            await session.execute(select(func.count(ContactModel.id)))
        ).scalar()
        if not (contact_count and contact_count > 0):
            # name -> company_id map for linking demo contacts to companies.
            companies = (await session.execute(select(CompanyModel))).scalars().all()
            by_name = {c.name.lower(): c.id for c in companies}
            for d in _DEMO_CONTACTS:
                cid = by_name.get((d.get("company") or "").lower())
                session.add(ContactModel(company_id=cid, **d))

        template_count = (
            await session.execute(select(func.count(TemplateModel.id)))
        ).scalar()
        if not (template_count and template_count > 0):
            for t in _DEMO_TEMPLATES:
                session.add(TemplateModel(**t))

        await session.commit()
