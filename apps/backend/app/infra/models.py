"""SQLAlchemy ORM models for the unified CRM platform (body-free / metadata-only).

Four tables:
  - companies  : company master (bulk-imported by name). People hang off these.
  - contacts   : the SINGLE people table. Holds CRM fields, the Zalo display-name
                 link, AND the public LinkedIn fields captured by the extension.
  - templates  : OUR OWN outbound message templates (team-shared, A/B variants).
  - activities : metadata-only activity log. NO message body is ever stored.

設計の根幹: 会話本文は一切保存しない。activities は送信回数・返信有無・反応時間
（メタデータ）だけを持つ。LinkedIn 取得・会社インポートは contacts / companies に
しか触れない。

Contacts identity:
  - phone        : nullable + UNIQUE (Zalo 由来の自然キー。NULL は重複可なので
                   電話なし LinkedIn 連絡先が多数共存できる)
  - linkedin_url : nullable + UNIQUE (LinkedIn 取得の自然キー = 正規化 /in/<slug>/)
"""

from datetime import datetime
from typing import Optional

from sqlalchemy import (
    Boolean,
    DateTime,
    ForeignKey,
    Integer,
    String,
    Text,
    func,
)
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.orm import Mapped, mapped_column, relationship

from app.infra.database import Base


class CompanyModel(Base):
    """会社マスター。会社名を一括投入し、LinkedIn 取得した人を紐付ける起点。"""

    __tablename__ = "companies"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    name: Mapped[str] = mapped_column(String(255), unique=True, index=True, nullable=False)
    # AI 整形前の元の社名（"Công ty TNHH ..." 等のノイズ込み）を保管。name は
    # ブランド名だけに短縮して登録するが、由来を失わないよう原文を残す。
    name_original: Mapped[Optional[str]] = mapped_column(String(255), nullable=True)
    domain: Mapped[Optional[str]] = mapped_column(String(255), nullable=True)
    note: Mapped[Optional[str]] = mapped_column(Text, nullable=True)
    # 調査ステータス: "unresearched"（未調査・既定）/ "researched"（調査済み）。
    status: Mapped[str] = mapped_column(String(20), nullable=False, default="unresearched")
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )

    contacts: Mapped[list["ContactModel"]] = relationship(back_populates="company_rel")


class ContactModel(Base):
    __tablename__ = "contacts"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)

    # --- Identity keys (both nullable + UNIQUE; a person may carry one or both) ---
    phone: Mapped[Optional[str]] = mapped_column(String(50), unique=True, index=True, nullable=True)
    linkedin_url: Mapped[Optional[str]] = mapped_column(String(500), unique=True, index=True, nullable=True)

    # --- Zalo link ---
    zalo_name: Mapped[Optional[str]] = mapped_column(String(255), nullable=True)  # Zalo 表示名（会話照合キー）
    zalo_thread_id: Mapped[Optional[str]] = mapped_column(String(255), nullable=True)

    # --- General CRM fields ---
    name: Mapped[Optional[str]] = mapped_column(String(255), nullable=True)
    company: Mapped[Optional[str]] = mapped_column(String(255), nullable=True)  # 表示用の会社名（自由文字列）
    company_id: Mapped[Optional[int]] = mapped_column(
        ForeignKey("companies.id", ondelete="SET NULL"), index=True, nullable=True
    )
    position: Mapped[Optional[str]] = mapped_column(String(255), nullable=True)
    email: Mapped[Optional[str]] = mapped_column(String(255), nullable=True)
    linkedin: Mapped[Optional[str]] = mapped_column(String(500), nullable=True)  # 旧・自由文字列（表示用に残す）
    note: Mapped[Optional[str]] = mapped_column(Text, nullable=True)

    # --- LinkedIn public fields (captured by the extension) ---
    headline: Mapped[Optional[str]] = mapped_column(Text, nullable=True)
    location: Mapped[Optional[str]] = mapped_column(String(255), nullable=True)
    education: Mapped[Optional[str]] = mapped_column(String(255), nullable=True)
    current_company: Mapped[Optional[str]] = mapped_column(String(255), nullable=True)
    connection_degree: Mapped[Optional[str]] = mapped_column(String(10), nullable=True)
    connection_status: Mapped[str] = mapped_column(String(20), nullable=False, default="unknown")
    is_connected: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    captured_by: Mapped[Optional[str]] = mapped_column(String(255), nullable=True)
    linkedin_raw: Mapped[Optional[dict]] = mapped_column(JSONB, nullable=True)

    # manual | linkedin | zalo — どの経路で生まれた/更新された連絡先か。
    source: Mapped[str] = mapped_column(String(20), nullable=False, default="manual")

    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )

    company_rel: Mapped[Optional["CompanyModel"]] = relationship(back_populates="contacts")
    activities: Mapped[list["ActivityModel"]] = relationship(
        back_populates="contact",
        cascade="all, delete-orphan",
        foreign_keys="ActivityModel.contact_id",
        order_by="ActivityModel.occurred_at",
    )


class TemplateModel(Base):
    """自社の送信テンプレ（チーム共通・A/B バリアント）。body は自社の文面で、Zalo の中身ではない。"""

    __tablename__ = "templates"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    name: Mapped[str] = mapped_column(String(255), nullable=False)
    body: Mapped[str] = mapped_column(Text, nullable=False)
    variant: Mapped[Optional[str]] = mapped_column(String(50), nullable=True)
    # どのチャネル向けのテンプレか（A/B を linkedin / zalo で分離する軸）。
    channel: Mapped[str] = mapped_column(String(20), nullable=False, default="zalo")
    active: Mapped[bool] = mapped_column(Boolean, nullable=False, default=True)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )


class ActivityModel(Base):
    """メタデータのみの活動ログ。本文カラムは存在しない（設計の根幹）。"""

    __tablename__ = "activities"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    contact_id: Mapped[Optional[int]] = mapped_column(
        ForeignKey("contacts.id", ondelete="CASCADE"), index=True, nullable=True
    )
    zalo_name: Mapped[Optional[str]] = mapped_column(String(255), nullable=True)
    event_type: Mapped[str] = mapped_column(String(20), nullable=False)  # "sent" | "reply"
    template_id: Mapped[Optional[int]] = mapped_column(
        ForeignKey("templates.id", ondelete="SET NULL"), index=True, nullable=True
    )
    replied_to_activity_id: Mapped[Optional[int]] = mapped_column(
        ForeignKey("activities.id", ondelete="SET NULL"), nullable=True
    )
    response_seconds: Mapped[Optional[int]] = mapped_column(Integer, nullable=True)
    source: Mapped[str] = mapped_column(String(20), nullable=False, default="confirmed")
    # 送信元チャネル（"linkedin" | "zalo"）。レポートで LinkedIn メッセージ数と
    # Zalo 送信数を分けて集計するためのキー。旧データは null（集計時に template.channel /
    # zalo_name から推定する）。
    channel: Mapped[Optional[str]] = mapped_column(String(20), nullable=True)
    occurred_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    client_key: Mapped[str] = mapped_column(String(64), unique=True, nullable=False)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )

    contact: Mapped[Optional["ContactModel"]] = relationship(
        back_populates="activities", foreign_keys=[contact_id]
    )
    template: Mapped[Optional["TemplateModel"]] = relationship(foreign_keys=[template_id])
