import { Server as SocketIoServer, Socket } from "socket.io";
import { Server as HttpServer } from "http";
import { v4 as uuidv4 } from "uuid";
import Queue from "./queue";

const initializeSocket = (server: HttpServer) => {
  const onlineUsers: Record<string, string> = Object.create(null);
  const queue = new Queue();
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

    socket.on("find_match", (data) => {
      // The first waiting user would otherwise be matched with themselves.
      if (queue.peek() === userId) return;

      if (data?.receiverId) {
        const receiverSocketId = onlineUsers[data.receiverId];
        if (receiverSocketId) {
          io.to(receiverSocketId).emit("handle-next");
        }
      }

      if (!queue.isEmpty()) {
        const matchedUserId = queue.dequeue();
        if (matchedUserId) {
          const matchedSocketId = onlineUsers[matchedUserId];
          if (matchedSocketId) {
            socket.emit("match_found", {
              userId: matchedUserId,
              isMaster: true,
            });
            io.to(matchedSocketId).emit("match_found", {
              userId,
              isMaster: false,
            });
          }
        }
      } else {
        queue.enqueue(userId);
      }
    });
    socket.on("candidate", ({ from, to, candidate }) => {
      const receiver = onlineUsers[to];
      io.to(receiver).emit("candidate", { candidate, from, to });
    });
    socket.on("offer", ({ from, to, offer }) => {
      const receiver = onlineUsers[to];
      io.to(receiver).emit("offer", { offer, from });
    });
    socket.on("answer", ({ to, answer }) => {
      const receiver = onlineUsers[to];
      io.to(receiver).emit("answer", { answer });
    });
    socket.on("message", ({ message, to }) => {
      const receiver = onlineUsers[to];
      io.to(receiver).emit("message", message);
    });
    socket.on("typing", (to) => {
      const receiver = onlineUsers[to];
      if (receiver) io.to(receiver).emit("typing");
    });
    socket.on("assist-partner", (to) => {
      const receiver = onlineUsers[to];
      if (receiver) io.to(receiver).emit("handle-next");
    });

    socket.on("disconnect", () => {
      delete onlineUsers[userId];
      queue.remove(userId);
    });
  });
  return io;
};

export default initializeSocket;
