const { MongoClient, ObjectId } = require("mongodb");

// Existing reports have no status until a moderator reviews them.
const pending = { reviewedAt: { $exists: false } };
const usage = "Use list [cursor], child-safety [cursor], related <report-id> [cursor], resolve <id>, dismiss <id> or suspend24h <id>";
const pageSize = 25;

async function review(collection, args) {
  const [action, id] = args;
  if (["list", "child-safety", "related"].includes(action)) {
    const offset = action === "related" ? 2 : 1;
    if (args.length < offset || args.length > offset + 1) throw new Error(usage);
    const filter = { ...pending };
    if (action === "child-safety") filter.reason = "child-safety";
    if (action === "related") {
      if (!/^[a-f0-9]{24}$/i.test(id)) throw new Error(usage);
      const anchor = await collection.findOne(
        { _id: new ObjectId(id) }, { projection: { subject: 1 } }
      );
      if (typeof anchor?.subject !== "string" || !anchor.subject) throw new Error("Report unavailable");
      filter.subject = anchor.subject;
    }
    if (args.length > offset) {
      const cursor = /^(\d{1,15})-([a-f0-9]{24})$/i.exec(args[offset]);
      if (!cursor) throw new Error(usage);
      const createdAt = new Date(Number(cursor[1]));
      filter.$or = [
        { createdAt: { $gt: createdAt } },
        { createdAt, _id: { $gt: new ObjectId(cursor[2]) } },
      ];
    }
    const rows = await collection.find(filter, {
      projection: { reason: 1, createdAt: 1, subject: 1 },
    }).sort({ createdAt: 1, _id: 1 }).limit(pageSize + 1).toArray();
    const reports = rows.slice(0, pageSize).map(({ _id, ...fields }) => ({ id: _id.toHexString(), ...fields }));
    const last = reports[pageSize - 1];
    const next = rows.length > pageSize ? `${last.createdAt.getTime()}-${last.id}` : null;
    return { reports, next };
  }
  if (args.length !== 2 || !["resolve", "dismiss", "suspend24h"].includes(action) ||
      !/^[a-f0-9]{24}$/i.test(id)) {
    throw new Error(usage);
  }
  const suspend = action === "suspend24h";
  const status = suspend ? "suspended" : action === "resolve" ? "resolved" : "dismissed";
  const filter = { _id: new ObjectId(id), ...pending };
  const fields = { status };
  if (suspend) {
    filter.subjectKey = /^[a-f0-9]{64}$/;
    fields.suspendedUntil = new Date(Date.now() + 86400000);
  }
  const result = await collection.updateOne(
    filter,
    { $set: fields, $currentDate: { reviewedAt: true } }
  );
  if (!result.acknowledged) throw new Error("Write unconfirmed");
  if (!result.matchedCount) throw new Error(suspend ? "Report unavailable" : "Missing or already reviewed");
  return status;
}

async function main() {
  require("dotenv").config();
  const uri = process.env.MODERATOR_MONGODB_URI;
  if (!uri) {
    console.error("Set MODERATOR_MONGODB_URI with moderator database credentials.");
    process.exitCode = 1;
    return;
  }
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
  try {
    const args = process.argv.slice(2);
    const result = await review(client.db().collection("reports"), args);
    if (typeof result === "string") console.log("Report", result);
    else {
      console.table(result.reports);
      const command = args[0] === "related" ? args.slice(0, 2) : [args[0]];
      if (result.next) console.log("Next page: npm run reports --", ...command, result.next);
    }
  } finally {
    await client.close();
  }
}

if (require.main === module) {
  main().catch((error) => {
    const safe = [usage, "Report unavailable", "Write unconfirmed", "Missing or already reviewed"];
    console.error(safe.includes(error.message) ? error.message : "Check moderator database access.");
    process.exitCode = 1;
  });
}

module.exports = review;
