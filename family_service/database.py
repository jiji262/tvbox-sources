"""生产从 Turso 主库读写；每个请求独占连接，写入在同一个事务内确认。"""
from contextlib import closing, contextmanager
import os
from threading import Lock

import libsql

ROWS_PER_INSERT = 12
MAX_DRIVER_INT = 2**31 - 1


def bindings(values):
    # Python 原生驱动可能把超过 i32 的 int 转成 double。INTEGER 列会无损解析十进制文本。
    return tuple(str(value) if type(value) is int and abs(value) > MAX_DRIVER_INT else value
                 for value in values)


class Connection:
    def __init__(self, connection):
        self.connection = connection

    def execute(self, statement, values=()):
        return self.connection.execute(statement, bindings(values))

    def insert_rows(self, statement, rows):
        batch = []
        for row in rows:
            batch.append(row)
            if len(batch) == ROWS_PER_INSERT:
                self._insert(statement, batch)
                batch = []
        if batch:
            self._insert(statement, batch)

    def _insert(self, statement, rows):
        group = "(" + ",".join("?" for _ in rows[0]) + ")"
        self.execute(statement.replace("{rows}", ",".join(group for _ in rows)),
                     (value for row in rows for value in row))


class Database:
    def __init__(self, url, token=None):
        self.url = url
        self.token = token or ""
        self.writer = Lock()

    def connect(self):
        return libsql.connect(self.url, auth_token=self.token, isolation_level=None)

    def initialize(self, schema):
        with closing(self.connect()) as db:
            db.cursor().executescript(schema)

    @contextmanager
    def transaction(self):
        with self.writer, closing(self.connect()) as db:
            db.execute("BEGIN IMMEDIATE")
            try:
                yield Connection(db)
                db.commit()
            except Exception:
                db.rollback()
                raise


_store = None
_store_lock = Lock()


def production_store():
    global _store
    with _store_lock:
        if _store is None:
            _store = connect_production_store()
        return _store


def connect_production_store():
    from .store import FamilyStore
    url = os.environ.get("TURSO_DATABASE_URL", "")
    token = os.environ.get("TURSO_AUTH_TOKEN", "")
    if not url.startswith(("libsql://", "https://")) or not token:
        raise RuntimeError("尚未连接家庭数据库")
    return FamilyStore(url, token)
