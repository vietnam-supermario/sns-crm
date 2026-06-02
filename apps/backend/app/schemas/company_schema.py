"""Pydantic schemas for the company master + bulk import."""

from datetime import datetime
from typing import Optional

from pydantic import BaseModel, ConfigDict


class CompanyCreateRequest(BaseModel):
    name: str
    domain: Optional[str] = None
    note: Optional[str] = None


class CompanyUpdateRequest(BaseModel):
    name: Optional[str] = None
    domain: Optional[str] = None
    note: Optional[str] = None


class CompanyBulkRequest(BaseModel):
    """貼り付け一括投入。`text`（改行/カンマ区切り）または `names` のどちらか。"""

    text: Optional[str] = None
    names: Optional[list[str]] = None


class CompanyResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    name: str
    domain: Optional[str] = None
    note: Optional[str] = None
    created_at: datetime


class CompanyListItem(CompanyResponse):
    contact_count: int = 0


class CompanyBulkResponse(BaseModel):
    created: int
    skipped: int
    items: list[CompanyResponse] = []
