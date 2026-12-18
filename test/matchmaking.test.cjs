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

async function search(user) {
  // Wait for server processing before sending events from a different client.
  const received = once(user.peer, "find_match");
  user.socket.emit("find_match");
  await received;
}

async function expectMatch(first, second) {
  const a = once(first.socket, "match_found");
  const b = once(second.socket, "match_found");
  await search(second);
  assert.deepEqual(await a, [{ userId: second.id, isMaster: false }]);
  assert.deepEqual(await b, [{ userId: first.id, isMaster: true }]);
}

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
