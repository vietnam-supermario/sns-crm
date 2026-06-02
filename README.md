# CRM Platform — LinkedIn capture + Zalo linking（統合版）

会社名を起点に、**LinkedInで人を見つけて取得・登録 →（電話番号が分かれば）Zaloで紐付け → 活動を追跡**する社内向け統合CRM（ローカル運用）。

`linkedin-extention`（公開プロフィール取得）と `zalo-crm`（本文を読まない活動メタ記録）を1つに統合：**DB1つ・Chrome拡張1つ**（LinkedInとZaloで挙動が分岐）。

## フロー
1. **会社名を一括投入**（貼り付け or CSV）→ `companies` マスター。
2. LinkedInのプロフィールを開くと拡張が**公開情報のみ**取得 → `POST /contacts/linkedin` で連絡先に登録（`current_company` が登録会社名と一致すれば自動で会社に紐付け）。
3. 連絡先に**電話番号を手入力**（LinkedInは電話を公開しない＝連絡先情報はスクレイプしない方針）。
4. Zalo Webで会話を開き、表示名で連絡先を検索 → **同じ連絡先に紐付け**（`zalo_name`）。
5. テンプレ送信/返信の**メタデータ**を記録、A/B成績を確認。

## 構成
```
sns-crm/
├── docker-compose.yml        # PostgreSQL（host 5566 / db crm）
├── apps/backend/             # FastAPI + async SQLAlchemy（port 8010）
│   └── app/{api,infra,schemas,core,static/view.html}, cmd/main.py
└── apps/extension/           # Chrome拡張1つ（MV3・2サイト分岐）
    └── src/{config,api?,linkedin,zalo,background,popup,options}
```
- ポートは既存と衝突回避：**Backend 8010 / Postgres 5566 / DB `crm`**（zalo-crm=8008/5544、linkedin=8004/5435）。
- 認証なし（ローカル限定）。**会話本文は一切保存しない**（`activities` に本文カラムなし）。

## データモデル（要点）
- `companies`：name(UNIQUE)/domain/note。
- `contacts`（唯一の人物テーブル）：
  - 識別キー：`phone`（nullable+UNIQUE）/ `linkedin_url`（nullable+UNIQUE）
  - CRM：name/company/`company_id`(FK)/position/email/linkedin/note/zalo_name/zalo_thread_id
  - LinkedIn公開項目：headline/location/education/current_company/connection_degree/connection_status/is_connected/captured_by
  - `source`：manual | linkedin | zalo
- `templates` / `activities`：zalo-crm のまま（本文非保存）。

## 起動
```bash
cd ~/Desktop/sns-crm
docker compose up -d                       # Postgres on 5566
cd apps/backend
python -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt
python cmd/main.py --reload                # http://localhost:8010 ( /docs , /view )
```
起動時に `create_all` ＋ 冪等な `ALTER`（既存DBの追従用）＋ デモseed が走ります。

## 拡張のロード
`chrome://extensions` → デベロッパーモード → 「パッケージ化されていない拡張機能を読み込む」→ `apps/extension/` を選択。
設定（Settings）で API base URL = `http://localhost:8010`（既定）。APIキーは不要。

## 主なAPI
| Method | Path | 用途 |
|---|---|---|
| POST | `/contacts/linkedin` | LinkedIn取得をupsert（key=linkedin_url・会社自動紐付け） |
| POST/GET/PATCH | `/contacts` | 連絡先（GETは `?q= &company_id= &source=`） |
| GET/POST | `/companies` | 会社一覧/作成 |
| POST | `/companies/bulk` | 貼り付け一括（`{text}` or `{names}`） |
| POST | `/companies/import-csv` | CSV取込（multipart） |
| GET/POST/PATCH/DELETE | `/templates` | テンプレ |
| POST | `/activities` | 活動（client_keyで冪等） |
| GET | `/stats/templates` | A/B成績 |
| GET | `/view` | ダッシュボード |

## 注意 / 限界
- LinkedInはクラス難読化のため、抽出は**位置ベース**（名前→接続→肩書き→現職/学校→場所）。プロフィールが疎な人は一部空になり得る。
- 同一人物がLinkedInとZaloで別々に作られると一時的に2行になり得る（基本フローは1行で完結）。後から付けた電話が既存と衝突したら409。手動マージはプロト範囲外。
- 公開情報のブックマーク/メモ用途。LinkedIn利用規約・個人データ保護法（PDPD/GDPR）に留意。
