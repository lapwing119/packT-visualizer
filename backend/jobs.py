"""Bounded jobs whose isolated solver processes can be stopped on Windows and POSIX."""

from concurrent.futures import Future, ThreadPoolExecutor, TimeoutError as FutureTimeout
from dataclasses import dataclass
import json
import logging
import os
from pathlib import Path
import subprocess
import sys
from threading import Lock
from time import monotonic
from uuid import uuid4

from .schemas import JobError, JobOutput, JobState, PackInput, PackOutput

PROJECT_ROOT = Path(__file__).resolve().parents[1]
RESULT_TTL_SECONDS = 600
MAX_RETAINED_JOBS = 32
MAX_ACTIVE_JOBS = 2
HARD_TIMEOUT_GRACE_SECONDS = 5.0
ACTIVE = {"queued", "running"}
logger = logging.getLogger(__name__)


def worker_command() -> list[str]:
    return [sys.executable, "-E", "-m", "backend.worker"]


class QueueFull(Exception):
    pass


@dataclass
class Job:
    id: str
    state: JobState = "queued"
    touched_at: float = 0
    process: subprocess.Popen | None = None
    future: Future | None = None
    cancel_requested: bool = False
    result: PackOutput | None = None
    error: JobError | None = None

    def export(self) -> JobOutput:
        return JobOutput(job_id=self.id, state=self.state, result=self.result, error=self.error)

    def finish(self, state: JobState, result: PackOutput | None, error: JobError | None) -> None:
        self.state = state
        self.result = result
        self.error = error
        self.process = None
        self.touched_at = monotonic()


class JobManager:
    def __init__(self) -> None:
        self._lock = Lock()
        self._jobs: dict[str, Job] = {}
        self._executor = ThreadPoolExecutor(max_workers=MAX_ACTIVE_JOBS, thread_name_prefix="packvium")
        self._closed = False

    def _prune(self) -> None:
        cutoff = monotonic() - RESULT_TTL_SECONDS
        expired = [job.id for job in self._jobs.values() if job.state not in ACTIVE and job.touched_at < cutoff]
        for job_id in expired:
            del self._jobs[job_id]
    def submit(self, request: PackInput) -> JobOutput:
        with self._lock:
            self._prune()
            if self._closed or sum(job.state in ACTIVE for job in self._jobs.values()) >= MAX_ACTIVE_JOBS:
                raise QueueFull
            if len(self._jobs) >= MAX_RETAINED_JOBS:
                finished = (job for job in self._jobs.values() if job.state not in ACTIVE)
                oldest = min(finished, key=lambda job: job.touched_at)
                del self._jobs[oldest.id]
            job = Job(id=uuid4().hex, touched_at=monotonic())
            self._jobs[job.id] = job
            job.future = self._executor.submit(self._run, job, request)
            return job.export()

    def get(self, job_id: str) -> JobOutput | None:
        with self._lock:
            self._prune()
            job = self._jobs.get(job_id)
            return job.export() if job is not None else None

    def cancel(self, job_id: str) -> JobOutput | None:
        with self._lock:
            self._prune()
            job = self._jobs.get(job_id)
            if job is None or job.state not in ACTIVE:
                return job.export() if job is not None else None
            self._request_stop(job)
            future = job.future
        if future is not None:
            try:
                future.result(timeout=2)
            except FutureTimeout:
                # The job remains running until the worker confirms the process exited.
                pass
        with self._lock:
            return job.export()

    @staticmethod
    def _request_stop(job: Job) -> None:
        job.cancel_requested = True
        if job.process is not None:
            try:
                job.process.kill()
            except ProcessLookupError:
                pass

    def close(self) -> None:
        with self._lock:
            self._closed = True
            for job in self._jobs.values():
                if job.state in ACTIVE:
                    self._request_stop(job)
        self._executor.shutdown(wait=True)

    def _run(self, job: Job, request: PackInput) -> None:
        started = monotonic()
        result = None
        error = None
        state: JobState = "failed"
        try:
            with self._lock:
                if job.cancel_requested:
                    job.finish("cancelled", None, None)
                    return
                process = subprocess.Popen(
                    worker_command(), cwd=PROJECT_ROOT,
                    stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                    creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0,
                )
                job.process = process
                job.state = "running"
            deadline = request.configuration.time_limit_ms / 1000 + HARD_TIMEOUT_GRACE_SECONDS
            with process:
                try:
                    output, _ = process.communicate(request.model_dump_json().encode("utf-8"), timeout=deadline)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.communicate()
                    state = "timed_out"
                    error = JobError(code="hard_timeout", message="求解进程达到服务时限，计算已停止。")
            if state != "timed_out" and process.returncode == 0:
                outcome = json.loads(output)
                if "result" in outcome:
                    result = PackOutput.model_validate(outcome["result"])
                    state = "completed"
                elif "error" in outcome:
                    error = JobError.model_validate(outcome["error"])
            elif state != "timed_out" and not job.cancel_requested:
                logger.warning("Packvium worker exited job=%s returncode=%s", job.id, process.returncode)
        except Exception as failure:
            # Only log the type, because a native exception can include request data.
            logger.warning("Packvium worker failed job=%s type=%s", job.id, type(failure).__name__)
        if state == "failed" and error is None:
            error = JobError(code="solver_error", message="求解服务出现异常。")
        with self._lock:
            if job.cancel_requested:
                job.finish("cancelled", None, None)
            else:
                job.finish(state, result, error)
            logger.info("Packvium job=%s state=%s wall_ms=%d", job.id, job.state, (monotonic() - started) * 1000)
