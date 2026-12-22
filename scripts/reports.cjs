const { MongoClient, ObjectId } = require("mongodb");

// Existing reports have no status until a moderator reviews them.
const pending = { reviewedAt: { $exists: false } };

async function review(collection, args) {
  const [action, id] = args;
  if (action === "list" && args.length === 1) {
    const rows = await collection.find(pending, {
      projection: { reason: 1, createdAt: 1, subject: 1 },
    }).sort({ createdAt: 1, _id: 1 }).limit(25).toArray();
    return rows.map(({ _id, ...fields }) => ({ id: _id.toHexString(), ...fields }));
  }
  if (args.length !== 2 || !["resolve", "dismiss"].includes(action) ||
      !/^[a-f0-9]{24}$/i.test(id)) {
    throw new Error("Use list, resolve <id> or dismiss <id>");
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
    if (Array.isArray(result)) console.table(result);
    else console.log("Report", result);
  } finally {
    await client.close();
  }
}

if (require.main === module) {
  main().catch((error) => {
    const safe = ["Use list, resolve <id> or dismiss <id>", "Write unconfirmed", "Missing or already reviewed"];
    console.error(safe.includes(error.message) ? error.message : "Check moderator database access.");
    process.exitCode = 1;
  });
}

module.exports = review;
