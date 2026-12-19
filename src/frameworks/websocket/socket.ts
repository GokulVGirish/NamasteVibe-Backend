import { Server as SocketIoServer, Socket } from "socket.io";
import { Server as HttpServer } from "http";
import { v4 as uuidv4 } from "uuid";
import Queue from "./queue";

const initializeSocket = (server: HttpServer) => {
  const onlineUsers: Record<string, string> = Object.create(null);
  const queues = { text: new Queue(), video: new Queue() };
  const partners = new Map<string, string>();
  const previous = new Map<string, string>();
  const io = new SocketIoServer(server, {
    cors: {
      origin: process.env.ORIGIN,
      methods: ["GET", "POST"],
    },
  });

  io.on("connection", (socket: Socket) => {
    
    const userId = uuidv4();
    onlineUsers[userId] = socket.id;
    socket.emit("user_id", userId);

    const leaveQueue = () => {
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

    socket.on("find_match", (data) => {
      const mode: unknown = data?.mode;
      if (mode !== "text" && mode !== "video") return;
      const queue = queues[mode];
      // Ignore duplicate searches and delayed Next events from an older match.
      if (partners.has(userId) && partners.get(userId) !== data.receiverId) return;
      if (queue.find((id) => id === userId)) return;
      endMatch();
      leaveQueue();

      const match = queue.find(
        (id) => previous.get(userId) !== id && previous.get(id) !== userId
      );
      if (!match) {
        queue.enqueue(userId);
        return;
      }
      queue.remove(match);
      partners.set(userId, match);
      partners.set(match, userId);
      socket.emit("match_found", { userId: match, isMaster: true });
      io.to(onlineUsers[match]).emit("match_found", { userId, isMaster: false });
    });

    const activePartner = (to: unknown) => {
      const partner = partners.get(userId);
      if (!partner || partner !== to) return;
      return io.sockets.sockets.get(onlineUsers[partner]);
    };

    socket.on("candidate", (data) => {
      activePartner(data?.to)?.emit("candidate", {
        candidate: data.candidate,
        from: userId,
        to: data.to,
      });
    });
    socket.on("offer", (data) => {
      activePartner(data?.to)?.emit("offer", { offer: data.offer, from: userId });
    });
    socket.on("answer", (data) => {
      activePartner(data?.to)?.emit("answer", { answer: data.answer });
    });
    socket.on("message", (data) => {
      const message = data?.message;
      // Match HTML maxLength, which counts UTF-16 code units.
      if (typeof message !== "string" || message.length > 2000 || !message.trim()) return;
      activePartner(data.to)?.emit("message", message);
    });
    socket.on("typing", (to) => {
      activePartner(to)?.emit("typing");
    });
    socket.on("assist-partner", () => {
      leaveQueue();
      endMatch();
    });

    socket.on("disconnect", () => {
      endMatch();
      previous.delete(userId);
      delete onlineUsers[userId];
      leaveQueue();
    });
  });
  return io;
};

export default initializeSocket;
