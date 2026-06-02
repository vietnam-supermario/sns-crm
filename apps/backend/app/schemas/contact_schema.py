"""Pydantic schemas for contacts (CRM master + Zalo link + LinkedIn capture)."""

from datetime import datetime
from typing import Any, Optional

from pydantic import BaseModel, ConfigDict, field_validator

from app.schemas.activity_schema import ActivityResponse


class ContactCreateRequest(BaseModel):
    phone: Optional[str] = None  # LinkedIn 由来は電話なしでも作れる
    name: Optional[str] = None
    company: Optional[str] = None
    company_id: Optional[int] = None
    position: Optional[str] = None
    email: Optional[str] = None
    linkedin: Optional[str] = None
    note: Optional[str] = None
    zalo_name: Optional[str] = None
    zalo_thread_id: Optional[str] = None


class ContactUpdateRequest(BaseModel):
    """部分更新（送られたフィールドだけ更新）。zalo_name を入れると会話に紐付く。"""

    phone: Optional[str] = None
    name: Optional[str] = None
    company: Optional[str] = None
    company_id: Optional[int] = None
    position: Optional[str] = None
    email: Optional[str] = None
    linkedin: Optional[str] = None
    note: Optional[str] = None
    zalo_name: Optional[str] = None
    zalo_thread_id: Optional[str] = None


class ContactLinkedInCaptureRequest(BaseModel):
    """Chrome 拡張が LinkedIn プロフィールから取得した公開情報。"""

    profile_url: str
    name: Optional[str] = None
    headline: Optional[str] = None
    location: Optional[str] = None
    education: Optional[str] = None
    current_company: Optional[str] = None
    connection_degree: Optional[str] = None
    connection_status: str = "unknown"
    captured_by: Optional[str] = None
    note: Optional[str] = None
    raw: Optional[dict[str, Any]] = None

    @field_validator("profile_url")
    @classmethod
    def _must_be_linkedin(cls, v: str) -> str:
        if "linkedin.com/in/" not in v:
            raise ValueError("profile_url must be a LinkedIn profile URL (.../in/<slug>)")
        return v


class _ContactBase(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    phone: Optional[str] = None
    linkedin_url: Optional[str] = None
    name: Optional[str] = None
    company: Optional[str] = None
    company_id: Optional[int] = None
    company_name: Optional[str] = None  # joined from companies (set manually)
    position: Optional[str] = None
    email: Optional[str] = None
    linkedin: Optional[str] = None
    note: Optional[str] = None
    zalo_name: Optional[str] = None
    zalo_thread_id: Optional[str] = None
    # LinkedIn public fields
    headline: Optional[str] = None
    location: Optional[str] = None
    education: Optional[str] = None
    current_company: Optional[str] = None
    connection_degree: Optional[str] = None
    connection_status: str = "unknown"
    is_connected: bool = False
    captured_by: Optional[str] = None
    source: str = "manual"
    created_at: datetime


class ContactResponse(_ContactBase):
    pass


class ContactListItem(_ContactBase):
    activity_count: int = 0


class ContactDetailResponse(_ContactBase):
    activities: list[ActivityResponse] = []


class ContactBulkDeleteRequest(BaseModel):
    ids: list[int]
