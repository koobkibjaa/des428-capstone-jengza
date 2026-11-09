// Next.js boot hook. Runs once when the server process starts (dev and production alike). This is
// where the monolith gets its deterministic behaviour: a fresh, migrated, seeded database on every
// boot, and the outbox relay draining domain events in the background.
export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { bootstrapDb } = await import("./lib/db/bootstrap.js");
    bootstrapDb();
    const { startRelay } = await import("./lib/modules/notifications/relay.js");
    startRelay();
    const { warmUpKeys } = await import("./lib/http/keycloak.js");
    warmUpKeys(); // fetch Keycloak's public keys now, so the first page load can check tokens
    const { startConsumer } = await import("./lib/messaging/consumer.js");
    startConsumer(); // events from the other services, through RabbitMQ (Area C)
  }
}
