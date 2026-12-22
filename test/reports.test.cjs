const test = require("node:test");
const assert = require("node:assert/strict");
const { ObjectId } = require("mongodb");
const review = require("../scripts/reports.cjs");

test("pending reports exclude reporter IDs and limit results", async () => {
  const id = new ObjectId();
  const collection = {
    find(filter, { projection }) {
      assert.deepEqual(filter, { reviewedAt: { $exists: false } });
      assert.deepEqual(projection, { reason: 1, createdAt: 1, subject: 1 });
      return this;
    },
    sort(order) { assert.equal(order.createdAt, 1); return this; },
    limit(count) { assert.equal(count, 25); return this; },
    toArray() { return [{ _id: id, reason: "spam" }]; },
  };
  assert.deepEqual(await review(collection, ["list"]), [{ id: id.toHexString(), reason: "spam" }]);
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
