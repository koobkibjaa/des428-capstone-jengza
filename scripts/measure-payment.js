// Measures the real call the monolith makes: POST payment:8000/internal/payment-intents, with a real
// Keycloak token and a real database write. Run it INSIDE the monolith container (so it uses the same
// network path, token and secret as production):
//
//   docker compose exec -T monolith node - < scripts/measure-payment.js
//
// Prints: token time, healthy latency (p50, p95, p99, max), and throughput at rising concurrency.
// It writes test rows (order_id 900000000 and up, keys "measure-..."). Remove them afterwards:
//
//   docker compose exec -T payment-db psql -U app -d payments -c \
//     "DELETE FROM payment_intents WHERE order_id >= 900000000; DELETE FROM idempotency_keys WHERE key LIKE 'measure-%';"

const PAYMENT = process.env.PAYMENT_SVC_URL || "http://payment:8000";
const ISSUER = process.env.OIDC_ISSUER || "http://keycloak:8080/realms/edemand";
const SECRET = process.env.KC_MONOLITH_CLIENT_SECRET;
const RUN = Date.now();
const SEQUENTIAL = 200;       // calls one after another: the healthy latency
const STEP_SECONDS = 5;       // how long each concurrency step runs
const STEPS = [1, 5, 10, 20, 40];

let counter = 0;
const ms = () => performance.now();
const pct = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];

async function token() {
  const t0 = ms();
  const res = await fetch(`${ISSUER}/protocol/openid-connect/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "client_credentials", client_id: "monolith", client_secret: SECRET }),
  });
  const body = await res.json();
  if (!res.ok) throw new Error(`token failed: ${res.status} ${JSON.stringify(body)}`);
  return { value: body.access_token, took: ms() - t0 };
}

async function oneCall(tok) {
  const n = counter++;
  const t0 = ms();
  try {
    const res = await fetch(`${PAYMENT}/internal/payment-intents`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": `measure-${RUN}-${n}`, Authorization: `Bearer ${tok}` },
      body: JSON.stringify({ order_id: 900000000 + (RUN % 100000) * 1000 + n, customer_id: 1, provider_id: 1, amount_cents: 64200 }),
      signal: AbortSignal.timeout(10000),
    });
    await res.text();
    return { took: ms() - t0, ok: res.status === 201 };
  } catch {
    return { took: ms() - t0, ok: false };
  }
}

function summary(label, samples) {
  const took = samples.map((s) => s.took).sort((a, b) => a - b);
  const bad = samples.filter((s) => !s.ok).length;
  return `${label}: n=${samples.length} p50=${pct(took, 50).toFixed(0)} ms  p95=${pct(took, 95).toFixed(0)} ms  ` +
         `p99=${pct(took, 99).toFixed(0)} ms  max=${took[took.length - 1].toFixed(0)} ms  failed=${bad}`;
}

(async () => {
  if (!SECRET) throw new Error("KC_MONOLITH_CLIENT_SECRET is not set in this container");
  await fetch(`${PAYMENT}/faults/reset`, { method: "POST" }); // make sure no fault switch is on
  const { value, took } = await token();
  console.log(`Keycloak token request: ${took.toFixed(0)} ms (the monolith caches it, so this is paid rarely)`);

  await oneCall(value); // warm-up, not counted
  const seq = [];
  for (let i = 0; i < SEQUENTIAL; i += 1) seq.push(await oneCall(value));
  console.log("\nHEALTHY LATENCY (one call at a time)");
  console.log(summary("  sequential", seq));
  const p99 = [...seq].map((s) => s.took).sort((a, b) => a - b);
  console.log(`  a 2000 ms timeout is ${(2000 / pct(p99, 99)).toFixed(1)}x the p99 (the lecture's lab had 4.5x)`);

  console.log(`\nTHROUGHPUT (each step runs ${STEP_SECONDS} s with that many callers at once)`);
  for (const c of STEPS) {
    const samples = [];
    const stop = ms() + STEP_SECONDS * 1000;
    await Promise.all(Array.from({ length: c }, async () => {
      while (ms() < stop) samples.push(await oneCall(value));
    }));
    const rate = samples.length / STEP_SECONDS;
    console.log(`  ${String(c).padStart(2)} at once: ${rate.toFixed(0).padStart(4)} calls/s   ${summary("", samples).trim()}`);
  }
  console.log("\nDone. Remove the test rows with the DELETE command at the top of this file.");
})().catch((err) => { console.error("FAILED:", err.message); process.exit(1); });