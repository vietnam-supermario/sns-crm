"""名前から「ベトナム語の呼称（Anh/Chị）」と「呼びかけ用ファーストネーム」を AI で判定。

メール一覧エクスポート（view.html の差し込み用 TSV）で使う。
- xung_ho: 性別から Anh（男性）/ Chị（女性）。判別不能なら "Anh / Chị"。
- given_name: ベトナム式に「呼びかけに使う個人名」。
    LinkedIn 由来の英語順（例 "Hieu Le"）でも、Zalo 由来のベトナム順
    （例 "Lê Văn Hiếu"）でも、呼びかけ名（Hieu / Hiếu）を返す。

OpenAI 未設定・失敗時は呼び出し側でフォールバック（フルネーム＋"Anh / Chị"）する。
"""

import json

from app.core.config import settings

# is_openai_configured は会社名整形と共通の判定を再利用する。
from app.services.company_normalizer import is_openai_configured  # noqa: F401

_SYSTEM_PROMPT = (
    "You normalize Vietnamese (and occasionally foreign) personal names for use in a "
    "Vietnamese business email mail-merge. For EACH input name decide two things:\n"
    "1) given_name: the personal name Vietnamese people use to address someone. "
    "Vietnamese names are written Family + Middle + Given, so the given name is normally "
    "the LAST syllable (e.g. 'Lê Văn Hiếu' -> 'Hiếu', 'Nguyễn Thị Hồng Nhung' -> 'Nhung'). "
    "But some records are in Western order (Given + Family, e.g. 'Hieu Le' -> 'Hieu', "
    "'Ngoc Mai Phuong' is Vietnamese order -> 'Phuong'). Use your judgment. "
    "Keep the ORIGINAL spelling and diacritics of that name. Drop any parenthetical "
    "nickname unless it is clearly the only usable name. For clearly non-Vietnamese names "
    "(e.g. 'Alice Smith', 'Dinara Tagirova') return the Western first name.\n"
    "2) xung_ho: the polite second-person address based on likely gender — 'Anh' for male, "
    "'Chị' for female. If the gender is genuinely unclear, return 'Anh / Chị'.\n"
    "Return STRICT JSON only, same order and same count as the input array:\n"
    '{"people": [{"given_name": "...", "xung_ho": "Anh" | "Chị" | "Anh / Chị"}, ...]}'
)

_XUNG_HO_DEFAULT = "Anh / Chị"
_ALLOWED = {"Anh", "Chị", _XUNG_HO_DEFAULT}


async def resolve_address_forms(names: list[str]) -> list[dict]:
    """names と同じ順・同じ件数で [{given_name, xung_ho}] を返す。

    OpenAI 呼び出し失敗時は例外を送出する（呼び出し側で扱う）。
    """
    if not names:
        return []

    from openai import AsyncOpenAI  # 遅延 import

    # 入力は番号付き配列で渡し、順序対応を崩さない。
    user_payload = json.dumps([{"i": i, "name": n} for i, n in enumerate(names)], ensure_ascii=False)

    client = AsyncOpenAI(api_key=settings.OPENAI_API_KEY)
    resp = await client.chat.completions.create(
        model=settings.OPENAI_MODEL,
        temperature=0,
        response_format={"type": "json_object"},
        messages=[
            {"role": "system", "content": _SYSTEM_PROMPT},
            {"role": "user", "content": user_payload},
        ],
    )
    content = resp.choices[0].message.content or "{}"
    people = json.loads(content).get("people", [])
    if not isinstance(people, list):
        people = []

    # 件数がズレても落ちないよう、index で安全に整形しフォールバックで埋める。
    out: list[dict] = []
    for i, original in enumerate(names):
        p = people[i] if i < len(people) and isinstance(people[i], dict) else {}
        given = p.get("given_name")
        given = given.strip() if isinstance(given, str) and given.strip() else (original or "").strip()
        xung = p.get("xung_ho")
        xung = xung if xung in _ALLOWED else _XUNG_HO_DEFAULT
        out.append({"given_name": given, "xung_ho": xung})
    return out
