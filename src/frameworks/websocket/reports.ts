import { MongoClient } from "mongodb";

export const reasons = ["spam", "harassment", "sexual-content", "child-safety", "other"] as const;

type Report = {
  reporter: string;
  subject: string;
  reason: typeof reasons[number];
  createdAt: Date;
};

let client: MongoClient | undefined;

export async function saveReport(report: Report) {
  const uri = process.env.MONGODB_URI;
  if (!uri) throw new Error("Report storage unavailable");
  client ??= new MongoClient(uri, { serverSelectionTimeoutMS: 3000 });
  const result = await client.db().collection<Report>("reports").insertOne(report);
  if (!result.acknowledged) throw new Error("Unconfirmed report");
}
