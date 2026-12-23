"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.reasons = void 0;
exports.saveReport = saveReport;
const mongodb_1 = require("mongodb");
exports.reasons = ["spam", "harassment", "sexual-content", "child-safety", "other"];
let client;
async function saveReport(report) {
    const uri = process.env.MONGODB_URI;
    if (!uri)
        throw new Error("Report storage unavailable");
    client ?? (client = new mongodb_1.MongoClient(uri, { serverSelectionTimeoutMS: 3000 }));
    const result = await client.db().collection("reports").insertOne(report);
    if (!result.acknowledged)
        throw new Error("Unconfirmed report");
}
