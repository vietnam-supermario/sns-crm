"""Pydantic schemas for templates, activities, and A/B stats (body-free)."""

from datetime import datetime
from typing import Optional

from pydantic import BaseModel, ConfigDict, Field

# =====================================================================
# Templates （自社テンプレ・チーム共通）
# =====================================================================


class TemplateCreateRequest(BaseModel):
    name: str
    body: str
    variant: Optional[str] = None
    channel: str = "zalo"  # "linkedin" | "zalo"


class TemplateUpdateRequest(BaseModel):
    """部分更新（送られたフィールドだけ更新）。"""

    name: Optional[str] = None
    body: Optional[str] = None
    variant: Optional[str] = None
    channel: Optional[str] = None
    active: Optional[bool] = None


class TemplateResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    name: str
    body: str
    variant: Optional[str] = None
    channel: str = "zalo"
    active: bool
    created_at: datetime


# =====================================================================
# Activities （メタデータのみ・本文なし）
# =====================================================================


class ActivityCreateRequest(BaseModel):
    client_key: str = Field(description="拡張生成 UUID。冪等性＝重複排除の唯一の鍵")
    event_type: str = Field(description='"sent" or "reply"')
    occurred_at: datetime = Field(description="拡張の観測時刻（Date.now()）")
    contact_id: Optional[int] = None
    zalo_name: Optional[str] = None
    template_id: Optional[int] = None
    replied_to_activity_id: Optional[int] = None
    response_seconds: Optional[int] = None
    source: str = "confirmed"  # confirmed | inferred | manual


class ActivityCreateResponse(BaseModel):
    id: Optional[int] = None
    saved: bool  # False = client_key 重複でスキップ


class ActivityResponse(BaseModel):
    """活動タイムライン表示用（本文は持たない）。"""

    model_config = ConfigDict(from_attributes=True)

    id: int
    event_type: str
    template_id: Optional[int] = None
    response_seconds: Optional[int] = None
    source: str
    occurred_at: datetime


# =====================================================================
# A/B Stats
# =====================================================================


class TemplateStat(BaseModel):
    template_id: int
    name: str
    variant: Optional[str] = None
    channel: str = "zalo"
    sent: int = 0
    replied: int = 0
    reply_rate: float = 0.0  # replied / sent
    avg_response_seconds: Optional[float] = None  # 信頼できる reply の平均反応時間
