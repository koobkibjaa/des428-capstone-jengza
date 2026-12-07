import json
import logging
import os
import time

from fastapi import Request, Response
from opentelemetry import trace
from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
from opentelemetry.instrumentation.fastapi import FastAPIInstrumentor
from opentelemetry.instrumentation.psycopg import PsycopgInstrumentor
from opentelemetry.sdk.resources import Resource
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import BatchSpanProcessor
from prometheus_client import CONTENT_TYPE_LATEST, Counter, Histogram, generate_latest

SERVICE = "payment"
log = logging.getLogger("payment-service")

REQUESTS = Counter(
    "http_requests_total", "HTTP requests handled", ["service", "method", "route", "status"]
)
SECONDS = Histogram(
    "http_request_duration_seconds", "HTTP request time in seconds", ["service", "method", "route"],
    buckets=(0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5),
)


def setup(app):
    if not logging.getLogger().handlers:
        logging.basicConfig(level=logging.WARNING, format="%(message)s")
    log.setLevel(logging.INFO)

    if os.environ.get("OTEL_EXPORTER_OTLP_ENDPOINT"):
        provider = TracerProvider(
            resource=Resource.create({"service.name": os.environ.get("OTEL_SERVICE_NAME", SERVICE)})
        )
        provider.add_span_processor(BatchSpanProcessor(OTLPSpanExporter()))
        trace.set_tracer_provider(provider)
        FastAPIInstrumentor.instrument_app(app, excluded_urls="health,metrics")
        PsycopgInstrumentor().instrument()

    @app.get("/metrics", include_in_schema=False)
    def metrics():
        return Response(generate_latest(), media_type=CONTENT_TYPE_LATEST)

    @app.middleware("http")
    async def observe(request: Request, call_next):
        if request.url.path in ("/metrics", "/health"):
            return await call_next(request)
        started = time.perf_counter()
        status = 500
        try:
            response = await call_next(request)
            status = response.status_code
            return response
        finally:
            seconds = time.perf_counter() - started
            route = request.scope.get("route")
            path = route.path if route else "unmatched"
            rid = getattr(request.state, "request_id", None)
            span = trace.get_current_span()
            ctx = span.get_span_context()
            if rid and span.is_recording():
                span.set_attribute("request.id", rid)
            REQUESTS.labels(SERVICE, request.method, path, str(status)).inc()
            SECONDS.labels(SERVICE, request.method, path).observe(seconds)
            log.info(json.dumps({
                "msg": "request", "service": SERVICE, "requestId": rid,
                "traceId": format(ctx.trace_id, "032x") if ctx.is_valid else None,
                "method": request.method, "route": path, "status": status,
                "ms": round(seconds * 1000),
            }))