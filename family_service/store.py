"""SQLite 家庭配对、设备授权和观看记录。每个交换在一个事务中完成。"""
import hashlib
import json
import re
import secrets
import time

from .database import Database
from .uploads import UPLOAD_SCHEMA, expire_uploads, stage, finish
from .records import FamilyError, LIMIT, number, records, canonical_records

CODE_TTL = 300
ENROLL_PER_MINUTE = 30
SERVICE_ENROLL_PER_MINUTE = 300
CODE_DIGITS = 8
SCHEMA = """
CREATE TABLE IF NOT EXISTS devices (token TEXT PRIMARY KEY, family TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS family_devices ON devices(family);
CREATE TABLE IF NOT EXISTS unconfirmed (
  device TEXT PRIMARY KEY, expires INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS pending_expiry ON unconfirmed(expires);
CREATE TABLE IF NOT EXISTS clock_corrections (
  device TEXT, raw INTEGER, stamp INTEGER NOT NULL, PRIMARY KEY(device, raw));
CREATE TABLE IF NOT EXISTS invites (code TEXT PRIMARY KEY, family TEXT UNIQUE, expires INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS limits (action TEXT PRIMARY KEY, minute INTEGER, count INTEGER);
CREATE TABLE IF NOT EXISTS clears (family TEXT PRIMARY KEY, stamp INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS progress (
  family TEXT, kind TEXT, item TEXT, stamp INTEGER NOT NULL, payload TEXT,
  PRIMARY KEY(family, kind, item));
CREATE INDEX IF NOT EXISTS recent ON progress(family, kind, stamp DESC) WHERE payload IS NOT NULL;
"""
UPSERT = """
INSERT INTO progress VALUES {rows} ON CONFLICT(family,kind,item) DO UPDATE
SET stamp=excluded.stamp,payload=excluded.payload
WHERE excluded.stamp > progress.stamp OR (excluded.stamp = progress.stamp AND
 (excluded.payload IS NULL OR excluded.payload > progress.payload))
"""


def digest(value):
    return hashlib.sha256(value.encode()).hexdigest()


class FamilyStore:
    def __init__(self, url, token=None):
        self.database = Database(url, token)
        self.database.initialize(SCHEMA + UPLOAD_SCHEMA)

    @staticmethod
    def family_for(db, token):
        row = db.execute("""SELECT family FROM devices LEFT JOIN unconfirmed ON device=token
                         WHERE token=? AND (expires IS NULL OR expires>?)""", (digest(token), int(time.time()))).fetchone()
        if not row:
            raise FamilyError(401, "设备未配对或授权已失效")
        return row[0]

    def dispatch(self, action, token, body, *, client="local"):
        if action in ("create", "join"):
            self.throttle(action, client)
        with self.database.transaction() as db:
            expire_uploads(db)
            if action in ("create", "join"):
                self.expire_pending(db)
                return self.enroll(db, action, token, body)
            family = self.family_for(db, token)
            if action != "leave":
                db.execute("DELETE FROM unconfirmed WHERE device=?", (digest(token),))
            if action == "confirm":
                return {}
            if action == "invite":
                return self.invite(db, family)
            if action == "sync-stage":
                return stage(db, digest(token), body)
            if action == "sync-finish":
                body = finish(db, digest(token), body)
                action = "sync"
            if action == "sync":
                return self.exchange(db, family, body, device=digest(token))
            if action == "leave":
                self.leave(db, family, digest(token))
                return {}
            raise FamilyError(404, "接口不存在")

    @staticmethod
    def leave(db, family, device):
        db.execute("DELETE FROM uploads WHERE device=?", (device,))
        db.execute("DELETE FROM devices WHERE token=?", (device,))
        db.execute("DELETE FROM unconfirmed WHERE device=?", (device,))
        db.execute("DELETE FROM clock_corrections WHERE device=?", (device,))
        if not db.execute("""SELECT 1 FROM devices WHERE family=? AND
                          token NOT IN (SELECT device FROM unconfirmed) LIMIT 1""", (family,)).fetchone():
            FamilyStore.discard_family(db, family)

    @staticmethod
    def discard_family(db, family):
        db.execute("DELETE FROM unconfirmed WHERE device IN (SELECT token FROM devices WHERE family=?)", (family,))
        db.execute("DELETE FROM devices WHERE family=?", (family,))
        db.execute("DELETE FROM invites WHERE family=?", (family,))
        db.execute("DELETE FROM progress WHERE family=?", (family,))
        db.execute("DELETE FROM clears WHERE family=?", (family,))

    @staticmethod
    def expire_pending(db):
        now = int(time.time())
        # 未确认设备首次读写进度时即转为已确认；只有待配对设备的家庭仅持有邀请码。
        db.execute("DELETE FROM devices WHERE token IN (SELECT device FROM unconfirmed WHERE expires<=?)", (now,))
        db.execute("DELETE FROM unconfirmed WHERE expires<=?", (now,))
        db.execute("""DELETE FROM invites WHERE expires<=? OR NOT EXISTS
                   (SELECT 1 FROM devices WHERE devices.family=invites.family)""", (now,))

    def enroll(self, db, action, proof, body):
        if proof and not re.fullmatch(r"[A-Za-z0-9_-]{43}", proof):
            raise FamilyError(400, "设备配对凭据格式无效")
        token = proof or secrets.token_urlsafe(32)
        device = digest(token)
        row = db.execute("SELECT family FROM devices WHERE token=?", (device,)).fetchone()
        if row:
            family = row[0]
        else:
            family = secrets.token_hex(16) if action == "create" else self.consume_code(db, body.get("code"))
            db.execute("INSERT INTO devices VALUES(?,?)", (device, family))
            db.execute("INSERT INTO unconfirmed VALUES(?,?)", (device, int(time.time()) + CODE_TTL))
        result = {"token": token}
        if action == "create":
            result.update(self.invite(db, family))
        return result

    def throttle(self, action, client):
        minute = int(time.time()) // 60
        with self.database.transaction() as db:
            db.execute("DELETE FROM limits WHERE minute<>?", (minute,))
            for bucket, maximum in ((action + ":" + client, ENROLL_PER_MINUTE), (action, SERVICE_ENROLL_PER_MINUTE)):
                db.execute("""INSERT INTO limits VALUES(?,?,1) ON CONFLICT(action)
                           DO UPDATE SET count=count+1""", (bucket, minute))
                count, = db.execute("SELECT count FROM limits WHERE action=?", (bucket,)).fetchone()
                if count > maximum:
                    break
        if count > maximum:
            raise FamilyError(429, "请求过于频繁，请稍后重试")

    @staticmethod
    def invite(db, family):
        now = int(time.time())
        db.execute("DELETE FROM invites WHERE family=? OR expires<=?", (family, now))
        for _ in range(8):
            code = str(secrets.randbelow(10 ** CODE_DIGITS)).zfill(CODE_DIGITS)
            row = db.execute("INSERT INTO invites VALUES(?,?,?) ON CONFLICT(code) DO NOTHING RETURNING code",
                             (digest(code), family, now + CODE_TTL)).fetchone()
            if row:
                return {"code": code}
        raise FamilyError(503, "请稍后生成配对码")

    @staticmethod
    def consume_code(db, code):
        if not isinstance(code, str) or not re.fullmatch(r"[0-9]{8}", code):
            raise FamilyError(400, "请输入八位配对码")
        row = db.execute("SELECT family FROM invites WHERE code=? AND expires>?",
                         (digest(code), int(time.time()))).fetchone()
        if not row:
            raise FamilyError(403, "配对码无效或已过期")
        db.execute("DELETE FROM invites WHERE code=?", (digest(code),))
        return row[0]

    @staticmethod
    def exchange(db, family, body, *, device):
        submitted = list(records(body))
        requested = number(body.get("clearedAt", 0))
        times = {entry[2] for entry in submitted} | {requested}
        clocks = sorted({number(body.get(field, 0)) for field in ("deviceTime", "familyTime")})
        stamps = FamilyStore.correct_times(db, device, times, clocks=clocks, clear=requested)
        entries = list(canonical_records(submitted, stamps))
        cutoff = FamilyStore.clear_before(db, family, stamps[requested])
        db.insert_rows(UPSERT, ((family, *entry) for entry in entries
                               if entry[0] != "history" or not cutoff or entry[2] > cutoff))
        reply = {"clearedAt": cutoff}
        for kind in ("history", "dramas"):
            db.execute("""DELETE FROM progress WHERE rowid IN (SELECT rowid FROM progress
                       WHERE family=? AND kind=? AND payload IS NOT NULL
                       ORDER BY stamp DESC,item LIMIT -1 OFFSET ?)""", (family, kind, LIMIT))
            recent = db.execute("""SELECT payload FROM progress WHERE family=? AND kind=?
                                AND payload IS NOT NULL ORDER BY stamp DESC,item LIMIT ?""",
                                (family, kind, LIMIT))
            reply[kind] = [json.loads(raw) for raw, in recent.fetchall()]
        keys = sorted({key for kind, key, _, _ in entries if kind == "history"})
        placeholders = ",".join("?" for _ in keys)
        deleted = db.execute(f"""SELECT item,stamp FROM progress WHERE family=? AND kind='history'
                             AND payload IS NULL AND item IN ({placeholders})""", (family, *keys))
        reply["deleted"] = dict(deleted.fetchall())
        return reply

    @staticmethod
    def correct_times(db, device, times, *, clocks, clear):
        # 仅记录快钟的校正值。重发同一版本必须得到原值，清空后的重看必须仍较新。
        now = time.time_ns() // 1_000_000
        ordered = sorted(times)
        params = ",".join("?" for _ in ordered)
        known = dict(db.execute(f"SELECT raw,stamp FROM clock_corrections WHERE device=? AND raw IN ({params})",
                                (device, *ordered)).fetchall())
        unseen = [raw for raw in ordered if raw > now and raw not in known]
        neighbors = clock_neighbors(db, device, unseen) if unseen else {}
        new = []
        result = {}
        for index, raw in enumerate(ordered):
            stamp = known.get(raw, raw)
            if raw in neighbors:
                lower, upper = neighbors[raw]
                if new:
                    lower = max(lower or 0, new[-1][2])
                reference = next((clock for clock in clocks if clock >= raw), None)
                projected = now - (reference - raw) if reference else now - (len(ordered) - index - 1)
                after_clear = result.get(clear, 0) + 1 if raw > clear else 1
                stamp = max(after_clear, (lower or 0) + 1, projected)
                if upper is not None:
                    stamp = max(1, min(stamp, upper - 1))
                new.append((device, raw, stamp))
            result[raw] = stamp
        db.insert_rows("INSERT INTO clock_corrections VALUES {rows}", new)
        return result

    @staticmethod
    def clear_before(db, family, at):
        if at:
            db.execute("""INSERT INTO clears VALUES(?,?) ON CONFLICT(family) DO UPDATE
                       SET stamp=max(stamp,excluded.stamp)""", (family, at))
            db.execute("DELETE FROM progress WHERE family=? AND kind='history' AND stamp<=?", (family, at))
        row = db.execute("SELECT stamp FROM clears WHERE family=?", (family,)).fetchone()
        return row[0] if row else 0

def clock_neighbors(db, device, times):
    inputs = ",".join("(CAST(? AS INTEGER))" for _ in times)
    rows = db.execute(f"""WITH inputs(raw) AS (VALUES {inputs})
        SELECT raw,
          (SELECT c.stamp FROM clock_corrections c WHERE c.device=? AND c.raw<inputs.raw ORDER BY c.raw DESC LIMIT 1),
          (SELECT c.stamp FROM clock_corrections c WHERE c.device=? AND c.raw>inputs.raw ORDER BY c.raw LIMIT 1)
        FROM inputs""", (*times, device, device)).fetchall()
    return {raw: (lower, upper) for raw, lower, upper in rows}
