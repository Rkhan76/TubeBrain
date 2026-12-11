from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

from app.core.config import settings

# engine = the connection pool to the DB (created once for the whole app)
engine = create_engine(settings.database_url)

# factory: calling SessionLocal() gives you a new session
SessionLocal = sessionmaker(bind=engine, autoflush=False)


def get_db():
    """Each request gets its own session, closed as soon as the request ends."""
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()
