"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const socket_io_1 = require("socket.io");
const uuid_1 = require("uuid");
const queue_1 = __importDefault(require("./queue"));
const initializeSocket = (server) => {
    const onlineUsers = Object.create(null);
    const queues = { text: new queue_1.default(), video: new queue_1.default() };
    const io = new socket_io_1.Server(server, {
        cors: {
            origin: process.env.ORIGIN,
            methods: ["GET", "POST"],
        },
    });
    io.on("connection", (socket) => {
        const userId = (0, uuid_1.v4)();
        onlineUsers[userId] = socket.id;
        socket.emit("user_id", userId);
        const leaveQueue = () => {
            queues.text.remove(userId);
            queues.video.remove(userId);
        };
        socket.on("find_match", (data) => {
            const mode = data?.mode;
            if (mode !== "text" && mode !== "video")
                return;
            const queue = queues[mode];
            // The first waiting user would otherwise be matched with themselves.
            if (queue.peek() === userId)
                return;
            leaveQueue();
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
            }
            else {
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
            if (receiver)
                io.to(receiver).emit("typing");
        });
        socket.on("assist-partner", (to) => {
            leaveQueue();
            const receiver = onlineUsers[to];
            if (receiver)
                io.to(receiver).emit("handle-next");
        });
        socket.on("disconnect", () => {
            delete onlineUsers[userId];
            leaveQueue();
        });
    });
    return io;
};
exports.default = initializeSocket;
