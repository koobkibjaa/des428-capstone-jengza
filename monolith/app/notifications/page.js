export const dynamic = "force-dynamic";

import { redirect } from "next/navigation";
import { getSession } from "#lib/http/session.js";
//import * as notifications from "#lib/modules/notifications/service.js";
import { ActionButton } from "../_ui/client.js";
import { cookies } from "next/headers";


// Notifications now live in notification-svc (its own service and database).
// This page asks that service over HTTP instead of reading the monolith's notifications table.
const NOTIFICATION_SVC_URL = process.env.NOTIFICATION_SVC_URL || "http://notification-svc:4001";

// Returns the list, or null if notification-svc is down, slow or says no.
async function fetchMyNotifications() {
  const token = cookies().get("edemand_token")?.value;
  try {
    const res = await fetch(`${NOTIFICATION_SVC_URL}/api/notifications`, {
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


export default async function NotificationsPage() {
  const session = getSession();
  if (!session) redirect("/login");
    const list = await fetchMyNotifications();

  // If notification-svc is down, the rest of the site keeps working; only this page says so.
  if (list === null) {
    return (
      <div>
        <h1>Notifications</h1>
        <p className="muted">Notifications are unavailable right now. Please try again later.</p>
      </div>
    );
  }

  return (
    <div>
      <h1>Notifications</h1>
      {list.length === 0 ? <p className="muted">Nothing here yet.</p> : (
        <ul className="plain">
          {list.map((n) => (
            <li key={n.id} style={{ opacity: n.read_at ? 0.55 : 1 }}>
              <div className="row" style={{ justifyContent: "space-between" }}>
                <div>
                  <strong>{n.title}</strong> <span className="muted small">· {n.type}</span>
                  <div className="small">{n.body}</div>
                </div>
                {!n.read_at ? <ActionButton url={`/api/notifications/${n.id}/read`} label="Mark read" className="secondary" /> : <span className="muted small">read</span>}
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
