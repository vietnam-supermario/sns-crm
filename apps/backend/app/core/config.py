"""Application configuration (pydantic-settings).

Mirrors the sales-crm core/config.py pattern, trimmed for this prototype.
Values are read from environment variables / the monorepo-root `.env`.
"""

from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=".env",
        env_file_encoding="utf-8",
        extra="ignore",
    )

    APP_NAME: str = "CRM Platform (LinkedIn + Zalo)"
    HOST: str = "0.0.0.0"
    PORT: int = 8010  # 既存 zalo-crm(8008)/linkedin(8004) と衝突回避

    # postgresql+asyncpg://<user>:<password>@<host>:<port>/<db>
    # 既存の 5544(zalo)/5435(linkedin) と衝突しないよう 5566（docker-compose と一致）
    DATABASE_URL: str = "postgresql+asyncpg://postgres:postgres@localhost:5566/crm"

    # --- OpenAI（会社名のノイズ整形・正規化に使用） ---
    # 実キーは .env で上書き。未設定（空 / プレースホルダ）なら AI 整形機能は 503 を返す。
    OPENAI_API_KEY: str = ""
    OPENAI_MODEL: str = "gpt-4o-mini"


settings = Settings()
