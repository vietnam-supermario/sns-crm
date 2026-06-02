"""Contact endpoints: CRM master, Zalo display-name link, and LinkedIn capture.

The contacts table is the SINGLE people table. A person can enter via:
  - LinkedIn capture  → POST /contacts/linkedin (upsert by linkedin_url)
  - Zalo / manual     → POST /contacts (upsert by phone)
and later be linked across channels by PATCHing phone / zalo_name onto the same row.
"""

import re
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, status
from sqlalchemy import delete, func, or_, select
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from app.infra.database import get_db
from app.infra.models import ActivityModel, CompanyModel, ContactModel
from app.schemas.contact_schema import (
    ContactBulkDeleteRequest,
    ContactCreateRequest,
    ContactDetailResponse,
    ContactLinkedInCaptureRequest,
    ContactListItem,
    ContactResponse,
    ContactUpdateRequest,
)

# POST /contacts で（既存 phone への再POST時に）上書きする一般 CRM フィールド。
_CRM_FIELDS = ("zalo_name", "name", "company", "company_id", "position", "email", "linkedin", "note")

router = APIRouter(prefix="/contacts", tags=["Contacts"])


def _canonical_linkedin_url(url: str) -> str:
    """Strip query/fragment to the canonical https://www.linkedin.com/in/<slug>/ form."""
    m = re.search(r"/in/([^/?#]+)", url)
    return f"https://www.linkedin.com/in/{m.group(1)}/" if m else url


async def _company_name(db: AsyncSession, company_id: Optional[int]) -> Optional[str]:
    if not company_id:
        return None
    return (
        await db.execute(select(CompanyModel.name).where(CompanyModel.id == company_id))
    ).scalar_one_or_none()


@router.post("", response_model=ContactResponse)
async def create_contact(payload: ContactCreateRequest, db: AsyncSession = Depends(get_db)):
    """Create or update a contact. Upsert by `phone` when a phone is provided."""
    existing = None
    if payload.phone:
        existing = (
            await db.execute(select(ContactModel).where(ContactModel.phone == payload.phone))
        ).scalar_one_or_none()

    if existing is not None:
        for f in _CRM_FIELDS:
            v = getattr(payload, f, None)
            if v is not None:
                setattr(existing, f, v)
        if payload.zalo_thread_id:
            existing.zalo_thread_id = payload.zalo_thread_id
        if payload.zalo_name:
            existing.source = "zalo"
        await db.commit()
        await db.refresh(existing)
        contact = existing
    else:
        contact = ContactModel(
            phone=payload.phone,
            zalo_name=payload.zalo_name,
            zalo_thread_id=payload.zalo_thread_id,
            name=payload.name,
            company=payload.company,
            company_id=payload.company_id,
            position=payload.position,
            email=payload.email,
            linkedin=payload.linkedin,
            note=payload.note,
            source="zalo" if payload.zalo_name else "manual",
        )
        db.add(contact)
        await db.commit()
        await db.refresh(contact)

    resp = ContactResponse.model_validate(contact)
    resp.company_name = await _company_name(db, contact.company_id)
    return resp


@router.post("/linkedin", response_model=ContactResponse)
async def capture_linkedin(
    payload: ContactLinkedInCaptureRequest, db: AsyncSession = Depends(get_db)
):
    """Upsert a contact from a captured LinkedIn profile (key = linkedin_url).

    Re-capture is safe: COALESCE keeps previously-good fields when a partial
    scrape omits them; connection_status/is_connected always reflect the latest.
    Auto-links to a company when current_company matches a company name.
    """
    url = _canonical_linkedin_url(payload.profile_url)
    is_connected = payload.connection_status == "connected" or payload.connection_degree == "1st"

    company_id = None
    if payload.current_company:
        company_id = (
            await db.execute(
                select(CompanyModel.id).where(
                    func.lower(CompanyModel.name) == payload.current_company.strip().lower()
                )
            )
        ).scalar_one_or_none()

    ins = pg_insert(ContactModel).values(
        linkedin_url=url,
        linkedin=url,
        name=payload.name,
        headline=payload.headline,
        location=payload.location,
        education=payload.education,
        current_company=payload.current_company,
        company=payload.current_company,  # display denormalization on first insert
        company_id=company_id,
        connection_degree=payload.connection_degree,
        connection_status=payload.connection_status,
        is_connected=is_connected,
        captured_by=payload.captured_by,
        note=payload.note,
        linkedin_raw=payload.raw,
        source="linkedin",
    )
    ex = ins.excluded
    stmt = ins.on_conflict_do_update(
        index_elements=[ContactModel.linkedin_url],
        set_={
            # COALESCE(new, existing): a partial re-scrape never wipes good data.
            "name": func.coalesce(ex.name, ContactModel.name),
            "headline": func.coalesce(ex.headline, ContactModel.headline),
            "location": func.coalesce(ex.location, ContactModel.location),
            "education": func.coalesce(ex.education, ContactModel.education),
            "current_company": func.coalesce(ex.current_company, ContactModel.current_company),
            "company_id": func.coalesce(ex.company_id, ContactModel.company_id),
            # keep a manually-set display company; only fill when empty
            "company": func.coalesce(ContactModel.company, ex.company),
            "connection_degree": func.coalesce(ex.connection_degree, ContactModel.connection_degree),
            "connection_status": ex.connection_status,  # always reflect latest
            "is_connected": ex.is_connected,
            "captured_by": func.coalesce(ex.captured_by, ContactModel.captured_by),
            "note": func.coalesce(ex.note, ContactModel.note),  # never null an existing memo
            "linkedin": func.coalesce(ex.linkedin, ContactModel.linkedin),
            "linkedin_raw": func.coalesce(ex.linkedin_raw, ContactModel.linkedin_raw),
            "source": "linkedin",
        },
    )
    await db.execute(stmt)
    await db.commit()

    contact = (
        await db.execute(select(ContactModel).where(ContactModel.linkedin_url == url))
    ).scalar_one()
    resp = ContactResponse.model_validate(contact)
    resp.company_name = await _company_name(db, contact.company_id)
    return resp


@router.patch("/{contact_id}", response_model=ContactResponse)
async def update_contact(
    contact_id: int, payload: ContactUpdateRequest, db: AsyncSession = Depends(get_db)
):
    """Partial update of a contact's CRM fields (only sent fields change)."""
    contact = (
        await db.execute(select(ContactModel).where(ContactModel.id == contact_id))
    ).scalar_one_or_none()
    if contact is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, detail="Contact not found")

    data = payload.model_dump(exclude_unset=True)
    # Setting a phone that collides with another row violates the UNIQUE key.
    if data.get("phone"):
        clash = (
            await db.execute(
                select(ContactModel.id).where(
                    ContactModel.phone == data["phone"], ContactModel.id != contact_id
                )
            )
        ).scalar_one_or_none()
        if clash is not None:
            raise HTTPException(
                status.HTTP_409_CONFLICT, detail=f"phone already belongs to contact {clash}"
            )
    for f, v in data.items():
        setattr(contact, f, v)
    await db.commit()
    await db.refresh(contact)
    resp = ContactResponse.model_validate(contact)
    resp.company_name = await _company_name(db, contact.company_id)
    return resp


@router.post("/delete")
async def delete_contacts(payload: ContactBulkDeleteRequest, db: AsyncSession = Depends(get_db)):
    """Delete the selected contacts. Their activities cascade (FK ON DELETE CASCADE)."""
    if not payload.ids:
        return {"deleted": 0}
    result = await db.execute(
        delete(ContactModel).where(ContactModel.id.in_(payload.ids))
    )
    await db.commit()
    return {"deleted": result.rowcount or 0}


@router.delete("/{contact_id}")
async def delete_contact(contact_id: int, db: AsyncSession = Depends(get_db)):
    """Delete a single contact. Its activities cascade (FK ON DELETE CASCADE)."""
    result = await db.execute(delete(ContactModel).where(ContactModel.id == contact_id))
    if not result.rowcount:
        raise HTTPException(status.HTTP_404_NOT_FOUND, detail="Contact not found")
    await db.commit()
    return {"deleted": result.rowcount}


@router.get("", response_model=list[ContactListItem])
async def list_contacts(
    q: Optional[str] = None,
    name: Optional[str] = None,
    company_id: Optional[int] = None,
    source: Optional[str] = None,
    db: AsyncSession = Depends(get_db),
):
    """List contacts (most recent first) with activity counts + company name.

    `q`: broad partial match on name / company / phone / zalo_name / headline / current_company.
    `name`: precise people search — every token must appear in name OR zalo_name
            (AND across tokens). Used by the Zalo panel so unrelated rows that merely
            share a common token (e.g. "Le") are not offered as candidates.
    `company_id`, `source`: optional filters.
    """
    count_subq = (
        select(
            ActivityModel.contact_id,
            func.count(ActivityModel.id).label("activity_count"),
        )
        .group_by(ActivityModel.contact_id)
        .subquery()
    )

    stmt = (
        select(
            ContactModel,
            func.coalesce(count_subq.c.activity_count, 0),
            CompanyModel.name,
        )
        .outerjoin(count_subq, count_subq.c.contact_id == ContactModel.id)
        .outerjoin(CompanyModel, CompanyModel.id == ContactModel.company_id)
        .order_by(ContactModel.created_at.desc(), ContactModel.id.desc())
    )

    if company_id is not None:
        stmt = stmt.where(ContactModel.company_id == company_id)
    if source:
        stmt = stmt.where(ContactModel.source == source)

    if name and name.strip():
        # Every token must hit name OR zalo_name → precise, order-independent
        # ("Hieu Le" matches "Le Van Hieu"), without common-token false matches.
        for tok in name.split():
            like = f"%{tok}%"
            stmt = stmt.where(ContactModel.name.ilike(like) | ContactModel.zalo_name.ilike(like))

    if q and q.strip():
        tokens = q.split()
        patterns, seen = [], set()
        for p in [" ".join(tokens)] + tokens:
            key = p.lower()
            if p and key not in seen:
                seen.add(key)
                patterns.append(p)
        conds = []
        for p in patterns:
            like = f"%{p}%"
            conds.append(
                ContactModel.name.ilike(like)
                | ContactModel.company.ilike(like)
                | ContactModel.phone.ilike(like)
                | ContactModel.zalo_name.ilike(like)
                | ContactModel.headline.ilike(like)
                | ContactModel.current_company.ilike(like)
            )
        if conds:
            stmt = stmt.where(or_(*conds))

    rows = (await db.execute(stmt)).all()
    items = []
    for c, count, company_name in rows:
        item = ContactListItem.model_validate(c)
        item.activity_count = count
        item.company_name = company_name
        items.append(item)
    return items


@router.get("/by-linkedin")
async def lookup_by_linkedin(url: str, db: AsyncSession = Depends(get_db)):
    """Existence check by LinkedIn URL — used by the in-page launcher to show
    `登録済み` vs `NEW`. Returns {found, contact?} (no 404, so the panel can show
    a clean 'NEW' state)."""
    canonical = _canonical_linkedin_url(url)
    contact = (
        await db.execute(select(ContactModel).where(ContactModel.linkedin_url == canonical))
    ).scalar_one_or_none()
    if contact is None:
        return {"found": False, "contact": None}
    resp = ContactResponse.model_validate(contact)
    resp.company_name = await _company_name(db, contact.company_id)
    return {"found": True, "contact": resp}


@router.get("/{contact_id}", response_model=ContactDetailResponse)
async def get_contact(contact_id: int, db: AsyncSession = Depends(get_db)):
    """Unified profile: CRM + LinkedIn fields + the activity timeline (metadata only)."""
    contact = (
        await db.execute(
            select(ContactModel)
            .where(ContactModel.id == contact_id)
            .options(selectinload(ContactModel.activities))
        )
    ).scalar_one_or_none()
    if contact is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, detail="Contact not found")

    resp = ContactDetailResponse.model_validate(contact)
    resp.company_name = await _company_name(db, contact.company_id)
    return resp
