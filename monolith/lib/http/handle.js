// The single wrapper every route handler is built with. It derives a request id, runs the handler,
// stamps X-Request-Id on whatever response comes back, and funnels any thrown error through
// toResponse so status + body + logging stay uniform. This is the App Router analogue of Ride's
// requestId + errorHandler middleware pair.
import { trace } from "@opentelemetry/api";
import { requestId } from "./requestId.js";
import { toResponse } from "./respond.js";
import { prepareAuth } from "./auth.js";
import { metrics, routeOf } from "../telemetry.js";
import { logger } from "../logger.js";

export function handle(fn) {
  return async (req, ctx = {}) => {
    const id = requestId(req);
    const started = process.hrtime.bigint();
    const span = trace.getActiveSpan();
    span?.setAttribute("request.id", id);
    let res;
    try {
      await prepareAuth(req);
      res = await fn(req, ctx, id);
      if (res && res.headers && !res.headers.get("X-Request-Id")) {
        res.headers.set("X-Request-Id", id);
      }
    } catch (err) {
      res = toResponse(err, id);
    }
    const seconds = Number(process.hrtime.bigint() - started) / 1e9;
    const route = routeOf(req);
    const status = res?.status ?? 500;
    metrics.requests.inc({ service: "monolith", method: req.method, route, status: String(status) });
    metrics.seconds.observe({ service: "monolith", method: req.method, route }, seconds);
    logger.info(
      { requestId: id, traceId: span?.spanContext().traceId, method: req.method, route, status, ms: Math.round(seconds * 1000) },
      "request"
    );
    return res;
  };
}