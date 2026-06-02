# CRM Platform (LinkedIn + Zalo) — 開発メモ

`linkedin-extention` と `zalo-crm` を統合した新規プロジェクト。DB1つ・拡張1つ。

## スタック / ポート
- Backend: FastAPI + async SQLAlchemy 2.0 + asyncpg、**port 8010**。
- DB: PostgreSQL 15、**host 5566 / db `crm`**（docker-compose）。
- 拡張: Chrome MV3、`linkedin.com/in/*` と `chat.zalo.me/*` で content script を分岐。
- 認証なし（ローカル限定）。

## ルール（厳守）
- **会話本文を保存しない**：`activities` に text/body カラムを足さない。LinkedIn取得・会社importは `contacts`/`companies` のみ触る。
- LinkedIn取得は**公開プロフィール基本項目のみ**（連絡先情報＝電話/メールはスクレイプしない）。
- contacts の識別キーは `phone`（nullable+UNIQUE）と `linkedin_url`（nullable+UNIQUE）。LinkedInはURL、Zaloは電話でupsert。
- 会社名照合は大小無視。未登録会社は `company_id=null`（自動作成しない）。

## スキーマ更新
Alembic不使用。`infra/database.py` の `init_db()` が `create_all` ＋ 冪等 `_DEV_ALTERS`（既存DB追従）。列追加時は models.py に足し、`_DEV_ALTERS` に `ADD COLUMN IF NOT EXISTS` を追記。

## レイアウト
```
apps/backend/app/
├── api/{contacts,companies,activities,templates,stats}.py
├── infra/{models,database}.py
├── schemas/{contact_schema,company_schema,activity_schema}.py
├── core/config.py   server.py   static/view.html
apps/extension/src/
├── config.js（CRM_API_BASE=http://localhost:8010）
├── linkedin.js（位置ベース抽出パーサ＝旧linkedin content.js移植）
├── zalo.js（旧zalo content.js移植・API_BASEをconfigから）
├── background.js（/contacts/linkedin へPOST・認証なし）
└── popup.* / options.*（保存前プレビュー＋メモ）
```

## 起動 / 検証
```bash
docker compose up -d
cd apps/backend && python cmd/main.py --reload   # /docs /view
curl localhost:8010/health
```
E2E観点：会社bulk→`created/skipped`、`/contacts/linkedin`でsource=linkedin/phone=null/会社自動紐付け、再取得で重複なし・メモ保持、Zalo紐付け後も同一行、`activities`に本文カラムが無いこと。
