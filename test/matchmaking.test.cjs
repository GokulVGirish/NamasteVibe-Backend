const test = require("node:test");
const assert = require("node:assert/strict");
const { createServer } = require("node:http");
const { once } = require("node:events");
const { io: connect } = require("socket.io-client");
const initializeSocket = require("../dist/frameworks/websocket/socket").default;

// Keep tests independent of the relay configured on a developer's machine.
delete process.env.TURN_URLS;
delete process.env.TURN_SHARED_SECRET;

async function setup(t, now, storeReport, check = async () => [], interval) {
  const server = createServer();
  const io = initializeSocket(server, now, storeReport, check, interval);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => io.close());

  return async (cookie, transport = "websocket") => {
    let issued;
    io.engine.once("initial_headers", headers => { issued = headers["set-cookie"]; });
    const socket = connect(`http://127.0.0.1:${server.address().port}`, {
      transports: [transport],
      extraHeaders: cookie ? { Cookie: cookie } : {},
      reconnection: false,
    });
    t.after(() => socket.disconnect());
    const id = await new Promise((resolve, reject) => {
      socket.once("connect_error", reject);
      socket.once("user_id", resolve);
    });
    const peer = io.sockets.sockets.get(socket.id);
    return { socket, id, peer, issued };
  };
}

test("signed guest cookies survive reconnects without reusing public IDs", { timeout: 5000 }, async (t) => {
  const join = await setup(t);
  const first = await join(undefined, "polling");
  assert.match(first.issued, /HttpOnly; SameSite=Lax/);
  const cookie = first.issued.split(";")[0];
  const guest = first.peer.data.guestId;
  assert.match(guest, /^[a-f0-9]{32}$/);
  assert.notEqual(first.id, guest);
  first.socket.disconnect();
  const second = await join(cookie);
  assert.equal(second.peer.data.guestId, guest);
  assert.equal(second.issued, undefined);
  assert.notEqual(second.id, first.id);
  const changed = await join(cookie.slice(0, -1) + (cookie.endsWith("A") ? "B" : "A"));
  assert.notEqual(changed.peer.data.guestId, guest);
  assert.ok(changed.issued);
});

test("reports require a current match and store only approved fields once", { timeout: 5000 }, async (t) => {
  const records = [];
  const join = await setup(t, undefined, async record => records.push(record));
  const a = await join();
  const b = await join();
  const report = (reason, to = b.id) => a.socket.emitWithAck("report", { to, reason, reporter: "fake", message: "private" });
  assert.equal(await report("spam"), "invalid");
  await search(a);
  await expectMatch(a, b);
  assert.equal(await report("spam", a.id), "invalid");
  assert.equal(await report("unknown"), "invalid");
  assert.equal(await report("spam"), "saved");
  assert.equal(await report("spam"), "duplicate");
  assert.deepEqual(records, [{ reporter: a.id, subject: b.id, subjectKey: b.peer.data.moderationKey, reason: "spam", createdAt: records[0].createdAt }]);
});

test("suspension disconnects active guests and denies reconnects until lifted", { timeout: 5000 }, async t => {
  const suspended = new Set();
  const join = await setup(t, undefined, undefined, async keys => keys.filter(k => suspended.has(k)), 30);
  const a = await join();
  const cookie = a.issued.split(";")[0];
  const notice = once(a.socket, "guest-suspended");
  const ended = once(a.socket, "disconnect");
  suspended.add(a.peer.data.moderationKey);
  await notice;
  await ended;
  await assert.rejects(join(cookie), /guest-suspended/);
  await join();
  suspended.clear();
  const returning = await join(cookie);
  assert.equal(returning.peer.data.guestId, a.peer.data.guestId);
});

test("failed moderation checks deny new connections", { timeout: 5000 }, async t => {
  const join = await setup(t, undefined, undefined, async () => { throw Error(); });
  await assert.rejects(join(), /moderation-unavailable/);
});

test("failed report writes allow retry after cooldown", { timeout: 5000 }, async (t) => {
  let time = 0;
  const join = await setup(t, () => time, async () => { if (!time) throw Error(); });
  const a = await join();
  const b = await join();
  await search(a);
  await expectMatch(a, b);
  const report = () => a.socket.emitWithAck("report", { to: b.id, reason: "spam" });
  assert.equal(await report(), "unavailable");
  assert.equal(await report(), "limited");
  time = 10000;
  assert.equal(await report(), "saved");
});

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
  sender.socket.emit("offer", { to, offer: { type: "answer", sdp: "v=0" } });
  sender.socket.emit("answer", { to, answer: { type: "answer", sdp: " " } });
  sender.socket.emit("candidate", { to, candidate: { candidate: "ice", sdpMLineIndex: -1 } });
  sender.socket.emit("offer", { to, from: "fake", offer: { type: "offer", sdp: "v=0" } });
  sender.socket.emit("candidate", { to, from: "fake", candidate: { candidate: "ice" } });
  sender.socket.emit("answer", { to, answer: { type: "answer", sdp: "v=0" } });
  // Flush both directions in packet order without relying on sleeps.
  const processed = once(sender.peer, "typing");
  sender.socket.emit("typing", to);
  await processed;
  const flushed = once(recipient.socket, "test-flush");
  recipient.peer.emit("test-flush");
  await flushed;
  recipient.socket.offAny(collect);
  return events.filter(([name]) => name !== "test-flush" && name !== "online-count");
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
    ["offer", { from: a.id, offer: { type: "offer", sdp: "v=0" } }],
    ["candidate", { from: a.id, to: b.id, candidate: { candidate: "ice" } }],
    ["answer", { answer: { type: "answer", sdp: "v=0" } }],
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

test("message limits slide per sender and typing recovers at 500ms", { timeout: 5000 }, async (t) => {
  let time = 0;
  const join = await setup(t, () => time);
  const a = await join();
  const b = await join();
  await search(a);
  await expectMatch(a, b);
  const send = (from, to) => from.socket.emitWithAck("message", { to: to.id, message: "hi" });
  let messages = 0;
  let typing = 0;
  b.socket.on("message", () => messages++);
  b.socket.on("typing", () => typing++);
  a.socket.emit("typing", b.id);
  assert.equal(await send(a, b), "accepted");
  time = 499;
  a.socket.emit("typing", b.id);
  for (let i = 0; i < 9; i++) assert.equal(await send(a, b), "accepted");
  time = 500;
  const processed = once(a.peer, "typing");
  a.socket.emit("typing", b.id);
  await processed;
  time = 4999;
  assert.equal(await send(a, b), "limited");
  assert.equal(await send(b, a), "accepted");
  time = 5000;
  assert.equal(await send(a, b), "accepted");
  assert.equal(await send(a, b), "limited");
  const flushed = once(b.socket, "test-flush");
  b.peer.emit("test-flush");
  await flushed;
  assert.equal(messages, 11);
  assert.equal(typing, 2);
});

test("rapid Next ends the match immediately and resumes searching automatically", { timeout: 5000 }, async (t) => {
  let time = 0;
  const join = await setup(t, () => time);
  const a = await join();
  const b = await join();
  const c = await join();
  const d = await join();
  await search(a);
  await expectMatch(a, b);
  await search(a, "text", b.id);
  await expectMatch(a, c);
  await search(d);
  time = 1900;
  const delayed = once(a.socket, "search-delay");
  const ended = once(c.socket, "handle-next");
  const matched = once(a.socket, "match_found");
  await search(a, "text", c.id);
  assert.deepEqual(await delayed, [100]);
  await ended;
  assert.deepEqual(await matched, [{ userId: d.id, isMaster: true }]);
});

test("guest blocks survive both reconnects and expire after 30 days", { timeout: 5000 }, async (t) => {
  let time = 0;
  const join = await setup(t, () => time);
  const a = await join();
  const b = await join();
  const cookies = [a, b].map(user => user.issued.split(";")[0]);
  const leave = async user => {
    const done = once(user.peer, "disconnect");
    user.socket.disconnect();
    await done;
  };
  await search(a);
  await expectMatch(a, b);
  assert.equal(await a.socket.emitWithAck("find_match", {
    mode: "text", receiverId: b.id, block: true,
  }), "blocked");
  await leave(a);
  await leave(b);
  const first = await join(cookies[1]);
  const second = await join(cookies[0]);
  await search(first, "video");
  await search(second, "video");
  await expectMatch(first, await join(), "video");
  await expectMatch(second, await join(), "video");
  await leave(first);
  await leave(second);
  time = 30 * 86400000;
  const returning = await join(cookies[0]);
  await search(returning);
  await expectMatch(returning, await join(cookies[1]));
});

test("online count includes a guest until their last tab closes", { timeout: 8000 }, async t => {
  const join = await setup(t);
  const viewer = await join();
  const count = () => once(viewer.socket, "online-count");
  assert.deepEqual(await count(), [1]);
  const guest = await join();
  assert.deepEqual(await count(), [2]);
  const tab = await join(guest.issued.split(";")[0]);
  assert.deepEqual(await count(), [2]);
  guest.socket.disconnect();
  assert.deepEqual(await count(), [2]);
  tab.socket.disconnect();
  assert.deepEqual(await count(), [1]);
});

test("two tabs with the same guest cookie cannot match", { timeout: 5000 }, async (t) => {
  const join = await setup(t);
  const a = await join();
  const b = await join(a.issued.split(";")[0]);
  await search(a);
  await search(b);
  await expectMatch(a, await join());
  await expectMatch(b, await join());
});

test("blocks survive intervening matches and switching to video", { timeout: 5000 }, async (t) => {
  const join = await setup(t);
  const a = await join();
  const b = await join();
  await search(a);
  await expectMatch(a, b);
  const ended = once(b.socket, "handle-next");
  assert.equal(await a.socket.emitWithAck("find_match", {
    mode: "text", receiverId: b.id, block: true,
  }), "blocked");
  await ended;
  for (const user of [a, b]) {
    if (user === b) await search(b);
    const temporary = await join();
    await expectMatch(user, temporary);
    const left = once(user.socket, "handle-next");
    temporary.socket.disconnect();
    await left;
  }
  await search(b, "video");
  await search(a, "video");
  await expectMatch(b, await join(), "video");
  await expectMatch(a, await join(), "video");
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

test("only video matches receive separate temporary TURN credentials", { timeout: 5000 }, async (t) => {
  process.env.TURN_URLS = "turn:relay.example.org:3478, turns:relay.example.org:5349";
  process.env.TURN_SHARED_SECRET = "test-only";
  t.after(() => {
    delete process.env.TURN_URLS;
    delete process.env.TURN_SHARED_SECRET;
  });
  const join = await setup(t);
  const text = await join();
  await search(text);
  await expectMatch(text, await join());
  const a = await join();
  const b = await join();
  const events = [a, b].map(user => once(user.socket, "match_found"));
  await search(a, "video");
  await search(b, "video");
  for (const [i, user] of [a, b].entries()) {
    const [{ relay }] = await events[i];
    assert.equal(relay.urls.length, 2);
    const [expiry, id] = relay.username.split(":");
    assert.equal(id, user.id);
    assert.ok(Math.abs(Number(expiry) - Date.now() / 1000 - 3600) < 6);
    assert.equal(relay.credential, require("node:crypto").createHmac("sha1", "test-only")
      .update(relay.username).digest("base64"));
  }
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
