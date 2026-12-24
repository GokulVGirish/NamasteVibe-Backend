import { MongoClient } from "mongodb";

export const reasons = ["spam", "harassment", "sexual-content", "child-safety", "other"] as const;

type Report = {
  reporter: string;
  subject: string;
  subjectKey: string;
  reason: typeof reasons[number];
  createdAt: Date;
};

let client: MongoClient | undefined;

export async function closeReportStore() {
  const current = client;
  client = undefined;
  await current?.close();
}

function reports() {
  const uri = process.env.MONGODB_URI;
  if (!uri) throw new Error("Report storage unavailable");
  client ??= new MongoClient(uri, { serverSelectionTimeoutMS: 3000 });
  return client.db().collection<Report & { suspendedUntil?: Date }>("reports");
}

export async function suspendedGuests(keys: string[]): Promise<string[]> {
  if (!process.env.MONGODB_URI && process.env.NODE_ENV !== "production") return [];
  return reports().distinct("subjectKey", {
    subjectKey: { $in: keys }, suspendedUntil: { $gt: new Date() },
  }, { maxTimeMS: 3000 });
}

export async function saveReport(report: Report) {
  const result = await reports().insertOne(report);
  if (!result.acknowledged) throw new Error("Unconfirmed report");
}
