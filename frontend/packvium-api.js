'use strict';

const PackviumApi = (() => {
    class JobError extends Error {
        constructor(message, code, state) {
            super(message);
            this.code = code;
            this.state = state;
        }
    }

    const delay = (ms, signal) => new Promise((resolve, reject) => {
        if (signal.aborted) return reject(signal.reason);
        const onAbort = () => {
            clearTimeout(timer);
            reject(signal.reason);
        };
        const timer = setTimeout(() => {
            signal.removeEventListener('abort', onAbort);
            resolve();
        }, ms);
        signal.addEventListener('abort', onAbort, { once: true });
    });

    function client(transport = globalThis.fetch, { pollInterval = 225, requestTimeout = 15000 } = {}) {
        async function send(path, { method = 'GET', data, signal, keepalive } = {}) {
            const timeout = AbortSignal.timeout(requestTimeout);
            const response = await transport(path, {
                method,
                headers: data === undefined ? undefined : { 'Content-Type': 'application/json' },
                body: data === undefined ? undefined : JSON.stringify(data),
                signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
                keepalive,
                cache: 'no-store'
            });
            const body = await response.json().catch(() => null);
            if (!response.ok || !body) {
                const error = body?.error ?? body?.detail;
                const pathFields = Array.isArray(error) ? error : error?.fields || [];
                const fields = pathFields.map(issue => `${(issue.path || issue.loc || []).slice(1).join('.') || '请求'}：${issue.message || issue.msg}`);
                const message = [error?.message || (typeof error === 'string' ? error : `服务返回 HTTP ${response.status}`), ...fields].join(' ');
                throw new JobError(message, error?.code || 'http_' + response.status, 'failed');
            }
            return body;
        }

        async function run(request, { signal, onState = () => {} }) {
            let jobPath;
            try {
                if (signal.aborted) throw signal.reason;
                // A creation response arriving after cancellation still identifies the job to stop.
                let job = await send('/api/pack', { method: 'POST', data: request });
                jobPath = '/api/pack/' + encodeURIComponent(job.job_id);
                while (true) {
                    if (signal.aborted) throw signal.reason;
                    onState(job.state);
                    if (job.state === 'completed') return job.result;
                    if (!['queued', 'running'].includes(job.state)) {
                        throw new JobError(job.error?.message || '作业已结束', job.error?.code, job.state);
                    }
                    await delay(pollInterval, signal);
                    job = await send(jobPath, { signal });
                }
            } catch (error) {
                if (!signal.aborted) {
                    if (jobPath && !error.state) {
                        try { await send(jobPath, { method: 'DELETE', keepalive: true }); } catch { /* Job lifetime is bounded by the service. */ }
                    }
                    throw error;
                }
                let state = 'cancel_unconfirmed';
                if (jobPath) {
                    try {
                        const stopped = await send(jobPath, { method: 'DELETE', keepalive: true });
                        state = stopped.state === 'cancelled' ? 'cancelled' :
                            (['completed', 'failed', 'timed_out'].includes(stopped.state) ? 'cancel_finished' : 'cancel_unconfirmed');
                    } catch { /* The server did not confirm termination. */ }
                }
                throw new JobError('取消请求已处理', undefined, state);
            }
        }

        return { run, validate: (request, layout, signal) => send('/api/validate', {
            method: 'POST', data: { schema_version: 1, request, layout }, signal
        }) };
    }

    return { client };
})();

if (typeof module !== 'undefined') module.exports = PackviumApi;
