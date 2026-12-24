"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.reasons = void 0;
exports.closeReportStore = closeReportStore;
exports.suspendedGuests = suspendedGuests;
exports.saveReport = saveReport;
const mongodb_1 = require("mongodb");
exports.reasons = ["spam", "harassment", "sexual-content", "child-safety", "other"];
let client;
async function closeReportStore() {
    const current = client;
    client = undefined;
    await current?.close();
}
function reports() {
    const uri = process.env.MONGODB_URI;
    if (!uri)
        throw new Error("Report storage unavailable");
    client ?? (client = new mongodb_1.MongoClient(uri, { serverSelectionTimeoutMS: 3000 }));
    return client.db().collection("reports");
}
async function suspendedGuests(keys) {
    if (!process.env.MONGODB_URI && process.env.NODE_ENV !== "production")
        return [];
    return reports().distinct("subjectKey", {
        subjectKey: { $in: keys }, suspendedUntil: { $gt: new Date() },
    }, { maxTimeMS: 3000 });
}
async function saveReport(report) {
    const result = await reports().insertOne(report);
    if (!result.acknowledged)
        throw new Error("Unconfirmed report");
}
