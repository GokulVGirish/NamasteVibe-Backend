import express from "express";
import dotenv from "dotenv";
import cors from "cors";
import http from "http"
import initializeSocket from "../websocket/socket";
import { suspendedGuests } from "../websocket/reports";

dotenv.config();

const app = express();
const server=http.createServer(app)
export const  io=initializeSocket(server)

app.use(
  cors({
    origin: process.env.ORIGIN,
    methods: "GET,POST,PUT,DELETE,OPTIONS,PATCH",
    allowedHeaders: "Content-Type,Authorization",
    credentials: true,
  })
);

app.get("/health/live", (_req, res) => {
  res.set("Cache-Control", "no-store").sendStatus(200);
});

app.get("/health/ready", async (_req, res) => {
  res.set("Cache-Control", "no-store");
  // Share concurrent probes so a database outage cannot pile up queries.
  try {
    readiness ??= suspendedGuests(["health-probe"]).finally(() => {
      readiness = undefined;
    });
    await readiness;
    res.sendStatus(200);
  } catch {
    res.sendStatus(503);
  }
});

let readiness: Promise<string[]> | undefined;

export default server;
