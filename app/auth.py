"""Пароли (PBKDF2) и подпись токена для MVP (без внешних зависимостей)."""

import base64
import hashlib
import hmac
import json
import os
import secrets
import time

SECRET = os.environ.get("APP_SECRET", "mvp-dev-secret").encode("utf-8")
TTL = 86400
ITERATIONS = 120000


def hash_password(password):
    salt = secrets.token_bytes(16)
    digest = hashlib.pbkdf2_hmac("sha256", str(password).encode("utf-8"), salt, ITERATIONS)
    return "pbkdf2_sha256$%d$%s$%s" % (ITERATIONS, salt.hex(), digest.hex())


def verify_password(password, stored):
    try:
        algorithm, iterations, salt, digest = str(stored).split("$")
        if algorithm != "pbkdf2_sha256":
            return False
        check = hashlib.pbkdf2_hmac(
            "sha256", str(password).encode("utf-8"), bytes.fromhex(salt), int(iterations)
        )
        return hmac.compare_digest(check.hex(), digest)
    except Exception:
        return False


def make_token(user):
    payload = {
        "uid": user["id"],
        "role": user["role"],
        "exp": int(time.time()) + TTL,
    }
    raw = json.dumps(payload, separators=(",", ":")).encode("utf-8")
    data = base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")
    sig = hmac.new(SECRET, data.encode("ascii"), hashlib.sha256).hexdigest()[:32]
    return data + "." + sig


def parse_token(token):
    if not token or "." not in token:
        return None
    data, sig = token.rsplit(".", 1)
    expected = hmac.new(SECRET, data.encode("ascii"), hashlib.sha256).hexdigest()[:32]
    if not hmac.compare_digest(sig, expected):
        return None
    try:
        raw = base64.urlsafe_b64decode(data + "=" * (-len(data) % 4))
        payload = json.loads(raw.decode("utf-8"))
    except Exception:
        return None
    if payload.get("exp", 0) < int(time.time()):
        return None
    return payload
