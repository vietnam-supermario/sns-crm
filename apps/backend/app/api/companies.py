"""Company master endpoints + bulk import (paste text or CSV upload).

会社名を一括投入する起点。LinkedIn 取得した連絡先を current_company 名で会社に
紐付ける（api/contacts.py の /contacts/linkedin 参照）。
"""

import csv
import io
from typing import Optional

from fastapi import APIRouter, Depends, File, HTTPException, UploadFile, status
from sqlalchemy import delete, func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.infra.database import get_db
from app.infra.models import CompanyModel, ContactModel
from app.schemas.company_schema import (
    CompanyAIImportRequest,
    CompanyAIImportResponse,
    CompanyAINameItem,
    CompanyBulkDeleteRequest,
    CompanyBulkRequest,
    CompanyBulkResponse,
    CompanyCreateRequest,
    CompanyListItem,
    CompanyRegisterNormalizedRequest,
    CompanyResponse,
    CompanyUpdateRequest,
)
from app.services.company_normalizer import (
    brand_name,
    is_openai_configured,
    normalize_company_names,
)

router = APIRouter(prefix="/companies", tags=["Companies"])


async def _find_by_name_ci(db: AsyncSession, name: str) -> Optional[CompanyModel]:
    """Case-insensitive lookup by name."""
    return (
        await db.execute(
            select(CompanyModel).where(func.lower(CompanyModel.name) == name.strip().lower())
        )
    ).scalar_one_or_none()


async def _create_if_absent(
    db: AsyncSession,
    name: str,
    domain: Optional[str] = None,
    note: Optional[str] = None,
    name_original: Optional[str] = None,
) -> tuple[CompanyModel, bool]:
    """Return (company, created). Dedups case-insensitively by name."""
    name = (name or "").strip()
    if not name:
        return None, False
    existing = await _find_by_name_ci(db, name)
    if existing is not None:
        return existing, False
    company = CompanyModel(
        name=name,
        domain=(domain or None),
        note=(note or None),
        name_original=(name_original or None),
    )
    db.add(company)
    await db.flush()
    return company, True


@router.get("", response_model=list[CompanyListItem])
async def list_companies(q: Optional[str] = None, db: AsyncSession = Depends(get_db)):
    """会社一覧（新しい順）。各社の紐付け連絡先数 contact_count 付き。"""
    count_subq = (
        select(
            ContactModel.company_id,
            func.count(ContactModel.id).label("contact_count"),
        )
        .where(ContactModel.company_id.isnot(None))
        .group_by(ContactModel.company_id)
        .subquery()
    )
    stmt = (
        select(CompanyModel, func.coalesce(count_subq.c.contact_count, 0))
        .outerjoin(count_subq, count_subq.c.company_id == CompanyModel.id)
        .order_by(CompanyModel.created_at.desc(), CompanyModel.id.desc())
    )
    if q and q.strip():
        stmt = stmt.where(CompanyModel.name.ilike(f"%{q.strip()}%"))

    rows = (await db.execute(stmt)).all()
    items = []
    for c, count in rows:
        item = CompanyListItem.model_validate(c)
        item.contact_count = count
        items.append(item)
    return items


@router.post("", response_model=CompanyResponse)
async def create_company(payload: CompanyCreateRequest, db: AsyncSession = Depends(get_db)):
    """1 件作成。name が既存（大小無視）なら既存を返す。"""
    company, _ = await _create_if_absent(db, payload.name, payload.domain, payload.note)
    if company is None:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, detail="name is required")
    await db.commit()
    await db.refresh(company)
    return company


@router.post("/bulk", response_model=CompanyBulkResponse)
async def bulk_companies(payload: CompanyBulkRequest, db: AsyncSession = Depends(get_db)):
    """貼り付け一括投入。`text`（改行/カンマ区切り）または `names`。重複は大小無視でスキップ。"""
    raw_names: list[str] = []
    if payload.names:
        raw_names.extend(payload.names)
    if payload.text:
        for line in payload.text.replace(",", "\n").splitlines():
            raw_names.append(line)

    created, skipped, items = 0, 0, []
    seen_in_batch: set[str] = set()
    for raw in raw_names:
        name = raw.strip()
        if not name:
            continue
        key = name.lower()
        if key in seen_in_batch:
            skipped += 1
            continue
        seen_in_batch.add(key)
        company, was_created = await _create_if_absent(db, name)
        if was_created:
            created += 1
            items.append(CompanyResponse.model_validate(company))
        else:
            skipped += 1
    await db.commit()
    return CompanyBulkResponse(created=created, skipped=skipped, items=items)


@router.post("/import-csv", response_model=CompanyBulkResponse)
async def import_csv(file: UploadFile = File(...), db: AsyncSession = Depends(get_db)):
    """CSV 取込。1 列目=会社名、任意で domain, note 列。ヘッダ行は自動スキップ。"""
    content = (await file.read()).decode("utf-8-sig", errors="replace")
    reader = csv.reader(io.StringIO(content))
    created, skipped, items = 0, 0, []
    seen: set[str] = set()
    for row in reader:
        if not row:
            continue
        name = (row[0] or "").strip()
        if not name:
            continue
        # ヘッダ行スキップ（1列目が name/company/会社名 等）
        if name.lower() in {"name", "company", "company_name", "会社名", "会社"}:
            continue
        domain = row[1].strip() if len(row) > 1 and row[1].strip() else None
        note = row[2].strip() if len(row) > 2 and row[2].strip() else None
        key = name.lower()
        if key in seen:
            skipped += 1
            continue
        seen.add(key)
        company, was_created = await _create_if_absent(db, name, domain, note)
        if was_created:
            created += 1
            items.append(CompanyResponse.model_validate(company))
        else:
            skipped += 1
    await db.commit()
    return CompanyBulkResponse(created=created, skipped=skipped, items=items)


@router.post("/import-ai", response_model=CompanyAIImportResponse)
async def import_ai(payload: CompanyAIImportRequest, db: AsyncSession = Depends(get_db)):
    """ノイズ混じりテキスト（会社名の羅列）を OpenAI で整形してから登録。

    重複は (1) 整形結果のバッチ内 (2) DB 既存（大小無視）の両方をチェックしてスキップ。
    dry_run=True なら登録せず整形結果＋重複判定だけ返す（UI のプレビュー用）。
    """
    if not is_openai_configured():
        raise HTTPException(
            status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="OPENAI_API_KEY が未設定です（.env に実キーを設定してください）",
        )
    if not payload.text or not payload.text.strip():
        raise HTTPException(status.HTTP_400_BAD_REQUEST, detail="text is required")

    try:
        clean_names = await normalize_company_names(payload.text)
    except Exception as e:  # noqa: BLE001 — OpenAI 呼び出し系の失敗をまとめて 502 に
        raise HTTPException(
            status.HTTP_502_BAD_GATEWAY, detail=f"OpenAI 整形に失敗しました: {e}"
        ) from e

    items: list[CompanyAINameItem] = []
    created, skipped = 0, 0
    seen_in_batch: set[str] = set()
    for original in clean_names:
        original = original.strip()
        if not original:
            continue
        # 登録名はブランド名（法人格表記を除去）。原文は name_original に保管。
        name = brand_name(original)
        key = name.lower()
        if key in seen_in_batch:  # 整形結果のバッチ内重複（ブランド名ベース）
            continue
        seen_in_batch.add(key)

        if await _find_by_name_ci(db, name) is not None:  # DB 既存
            items.append(CompanyAINameItem(clean=name, original=original, status="duplicate"))
            skipped += 1
            continue

        items.append(CompanyAINameItem(clean=name, original=original, status="new"))
        if not payload.dry_run:
            _, was_created = await _create_if_absent(
                db, name, name_original=(original if original != name else None)
            )
            if was_created:
                created += 1

    if not payload.dry_run:
        await db.commit()
    return CompanyAIImportResponse(
        names=items, created=created, skipped=skipped, dry_run=payload.dry_run
    )


@router.post("/register-normalized", response_model=CompanyBulkResponse)
async def register_normalized(
    payload: CompanyRegisterNormalizedRequest, db: AsyncSession = Depends(get_db)
):
    """プレビュー済みの整形結果（ブランド名＋原文）を登録。重複は大小無視でスキップ。

    UI の「AI整形プレビュー」→「この内容で登録」用。OpenAI を再呼び出ししない。
    """
    created, skipped, items = 0, 0, []
    seen: set[str] = set()
    for pair in payload.items:
        name = (pair.name or "").strip()
        if not name:
            continue
        key = name.lower()
        if key in seen:
            skipped += 1
            continue
        seen.add(key)
        company, was_created = await _create_if_absent(
            db, name, name_original=(pair.name_original or None)
        )
        if was_created:
            created += 1
            items.append(CompanyResponse.model_validate(company))
        else:
            skipped += 1
    await db.commit()
    return CompanyBulkResponse(created=created, skipped=skipped, items=items)


@router.post("/delete")
async def delete_companies(payload: CompanyBulkDeleteRequest, db: AsyncSession = Depends(get_db)):
    """選択した会社を一括削除。紐付く候補者は消えず company_id が NULL になる（FK SET NULL）。"""
    if not payload.ids:
        return {"deleted": 0}
    result = await db.execute(delete(CompanyModel).where(CompanyModel.id.in_(payload.ids)))
    await db.commit()
    return {"deleted": result.rowcount or 0}


@router.patch("/{company_id}", response_model=CompanyResponse)
async def update_company(
    company_id: int, payload: CompanyUpdateRequest, db: AsyncSession = Depends(get_db)
):
    company = (
        await db.execute(select(CompanyModel).where(CompanyModel.id == company_id))
    ).scalar_one_or_none()
    if company is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, detail="Company not found")
    for f, v in payload.model_dump(exclude_unset=True).items():
        setattr(company, f, v)
    await db.commit()
    await db.refresh(company)
    return company


@router.delete("/{company_id}")
async def delete_company(company_id: int, db: AsyncSession = Depends(get_db)):
    """会社を削除。紐付く候補者は消えず company_id が NULL になる（FK ON DELETE SET NULL）。"""
    result = await db.execute(delete(CompanyModel).where(CompanyModel.id == company_id))
    if not result.rowcount:
        raise HTTPException(status.HTTP_404_NOT_FOUND, detail="Company not found")
    await db.commit()
    return {"deleted": result.rowcount}
