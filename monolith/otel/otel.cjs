const { NodeSDK } = require("@opentelemetry/sdk-node");
const { OTLPTraceExporter } = require("@opentelemetry/exporter-trace-otlp-http");
const { HttpInstrumentation } = require("@opentelemetry/instrumentation-http");
const { UndiciInstrumentation } = require("@opentelemetry/instrumentation-undici");

if (process.env.OTEL_EXPORTER_OTLP_ENDPOINT) {
  const quiet = (req) => /^\/api\/(health|metrics)/.test(req.url || "");
  new NodeSDK({
    traceExporter: new OTLPTraceExporter(),
    instrumentations: [
      new HttpInstrumentation({ ignoreIncomingRequestHook: quiet }),
      new UndiciInstrumentation(),
    ],
  }).start();
}
