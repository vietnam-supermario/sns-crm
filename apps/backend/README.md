# Backend — Zalo CRM Prototype

FastAPI + 非同期SQLAlchemy + PostgreSQL（sales-crm のスタックに準拠した軽量版）。

## 起動

```bash
# 1. Postgres を用意（リポジトリルートの docker-compose 推奨）
cd ../..            # zalo-crm/
docker compose up -d   # localhost:5432, db=zalo

# 2. backend
cd apps/backend
python -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt
cp .env.example .env    # 必要なら DATABASE_URL を編集
python cmd/main.py --reload
```

- API ドキュメント: http://localhost:8000/docs
- 確認ビューア: http://localhost:8000/view
- ヘルスチェック: http://localhost:8000/health

テーブル（`contacts`, `templates`, `activities`）は起動時に自動生成されます（lightweight 方針につき raw SQL マイグレーションは無し）。**会話本文は一切保存しません**（`activities` はメタデータのみ）。

## エンドポイント

| メソッド | パス | 説明 |
|---|---|---|
| POST | `/contacts` | 電話番号と Zalo 名を紐付け（phone で upsert） |
| GET | `/contacts` | 一覧（`activity_count` 付き） |
| GET | `/contacts/{id}` | 番号・名前 + 活動タイムライン（メタのみ・本文なし） |
| GET | `/templates` | 自社テンプレ一覧（A/B バリアント。`include_inactive` 可） |
| POST | `/templates` | テンプレ追加（`name`/`body`/`variant`） |
| PATCH | `/templates/{id}` | テンプレ部分更新 |
| DELETE | `/templates/{id}` | テンプレ論理削除（`active=false`） |
| POST | `/activities` | 活動イベント1件記録（`client_key` で冪等・重複は `saved:false`） |
| GET | `/stats/templates` | テンプレ別 A/B 集計（送信/返信/返信率/平均反応時間） |

## 構成

```
app/
  server.py            FastAPI factory（CORS / lifespan / router / /view）
  core/config.py       設定（DATABASE_URL 等）
  infra/database.py    async engine / session / get_db / init_db / デモ seed（contacts + templates）
  infra/models.py      ContactModel, TemplateModel, ActivityModel
  schemas/             Pydantic スキーマ（contact_schema, activity_schema）
  api/                 contacts.py, templates.py, activities.py, stats.py
  static/view.html     確認ビューア（A/B ダッシュボード + 活動タイムライン）
cmd/main.py            uvicorn 起動エントリ
```

## 備考

- PK は整数 autoincrement（spec の API 例 `"id": 1` に合わせている。sales-crm は UUID）。
- **本文非保存が設計の根幹**。`activities` に text/body カラムは存在しない。`templates.body` は自社の文面（Zalo の中身ではない）。
- 活動の重複防止: `client_key`（拡張生成 UUID）の UNIQUE 制約のみ。時刻は粗いためキーに使わない。
- 反応時間 `response_seconds` は拡張の観測時刻差から算出して格納。負値は null にガード。
