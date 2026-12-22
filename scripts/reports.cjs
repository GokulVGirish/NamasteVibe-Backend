const { MongoClient, ObjectId } = require("mongodb");

// Existing reports have no status until a moderator reviews them.
const pending = { reviewedAt: { $exists: false } };
const usage = "Use list [cursor], resolve <id> or dismiss <id>";
const pageSize = 25;

async function review(collection, args) {
  const [action, id] = args;
  if (action === "list" && args.length <= 2) {
    const filter = { ...pending };
    if (args.length === 2) {
      const cursor = /^(\d{1,15})-([a-f0-9]{24})$/i.exec(id);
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
  if (args.length !== 2 || !["resolve", "dismiss"].includes(action) ||
      !/^[a-f0-9]{24}$/i.test(id)) {
    throw new Error(usage);
  }
  const status = action === "resolve" ? "resolved" : "dismissed";
  const result = await collection.updateOne(
    { _id: new ObjectId(id), ...pending },
    { $set: { status }, $currentDate: { reviewedAt: true } }
  );
  if (!result.acknowledged) throw new Error("Write unconfirmed");
  if (!result.matchedCount) throw new Error("Missing or already reviewed");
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
    const result = await review(client.db().collection("reports"), process.argv.slice(2));
    if (typeof result === "string") console.log("Report", result);
    else {
      console.table(result.reports);
      if (result.next) console.log("Next page: npm run reports -- list", result.next);
    }
  } finally {
    await client.close();
  }
}

if (require.main === module) {
  main().catch((error) => {
    const safe = [usage, "Write unconfirmed", "Missing or already reviewed"];
    console.error(safe.includes(error.message) ? error.message : "Check moderator database access.");
    process.exitCode = 1;
  });
}

module.exports = review;
