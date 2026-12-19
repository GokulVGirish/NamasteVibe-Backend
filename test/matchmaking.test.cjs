const test = require("node:test");
const assert = require("node:assert/strict");
const { createServer } = require("node:http");
const { once } = require("node:events");
const { io: connect } = require("socket.io-client");
const initializeSocket = require("../dist/frameworks/websocket/socket").default;

async function setup(t) {
  const server = createServer();
  const io = initializeSocket(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => io.close());

  return async () => {
    const socket = connect(`http://127.0.0.1:${server.address().port}`, {
      transports: ["websocket"],
      reconnection: false,
    });
    t.after(() => socket.disconnect());
    const [id] = await once(socket, "user_id");
    const peer = io.sockets.sockets.get(socket.id);
    return { socket, id, peer };
  };
}

async function search(user, mode = "text", receiverId) {
  // Wait for server processing before sending events from a different client.
  const received = once(user.peer, "find_match");
  user.socket.emit("find_match", { mode, receiverId });
  await received;
}

async function expectMatch(first, second, mode = "text") {
  const a = once(first.socket, "match_found");
  const b = once(second.socket, "match_found");
  await search(second, mode);
  assert.deepEqual(await a, [{ userId: second.id, isMaster: false }]);
  assert.deepEqual(await b, [{ userId: first.id, isMaster: true }]);
}

async function relayEvents(sender, recipient) {
  const events = [];
  const collect = (...args) => events.push(args);
  recipient.socket.onAny(collect);
  const to = recipient.id;
  sender.socket.emit("message", null);
  sender.socket.emit("message", { to, message: "  " });
  sender.socket.emit("message", { to, message: "hello" });
  sender.socket.emit("offer", { to, from: "fake", offer: { type: "offer" } });
  sender.socket.emit("candidate", { to, from: "fake", candidate: { candidate: "ice" } });
  sender.socket.emit("answer", { to, answer: { type: "answer" } });
  // Flush both directions in packet order without relying on sleeps.
  const processed = once(sender.peer, "typing");
  sender.socket.emit("typing", to);
  await processed;
  const flushed = once(recipient.socket, "test-flush");
  recipient.peer.emit("test-flush");
  await flushed;
  recipient.socket.offAny(collect);
  return events.filter(([name]) => name !== "test-flush");
}

test("only current partners can exchange chat and signaling events", { timeout: 5000 }, async (t) => {
  const join = await setup(t);
  const a = await join();
  const b = await join();
  const other = await join();
  await search(a, "video");
  await expectMatch(a, b, "video");
  assert.deepEqual(await relayEvents(other, b), []);
  assert.deepEqual(await relayEvents(a, other), []);
  assert.deepEqual(await relayEvents(a, b), [
    ["message", "hello"],
    ["offer", { from: a.id, offer: { type: "offer" } }],
    ["candidate", { from: a.id, to: b.id, candidate: { candidate: "ice" } }],
    ["answer", { answer: { type: "answer" } }],
    ["typing"],
  ]);
  const notified = once(b.socket, "handle-next");
  await search(a, "video", b.id);
  await notified;
  await expectMatch(a, other, "video");
  assert.deepEqual(await relayEvents(a, b), []);
  assert.deepEqual(await relayEvents(b, a), []);
});

test("message length matches the browser limit and preserves Unicode", { timeout: 5000 }, async (t) => {
  const join = await setup(t);
  const a = await join();
  const b = await join();
  await search(a);
  await expectMatch(a, b);
  const limit = "🙏".repeat(1000);
  const received = once(b.socket, "message");
  a.socket.emit("message", { to: b.id, message: limit + "x" });
  a.socket.emit("message", { to: b.id, message: limit });
  assert.deepEqual(await received, [limit]);
});

test("disconnect notifies the partner who can then rematch", { timeout: 5000 }, async (t) => {
  const join = await setup(t);
  const a = await join();
  const b = await join();
  await search(a);
  await expectMatch(a, b);
  const notified = once(a.socket, "handle-next");
  b.socket.disconnect();
  await notified;
  await search(a);
  await expectMatch(a, await join());
});

test("Next keeps both former partners waiting for different users", { timeout: 5000 }, async (t) => {
  const join = await setup(t);
  const a = await join();
  const b = await join();
  await search(a);
  await expectMatch(a, b);
  const notified = once(b.socket, "handle-next");
  await search(a, "text", b.id);
  await notified;
  await search(b);
  await search(b);
  await expectMatch(a, await join());
  await expectMatch(b, await join());
});

test("text and video searches match independently", { timeout: 5000 }, async (t) => {
  const join = await setup(t);
  const text = await join();
  const video = await join();
  await search(text);
  await search(video, "video");
  await expectMatch(text, await join());
  await expectMatch(video, await join(), "video");
});

test("switching modes removes the previous search", { timeout: 5000 }, async (t) => {
  const join = await setup(t);
  const switching = await join();
  await search(switching);
  await search(switching, "video");
  const text = await join();
  await search(text);
  await expectMatch(text, await join());
  await expectMatch(switching, await join(), "video");
});

test("duplicate searches keep one waiting user", { timeout: 5000 }, async (t) => {
  const join = await setup(t);
  const first = await join();
  const second = await join();
  const matches = [];
  first.socket.on("match_found", (match) => matches.push(match));
  await search(first);
  await search(first);
  await expectMatch(first, second);
  assert.equal(matches.length, 1);
});

test("a disconnected user leaves the queue", { timeout: 5000 }, async (t) => {
  const join = await setup(t);
  const leaving = await join();
  await search(leaving);
  const disconnected = once(leaving.peer, "disconnect");
  leaving.socket.disconnect();
  await disconnected;
  const first = await join();
  await search(first);
  await expectMatch(first, await join());
});
