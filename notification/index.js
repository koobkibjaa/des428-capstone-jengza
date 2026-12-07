import express from "express";
import pg from "pg";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { randomUUID } from "node:crypto";
import client from "prom-client";
import { trace } from "@opentelemetry/api";

const app = express();
const PORT = process.env.PORT || 4001;

//=================================
// Keycloak (Area B): tokens are signed with Keycloak's private key; we check them with its public
// keys (JWKS), fetched once and cached. A token must come from our realm (issuer) and be meant for
// this service (audience), or it is refused with 401.
const OIDC_ISSUER = process.env.OIDC_ISSUER || "http://keycloak:8080/realms/edemand";
const AUDIENCE = "notification-svc";
const jwks = createRemoteJWKSet(new URL(`${OIDC_ISSUER}/protocol/openid-connect/certs`));
//=================================
// Database connection
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
//If connection drops
pool.on("error", (err) => {
    console.error("Database connection error:", err.message);
});
//==================================
async function createTables() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS notifications (
      id             SERIAL PRIMARY KEY,
      recipient_role TEXT NOT NULL CHECK (recipient_role IN ('customer','provider','admin')),
      recipient_id   INTEGER NOT NULL,
      type           TEXT NOT NULL,
      title          TEXT NOT NULL,
      body           TEXT NOT NULL,
      order_id       INTEGER,
      read_at        TIMESTAMPTZ,
      created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS idx_notifications_recipient
      ON notifications (recipient_role, recipient_id);
          -- One row per Idempotency-Key, so a retried delivery from the monolith is saved once.
    ALTER TABLE notifications ADD COLUMN IF NOT EXISTS source_key TEXT UNIQUE;
  `);
}

//==============================

//Request id, keep the one gateway sent, one id follows the request through all services, for tracing.
app.use((req, res, next) => {
  req.requestId = req.get("x-request-id") || randomUUID();
  res.set("X-Request-Id", req.requestId);
  next();
});
client.collectDefaultMetrics();
const requestsTotal = new client.Counter({
  name: "http_requests_total", help: "HTTP requests handled",
  labelNames: ["service", "method", "route", "status"],
});
const requestSeconds = new client.Histogram({
  name: "http_request_duration_seconds", help: "HTTP request time in seconds",
  labelNames: ["service", "method", "route"], buckets: [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
});
app.use((req, res, next) => {
  if (req.path === "/health" || req.path === "/metrics") return next();
  const started = process.hrtime.bigint();
  const span = trace.getActiveSpan();
  span?.setAttribute("request.id", req.requestId);
  const traceId = span?.spanContext().traceId;
  res.on("finish", () => {
    const seconds = Number(process.hrtime.bigint() - started) / 1e9;
    const route = req.route ? (req.baseUrl || "") + req.route.path : "unmatched";
    requestsTotal.inc({ service: "notification-svc", method: req.method, route, status: String(res.statusCode) });
    requestSeconds.observe({ service: "notification-svc", method: req.method, route }, seconds);
    console.log(JSON.stringify({
      msg: "request", service: "notification-svc", requestId: req.requestId, traceId,
      method: req.method, route, status: res.statusCode, ms: Math.round(seconds * 1000),
    }));
  });
  next();
});
app.get("/metrics", async (req, res) => {
  res.set("Content-Type", client.register.contentType);
  res.end(await client.register.metrics());
});

// Same error shape as the monolith: { error, requestId }
function sendError(req, res, status, message) {
  res.status(status).json({ error: message, requestId: req.requestId });
}

//=============================
//Auth, read same login token
function readToken(req) {
  const header = req.get("authorization");
  if (header && header.startsWith("Bearer ")) {
    const token = header.slice("Bearer ".length).trim();
    if (token) return token;
  }
  const raw = req.get("cookie");
  if (raw) {
    const m = raw.match(/(?:^|;\s*)edemand_token=([^;]+)/);
    if (m) return decodeURIComponent(m[1]);
  }
  return null;
}

//=============================
//RequireAuth
// Returns { sub, role }: sub is the user's id in the monolith (the "uid" claim of a Keycloak token).
async function verifyToken(token) {
  const { payload } = await jwtVerify(token, jwks, {
    issuer: OIDC_ISSUER,
    audience: AUDIENCE,
    algorithms: ["RS256"],
  });
  return { sub: payload.uid, role: payload.role };
}

async function requireAuth(req, res, next) {
  const token = readToken(req);
  if (!token) return sendError(req, res, 401, "missing bearer token");
  try {
    req.auth = await verifyToken(token);
  } catch (err) {
    return sendError(req, res, 401, `invalid token: ${err.message}`);
  }
  next();
}
//=============================

// What the outside world sees of a notification (same fields as the monolith).
function publicNotification(row) {
  return {
    id: row.id,
    type: row.type,
    title: row.title,
    body: row.body,
    order_id: row.order_id,
    read_at: row.read_at,
    created_at: row.created_at,
  };
}


//=============================
// Healthy only if database ans too.
app.get("/health", async (req, res) => {
    try {
        await pool.query("SELECT 1");
        res.json({ status: "ok", service: "notification-svc",db: "ok" });
    } catch (error) {
        res.status(503).json({ status: "error", service: "notification-svc", db: "down" });
    }
});

// Hello, can read table
app.get("/", async (req, res) => {
  try {
    const { rows } = await pool.query("SELECT count(*)::int AS count FROM notifications");
    res.json({ message: "Hello! notification-svc", notifications_in_my_db: rows[0].count });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/notifications
app.get("/api/notifications", requireAuth, async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      `SELECT * FROM notifications
       WHERE recipient_role = $1 AND recipient_id = $2
       ORDER BY id DESC`,
      [req.auth.role, req.auth.sub]
    );
    res.json(rows.map(publicNotification));
  } catch (err) {
    next(err);
  }
});

//POST /api/notifications/:id/read 
app.post("/api/notifications/:id/read", requireAuth, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return sendError(req, res, 400, "invalid notification id");
    }

    const found = await pool.query("SELECT * FROM notifications WHERE id = $1", [id]);
    if (found.rowCount === 0) {
      return sendError(req, res, 404, `notification ${id} not found`);
    }

    // Ownership check: you may only touch your own notification.
    const n = found.rows[0];
    if (n.recipient_role !== req.auth.role || n.recipient_id !== req.auth.sub) {
      return sendError(req, res, 403, "not your notification");
    }

    // COALESCE keeps the first read time if it was already read.
    const { rows } = await pool.query(
      "UPDATE notifications SET read_at = COALESCE(read_at, now()) WHERE id = $1 RETURNING *",
      [id]
    );
    res.json(publicNotification(rows[0]));
  } catch (err) {
    next(err);
  }
});
//=============================
// /internal/* is for other services only: the caller needs a Keycloak machine token (client
// credentials, role "service"), never a user's token. No token -> 401, user token -> 403.
async function requireService(req, res, next) {
  await requireAuth(req, res, () => {
    if (req.auth.role !== "service") return sendError(req, res, 403, "this route is for services only");
    next();
  });
}
//=============================
// POST /internal/notifications : the monolith hands over a new notification.
// Internal only: the gateway never routes /internal/*, so it is reachable just inside Docker.
// Idempotency-Key is required; the same key twice saves one row (the retry is answered 200).
app.post("/internal/notifications", requireService, express.json(), async (req, res, next) => {
  try {
    const key = req.get("idempotency-key");
    if (!key) return sendError(req, res, 400, "Idempotency-Key header is required");

    const { recipient_role, recipient_id, type, title, body, order_id } = req.body || {};
    if (!["customer", "provider", "admin"].includes(recipient_role)) {
      return sendError(req, res, 400, "invalid recipient_role");
    }
    if (!Number.isInteger(recipient_id) || recipient_id <= 0) {
      return sendError(req, res, 400, "invalid recipient_id");
    }
    if (!type || !title || !body) return sendError(req, res, 400, "type, title and body are required");

    const { rows } = await pool.query(
      `INSERT INTO notifications (recipient_role, recipient_id, type, title, body, order_id, source_key)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (source_key) DO NOTHING
       RETURNING *`,
      [recipient_role, recipient_id, type, title, body, order_id ?? null, key]
    );
    if (rows.length === 0) return res.status(200).json({ duplicate: true }); // already saved
    res.status(201).json(publicNotification(rows[0]));
  } catch (err) {
    next(err);
  }
});

// Anything that crashed above ends here: log 500
app.use((err, req, res, next) => {
  console.error(`[${req.requestId}]`, err);
  sendError(req, res, 500, "internal server error");
});


//=============================
//Set up first table
createTables()
  .then(() => {
    app.listen(PORT, () => console.log(`notification-svc listening on port ${PORT}`));
  })
  .catch((err) => {
    console.error("Could not set up the database:", err.message);
    process.exit(1);
  });