import client from "prom-client";
import { context, propagation, trace, SpanKind, SpanStatusCode } from "@opentelemetry/api";

const KEY = Symbol.for("edemand.metrics");
if (!globalThis[KEY]) {
  const registry = new client.Registry();
  client.collectDefaultMetrics({ register: registry });
  globalThis[KEY] = {
    registry,
    requests: new client.Counter({
      name: "http_requests_total", help: "HTTP requests handled",
      labelNames: ["service", "method", "route", "status"], registers: [registry],
    }),
    seconds: new client.Histogram({
      name: "http_request_duration_seconds", help: "HTTP request time in seconds",
      labelNames: ["service", "method", "route"], registers: [registry],
      buckets: [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
    }),
    events: new client.Counter({
      name: "events_consumed_total", help: "RabbitMQ events handled",
      labelNames: ["type", "result"], registers: [registry],
    }),
  };
}
export const metrics = globalThis[KEY];

export function routeOf(req) {
  try {
    return new URL(req.url).pathname.replace(/\/\d+(?=\/|$)/g, "/:id");
  } catch {
    return "unknown";
  }
}

export function traceEvent(msg, event, fn) {
  const parent = propagation.extract(context.active(), msg?.properties?.headers ?? {});
  const span = trace.getTracer("edemand").startSpan(
    `consume ${event.type}`,
    {
      kind: SpanKind.CONSUMER,
      attributes: {
        "messaging.system": "rabbitmq",
        "messaging.destination.name": "edemand.events",
        "messaging.message.id": event.event_id,
        "order.id": event.payload?.order_id,
      },
    },
    parent
  );
  return context.with(trace.setSpan(parent, span), () => {
    try {
      const applied = fn();
      metrics.events.inc({ type: event.type, result: applied ? "applied" : "duplicate" });
      return applied;
    } catch (err) {
      metrics.events.inc({ type: event.type, result: "error" });
      span.recordException(err);
      span.setStatus({ code: SpanStatusCode.ERROR });
      throw err;
    } finally {
      span.end();
    }
  });
}