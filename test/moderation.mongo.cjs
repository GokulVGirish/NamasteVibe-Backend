const test = require("node:test");
const assert = require("node:assert/strict");
const { MongoMemoryServer } = require("mongodb-memory-server-core");
const { MongoClient } = require("mongodb");
const { createServer } = require("node:http");
const { once } = require("node:events");
const { io: connect } = require("socket.io-client");
const initializeSocket = require("../dist/frameworks/websocket/socket").default;
const { closeReportStore } = require("../dist/frameworks/websocket/reports");
const review = require("../scripts/reports.cjs");

test("report, suspend, deny reconnect and restore access after expiry", { timeout: 180000 }, async t => {
  const mongo = await MongoMemoryServer.create({ instance: { ip: "127.0.0.1", launchTimeout: 60000 } });
  // Never point this test at an existing reports collection.
  process.env.MONGODB_URI = mongo.getUri("moderation_test");
  process.env.NODE_ENV = "test";
  process.env.GUEST_SESSION_SECRET = "temporary-test-key-for-moderation-only";
  const database = new MongoClient(process.env.MONGODB_URI);
  const reports = database.db().collection("reports");
  const server = createServer();
  const io = initializeSocket(server, undefined, undefined, undefined, 100);
  const clients = [];
  t.after(async () => {
    clients.forEach(client => client.disconnect());
    await io.close();
    await closeReportStore();
    await database.close();
    await mongo.stop();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");

  function join(cookie) {
    const client = connect(`http://127.0.0.1:${server.address().port}`, {
      transports: ["websocket"], reconnection: false, timeout: 5000,
      extraHeaders: cookie ? { Cookie: cookie } : {},
    });
    clients.push(client);
    return client;
  }
  const reporter = join();
  await once(reporter, "user_id");
  const headers = once(io.engine, "initial_headers");
  const subject = join();
  const [id] = await once(subject, "user_id");
  const cookie = (await headers)[0]["set-cookie"].split(";")[0];
  const matched = once(reporter, "match_found");
  reporter.emit("find_match", { mode: "text" });
  subject.emit("find_match", { mode: "text" });
  await matched;
  assert.equal(await reporter.timeout(5000).emitWithAck("report", { to: id, reason: "spam" }), "saved");
  const { reports: [record] } = await review(reports, ["list"]);
  assert.equal(record.subject, id);
  assert.equal(record.subjectKey, undefined);
  const disconnected = once(subject, "disconnect");
  assert.equal(await review(reports, ["suspend24h", record.id]), "suspended");
  await disconnected;
  const [error] = await once(join(cookie), "connect_error");
  assert.equal(error.message, "guest-suspended");
  await reports.updateOne({ subject: id }, { $set: { suspendedUntil: new Date(0) } });
  await once(join(cookie), "user_id");
});
