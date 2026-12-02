"""Same-origin frontend and bounded local Packvium API."""

from contextlib import asynccontextmanager
from importlib.metadata import version
import logging
from threading import BoundedSemaphore
from uuid import UUID

from fastapi import FastAPI, HTTPException, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles

from .adapter import validate_layout
from .jobs import MAX_ACTIVE_JOBS, PROJECT_ROOT, JobManager, QueueFull
from .schemas import JobOutput, PackInput, ValidateInput, ValidateOutput

MAX_BODY_BYTES = 128 * 1024
MAX_VALIDATIONS = 2
logger = logging.getLogger(__name__)


class LimitRequestBody:
    """Bound the actual ASGI body size, including requests sent without Content-Length."""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http" or scope["method"] != "POST" or scope["path"] not in {"/api/pack", "/api/validate"}:
            await self.app(scope, receive, send)
            return
        body = bytearray()
        while True:
            event = await receive()
            if event["type"] == "http.disconnect":
                return
            part = event.get("body", b"")
            if len(part) + len(body) > MAX_BODY_BYTES:
                response = JSONResponse({"detail": {"code": "request_too_large", "message": "请求体过大。"}}, status_code=413)
                await response(scope, receive, send)
                return
            body.extend(part)
            if not event.get("more_body", False):
                break

        data = bytes(body)
        sent = False

        async def replay():
            nonlocal sent
            if sent:
                return await receive()
            sent = True
            return {"type": "http.request", "body": data, "more_body": False}

        await self.app(scope, replay, send)


def create_app() -> FastAPI:
    @asynccontextmanager
    async def lifespan(application: FastAPI):
        application.state.jobs = JobManager()
        application.state.validation_slots = BoundedSemaphore(MAX_VALIDATIONS)
        try:
            yield
        finally:
            application.state.jobs.close()

    application = FastAPI(
        title="Packvium Visualizer API", version="1", lifespan=lifespan,
        docs_url=None, redoc_url=None, redirect_slashes=False,
    )
    application.add_middleware(LimitRequestBody)

    @application.exception_handler(RequestValidationError)
    async def invalid_request(_request: Request, error: RequestValidationError) -> JSONResponse:
        fields = [
            {"path": list(entry["loc"]), "message": entry["msg"], "type": entry["type"]}
            for entry in error.errors()
        ]
        return JSONResponse({"detail": {"code": "invalid_request", "message": "请求字段无效。", "fields": fields}}, status_code=422)

    @application.get("/api/health")
    def health():
        return {
            "schema_version": 1, "status": "ok", "engine": "packvium", "engine_version": version("packvium"),
            "max_active_jobs": MAX_ACTIVE_JOBS,
        }

    @application.post("/api/pack", status_code=202, response_model=JobOutput)
    def start_pack(source: PackInput, request: Request) -> JobOutput:
        try:
            return request.app.state.jobs.submit(source)
        except QueueFull as error:
            raise HTTPException(429, {"code": "packing_busy", "message": "求解服务正忙，请稍后重试。"}, headers={"Retry-After": "1"}) from error

    @application.get("/api/pack/{job_id}", response_model=JobOutput)
    def packing_status(job_id: UUID, request: Request) -> JobOutput:
        job = request.app.state.jobs.get(job_id.hex)
        if job is None:
            raise HTTPException(404, {"code": "job_not_found", "message": "求解任务不存在或已过期。"})
        return job

    @application.delete("/api/pack/{job_id}", response_model=JobOutput)
    def cancel_pack(job_id: UUID, request: Request) -> JobOutput:
        job = request.app.state.jobs.cancel(job_id.hex)
        if job is None:
            raise HTTPException(404, {"code": "job_not_found", "message": "求解任务不存在或已过期。"})
        return job

    @application.post("/api/validate", response_model=ValidateOutput)
    def validate(source: ValidateInput, request: Request) -> ValidateOutput:
        slots = request.app.state.validation_slots
        if not slots.acquire(blocking=False):
            raise HTTPException(429, {"code": "validation_busy", "message": "布局校验服务正忙，请稍后重试。"}, headers={"Retry-After": "1"})
        try:
            return validate_layout(source)
        except Exception as error:
            logger.error("Packvium validation failed type=%s", type(error).__name__)
            raise HTTPException(500, {"code": "validation_error", "message": "布局校验服务出现异常。"}) from error
        finally:
            slots.release()

    frontend = PROJECT_ROOT / "frontend"
    if frontend.is_dir():
        application.mount("/", StaticFiles(directory=frontend, html=True), name="frontend")
    return application


app = create_app()
