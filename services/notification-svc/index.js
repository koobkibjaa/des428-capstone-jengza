import express from "express";
import pg from "pg";

const app = express();
const PORT = process.env.PORT || 4001;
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
  `);
}
//==============================

// Healthy only if database ans too.
app.get("/health", (req, res) => {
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

//Set up first table
createTables()
  .then(() => {
    app.listen(PORT, () => console.log(`notification-svc listening on port ${PORT}`));
  })
  .catch((err) => {
    console.error("Could not set up the database:", err.message);
    process.exit(1);
  });