"""会社名のノイズ整形（OpenAI）。

ユーザーは番号・記号・余分な空白・メモ等のノイズが混じった会社名の羅列
（テキスト or テキストファイルの中身）を送ってくる。ここで OpenAI に渡し、
正式な会社名だけを抽出・整形し、バッチ内重複を除いた配列にして返す。

DB への登録・DB との重複チェックは api/companies.py 側で行う（ここは純粋に整形のみ）。
"""

import json
import re

from app.core.config import settings

# ベトナム企業の法人格表記（"Công ty TNHH ..." など）。AI 整形の指示は変えず、
# 返却された原文は別途保管しつつ、登録名・検索語からはこれらを除去してブランド名
# だけにする（長すぎる・検索ノイズになるため）。
_LEAD_FORM_RE = re.compile(
    r"^[\s.\-–—,]*"
    r"(?:"
    r"c[ôo]ng\s*ty(?:\s+(?:tnhh|cp|cph|c[ổo]\s*ph[ầa]n|mtv|m[ộo]t\s*th[àa]nh\s*vi[êe]n))*"  # Công ty [TNHH/CP/Cổ phần/MTV]
    r"|ctcp|cty"  # 略記
    r")"
    r"[\s.\-–—,]+",
    re.IGNORECASE,
)
_TAIL_FORM_RE = re.compile(
    r"[\s.\-–—,]+"
    r"(?:jsc|co\.?\s*,?\s*ltd\.?|company\s*limited|corp(?:oration)?|inc\.?|ltd\.?)"
    r"[\s.\-–—,]*$",
    re.IGNORECASE,
)


def brand_name(name: str) -> str:
    """法人格表記（Công ty TNHH / JSC / Co., Ltd 等）を除いたブランド名を返す。

    全部削れて空になった場合は元の名前を返す（誤爆で会社名を消さない）。
    """
    original = (name or "").strip()
    stripped = _LEAD_FORM_RE.sub("", original, count=1)
    stripped = _TAIL_FORM_RE.sub("", stripped, count=1).strip(" .-–—,")
    return stripped or original

# .env がダミーのまま（or 未設定）かどうかの判定に使うプレースホルダ。
_PLACEHOLDERS = {
    "",
    "sk-dummy-replace-me",
    "your-openai-api-key",
    "changeme",
    "sk-dummy",
}

_SYSTEM_PROMPT = (
    "あなたは会社名を正規化するアシスタントです。"
    "入力テキストには会社名が、番号・箇条書き記号・余分な空白・メモ・"
    "URL・全角半角の揺れなどのノイズと共に羅列されています。"
    "正式な会社名だけを抽出して整形してください。ルール:\n"
    "- ノイズ（行番号、'・'/'-'/'*' などの箇条書き記号、注釈、空行）は除去する\n"
    "- 前後の余分な空白を削る。会社名そのものは勝手に翻訳・略称化しない\n"
    "- 明らかな重複（大小・全半角の違いを含む）は1つにまとめる\n"
    "- 会社名と判断できない断片は除外する\n"
    '必ず JSON オブジェクト {"companies": ["...", "..."]} のみを返してください。'
)


def is_openai_configured() -> bool:
    """実キーが設定されていれば True（ダミー/空なら False）。"""
    return settings.OPENAI_API_KEY.strip() not in _PLACEHOLDERS


async def normalize_company_names(raw_text: str) -> list[str]:
    """ノイズ混じりテキストを OpenAI で整形し、会社名の配列を返す。

    OpenAI 呼び出し失敗時は例外を送出する（呼び出し側で 502 に変換）。
    """
    # 遅延 import: openai 未インストールでも他のエンドポイントは動かす。
    from openai import AsyncOpenAI

    client = AsyncOpenAI(api_key=settings.OPENAI_API_KEY)
    resp = await client.chat.completions.create(
        model=settings.OPENAI_MODEL,
        temperature=0,
        response_format={"type": "json_object"},
        messages=[
            {"role": "system", "content": _SYSTEM_PROMPT},
            {"role": "user", "content": raw_text},
        ],
    )
    content = resp.choices[0].message.content or "{}"
    data = json.loads(content)
    names = data.get("companies", [])
    if not isinstance(names, list):
        return []
    # 文字列のみ・空除去・前後空白トリム。
    return [n.strip() for n in names if isinstance(n, str) and n.strip()]
