"""Схема SQLite, инициализация и демо-данные (документы)."""

import hashlib
import os
import sqlite3
from datetime import datetime

from . import auth, pdfgen

DB_PATH = os.environ.get("DB_PATH", "/app/data/app.db")
DOC_DIR = os.environ.get("DOC_DIR", "/app/data/docs")

SCHEMA = """
CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT UNIQUE NOT NULL,
    fio TEXT NOT NULL,
    role TEXT NOT NULL,
    position TEXT,
    password_hash TEXT NOT NULL DEFAULT '',
    must_change_password INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS documents (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    number TEXT NOT NULL,
    name TEXT NOT NULL,
    version TEXT NOT NULL,
    is_actual INTEGER NOT NULL DEFAULT 1,
    file_path TEXT NOT NULL,
    hash TEXT NOT NULL,
    changed_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS document_extras (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    document_id INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    source_document_id INTEGER REFERENCES documents(id) ON DELETE CASCADE,
    name TEXT,
    version TEXT,
    file_path TEXT,
    hash TEXT,
    created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS tasks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    shift_date TEXT,
    shift_no INTEGER DEFAULT 1,
    status TEXT NOT NULL DEFAULT 'new',
    product TEXT,
    operation TEXT,
    quantity INTEGER,
    start_date TEXT,
    end_date TEXT,
    deadline_at TEXT,
    comment TEXT,
    assignee_ids TEXT DEFAULT '[]',
    created_at TEXT NOT NULL,
    created_by INTEGER,
    issued_at TEXT,
    closed_at TEXT
);
CREATE TABLE IF NOT EXISTS task_docs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    document_id INTEGER NOT NULL REFERENCES documents(id),
    attached_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS issued_docs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    document_id INTEGER NOT NULL,
    number TEXT NOT NULL,
    name TEXT NOT NULL,
    version TEXT NOT NULL,
    hash TEXT NOT NULL,
    file_path TEXT NOT NULL,
    created_at TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'main',
    parent_id INTEGER,
    source_extra_id INTEGER
);
CREATE TABLE IF NOT EXISTS task_assignees (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL,
    executor_fio TEXT,
    position TEXT,
    state TEXT NOT NULL DEFAULT 'issued',
    read_at TEXT,
    accepted_at TEXT,
    done_at TEXT,
    problem_reason TEXT,
    problem_comment TEXT,
    problem_resolved_at TEXT,
    problem_resolution TEXT,
    master_reply TEXT
);
CREATE TABLE IF NOT EXISTS active_tasks (
    user_id INTEGER PRIMARY KEY,
    task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    switched_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id INTEGER,
    user_id INTEGER,
    type TEXT NOT NULL,
    payload TEXT,
    occurred_at TEXT NOT NULL,
    actor_id INTEGER
);
CREATE INDEX IF NOT EXISTS idx_events_task ON events(task_id);
CREATE INDEX IF NOT EXISTS idx_ta_user ON task_assignees(user_id);
CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);
"""

DEMO_DOCS = [
    ("КД-1042.01", "Корпус зажимного приспособления", "2.1"),
    ("КД-1042.02", "Крышка корпуса", "1.3"),
    ("ТД-1042.05", "Карта технологического процесса сборки", "3.0"),
    ("КД-2201.07", "Вал ведущий", "1.0"),
    ("ТД-2201.02", "Инструкция по монтажу", "2.2"),
    ("КД-3305.11", "Фланец соединительный", "4.1"),
    ("ТД-3305.03", "Руководство по наладке", "1.1"),
    ("КД-4100.04", "Стойка опорная", "2.0"),
]

DEMO_EXTRAS = {
    "КД-1042.01": [("Спецификация покупных изделий", "1.0")],
    "КД-4100.04": [("Схема сборки", "1.0"), ("Карта контроля", "2.0")],
}

# Демо-пользователи старой версии — удаляются при обновлении базы.
OLD_DEMO_USERS = ["master"] + ["worker%d" % i for i in range(1, 9)]


def now():
    return datetime.now().isoformat(timespec="seconds")


def connect():
    os.makedirs(os.path.dirname(DB_PATH), exist_ok=True)
    con = sqlite3.connect(DB_PATH, check_same_thread=False)
    con.row_factory = sqlite3.Row
    con.execute("PRAGMA foreign_keys=ON")
    return con


def _columns(con, table):
    return [r["name"] for r in con.execute("PRAGMA table_info(%s)" % table).fetchall()]


def _ensure_column(con, table, name, ddl):
    if name not in _columns(con, table):
        con.execute("ALTER TABLE %s ADD COLUMN %s %s" % (table, name, ddl))


def _table_exists(con, table):
    row = con.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (table,)
    ).fetchone()
    return bool(row)


def _migrate_extras_to_documents(con):
    """Превращает старые доп. файлы в обычные записи каталога документов.

    В старой схеме document_extras хранил собственные name/version/file_path/hash.
    Теперь это только ссылка на документ из documents, поэтому каждая старая запись
    переносится в documents, а its id сохраняется, чтобы снимки выдачи
    (issued_docs.source_extra_id) остались валидными.
    """
    if "source_document_id" in _columns(con, "document_extras"):
        return
    con.commit()
    con.execute("PRAGMA foreign_keys=OFF")
    legacy = con.execute(
        "SELECT e.*, d.number AS parent_number FROM document_extras e "
        "LEFT JOIN documents d ON d.id=e.document_id ORDER BY e.id"
    ).fetchall()
    con.execute("DROP TABLE IF EXISTS document_extras_new")
    con.execute(
        "CREATE TABLE document_extras_new ("
        "id INTEGER PRIMARY KEY AUTOINCREMENT,"
        "document_id INTEGER NOT NULL,"
        "source_document_id INTEGER,"
        "name TEXT, version TEXT, file_path TEXT, hash TEXT,"
        "created_at TEXT NOT NULL)"
    )
    for row in legacy:
        parent_number = row["parent_number"] or "ДОК"
        base = "%s/Д%d" % (parent_number, row["id"])
        number = base
        suffix = 1
        while con.execute("SELECT 1 FROM documents WHERE number=?", (number,)).fetchone():
            suffix += 1
            number = "%s.%d" % (base, suffix)
        cur = con.execute(
            "INSERT INTO documents(number,name,version,is_actual,file_path,hash,changed_at) "
            "VALUES(?,?,?,?,?,?,?)",
            (
                number,
                row["name"] or "Дополнительный документ",
                row["version"] or "1.0",
                1,
                row["file_path"] or "",
                row["hash"] or "",
                row["created_at"] or now(),
            ),
        )
        con.execute(
            "INSERT INTO document_extras_new(id,document_id,source_document_id,created_at) "
            "VALUES(?,?,?,?)",
            (row["id"], row["document_id"], cur.lastrowid, row["created_at"] or now()),
        )
    con.execute("DROP TABLE document_extras")
    con.execute("ALTER TABLE document_extras_new RENAME TO document_extras")
    con.commit()
    con.execute("PRAGMA foreign_keys=ON")


def init_db():
    con = connect()
    con.executescript(SCHEMA)
    _migrate_extras_to_documents(con)
    _ensure_column(con, "users", "username", "TEXT")
    _ensure_column(con, "users", "password_hash", "TEXT NOT NULL DEFAULT ''")
    _ensure_column(con, "users", "must_change_password", "INTEGER NOT NULL DEFAULT 0")
    _ensure_column(con, "users", "position", "TEXT")
    _ensure_column(con, "tasks", "assignee_ids", "TEXT DEFAULT '[]'")
    _ensure_column(con, "tasks", "start_date", "TEXT")
    _ensure_column(con, "tasks", "end_date", "TEXT")
    _ensure_column(con, "tasks", "closed_at", "TEXT")
    _ensure_column(con, "task_assignees", "problem_resolved_at", "TEXT")
    _ensure_column(con, "task_assignees", "problem_resolution", "TEXT")
    _ensure_column(con, "task_assignees", "master_reply", "TEXT")
    _ensure_column(con, "issued_docs", "kind", "TEXT NOT NULL DEFAULT 'main'")
    _ensure_column(con, "issued_docs", "parent_id", "INTEGER")
    _ensure_column(con, "issued_docs", "source_extra_id", "INTEGER")
    _ensure_column(con, "events", "user_id", "INTEGER")
    con.execute(
        "UPDATE tasks SET start_date=substr(deadline_at,1,10) "
        "WHERE start_date IS NULL AND deadline_at IS NOT NULL"
    )
    con.execute(
        "UPDATE tasks SET end_date=substr(deadline_at,1,10) "
        "WHERE end_date IS NULL AND deadline_at IS NOT NULL"
    )

    # Перенос истории со старой схемы, где получатели были рабочими местами.
    if _table_exists(con, "task_workplaces") and _table_exists(con, "executors"):
        empty = con.execute("SELECT 1 FROM task_assignees LIMIT 1").fetchone()
        if not empty:
            con.execute(
                "INSERT INTO task_assignees(task_id,user_id,executor_fio,position,state,"
                "read_at,accepted_at,done_at,problem_reason,problem_comment) "
                "SELECT tw.task_id,u.id,COALESCE(e.fio,u.fio),NULL,tw.state,tw.read_at,"
                "tw.accepted_at,tw.done_at,tw.problem_reason,tw.problem_comment "
                "FROM task_workplaces tw "
                "LEFT JOIN executors e ON e.id=tw.executor_id "
                "LEFT JOIN users u ON u.id=e.user_id WHERE u.id IS NOT NULL"
            )
    if _table_exists(con, "workplaces") and "workplace_id" in _columns(con, "events"):
        con.execute(
            "UPDATE events SET user_id=("
            "SELECT u.id FROM workplaces w "
            "JOIN executors e ON e.id=w.executor_id "
            "JOIN users u ON u.id=e.user_id WHERE w.id=events.workplace_id"
            ") WHERE user_id IS NULL"
        )
    con.commit()
    con.close()


def recompute_status(con, task_id):
    # Закрытое задание остаётся закрытым, даже если в БД меняются отдельные записи.
    row = con.execute("SELECT status FROM tasks WHERE id=?", (task_id,)).fetchone()
    if row and row["status"] == "closed":
        return "closed"
    states = [
        r["state"]
        for r in con.execute(
            "SELECT state FROM task_assignees WHERE task_id=?", (task_id,)
        ).fetchall()
    ]
    if not states:
        status = "new"
    elif all(s == "done" for s in states):
        status = "done"
    elif "problem" in states:
        status = "problem"
    elif any(s in ("accepted", "done") for s in states):
        status = "accepted"
    else:
        status = "issued"
    con.execute("UPDATE tasks SET status=? WHERE id=?", (status, task_id))
    return status


def _seed_pdf_document(con, number, name, version):
    """Создать демо-документ так же, как это делает загрузка через API."""
    row = con.execute("SELECT id FROM documents WHERE number=?", (number,)).fetchone()
    if row:
        return row["id"]
    cur = con.execute(
        "INSERT INTO documents(number,name,version,is_actual,file_path,hash,changed_at) "
        "VALUES(?,?,?,?,?,?,?)",
        (number, name, version, 1, "", "", now()),
    )
    doc_id = cur.lastrowid
    rel = "docs/uploads/%d.pdf" % doc_id
    path = os.path.join(os.path.dirname(DB_PATH), rel)
    pdfgen.generate_pdf(path, doc_id, number, name)
    with open(path, "rb") as f:
        digest = hashlib.sha256(f.read()).hexdigest()
    con.execute("UPDATE documents SET file_path=?,hash=? WHERE id=?", (rel, digest, doc_id))
    return doc_id


def _seed_documents(con):
    # Признак актуальности больше не используется: все документы доступны для выдачи.
    con.execute("UPDATE documents SET is_actual=1 WHERE is_actual<>1")
    for number, name, version in DEMO_DOCS:
        doc_id = _seed_pdf_document(con, number, name, version)
        for idx, (extra_name, extra_version) in enumerate(DEMO_EXTRAS.get(number, []), 1):
            extra_number = "%s/Д%d" % (number, idx)
            extra_doc_id = _seed_pdf_document(
                con, extra_number, extra_name, extra_version or "1.0"
            )
            linked = con.execute(
                "SELECT 1 FROM document_extras WHERE document_id=? AND source_document_id=?",
                (doc_id, extra_doc_id),
            ).fetchone()
            if not linked:
                con.execute(
                    "INSERT INTO document_extras(document_id,source_document_id,created_at) "
                    "VALUES(?,?,?)",
                    (doc_id, extra_doc_id, now()),
                )


def _remove_old_demo_users(con):
    """Убираем учётные записи демонстрационной версии (мастер + worker1…8).

    Пароль проверяем, чтобы не удалить новую запись мастера, которая случайно
    получила один из старых логинов.
    """
    for username in OLD_DEMO_USERS:
        row = con.execute(
            "SELECT id,password_hash FROM users WHERE username=?", (username,)
        ).fetchone()
        if not row:
            continue
        expected = "master123" if username == "master" else "worker123"
        if not auth.verify_password(expected, row["password_hash"]):
            continue
        con.execute("DELETE FROM users WHERE id=?", (row["id"],))


def _seed_admin(con):
    con.execute(
        "INSERT OR IGNORE INTO users(username,fio,role,position,password_hash,"
        "must_change_password) VALUES(?,?,?,?,?,?)",
        (
            "admin",
            "Мастер участка",
            "master",
            "Мастер",
            auth.hash_password("admin"),
            1,
        ),
    )


def seed():
    con = connect()
    _remove_old_demo_users(con)
    _seed_admin(con)
    _seed_documents(con)
    con.commit()
    con.close()
