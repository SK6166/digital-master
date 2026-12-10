"""FastAPI-приложение MVP: REST API, WebSocket и раздача интерфейса."""

import asyncio
import hashlib
import json
import os
import shutil
import sqlite3
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Optional

from fastapi import (
    Depends,
    FastAPI,
    File,
    Form,
    Header,
    HTTPException,
    Query,
    UploadFile,
    WebSocket,
    WebSocketDisconnect,
)
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from . import auth, db

BASE_DIR = Path(__file__).resolve().parent.parent
STATIC_DIR = BASE_DIR / "static"
MIN_PASSWORD_LENGTH = 5


@asynccontextmanager
async def lifespan(app: FastAPI):
    db.init_db()
    db.seed()
    yield


app = FastAPI(title="Цифровой мастер участка — MVP", lifespan=lifespan)

master_conns = set()
worker_conns = {}


# ---------- схемы запросов ----------

class LoginIn(BaseModel):
    username: str
    password: str


class PasswordChangeIn(BaseModel):
    current_password: str
    new_password: str


class TaskIn(BaseModel):
    product: Optional[str] = None
    operation: Optional[str] = None
    quantity: Optional[int] = None
    start_date: Optional[str] = None
    end_date: Optional[str] = None
    comment: Optional[str] = None
    shift_date: Optional[str] = None
    shift_no: Optional[int] = 1
    assignee_ids: Optional[list[int]] = None


class UserIn(BaseModel):
    username: str
    password: str
    fio: str
    role: str
    position: Optional[str] = None


class UserEditIn(BaseModel):
    username: Optional[str] = None
    password: Optional[str] = None
    fio: Optional[str] = None
    role: Optional[str] = None
    position: Optional[str] = None


class DocMetaIn(BaseModel):
    number: Optional[str] = None
    name: Optional[str] = None
    version: Optional[str] = None


class DocIn(BaseModel):
    document_id: int


class ExtraLinkIn(BaseModel):
    document_id: int


class IssueIn(BaseModel):
    user_ids: list[int]


class EventIn(BaseModel):
    type: str
    document_id: Optional[int] = None
    reason: Optional[str] = None
    comment: Optional[str] = None


class SwitchTaskIn(BaseModel):
    task_id: int


class ProblemResolveIn(BaseModel):
    action: str  # "return" — вернуть в работу, "done" — подтвердить выполнение
    reply: Optional[str] = None


# ---------- аутентификация ----------

def public_user(row):
    """Ответ API о пользователе — без служебных полей и хэша пароля."""
    return {
        "id": row["id"],
        "username": row["username"],
        "fio": row["fio"],
        "role": row["role"],
        "position": row["position"] if "position" in row.keys() else None,
        "must_change_password": bool(row["must_change_password"]),
    }


def ensure_password_changed(user):
    """До смены стартового пароля доступны только /api/me и смена пароля."""
    if user.get("must_change_password"):
        raise HTTPException(status_code=403, detail="Сначала смените пароль")


def validate_password(value, message="Пароль — не менее %d символов"):
    if not value or len(str(value).strip()) < MIN_PASSWORD_LENGTH:
        raise HTTPException(
            status_code=400,
            detail=message % MIN_PASSWORD_LENGTH if "%d" in message else message,
        )


def get_user(token):
    payload = auth.parse_token(token)
    if not payload:
        return None
    con = db.connect()
    row = con.execute("SELECT * FROM users WHERE id=?", (payload["uid"],)).fetchone()
    con.close()
    if not row:
        return None
    return dict(row)


def current_user(
    authorization: Optional[str] = Header(None),
    token: Optional[str] = Query(None),
):
    raw = None
    if authorization and authorization.lower().startswith("bearer "):
        raw = authorization[7:].strip()
    elif token:
        raw = token
    user = get_user(raw)
    if not user:
        raise HTTPException(status_code=401, detail="Не авторизован")
    return user


def master_user(user=Depends(current_user)):
    if user["role"] != "master":
        raise HTTPException(status_code=403, detail="Только для мастера")
    ensure_password_changed(user)
    return user


def worker_user(user=Depends(current_user)):
    if user["role"] != "worker":
        raise HTTPException(status_code=403, detail="Только для исполнителя")
    ensure_password_changed(user)
    return user


# ---------- helpers ----------

def opened_docs(con, task_id, user_id):
    rows = con.execute(
        "SELECT payload FROM events WHERE task_id=? AND user_id=? AND type='doc_opened'",
        (task_id, user_id),
    ).fetchall()
    result = set()
    for row in rows:
        try:
            payload = json.loads(row["payload"] or "{}")
            if payload.get("document_id") is not None:
                result.add(int(payload["document_id"]))
        except Exception:
            continue
    return result


def extras_for(con, doc_id):
    """Доп. документы — это ссылки на обычные записи каталога documents."""
    return [
        dict(r)
        for r in con.execute(
            "SELECT e.id,e.document_id,e.source_document_id,"
            "COALESCE(d.number,e.name) AS number,"
            "COALESCE(d.name,e.name) AS name,"
            "COALESCE(d.version,e.version,'') AS version,"
            "COALESCE(d.file_path,e.file_path,'') AS file_path,"
            "COALESCE(d.hash,e.hash,'') AS hash,e.created_at "
            "FROM document_extras e "
            "LEFT JOIN documents d ON d.id=e.source_document_id "
            "WHERE e.document_id=? ORDER BY e.id",
            (doc_id,),
        ).fetchall()
    ]


def task_payload(con, task_id):
    row = con.execute("SELECT * FROM tasks WHERE id=?", (task_id,)).fetchone()
    if not row:
        return None
    result = dict(row)
    result.pop("deadline_at", None)
    result.pop("is_actual", None)
    try:
        result["assignee_ids"] = json.loads(result.get("assignee_ids") or "[]")
    except Exception:
        result["assignee_ids"] = []

    docs = con.execute(
        "SELECT d.id,d.number,d.name,d.version,d.file_path "
        "FROM task_docs td JOIN documents d ON d.id=td.document_id "
        "WHERE td.task_id=? ORDER BY td.id",
        (task_id,),
    ).fetchall()
    result["docs"] = [dict(d) for d in docs]
    for d in result["docs"]:
        d["extras"] = extras_for(con, d["id"])

    assignees = []
    for row in con.execute(
        "SELECT * FROM task_assignees WHERE task_id=? ORDER BY id", (task_id,)
    ).fetchall():
        item = dict(row)
        item["opened"] = sorted(opened_docs(con, task_id, row["user_id"]))
        problem = con.execute(
            "SELECT occurred_at,payload FROM events "
            "WHERE task_id=? AND user_id=? AND type='problem' ORDER BY id DESC LIMIT 1",
            (task_id, row["user_id"]),
        ).fetchone()
        if problem:
            item["problem_at"] = problem["occurred_at"]
        else:
            item["problem_at"] = None
        assignees.append(item)
    result["assignees"] = assignees

    states = [a["state"] for a in assignees]
    result["counts"] = {
        "total": len(states),
        "done": states.count("done"),
        "accepted": states.count("accepted"),
        "issued": states.count("issued"),
        "problem": states.count("problem"),
        "read": sum(1 for a in assignees if a["read_at"]),
    }
    return result


def task_recipients(con, task_id):
    return [
        r["user_id"]
        for r in con.execute(
            "SELECT user_id FROM task_assignees WHERE task_id=?", (task_id,)
        ).fetchall()
    ]


def _valid_assignment(con, user_id, task_id):
    """Задание выдано, не закрыто и закреплено за этим исполнителем."""
    return con.execute(
        "SELECT ta.id FROM task_assignees ta "
        "JOIN tasks t ON t.id=ta.task_id "
        "WHERE ta.user_id=? AND ta.task_id=? "
        "AND t.issued_at IS NOT NULL AND t.status<>'closed'",
        (user_id, task_id),
    ).fetchone()


def current_task_for_user(con, user_id):
    """Активное задание исполнителя: выбранное вручную или последнее выданное."""
    picked = con.execute(
        "SELECT task_id FROM active_tasks WHERE user_id=?", (user_id,)
    ).fetchone()
    if picked and _valid_assignment(con, user_id, picked["task_id"]):
        row = con.execute(
            "SELECT * FROM task_assignees WHERE user_id=? AND task_id=?",
            (user_id, picked["task_id"]),
        ).fetchone()
        if row:
            return row
    return con.execute(
        "SELECT ta.* FROM task_assignees ta "
        "JOIN tasks t ON t.id=ta.task_id "
        "WHERE ta.user_id=? AND t.issued_at IS NOT NULL AND t.status<>'closed' "
        "ORDER BY ta.id DESC LIMIT 1",
        (user_id,),
    ).fetchone()


async def safe_send(ws, message):
    try:
        await ws.send_json(message)
    except Exception:
        pass


async def broadcast(task_id, user_ids, kind=None, detail=None):
    message = {"type": "update", "task_id": task_id}
    if kind:
        message["kind"] = kind
    if detail:
        message["detail"] = detail
    for ws in list(master_conns):
        await safe_send(ws, message)
    for uid in user_ids:
        for ws in list(worker_conns.get(uid, set())):
            await safe_send(ws, message)


# ---------- вход ----------

@app.post("/api/login")
def login(body: LoginIn):
    con = db.connect()
    row = con.execute(
        "SELECT * FROM users WHERE username=?", (body.username.strip(),)
    ).fetchone()
    con.close()
    if not row:
        raise HTTPException(status_code=401, detail="Неверный логин или пароль")
    if not auth.verify_password(body.password, row["password_hash"]):
        raise HTTPException(status_code=401, detail="Неверный логин или пароль")
    user = dict(row)
    return {"token": auth.make_token(user), "user": public_user(user)}


@app.get("/api/me")
def me(user=Depends(current_user)):
    return public_user(user)


@app.post("/api/me/password")
def change_my_password(body: PasswordChangeIn, user=Depends(current_user)):
    """Обязательная смена стартового пароля (и обычная смена по желанию)."""
    new = body.new_password.strip()
    validate_password(new, "Новый пароль — не менее %d символов")
    if new == body.current_password:
        raise HTTPException(status_code=400, detail="Новый пароль должен отличаться от текущего")
    con = db.connect()
    row = con.execute("SELECT * FROM users WHERE id=?", (user["id"],)).fetchone()
    if not row or not auth.verify_password(body.current_password, row["password_hash"]):
        con.close()
        raise HTTPException(status_code=400, detail="Неверный текущий пароль")
    con.execute(
        "UPDATE users SET password_hash=?,must_change_password=0 WHERE id=?",
        (auth.hash_password(new), user["id"]),
    )
    con.commit()
    updated = con.execute("SELECT * FROM users WHERE id=?", (user["id"],)).fetchone()
    result = public_user(updated)
    con.close()
    return {"ok": True, "user": result}


@app.get("/api/health")
def health():
    return {"ok": True}


# ---------- задания мастера ----------

@app.get("/api/tasks")
def list_tasks(shift_date: Optional[str] = None, user=Depends(master_user)):
    con = db.connect()
    sql = "SELECT id FROM tasks"
    params = []
    if shift_date:
        sql += " WHERE shift_date=?"
        params.append(shift_date)
    sql += " ORDER BY id DESC"
    ids = con.execute(sql, params).fetchall()
    for item in ids:
        db.recompute_status(con, item["id"])
    con.commit()
    result = [task_payload(con, item["id"]) for item in ids]
    con.close()
    return result


@app.post("/api/tasks")
def create_task(body: TaskIn, user=Depends(master_user)):
    con = db.connect()
    cur = con.execute(
        "INSERT INTO tasks(shift_date,shift_no,status,product,operation,quantity,"
        "start_date,end_date,comment,assignee_ids,created_at,created_by) "
        "VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
        (
            body.shift_date,
            body.shift_no or 1,
            "new",
            body.product,
            body.operation,
            body.quantity,
            body.start_date,
            body.end_date,
            body.comment,
            json.dumps(body.assignee_ids or []),
            db.now(),
            user["id"],
        ),
    )
    task_id = cur.lastrowid
    con.commit()
    result = task_payload(con, task_id)
    con.close()
    return result


@app.patch("/api/tasks/{task_id}")
def update_task(task_id: int, body: TaskIn, user=Depends(master_user)):
    con = db.connect()
    row = con.execute("SELECT status FROM tasks WHERE id=?", (task_id,)).fetchone()
    if not row:
        con.close()
        raise HTTPException(status_code=404, detail="Задание не найдено")
    if row["status"] != "new":
        con.close()
        raise HTTPException(status_code=400, detail="Выданное задание редактировать нельзя")
    allowed = {
        "product", "operation", "quantity", "start_date", "end_date", "comment",
        "shift_date", "shift_no", "assignee_ids"
    }
    data = {
        k: v for k, v in body.dict(exclude_unset=True).items()
        if k in allowed and v is not None
    }
    if "assignee_ids" in data:
        data["assignee_ids"] = json.dumps(data["assignee_ids"] or [])
    for key, value in data.items():
        con.execute("UPDATE tasks SET %s=? WHERE id=?" % key, (value, task_id))
    con.commit()
    result = task_payload(con, task_id)
    con.close()
    return result


@app.delete("/api/tasks/{task_id}")
async def delete_task(task_id: int, user=Depends(master_user)):
    """Удалить задание на любой стадии — черновик, выданное или закрытое."""
    con = db.connect()
    row = con.execute("SELECT status FROM tasks WHERE id=?", (task_id,)).fetchone()
    if not row:
        con.close()
        raise HTTPException(status_code=404, detail="Задание не найдено")
    recipients = task_recipients(con, task_id)
    con.execute("DELETE FROM events WHERE task_id=?", (task_id,))
    con.execute("DELETE FROM tasks WHERE id=?", (task_id,))
    con.commit()
    con.close()
    # Снимки выданных документов живут отдельно и каскадом не удаляются.
    root = os.path.realpath(os.path.dirname(db.DB_PATH))
    issued_dir = os.path.realpath(
        os.path.join(root, "docs", "issued", str(task_id))
    )
    if os.path.realpath(issued_dir).startswith(root):
        shutil.rmtree(issued_dir, ignore_errors=True)
    await broadcast(task_id, recipients, kind="deleted")
    return {"ok": True}


@app.post("/api/tasks/{task_id}/close")
async def close_task(task_id: int, user=Depends(master_user)):
    """Закрыть задание: оно исчезает с мониторов, но остаётся в истории."""
    con = db.connect()
    row = con.execute("SELECT status FROM tasks WHERE id=?", (task_id,)).fetchone()
    if not row:
        con.close()
        raise HTTPException(status_code=404, detail="Задание не найдено")
    if row["status"] == "closed":
        result = task_payload(con, task_id)
        con.close()
        return result
    recipients = task_recipients(con, task_id)
    con.execute(
        "UPDATE tasks SET status='closed',closed_at=? WHERE id=?", (db.now(), task_id)
    )
    con.commit()
    result = task_payload(con, task_id)
    con.close()
    await broadcast(task_id, recipients, kind="closed")
    return result


@app.post("/api/tasks/{task_id}/reopen")
async def reopen_task(task_id: int, user=Depends(master_user)):
    """Открыть закрытое задание заново."""
    con = db.connect()
    row = con.execute("SELECT status FROM tasks WHERE id=?", (task_id,)).fetchone()
    if not row:
        con.close()
        raise HTTPException(status_code=404, detail="Задание не найдено")
    if row["status"] != "closed":
        result = task_payload(con, task_id)
        con.close()
        return result
    recipients = task_recipients(con, task_id)
    # recompute_status не перезаписывает 'closed', поэтому сначала снимаем метку.
    con.execute(
        "UPDATE tasks SET status='issued',closed_at=NULL WHERE id=?", (task_id,)
    )
    db.recompute_status(con, task_id)
    con.commit()
    result = task_payload(con, task_id)
    con.close()
    await broadcast(task_id, recipients, kind="reopened")
    return result


@app.post("/api/tasks/{task_id}/assignees/{assignee_id}/resolve")
async def resolve_problem(
    task_id: int,
    assignee_id: int,
    body: ProblemResolveIn,
    user=Depends(master_user),
):
    """Мастер разбирает сообщение исполнителя: возвращает в работу или закрывает."""
    if body.action not in ("return", "done"):
        raise HTTPException(status_code=400, detail="Некорректное действие")
    con = db.connect()
    ta = con.execute(
        "SELECT * FROM task_assignees WHERE id=? AND task_id=?", (assignee_id, task_id)
    ).fetchone()
    if not ta:
        con.close()
        raise HTTPException(status_code=404, detail="Запись исполнителя не найдена")
    if ta["state"] != "problem":
        con.close()
        raise HTTPException(status_code=400, detail="Проблема уже обработана")
    reason = ta["problem_reason"] or ""
    reply = (body.reply or "").strip()
    ts = db.now()
    next_state = "accepted" if body.action == "return" else "done"
    if body.action == "return":
        con.execute(
            "UPDATE task_assignees SET state='accepted',accepted_at=COALESCE(accepted_at,?),"
            "problem_reason=NULL,problem_comment=NULL,problem_resolved_at=?,"
            "problem_resolution='return',master_reply=? WHERE id=?",
            (ts, ts, reply, assignee_id),
        )
    else:
        con.execute(
            "UPDATE task_assignees SET state='done',done_at=COALESCE(done_at,?),"
            "problem_reason=NULL,problem_comment=NULL,problem_resolved_at=?,"
            "problem_resolution='done',master_reply=? WHERE id=?",
            (ts, ts, reply, assignee_id),
        )
    con.execute(
        "INSERT INTO events(task_id,user_id,type,payload,occurred_at,actor_id) "
        "VALUES(?,?,?,?,?,?)",
        (
            task_id,
            ta["user_id"],
            "problem_resolved",
            json.dumps(
                {"reason": reason, "action": body.action, "reply": reply},
                ensure_ascii=False,
            ),
            ts,
            user["id"],
        ),
    )
    db.recompute_status(con, task_id)
    con.commit()
    result = task_payload(con, task_id)
    con.close()
    await broadcast(
        task_id,
        [ta["user_id"]],
        kind="problem_resolved",
        detail={"action": body.action, "reply": reply},
    )
    return result


# ---------- документы ----------

@app.get("/api/documents")
def list_documents(query: Optional[str] = None, user=Depends(master_user)):
    con = db.connect()
    if query and query.strip():
        like = "%" + query.strip().lower() + "%"
        rows = con.execute(
            "SELECT * FROM documents WHERE LOWER(number) LIKE ? OR LOWER(name) LIKE ? "
            "ORDER BY id",
            (like, like),
        ).fetchall()
    else:
        rows = con.execute("SELECT * FROM documents ORDER BY id").fetchall()
    result = [doc_payload(con, r) for r in rows]
    con.close()
    return result


def doc_payload(con, row):
    data = dict(row)
    data.pop("is_actual", None)
    data["extras"] = extras_for(con, data["id"])
    return data


@app.get("/api/documents/{doc_id}/file")
def document_file(doc_id: int, user=Depends(current_user)):
    ensure_password_changed(user)
    con = db.connect()
    row = con.execute("SELECT file_path FROM documents WHERE id=?", (doc_id,)).fetchone()
    con.close()
    if not row or not row["file_path"]:
        raise HTTPException(status_code=404, detail="Файл документа не найден")
    path = os.path.join(os.path.dirname(db.DB_PATH), row["file_path"])
    if not os.path.exists(path):
        raise HTTPException(status_code=404, detail="Файл документа не найден")
    return FileResponse(path, media_type="application/pdf")


@app.get("/api/documents/{doc_id}/download")
def document_download(doc_id: int, user=Depends(current_user)):
    ensure_password_changed(user)
    con = db.connect()
    row = con.execute(
        "SELECT file_path,number FROM documents WHERE id=?", (doc_id,)
    ).fetchone()
    con.close()
    if not row or not row["file_path"]:
        raise HTTPException(status_code=404, detail="Файл документа не найден")
    path = os.path.join(os.path.dirname(db.DB_PATH), row["file_path"])
    if not os.path.exists(path):
        raise HTTPException(status_code=404, detail="Файл документа не найден")
    return FileResponse(path, filename=row["number"] + ".pdf", media_type="application/pdf")


# ---------- управление документацией ----------

def _doc_path(rel):
    return os.path.join(os.path.dirname(db.DB_PATH), rel or "")


def _read_pdf(upload, max_size=20 * 1024 * 1024):
    data = upload.file.read(max_size + 1)
    if len(data) > max_size:
        raise HTTPException(status_code=413, detail="Файл больше 20 МБ")
    if not data.startswith(b"%PDF"):
        raise HTTPException(status_code=400, detail="Можно загрузить только PDF")
    return data


def _write_pdf(rel, data):
    path = _doc_path(rel)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "wb") as f:
        f.write(data)
    return hashlib.sha256(data).hexdigest()


def _create_document(con, number, name, version, upload):
    """Добавить документ в каталог так же, как это делает загрузка PDF."""
    number = (number or "").strip()
    name = (name or "").strip()
    version = (version or "").strip()
    if not number or not name or not version:
        raise HTTPException(status_code=400, detail="Заполните номер, название и версию")
    if con.execute("SELECT 1 FROM documents WHERE number=?", (number,)).fetchone():
        raise HTTPException(status_code=400, detail="Документ с таким номером уже есть")
    data = _read_pdf(upload)
    cur = con.execute(
        "INSERT INTO documents(number,name,version,is_actual,file_path,hash,changed_at) "
        "VALUES(?,?,?,?,?,?,?)",
        (number, name, version, 1, "", "", db.now()),
    )
    doc_id = cur.lastrowid
    rel = "docs/uploads/%d.pdf" % doc_id
    digest = _write_pdf(rel, data)
    con.execute(
        "UPDATE documents SET file_path=?,hash=? WHERE id=?", (rel, digest, doc_id)
    )
    return doc_id


def _safe_remove_rel(rel):
    if not rel:
        return
    path = _doc_path(rel)
    root = os.path.realpath(os.path.dirname(db.DB_PATH))
    if os.path.realpath(path).startswith(root):
        try:
            os.remove(path)
        except OSError:
            pass


@app.post("/api/documents")
async def upload_document(
    number: str = Form(...),
    name: str = Form(...),
    version: str = Form(...),
    file: UploadFile = File(...),
    user=Depends(master_user),
):
    con = db.connect()
    try:
        doc_id = _create_document(con, number, name, version, file)
        con.commit()
        row = con.execute("SELECT * FROM documents WHERE id=?", (doc_id,)).fetchone()
        return doc_payload(con, row)
    finally:
        con.close()


@app.patch("/api/documents/{doc_id}")
def update_document(doc_id: int, body: DocMetaIn, user=Depends(master_user)):
    con = db.connect()
    row = con.execute("SELECT * FROM documents WHERE id=?", (doc_id,)).fetchone()
    if not row:
        con.close()
        raise HTTPException(status_code=404, detail="Документ не найден")
    data = {}
    for key in ("number", "name", "version"):
        value = getattr(body, key)
        if value is not None:
            data[key] = value
    if "number" in data:
        data["number"] = str(data["number"]).strip()
        if not data["number"]:
            con.close()
            raise HTTPException(status_code=400, detail="Номер документа не может быть пустым")
        dup = con.execute(
            "SELECT id FROM documents WHERE number=? AND id<>?", (data["number"], doc_id)
        ).fetchone()
        if dup:
            con.close()
            raise HTTPException(status_code=400, detail="Документ с таким номером уже есть")
    for key, value in data.items():
        con.execute("UPDATE documents SET %s=? WHERE id=?" % key, (value, doc_id))
    con.execute("UPDATE documents SET changed_at=? WHERE id=?", (db.now(), doc_id))
    con.commit()
    row = con.execute("SELECT * FROM documents WHERE id=?", (doc_id,)).fetchone()
    result = doc_payload(con, row)
    con.close()
    return result


@app.put("/api/documents/{doc_id}/file")
async def replace_document_file(
    doc_id: int, file: UploadFile = File(...), user=Depends(master_user)
):
    con = db.connect()
    row = con.execute("SELECT * FROM documents WHERE id=?", (doc_id,)).fetchone()
    if not row:
        con.close()
        raise HTTPException(status_code=404, detail="Документ не найден")
    rel = row["file_path"] or ("docs/uploads/%d.pdf" % doc_id)
    digest = _write_pdf(rel, _read_pdf(file))
    con.execute(
        "UPDATE documents SET file_path=?,hash=?,changed_at=? WHERE id=?",
        (rel, digest, db.now(), doc_id),
    )
    con.commit()
    row = con.execute("SELECT * FROM documents WHERE id=?", (doc_id,)).fetchone()
    result = doc_payload(con, row)
    con.close()
    return result


@app.delete("/api/documents/{doc_id}")
def delete_document(doc_id: int, user=Depends(master_user)):
    con = db.connect()
    row = con.execute("SELECT * FROM documents WHERE id=?", (doc_id,)).fetchone()
    if not row:
        con.close()
        raise HTTPException(status_code=404, detail="Документ не найден")
    issued = con.execute(
        "SELECT document_id,source_extra_id,file_path FROM issued_docs"
    ).fetchall()
    used_paths = {r["file_path"] for r in issued}
    used_source_ids = {
        r["document_id"] for r in issued if r["document_id"] is not None
    }
    con.execute("DELETE FROM task_docs WHERE document_id=?", (doc_id,))
    con.execute("DELETE FROM documents WHERE id=?", (doc_id,))
    con.commit()
    con.close()
    # Выданные снимки сохраняем даже после удаления документа из каталога.
    # Документы, на которые ссылаются доп. записи, остаются в каталоге:
    # удаляется только связь с этим чертежом (каскадом по FOREIGN KEY).
    if doc_id not in used_source_ids and row["file_path"] not in used_paths:
        _safe_remove_rel(row["file_path"])
    return {"ok": True}


@app.post("/api/documents/{doc_id}/extras/link")
def link_document_extra(
    doc_id: int, body: ExtraLinkIn, user=Depends(master_user)
):
    """Привязать уже существующий документ каталога как доп. документ."""
    con = db.connect()
    parent = con.execute("SELECT 1 FROM documents WHERE id=?", (doc_id,)).fetchone()
    source = con.execute("SELECT 1 FROM documents WHERE id=?", (body.document_id,)).fetchone()
    if not parent or not source:
        con.close()
        raise HTTPException(status_code=404, detail="Документ не найден")
    if body.document_id == doc_id:
        con.close()
        raise HTTPException(status_code=400, detail="Нельзя привязать документ к самому себе")
    exists = con.execute(
        "SELECT 1 FROM document_extras WHERE document_id=? AND source_document_id=?",
        (doc_id, body.document_id),
    ).fetchone()
    if not exists:
        con.execute(
            "INSERT INTO document_extras(document_id,source_document_id,created_at) "
            "VALUES(?,?,?)",
            (doc_id, body.document_id, db.now()),
        )
        con.execute("UPDATE documents SET changed_at=? WHERE id=?", (db.now(), doc_id))
        con.commit()
    row = con.execute("SELECT * FROM documents WHERE id=?", (doc_id,)).fetchone()
    result = doc_payload(con, row)
    con.close()
    return result


@app.post("/api/documents/{doc_id}/extras")
async def add_document_extras(
    doc_id: int,
    number: str = Form(...),
    name: str = Form(...),
    version: str = Form(...),
    file: UploadFile = File(...),
    user=Depends(master_user),
):
    """Создать новый документ в каталоге и сразу привязать его как доп. документ."""
    con = db.connect()
    if not con.execute("SELECT 1 FROM documents WHERE id=?", (doc_id,)).fetchone():
        con.close()
        raise HTTPException(status_code=404, detail="Документ не найден")
    try:
        source_id = _create_document(con, number, name, version, file)
        con.execute(
            "INSERT INTO document_extras(document_id,source_document_id,created_at) "
            "VALUES(?,?,?)",
            (doc_id, source_id, db.now()),
        )
        con.execute("UPDATE documents SET changed_at=? WHERE id=?", (db.now(), doc_id))
        con.commit()
    except HTTPException:
        con.rollback()
        con.close()
        raise
    row = con.execute("SELECT * FROM documents WHERE id=?", (doc_id,)).fetchone()
    result = doc_payload(con, row)
    con.close()
    return result


@app.delete("/api/documents/{doc_id}/extras/{extra_id}")
def delete_document_extra(
    doc_id: int, extra_id: int, user=Depends(master_user)
):
    """Удалить только ссылку: сам документ остаётся в каталоге."""
    con = db.connect()
    row = con.execute(
        "SELECT 1 FROM document_extras WHERE id=? AND document_id=?", (extra_id, doc_id)
    ).fetchone()
    if not row:
        con.close()
        raise HTTPException(status_code=404, detail="Дополнительный документ не найден")
    con.execute("DELETE FROM document_extras WHERE id=?", (extra_id,))
    con.execute("UPDATE documents SET changed_at=? WHERE id=?", (db.now(), doc_id))
    con.commit()
    updated = con.execute("SELECT * FROM documents WHERE id=?", (doc_id,)).fetchone()
    result = doc_payload(con, updated)
    con.close()
    return result


def _extra_row(con, doc_id, extra_id):
    for extra in extras_for(con, doc_id):
        if extra["id"] == extra_id:
            return extra
    return None


@app.get("/api/documents/{doc_id}/extras/{extra_id}/file")
def extra_file(doc_id: int, extra_id: int, user=Depends(master_user)):
    con = db.connect()
    row = _extra_row(con, doc_id, extra_id)
    con.close()
    if not row or not row["file_path"] or not os.path.exists(_doc_path(row["file_path"])):
        raise HTTPException(status_code=404, detail="Файл дополнительного документа не найден")
    return FileResponse(_doc_path(row["file_path"]), media_type="application/pdf")


@app.get("/api/documents/{doc_id}/extras/{extra_id}/download")
def extra_download(doc_id: int, extra_id: int, user=Depends(master_user)):
    con = db.connect()
    row = _extra_row(con, doc_id, extra_id)
    con.close()
    if not row or not row["file_path"] or not os.path.exists(_doc_path(row["file_path"])):
        raise HTTPException(status_code=404, detail="Файл дополнительного документа не найден")
    return FileResponse(
        _doc_path(row["file_path"]),
        filename=(row["name"] or "document") + ".pdf",
        media_type="application/pdf",
    )


@app.post("/api/tasks/{task_id}/documents")
def attach_document(task_id: int, body: DocIn, user=Depends(master_user)):
    con = db.connect()
    task = con.execute("SELECT status FROM tasks WHERE id=?", (task_id,)).fetchone()
    doc = con.execute("SELECT 1 FROM documents WHERE id=?", (body.document_id,)).fetchone()
    if not task or not doc:
        con.close()
        raise HTTPException(status_code=404, detail="Задание или документ не найден")
    if task["status"] != "new":
        con.close()
        raise HTTPException(status_code=400, detail="Документы можно менять только до выдачи")
    con.execute(
        "INSERT INTO task_docs(task_id,document_id,attached_at) VALUES(?,?,?)",
        (task_id, body.document_id, db.now()),
    )
    con.commit()
    result = task_payload(con, task_id)
    con.close()
    return result


@app.delete("/api/tasks/{task_id}/documents/{document_id}")
def detach_document(task_id: int, document_id: int, user=Depends(master_user)):
    con = db.connect()
    con.execute(
        "DELETE FROM task_docs WHERE task_id=? AND document_id=?", (task_id, document_id)
    )
    con.commit()
    result = task_payload(con, task_id)
    con.close()
    return result


# ---------- выдача заданий исполнителям ----------

def _snapshot_file(task_id, issued_id, src_rel):
    """Неизменяемая копия файла для снимка выданной документации."""
    src = _doc_path(src_rel)
    if not os.path.exists(src):
        raise HTTPException(status_code=400, detail="Файл документа отсутствует: %s" % src_rel)
    rel = "docs/issued/%d/%d.pdf" % (task_id, issued_id)
    dst = _doc_path(rel)
    os.makedirs(os.path.dirname(dst), exist_ok=True)
    shutil.copyfile(src, dst)
    return rel


@app.get("/api/workers")
def list_workers(user=Depends(master_user)):
    con = db.connect()
    rows = con.execute(
        "SELECT id,fio,position FROM users WHERE role='worker' ORDER BY fio,id"
    ).fetchall()
    con.close()
    return [dict(r) for r in rows]


@app.post("/api/tasks/{task_id}/issue")
async def issue_task(task_id: int, body: IssueIn, user=Depends(master_user)):
    con = db.connect()
    task = con.execute("SELECT * FROM tasks WHERE id=?", (task_id,)).fetchone()
    if not task:
        con.close()
        raise HTTPException(status_code=404, detail="Задание не найдено")
    if task["status"] != "new":
        con.close()
        raise HTTPException(status_code=400, detail="Задание уже выдано")

    docs = con.execute(
        "SELECT d.* FROM task_docs td JOIN documents d ON d.id=td.document_id "
        "WHERE td.task_id=? ORDER BY td.id",
        (task_id,),
    ).fetchall()
    if not docs:
        con.close()
        raise HTTPException(status_code=400, detail="Привяжите хотя бы один документ")
    try:
        assigned = json.loads(task["assignee_ids"] or "[]")
    except Exception:
        assigned = []
    requested = body.user_ids or assigned
    if not requested:
        con.close()
        raise HTTPException(
            status_code=400,
            detail="Выберите хотя бы одного исполнителя",
        )

    user_ids = []
    for uid in requested:
        worker = con.execute(
            "SELECT id,fio,position FROM users WHERE id=? AND role='worker'", (uid,)
        ).fetchone()
        if not worker:
            con.close()
            raise HTTPException(status_code=404, detail="Исполнитель не найден")
        if uid not in user_ids:
            user_ids.append(uid)

    issued_at = db.now()
    issued_labels = []
    try:
        for doc in docs:
            cur = con.execute(
                "INSERT INTO issued_docs(task_id,document_id,number,name,version,hash,"
                "file_path,created_at,kind,parent_id,source_extra_id) "
                "VALUES(?,?,?,?,?,?,?,?,'main',NULL,NULL)",
                (
                    task_id,
                    doc["id"],
                    doc["number"],
                    doc["name"],
                    doc["version"],
                    doc["hash"],
                    doc["file_path"],
                    issued_at,
                ),
            )
            main_id = cur.lastrowid
            rel = _snapshot_file(task_id, main_id, doc["file_path"])
            con.execute("UPDATE issued_docs SET file_path=? WHERE id=?", (rel, main_id))
            issued_labels.append(doc["number"])
            for index, extra in enumerate(extras_for(con, doc["id"]), 1):
                source_id = extra.get("source_document_id") or doc["id"]
                cur2 = con.execute(
                    "INSERT INTO issued_docs(task_id,document_id,number,name,version,hash,"
                    "file_path,created_at,kind,parent_id,source_extra_id) "
                    "VALUES(?,?,?,?,?,?,?,?,'extra',?,?)",
                    (
                        task_id,
                        source_id,
                        extra.get("number") or (doc["number"] + "/Д%d" % index),
                        extra["name"],
                        extra["version"] or "",
                        extra["hash"],
                        extra["file_path"],
                        issued_at,
                        main_id,
                        extra["id"],
                    ),
                )
                extra_id = cur2.lastrowid
                rel2 = _snapshot_file(task_id, extra_id, extra["file_path"])
                con.execute("UPDATE issued_docs SET file_path=? WHERE id=?", (rel2, extra_id))
                issued_labels.append(extra["name"])
    except HTTPException:
        con.close()
        raise

    for uid in user_ids:
        worker = con.execute(
            "SELECT fio,position FROM users WHERE id=?", (uid,)
        ).fetchone()
        con.execute(
            "INSERT INTO task_assignees(task_id,user_id,executor_fio,position,state) "
            "VALUES(?,?,?,?,'issued')",
            (task_id, uid, worker["fio"], worker["position"]),
        )
        con.execute(
            "INSERT INTO events(task_id,user_id,type,payload,occurred_at,actor_id) "
            "VALUES(?,?,?,?,?,?)",
            (
                task_id,
                uid,
                "issued",
                json.dumps({"docs": issued_labels}, ensure_ascii=False),
                issued_at,
                user["id"],
            ),
        )

    con.execute(
        "UPDATE tasks SET issued_at=?,status='issued' WHERE id=?", (issued_at, task_id)
    )
    db.recompute_status(con, task_id)
    con.commit()
    result = task_payload(con, task_id)
    con.close()
    await broadcast(task_id, user_ids)
    return result


# ---------- экран исполнителя ----------

def _my_task_payload(con, ta, user_id):
    task = task_payload(con, ta["task_id"])
    docs = con.execute(
        "SELECT * FROM issued_docs WHERE task_id=? ORDER BY id", (ta["task_id"],)
    ).fetchall()
    task["issued_docs"] = [dict(d) for d in docs]
    task["opened_docs"] = sorted(opened_docs(con, ta["task_id"], user_id))
    task["my_state"] = ta["state"]
    task["my_read_at"] = ta["read_at"]
    task["my_reason"] = ta["problem_reason"]
    task["my_comment"] = ta["problem_comment"]
    task["my_reply"] = ta["master_reply"]
    task["my_resolved_at"] = ta["problem_resolved_at"]
    task["my_resolution"] = ta["problem_resolution"]
    return task


@app.get("/api/my-task")
def my_task(user=Depends(worker_user)):
    con = db.connect()
    ta = current_task_for_user(con, user["id"])
    result = _my_task_payload(con, ta, user["id"]) if ta else None
    con.close()
    return result


@app.get("/api/my-tasks")
def my_tasks(user=Depends(worker_user)):
    """Все задания исполнителя, между которыми можно переключаться."""
    con = db.connect()
    rows = con.execute(
        "SELECT ta.* FROM task_assignees ta "
        "JOIN tasks t ON t.id=ta.task_id "
        "WHERE ta.user_id=? AND t.issued_at IS NOT NULL AND t.status<>'closed' "
        "ORDER BY ta.id DESC",
        (user["id"],),
    ).fetchall()
    result = []
    for ta in rows:
        payload = task_payload(con, ta["task_id"])
        result.append({
            "id": ta["task_id"],
            "product": payload.get("product"),
            "operation": payload.get("operation"),
            "status": payload.get("status"),
            "issued_at": payload.get("issued_at"),
            "my_state": ta["state"],
            "my_read_at": ta["read_at"],
            "done": payload["counts"]["done"],
            "total": payload["counts"]["total"],
        })
    active = current_task_for_user(con, user["id"])
    for item in result:
        item["active"] = bool(active and active["task_id"] == item["id"])
    con.close()
    return result


@app.post("/api/my-task/switch")
async def switch_my_task(body: SwitchTaskIn, user=Depends(worker_user)):
    con = db.connect()
    if not _valid_assignment(con, user["id"], body.task_id):
        con.close()
        raise HTTPException(status_code=404, detail="Задание не выдано этому исполнителю")
    con.execute(
        "INSERT INTO active_tasks(user_id,task_id,switched_at) VALUES(?,?,?) "
        "ON CONFLICT(user_id) DO UPDATE SET task_id=excluded.task_id,"
        "switched_at=excluded.switched_at",
        (user["id"], body.task_id, db.now()),
    )
    con.commit()
    ta = con.execute(
        "SELECT * FROM task_assignees WHERE user_id=? AND task_id=?",
        (user["id"], body.task_id),
    ).fetchone()
    result = _my_task_payload(con, ta, user["id"])
    con.close()
    return result


def issued_for_worker(con, issued_id, user):
    row = con.execute("SELECT * FROM issued_docs WHERE id=?", (issued_id,)).fetchone()
    if not row:
        raise HTTPException(status_code=404, detail="Документ не найден")
    ta = current_task_for_user(con, user["id"])
    if not ta or row["task_id"] != ta["task_id"]:
        raise HTTPException(status_code=404, detail="Документ не выдан этому исполнителю")
    return row


@app.get("/api/issued/{issued_id}/file")
def issued_file(issued_id: int, user=Depends(worker_user)):
    con = db.connect()
    row = issued_for_worker(con, issued_id, user)
    con.close()
    path = _doc_path(row["file_path"])
    if not os.path.exists(path):
        raise HTTPException(status_code=404, detail="Файл документа не найден")
    return FileResponse(path, media_type="application/pdf")


@app.get("/api/issued/{issued_id}/download")
def issued_download(issued_id: int, user=Depends(worker_user)):
    con = db.connect()
    row = issued_for_worker(con, issued_id, user)
    con.close()
    path = _doc_path(row["file_path"])
    if not os.path.exists(path):
        raise HTTPException(status_code=404, detail="Файл документа не найден")
    return FileResponse(path, filename=row["number"] + ".pdf", media_type="application/pdf")


@app.post("/api/events")
async def post_event(body: EventIn, user=Depends(worker_user)):
    uid = user["id"]
    con = db.connect()
    ta = current_task_for_user(con, uid)
    if not ta:
        con.close()
        raise HTTPException(status_code=404, detail="Активного задания нет")

    task_id, state = ta["task_id"], ta["state"]
    all_ids = {
        d["id"]
        for d in con.execute(
            "SELECT id FROM issued_docs WHERE task_id=?", (task_id,)
        ).fetchall()
    }
    opened = opened_docs(con, task_id, uid)
    ts = db.now()
    payload = {}

    if body.type == "doc_opened":
        if body.document_id not in all_ids:
            con.close()
            raise HTTPException(status_code=400, detail="Документ не выдан")
        payload = {"document_id": body.document_id}
    elif body.type == "read":
        # По решению заказчика ознакомление можно подтвердить сразу,
        # без обязательного открытия всех документов.
        if ta["read_at"]:
            con.close()
            raise HTTPException(status_code=400, detail="Уже отмечено")
        con.execute(
            "UPDATE task_assignees SET read_at=? WHERE id=?", (ts, ta["id"])
        )
    elif body.type == "accepted":
        if not ta["read_at"] or state != "issued":
            con.close()
            raise HTTPException(status_code=400, detail="Сначала ознакомьтесь с заданием")
        con.execute(
            "UPDATE task_assignees SET state='accepted',accepted_at=? WHERE id=?",
            (ts, ta["id"]),
        )
    elif body.type == "done":
        if state != "accepted":
            con.close()
            raise HTTPException(status_code=400, detail="Задание не принято в работу")
        con.execute(
            "UPDATE task_assignees SET state='done',done_at=? WHERE id=?",
            (ts, ta["id"]),
        )
    elif body.type == "problem":
        # Исполнитель может уточнить уже отправленное сообщение о проблеме.
        if state not in ("issued", "accepted", "problem") or not body.reason:
            con.close()
            raise HTTPException(status_code=400, detail="Укажите причину проблемы")
        payload = {"reason": body.reason, "comment": body.comment or ""}
        con.execute(
            "UPDATE task_assignees SET state='problem',problem_reason=?,problem_comment=? "
            "WHERE id=?",
            (body.reason, body.comment or "", ta["id"]),
        )
    else:
        con.close()
        raise HTTPException(status_code=400, detail="Неизвестное событие")

    con.execute(
        "INSERT INTO events(task_id,user_id,type,payload,occurred_at,actor_id) "
        "VALUES(?,?,?,?,?,?)",
        (
            task_id,
            uid,
            body.type,
            json.dumps(payload, ensure_ascii=False),
            ts,
            user["id"],
        ),
    )
    db.recompute_status(con, task_id)
    con.commit()
    recipients = [
        r["user_id"]
        for r in con.execute(
            "SELECT user_id FROM task_assignees WHERE task_id=?", (task_id,)
        ).fetchall()
    ]
    con.close()
    kind = None
    detail = None
    if body.type == "problem":
        kind = "problem_updated" if state == "problem" else "problem"
        detail = {"reason": body.reason, "comment": body.comment or ""}
    await broadcast(task_id, recipients, kind=kind, detail=detail)
    return {"ok": True, "task_id": task_id, "type": body.type}


@app.get("/api/journal")
def journal(user=Depends(master_user)):
    con = db.connect()
    rows = con.execute(
        "SELECT e.id,e.type,e.occurred_at,e.payload,e.task_id,e.user_id,"
        "t.product,t.operation,u.fio AS executor_fio,u.position "
        "FROM events e "
        "LEFT JOIN tasks t ON t.id=e.task_id "
        "LEFT JOIN users u ON u.id=e.user_id "
        "ORDER BY e.id DESC LIMIT 300"
    ).fetchall()
    con.close()
    return [dict(r) for r in rows]


# ---------- пользователи ----------

def user_public(row):
    return public_user(row)


def user_list_payload(row):
    """Список пользователей не показывает служебный статус пароля."""
    return {
        "id": row["id"],
        "username": row["username"],
        "fio": row["fio"],
        "role": row["role"],
        "position": row["position"] if "position" in row.keys() else None,
    }


def validate_user_fields(con, role, username=None, exclude_id=None):
    if role not in ("master", "worker"):
        raise HTTPException(status_code=400, detail="Некорректная роль")
    if username:
        sql = "SELECT id FROM users WHERE username=?"
        params = [username]
        if exclude_id:
            sql += " AND id<>?"
            params.append(exclude_id)
        if con.execute(sql, params).fetchone():
            raise HTTPException(status_code=400, detail="Такой логин уже существует")


@app.get("/api/users")
def list_users(user=Depends(master_user)):
    con = db.connect()
    rows = con.execute("SELECT * FROM users ORDER BY id").fetchall()
    con.close()
    return [user_list_payload(r) for r in rows]


@app.post("/api/users", status_code=201)
def create_user(body: UserIn, user=Depends(master_user)):
    con = db.connect()
    username = body.username.strip()
    fio = body.fio.strip()
    if not username or not fio:
        con.close()
        raise HTTPException(status_code=400, detail="Заполните логин и ФИО")
    try:
        validate_password(body.password, "Пароль — не менее %d символов")
    except HTTPException:
        con.close()
        raise
    validate_user_fields(con, body.role, username)
    position = (body.position or "").strip() or None
    try:
        cur = con.execute(
            "INSERT INTO users(username,fio,role,position,password_hash) "
            "VALUES(?,?,?,?,?)",
            (username, fio, body.role, position, auth.hash_password(body.password)),
        )
        uid = cur.lastrowid
        con.commit()
    except sqlite3.IntegrityError:
        con.rollback()
        con.close()
        raise HTTPException(status_code=400, detail="Такой логин уже существует")
    row = con.execute("SELECT * FROM users WHERE id=?", (uid,)).fetchone()
    con.close()
    return user_public(row)


@app.patch("/api/users/{uid}")
def update_user(uid: int, body: UserEditIn, user=Depends(master_user)):
    con = db.connect()
    old = con.execute("SELECT * FROM users WHERE id=?", (uid,)).fetchone()
    if not old:
        con.close()
        raise HTTPException(status_code=404, detail="Пользователь не найден")
    data = body.dict(exclude_unset=True)
    username = str(data.get("username") or old["username"]).strip()
    role = data.get("role") or old["role"]
    fio = str(data.get("fio") or old["fio"]).strip()
    position = str(data.get("position", old["position"] or "") or "").strip() or None
    validate_user_fields(con, role, username, uid)
    fields = {
        "username": username,
        "fio": fio,
        "role": role,
        "position": position,
    }
    if data.get("password"):
        try:
            validate_password(data["password"], "Пароль — не менее %d символов")
        except HTTPException:
            con.close()
            raise
        fields["password_hash"] = auth.hash_password(data["password"])
    try:
        for key, value in fields.items():
            con.execute("UPDATE users SET %s=? WHERE id=?" % key, (value, uid))
        con.commit()
    except sqlite3.IntegrityError:
        con.rollback()
        con.close()
        raise HTTPException(status_code=400, detail="Такой логин уже существует")
    row = con.execute("SELECT * FROM users WHERE id=?", (uid,)).fetchone()
    con.close()
    return user_public(row)


@app.delete("/api/users/{uid}")
def delete_user(uid: int, user=Depends(master_user)):
    if uid == user["id"]:
        raise HTTPException(status_code=400, detail="Нельзя удалить себя")
    con = db.connect()
    old = con.execute("SELECT id FROM users WHERE id=?", (uid,)).fetchone()
    if not old:
        con.close()
        raise HTTPException(status_code=404, detail="Пользователь не найден")
    con.execute("DELETE FROM users WHERE id=?", (uid,))
    con.commit()
    con.close()
    return {"ok": True}


# ---------- WebSocket ----------

@app.websocket("/ws/master")
async def ws_master(websocket: WebSocket, token: Optional[str] = Query(None)):
    user = get_user(token)
    if not user or user["role"] != "master" or user.get("must_change_password"):
        await websocket.close(code=1008)
        return
    await websocket.accept()
    master_conns.add(websocket)
    await safe_send(websocket, {"type": "hello"})
    try:
        while True:
            await websocket.receive_text()
    except WebSocketDisconnect:
        pass
    finally:
        master_conns.discard(websocket)


@app.websocket("/ws/worker")
async def ws_worker(websocket: WebSocket, token: Optional[str] = Query(None)):
    user = get_user(token)
    if not user or user["role"] != "worker" or user.get("must_change_password"):
        await websocket.close(code=1008)
        return
    await websocket.accept()
    uid = user["id"]
    worker_conns.setdefault(uid, set()).add(websocket)
    await safe_send(websocket, {"type": "hello"})
    try:
        while True:
            await websocket.receive_text()
    except WebSocketDisconnect:
        pass
    finally:
        worker_conns.get(uid, set()).discard(websocket)


# ---------- статический интерфейс ----------

app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")


@app.get("/")
@app.get("/login")
def login_page():
    """Единая форма входа: после успеха клиент уходит на /master или /worker."""
    return FileResponse(STATIC_DIR / "login.html")


@app.get("/change-password")
def change_password_page():
    return FileResponse(STATIC_DIR / "change_password.html")


@app.get("/master")
def master_page():
    return FileResponse(STATIC_DIR / "index.html")


@app.get("/worker")
def worker_page():
    return FileResponse(STATIC_DIR / "worker.html")
