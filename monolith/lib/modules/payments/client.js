// How the monolith asks payment-svc (its own service since Area A) to open a payment intent.
// Inside the Docker network only: the gateway never routes /internal/* from outside, and every call
// carries the monolith's own Keycloak token (role "service"), which payment-svc checks.
import { getMachineToken } from "../../http/keycloak.js";
import { logger } from "../../logger.js";

const PAYMENT_SVC_URL = process.env.PAYMENT_SVC_URL || "http://payment:8000";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function postIntent(intent, idempotencyKey, reqId) {
  const res = await fetch(`${PAYMENT_SVC_URL}/internal/payment-intents`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Idempotency-Key": idempotencyKey,
      "X-Request-Id": reqId,
      Authorization: `Bearer ${await getMachineToken()}`,
    },
    body: JSON.stringify(intent),
    signal: AbortSignal.timeout(2000),
  });
  const body = await res.json().catch(() => ({}));
  if (res.ok) return body;
  const err = new Error(body.error || `payment-svc answered ${res.status}`);
  err.retryable = res.status >= 500;
  throw err;
}

// Up to 3 tries. Between tries wait 200 ms, then 400 ms, each plus a random extra (jitter) so many
// callers do not retry at the same instant. Every try sends the SAME Idempotency-Key, so a try whose
// reply was lost on the way back is not saved twice by payment-svc.
async function createIntentWithRetry(intent, idempotencyKey, reqId) {
  let lastError;
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    try {
      return await postIntent(intent, idempotencyKey, reqId);
    } catch (err) {
      lastError = err;
      logger.warn({ requestId: reqId, attempt, key: idempotencyKey, err: err.message }, "payment intent call failed");
      if (err.retryable === false || attempt === 5) break;
      const backoff = 1000 * 2 ** (attempt - 1);
      await sleep(Math.random() * backoff);
    }
  }
  throw lastError;
}

let impl = createIntentWithRetry;

// Tests swap in a fake so they run without payment-svc.
export function setPaymentClient(fn) {
  impl = fn ?? createIntentWithRetry;
}

export function createPaymentIntent(intent, idempotencyKey, reqId) {
  return impl(intent, idempotencyKey, reqId);
}


// ---------- booking events (completed / cancelled) for payment-svc to settle ----------

async function postEvent(event) {
  const res = await fetch(`${PAYMENT_SVC_URL}/internal/events`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${await getMachineToken()}` },
    body: JSON.stringify(event),
    signal: AbortSignal.timeout(3000), // give up after 3 seconds; the relay retries next pass
  });
  if (!res.ok) throw new Error(`payment-svc answered ${res.status}`);
}

let eventSender = postEvent;

// Tests swap in a fake so they run without payment-svc.
export function setPaymentEventSender(fn) {
  eventSender = fn ?? postEvent;
}

export function sendPaymentEvent(event) {
  return eventSender(event);
}


// ---------- reads: the provider's wallet lives in payment-svc ----------

// Asks payment-svc for the signed-in provider's wallet (balance, commission owed, transactions).
// Returns null if payment-svc is down, slow or says no, so the page can say so instead of crashing.
export async function fetchWallet(token) {
  try {
    const res = await fetch(`${PAYMENT_SVC_URL}/api/provider/wallet`, {
      headers: { Authorization: `Bearer ${token}` },
      cache: "no-store",
      signal: AbortSignal.timeout(3000), // give up after 3 seconds
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}