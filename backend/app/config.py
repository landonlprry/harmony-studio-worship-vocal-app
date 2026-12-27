from pathlib import Path

from pydantic_settings import BaseSettings, SettingsConfigDict

ROOT = Path(__file__).resolve().parent.parent


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=ROOT / ".env", extra="ignore")

    data_dir: Path = ROOT / "data"
    frontend_dir: Path = ROOT.parent / "frontend" / "dist"
    max_minutes: float = 8
    max_upload_mb: int = 150
    # Set this before putting the app on the internet: anyone who can open it can spend credits.
    studio_access_code: str = ""
    # Only ever read here, on the server.
    kits_api_key: str = ""
    kits_base_url: str = "https://arpeggi.io/api/kits/v1"
    kits_timeout_minutes: float = 20


settings = Settings()
