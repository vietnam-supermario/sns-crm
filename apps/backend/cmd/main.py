#!/usr/bin/env python3
"""Production/dev entry point for the Zalo CRM prototype API.

Usage:
    python cmd/main.py [--host 0.0.0.0] [--port 8000] [--reload]
"""

import argparse
import sys
from pathlib import Path

project_root = Path(__file__).parent.parent
sys.path.insert(0, str(project_root))

import uvicorn  # noqa: E402

from app.core.config import settings  # noqa: E402


def main() -> None:
    parser = argparse.ArgumentParser(description=f"{settings.APP_NAME} - Server")
    parser.add_argument("--host", type=str, default=settings.HOST)
    parser.add_argument("--port", type=int, default=settings.PORT)
    parser.add_argument("--reload", action="store_true")
    args = parser.parse_args()

    uvicorn.run(
        "app.server:app",
        host=args.host,
        port=args.port,
        reload=args.reload,
        log_level="info",
    )


if __name__ == "__main__":
    main()
