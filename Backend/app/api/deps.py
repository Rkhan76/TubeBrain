from fastapi import Depends, HTTPException
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from sqlalchemy.orm import Session

from app.core.security import decode_access_token
from app.db.models import User
from app.db.session import get_db

# auto_error=False: so we can return a clean 401 ourselves
_bearer = HTTPBearer(auto_error=False)


def get_current_user(
    creds: HTTPAuthorizationCredentials | None = Depends(_bearer),
    db: Session = Depends(get_db),
) -> User:
    """The logged-in user, from the `Authorization: Bearer <token>` header.
    The user id ALWAYS comes from here, never from the request body/query."""
    user_id = decode_access_token(creds.credentials) if creds else None
    user = db.get(User, user_id) if user_id else None
    if user is None:
        raise HTTPException(
            status_code=401,
            detail="Please log in to continue",
            headers={"WWW-Authenticate": "Bearer"},
        )
    return user


def require_admin(user: User = Depends(get_current_user)) -> User:
    """For /admin routes. The role is read from the database on every request (get_current_user loads the
    user), so taking someone's admin role away works immediately, even if their login token is still valid."""
    if not user.is_admin:
        raise HTTPException(status_code=403, detail="Admins only")
    return user
