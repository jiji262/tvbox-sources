"""家庭进度协议；只接受 Android 能读取的记录。"""
import json

LIMIT = 100
MAX_ITEM_BYTES = 32 * 1024
MAX_KEY = 512
MAX_INT = 2**31 - 1
MAX_LONG = 2**63 - 1


class FamilyError(ValueError):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


def require(ok):
    if not ok:
        raise FamilyError(400, "观看记录格式无效或超过上限")


def number(value, maximum=MAX_LONG):
    require(type(value) is int and 0 <= value <= maximum)
    return value


def strings(item, fields):
    require(isinstance(item, dict) and all(isinstance(item.get(k), str) for k in fields))


def movie_key(item):
    strings(item, ("apiLineId", "apiLineName", "movieName", "posterUrl", "typeName", "remarks",
                   "sourceName", "episodeTitle", "episodeUrl"))
    for field in ("sourceIndex", "episodeIndex"):
        number(item.get(field), MAX_INT)
    # 部分线路使用带符号的散列作为影片 ID。
    movie_id = item.get("movieId")
    require(type(movie_id) is int and -MAX_INT - 1 <= movie_id <= MAX_INT)
    number(item.get("durationMs"))
    return f"{item['apiLineId']}:{movie_id}"


def drama_key(item):
    strings(item, ("episodeId", "episodeTitle"))
    drama = item.get("drama")
    strings(drama, ("title",))
    ident = drama.get("id")
    strings(ident, ("source", "value"))
    require(ident["source"] in ("Hongguo", "Subo"))
    require(all(isinstance(drama.get(k, ""), str) for k in ("poster", "description")))
    number(drama.get("episodeCount", 0), MAX_INT)
    require(type(drama.get("compilation", False)) is bool)
    return f"{ident['source']}:{ident['value']}"


def records(body):
    for kind, stamp, identity in (("history", "updatedAtEpochMs", movie_key),
                                  ("dramas", "updatedAtMs", drama_key)):
        items = body.get(kind, [])
        require(isinstance(items, list) and len(items) <= LIMIT)
        for item in items:
            key = identity(item)
            require(0 < len(key) <= MAX_KEY)
            number(item.get("positionMs"))
            at = number(item.get(stamp))
            raw = json.dumps(item, ensure_ascii=False, separators=(",", ":"), sort_keys=True)
            try:
                size = len(raw.encode())
            except UnicodeEncodeError:
                raise FamilyError(400, "观看记录含无效字符") from None
            require(size <= MAX_ITEM_BYTES)
            yield kind, key, at, item
    deleted = body.get("deleted", {})
    require(isinstance(deleted, dict) and len(deleted) <= LIMIT)
    for key, at in deleted.items():
        require(0 < len(key) <= MAX_KEY and all(not 0xD800 <= ord(ch) <= 0xDFFF for ch in key))
        yield "history", key, number(at), None


def canonical_records(entries, stamps):
    for kind, key, raw, item in entries:
        stamp = stamps[raw]
        if item is None:
            yield kind, key, stamp, None
        else:
            field = "updatedAtEpochMs" if kind == "history" else "updatedAtMs"
            payload = dict(item, **{field: stamp})
            yield kind, key, stamp, json.dumps(payload, ensure_ascii=False, separators=(",", ":"), sort_keys=True)
