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
    status: Optional[str] = None  # "unresearched" | "researched"


class CompanyBulkRequest(BaseModel):
    """貼り付け一括投入。`text`（改行/カンマ区切り）または `names` のどちらか。"""

    text: Optional[str] = None
    names: Optional[list[str]] = None


class CompanyResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    name: str
    name_original: Optional[str] = None
    domain: Optional[str] = None
    note: Optional[str] = None
    status: str = "unresearched"
    created_at: datetime


class CompanyListItem(CompanyResponse):
    contact_count: int = 0


class CompanyBulkResponse(BaseModel):
    created: int
    skipped: int
    items: list[CompanyResponse] = []


class CompanyAIImportRequest(BaseModel):
    """ノイズ混じりの会社名テキストを OpenAI で整形して登録。

    dry_run=True なら登録せず、整形結果と重複判定だけを返す（プレビュー用）。
    """

    text: str
    dry_run: bool = False


class CompanyAINameItem(BaseModel):
    clean: str  # 登録に使うブランド名（法人格表記を除去済み）
    original: str  # AI が返した原文（"Công ty TNHH ..." 込み）
    status: str  # "new" | "duplicate"（DB に同名が既存なら duplicate）


class CompanyAIImportResponse(BaseModel):
    names: list[CompanyAINameItem] = []
    created: int = 0
    skipped: int = 0
    dry_run: bool = False


class CompanyNormalizedPair(BaseModel):
    name: str  # ブランド名（登録名）
    name_original: Optional[str] = None  # AI が返した原文


class CompanyRegisterNormalizedRequest(BaseModel):
    """プレビュー済みの整形結果を登録（OpenAI を再呼び出ししない）。"""

    items: list[CompanyNormalizedPair]


class CompanyBulkDeleteRequest(BaseModel):
    ids: list[int]
