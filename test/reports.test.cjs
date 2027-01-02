const test = require("node:test");
const assert = require("node:assert/strict");
const { ObjectId } = require("mongodb");
const review = require("../scripts/reports.cjs");

test("readiness follows admission policy while liveness stays available", async t => {
  const original = { ...process.env };
  process.env.MONGODB_URI = "";
  process.env.NODE_ENV = "test";
  process.env.GUEST_SESSION_SECRET = "local-health-test-secret-for-tests-only";
  const { default: server, io } = require("../dist/frameworks/express/app");
  t.after(async () => {
    await io.close();
    process.env = original;
  });
  server.listen(0, "127.0.0.1");
  await require("node:events").once(server, "listening");
  const check = async (endpoint, status) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/health/${endpoint}`);
    assert.equal(response.status, status);
    assert.equal(response.headers.get("cache-control"), "no-store");
    await response.text();
  };
  await check("ready", 200);
  process.env.NODE_ENV = "production";
  await check("ready", 503);
  await check("live", 200);
  process.env.NODE_ENV = "test";
  await check("ready", 200);
});

test("24-hour suspension requires a pending report with a guest key", async () => {
  const start = Date.now();
  const id = new ObjectId();
  const collection = {
    async updateOne(filter, update) {
      assert.deepEqual(filter._id, id);
      assert.deepEqual(filter.reviewedAt, { $exists: false });
      assert.match("a".repeat(64), filter.subjectKey);
      assert.equal(update.$set.status, "suspended");
      const expiry = update.$set.suspendedUntil.getTime();
      assert.ok(expiry >= start + 86400000 && expiry <= Date.now() + 86400000);
      return { acknowledged: true, matchedCount: 1 };
    },
  };
  assert.equal(await review(collection, ["suspend24h", id.toHexString()]), "suspended");
  collection.updateOne = async () => ({ acknowledged: true, matchedCount: 0 });
  await assert.rejects(review(collection, ["suspend24h", id.toHexString()]), /unavailable/);
});

test("focused queues retain pending and subject filters across pages", async () => {
  const id = new ObjectId();
  const filters = [];
  const collection = {
    async findOne(query, options) {
      assert.deepEqual(query, { _id: id });
      assert.deepEqual(options.projection, { subject: 1 });
      return { subject: "session-a" };
    },
    find(filter) { filters.push(filter); return this; },
    sort() { return this; },
    limit() { return this; },
    toArray() { return []; },
  };
  await review(collection, ["child-safety"]);
  await review(collection, ["related", id.toHexString(), "123-" + id.toHexString()]);
  assert.deepEqual(filters[0], { reviewedAt: { $exists: false }, reason: "child-safety" });
  assert.equal(filters[1].subject, "session-a");
  assert.deepEqual(filters[1].reviewedAt, { $exists: false });
  assert.equal(filters[1].$or.length, 2);
  await assert.rejects(review(collection, ["related", "bad"]), /Use list/);
  collection.findOne = async () => null;
  await assert.rejects(review(collection, ["related", id.toHexString()]), /Report unavailable/);
  assert.equal(filters.length, 2);
});

test("pending reports exclude reporter IDs and limit results", async () => {
  const id = new ObjectId();
  const collection = {
    find(filter, { projection }) {
      assert.deepEqual(filter, { reviewedAt: { $exists: false } });
      assert.deepEqual(projection, { reason: 1, createdAt: 1, subject: 1 });
      return this;
    },
    sort(order) { assert.equal(order.createdAt, 1); return this; },
    limit(count) { assert.equal(count, 26); return this; },
    toArray() { return [{ _id: id, reason: "spam" }]; },
  };
  assert.deepEqual(await review(collection, ["list"]), { reports: [{ id: id.toHexString(), reason: "spam" }], next: null });
});

test("pagination resumes after the last displayed ID even if that report was reviewed", async () => {
  const createdAt = new Date();
  const rows = Array.from({ length: 26 }, () => ({ _id: new ObjectId(), createdAt }));
  const collection = {
    find(filter) {
      assert.deepEqual(filter.reviewedAt, { $exists: false });
      if (filter.$or) {
        assert.deepEqual(filter.$or, [
          { createdAt: { $gt: createdAt } },
          { createdAt, _id: { $gt: rows[24]._id } },
        ]);
      }
      this.rows = filter.$or ? rows.slice(25) : rows;
      return this;
    },
    sort(order) { assert.deepEqual(order, { createdAt: 1, _id: 1 }); return this; },
    limit() { return this; },
    toArray() { return this.rows; },
  };
  const first = await review(collection, ["list"]);
  assert.equal(first.reports.length, 25);
  const second = await review(collection, ["list", first.next]);
  assert.equal(second.reports[0].id, rows[25]._id.toHexString());
  assert.equal(second.next, null);
  await assert.rejects(review(collection, ["list", "invalid"]), /Use list/);
});

test("only pending reports can be resolved or dismissed", async () => {
  const id = new ObjectId().toHexString();
  const collection = {
    updateOne(filter, update) {
      assert.equal(filter._id.toHexString(), id);
      assert.deepEqual(filter.reviewedAt, { $exists: false });
      assert.equal(update.$currentDate.reviewedAt, true);
      assert.equal(update.$set.status, "resolved");
      return { acknowledged: true, matchedCount: 1 };
    },
  };
  assert.equal(await review(collection, ["resolve", id]), "resolved");
  collection.updateOne = () => ({ acknowledged: true, matchedCount: 0 });
  await assert.rejects(review(collection, ["dismiss", id]), /already reviewed/);
  await assert.rejects(review(collection, ["resolve", "bad"]), /Use list/);
  await assert.rejects(review(collection, ["delete", id]), /Use list/);
});
