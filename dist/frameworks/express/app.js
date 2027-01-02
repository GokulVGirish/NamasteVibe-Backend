"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.io = void 0;
const express_1 = __importDefault(require("express"));
const dotenv_1 = __importDefault(require("dotenv"));
const cors_1 = __importDefault(require("cors"));
const http_1 = __importDefault(require("http"));
const socket_1 = __importDefault(require("../websocket/socket"));
const reports_1 = require("../websocket/reports");
dotenv_1.default.config();
const app = (0, express_1.default)();
const server = http_1.default.createServer(app);
exports.io = (0, socket_1.default)(server);
app.use((0, cors_1.default)({
    origin: process.env.ORIGIN,
    methods: "GET,POST,PUT,DELETE,OPTIONS,PATCH",
    allowedHeaders: "Content-Type,Authorization",
    credentials: true,
}));
app.get("/health/live", (_req, res) => {
    res.set("Cache-Control", "no-store").sendStatus(200);
});
app.get("/health/ready", async (_req, res) => {
    res.set("Cache-Control", "no-store");
    // Share concurrent probes so a database outage cannot pile up queries.
    try {
        readiness ?? (readiness = (0, reports_1.suspendedGuests)(["health-probe"]).finally(() => {
            readiness = undefined;
        }));
        await readiness;
        res.sendStatus(200);
    }
    catch {
        res.sendStatus(503);
    }
});
let readiness;
exports.default = server;
