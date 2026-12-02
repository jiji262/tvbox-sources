"""Vercel 的 HTTPS 入口；私有响应禁止共享缓存，大快照从同一个事务流式返回。"""
import hashlib
import ipaddress
import json
import logging
import time

from starlette.applications import Starlette
from starlette.concurrency import run_in_threadpool
from starlette.responses import JSONResponse, StreamingResponse
from starlette.routing import Route

from .records import FamilyError

ACTIONS = {"create", "join", "invite", "confirm", "leave", "sync", "sync-stage", "sync-finish"}
NO_STORE = {"Cache-Control": "private, no-store", "CDN-Cache-Control": "no-store",
            "Vercel-CDN-Cache-Control": "no-store"}
MAX_UPLOAD = 9 * 1024 * 1024 // 2
STREAM_CHUNK = 64 * 1024


def client_bucket(headers):
    value = headers.get("x-vercel-forwarded-for", headers.get("x-forwarded-for", ""))
    try:
        addr = str(ipaddress.ip_address(value.split(",")[0].strip()))
    except ValueError:
        addr = "unknown"
    return hashlib.sha256(addr.encode()).hexdigest()


async def read_body(request, limit):
    data = bytearray()
    async for chunk in request.stream():
        if len(data) + len(chunk) > limit:
            raise FamilyError(413, "请求过大，请分批同步")
        data.extend(chunk)
    try:
        body = json.loads(data)
    except (ValueError, RecursionError):
        raise FamilyError(400, "无效 JSON") from None
    if not isinstance(body, dict):
        raise FamilyError(400, "请求需要 JSON 对象")
    return body


def response(data):
    raw = json.dumps(data, ensure_ascii=False, separators=(",", ":")).encode()
    async def chunks():
        for offset in range(0, len(raw), STREAM_CHUNK):
            yield raw[offset:offset + STREAM_CHUNK]
    return StreamingResponse(chunks(), media_type="application/json", headers=NO_STORE)


def create_app(store):
    async def handle(request):
        action = request.path_params.get("action") or request.query_params.get("action")
        try:
            if action not in ACTIONS:
                raise FamilyError(404, "接口不存在")
            values = request.headers.getlist("authorization")
            token = values[0][7:] if len(values) == 1 and values[0].startswith("Bearer ") else ""
            if action not in ("create", "join") and not token:
                raise FamilyError(401, "设备尚未配对")
            body = await read_body(request, MAX_UPLOAD if action.startswith("sync") else 1024)
            def dispatch():
                return store().dispatch(action, token, body, client=client_bucket(request.headers))
            reply = await run_in_threadpool(dispatch)
            return response(dict(reply, serverTime=time.time_ns() // 1_000_000))
        except FamilyError as exc:
            return JSONResponse({"error": str(exc)}, status_code=exc.status, headers=NO_STORE)
        except Exception as exc:
            # 线上日志不含设备令牌、观看记录、数据库 URL 或连接凭据。
            logging.error("家庭同步失败 action=%s type=%s", action, type(exc).__name__)
            return JSONResponse({"error": "家庭同步服务暂不可用"}, status_code=503, headers=NO_STORE)

    return Starlette(routes=[Route("/v1/family/{action}", handle, methods=["POST"]),
                             Route("/api/family", handle, methods=["POST"]),
                             Route("/", handle, methods=["POST"])])
