// How the monolith hands a notification to notification-svc (its own service since Area A).
// Inside the Docker network only: the gateway never routes /internal/* from outside, and the call
// carries the monolith's own Keycloak token (role "service"), which notification-svc checks.
import { getMachineToken } from "../../http/keycloak.js";

const NOTIFICATION_SVC_URL = process.env.NOTIFICATION_SVC_URL || "http://notification-svc:4001";

async function postToService(notification, idempotencyKey) {
  const res = await fetch(`${NOTIFICATION_SVC_URL}/internal/notifications`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Idempotency-Key": idempotencyKey,
      Authorization: `Bearer ${await getMachineToken()}`,
    },
    body: JSON.stringify(notification),
    signal: AbortSignal.timeout(3000), // give up after 3 seconds; the relay retries next pass
  });
  if (!res.ok) throw new Error(`notification-svc answered ${res.status}`);
}

let sender = postToService;

// Tests swap in a fake sender so they run without notification-svc.
export function setSender(fn) {
  sender = fn ?? postToService;
}

export function sendNotification(notification, idempotencyKey) {
  return sender(notification, idempotencyKey);
}