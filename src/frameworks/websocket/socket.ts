import { Server as SocketIoServer, Socket } from "socket.io";
import { Server as HttpServer } from "http";
import { v4 as uuidv4 } from "uuid";
import Queue from "./queue";
import { reasons, saveReport } from "./reports";
import { createHmac } from "node:crypto";

function relayFor(id: string) {
  const secret = process.env.TURN_SHARED_SECRET;
  const urls = process.env.TURN_URLS?.split(",").map(url => url.trim()).filter(Boolean);
  if (!secret || !urls?.length || !urls.every(url => /^turns?:[^\s]+$/i.test(url))) return {};
  const username = `${Math.floor(Date.now() / 1000) + 3600}:${id}`;
  const credential = createHmac("sha1", secret).update(username).digest("base64");
  return { relay: { urls, username, credential } };
}

const initializeSocket = (server: HttpServer, now = () => performance.now(), storeReport = saveReport) => {
  const onlineUsers: Record<string, string> = Object.create(null);
  const queues = { text: new Queue(), video: new Queue() };
  const partners = new Map<string, string>();
  const previous = new Map<string, string>();
  const blocks = new Map<string, Set<string>>();
  const io = new SocketIoServer(server, {
    cors: {
      origin: process.env.ORIGIN,
      methods: ["GET", "POST"],
    },
  });

  io.on("connection", (socket: Socket) => {
    
    const userId = uuidv4();
    const blocked = new Set<string>();
    let reportAllowedAt = 0;
    const reported = new Set<string>();
    socket.on("report", async (data, ack) => {
      if (typeof ack !== "function") return;
      const subject = partners.get(userId);
      if (!subject || subject !== data?.to || !reasons.includes(data?.reason)) return ack("invalid");
      if (reported.has(subject)) return ack("duplicate");
      if (now() < reportAllowedAt || reported.size >= 100) return ack("limited");
      reportAllowedAt = now() + 10000;
      reported.add(subject);
      try {
        await storeReport({ reporter: userId, subject, reason: data.reason, createdAt: new Date() });
      } catch {
        reported.delete(subject);
        return ack("unavailable");
      }
      ack("saved");
    });
    blocks.set(userId, blocked);
    onlineUsers[userId] = socket.id;
    socket.emit("user_id", userId);

    const messages: number[] = [];
    let typingAllowedAt = 0;
    let nextAllowedAt = 0;
    let pendingSearch: NodeJS.Timeout | undefined;

    const leaveQueue = () => {
      clearTimeout(pendingSearch);
      pendingSearch = undefined;
      queues.text.remove(userId);
      queues.video.remove(userId);
    };

    const endMatch = () => {
      const partner = partners.get(userId);
      if (!partner) return;
      partners.delete(userId);
      partners.delete(partner);
      previous.set(userId, partner);
      previous.set(partner, userId);
      io.to(onlineUsers[partner]).emit("handle-next");
    };

    const search = (mode: keyof typeof queues) => {
      pendingSearch = undefined;
      const queue = queues[mode];

      const match = queue.find(
        (id) => !blocked.has(id) && previous.get(userId) !== id && previous.get(id) !== userId
      );
      if (!match) {
        queue.enqueue(userId);
        return;
      }
      queue.remove(match);
      partners.set(userId, match);
      partners.set(match, userId);
      const config = (id: string) => mode === "video" ? relayFor(id) : {};
      socket.emit("match_found", { userId: match, isMaster: true, ...config(userId) });
      io.to(onlineUsers[match]).emit("match_found", { userId, isMaster: false, ...config(match) });
    };

    socket.on("find_match", (data, ack) => {
      const mode: unknown = data?.mode;
      if (mode !== "text" && mode !== "video") return;
      const partner = partners.get(userId);
      if (partner && partner !== data.receiverId) return;
      if (pendingSearch || queues[mode].find((id) => id === userId)) return;
      leaveQueue();
      if (partner) {
        if (data.block === true) {
          blocked.add(partner);
          blocks.get(partner)?.add(userId);
          if (typeof ack === "function") ack("blocked");
        }
        // Always let people exit immediately. Only delay the next search.
        endMatch();
        const time = now();
        const delay = Math.max(0, Math.ceil(nextAllowedAt - time));
        nextAllowedAt = time + delay + 2000;
        if (delay) {
          socket.emit("search-delay", delay);
          pendingSearch = setTimeout(() => search(mode), delay);
          return;
        }
      }
      search(mode);
    });

    const activePartner = (to: unknown) => {
      const partner = partners.get(userId);
      if (!partner || partner !== to) return;
      return io.sockets.sockets.get(onlineUsers[partner]);
    };

    socket.on("candidate", (data) => {
      const ice = data?.candidate;
      if (typeof ice?.candidate !== "string" || ice.candidate.length > 4096) return;
      if (ice.sdpMid != null && typeof ice.sdpMid !== "string") return;
      if (ice.sdpMLineIndex != null && (!Number.isInteger(ice.sdpMLineIndex) || ice.sdpMLineIndex < 0)) return;
      activePartner(data?.to)?.emit("candidate", {
        candidate: data.candidate,
        from: userId,
        to: data.to,
      });
    });
    socket.on("offer", (data) => {
      if (!validDescription(data?.offer, "offer")) return;
      activePartner(data?.to)?.emit("offer", { offer: data.offer, from: userId });
    });
    socket.on("answer", (data) => {
      if (!validDescription(data?.answer, "answer")) return;
      activePartner(data?.to)?.emit("answer", { answer: data.answer });
    });
    socket.on("message", (data, ack) => {
      const reply = (status: string) => {
        if (typeof ack === "function") ack(status);
      };
      const message = data?.message;
      // Match HTML maxLength, which counts UTF-16 code units.
      if (typeof message !== "string" || message.length > 2000 || !message.trim()) return reply("invalid");
      const recipient = activePartner(data.to);
      if (!recipient) return reply("unmatched");
      const time = now();
      while (messages.length && messages[0] <= time - 5000) messages.shift();
      if (messages.length >= 10) return reply("limited");
      messages.push(time);
      recipient.emit("message", message);
      reply("accepted");
    });
    socket.on("typing", (to) => {
      const recipient = activePartner(to);
      const time = now();
      if (!recipient || time < typingAllowedAt) return;
      typingAllowedAt = time + 500;
      recipient.emit("typing");
    });
    socket.on("assist-partner", () => {
      leaveQueue();
      endMatch();
    });

    socket.on("disconnect", () => {
      endMatch();
      previous.delete(userId);
      for (const id of blocked) blocks.get(id)?.delete(userId);
      blocks.delete(userId);
      delete onlineUsers[userId];
      leaveQueue();
    });
  });
  return io;
};

function validDescription(value: unknown, type: "offer" | "answer") {
  return !!value && typeof value === "object" && "type" in value && value.type === type &&
    "sdp" in value && typeof value.sdp === "string" &&
    value.sdp.length <= 65536 && value.sdp.trim().length > 0;
}

export default initializeSocket;
