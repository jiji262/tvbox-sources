"""大批上传按影视与短剧拆包。第一包暂存，同一设备的第二包才原子应用。"""
import json
import re
import time

from .records import FamilyError, number, records, require

CHUNK_CHARS = 16 * 1024
STAGE_TTL = 300
UPLOAD_SCHEMA = """
CREATE TABLE IF NOT EXISTS uploads(
  device TEXT, transfer TEXT NOT NULL, part INTEGER, expires INTEGER NOT NULL, data TEXT NOT NULL,
  PRIMARY KEY(device, part));
CREATE INDEX IF NOT EXISTS upload_expiry ON uploads(expires);
"""


def transfer_id(body):
    ident = body.get("transferId")
    require(isinstance(ident, str) and re.fullmatch(r"[0-9a-f]{32}", ident))
    return ident


def expire_uploads(db):
    db.execute("DELETE FROM uploads WHERE expires<=?", (int(time.time()),))


def stage(db, device, body):
    ident = transfer_id(body)
    require(body.keys() <= {"transferId", "history", "deleted", "clearedAt", "deviceTime", "familyTime"})
    for field in ("clearedAt", "deviceTime", "familyTime"):
        number(body.get(field, 0))
    for _ in records(body):
        pass
    raw = json.dumps(body, ensure_ascii=False, separators=(",", ":"))
    now = int(time.time())
    db.execute("DELETE FROM uploads WHERE device=?", (device,))
    db.insert_rows("INSERT INTO uploads VALUES {rows}", (
        (device, ident, offset // CHUNK_CHARS, now + STAGE_TTL, raw[offset:offset + CHUNK_CHARS])
        for offset in range(0, len(raw), CHUNK_CHARS)))
    return {"transferId": ident}


def finish(db, device, body):
    ident = transfer_id(body)
    require(body.keys() <= {"transferId", "dramas"})
    rows = db.execute("""SELECT data FROM uploads WHERE device=? AND transfer=? AND expires>?
                      ORDER BY part""", (device, ident, int(time.time()))).fetchall()
    if not rows:
        raise FamilyError(409, "本轮上传已过期，请重试")
    result = json.loads("".join(row[0] for row in rows))
    result["dramas"] = body.get("dramas", [])
    db.execute("DELETE FROM uploads WHERE device=?", (device,))
    return result
