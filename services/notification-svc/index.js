import express from "express";

const app = express();
const PORT = process.env.PORT || 4001;

app.get("/health", (req, res) => {
  res.json({ status: "ok", service: "notification-svc" });
});

app.get("/", (req, res) => {
  res.json({ message: "Hello! from notification-svc" });
});

app.listen(PORT, () => {
  console.log(`notification-svc listening on port ${PORT}`);
});