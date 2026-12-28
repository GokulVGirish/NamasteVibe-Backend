"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const socket_io_1 = require("socket.io");
const uuid_1 = require("uuid");
const queue_1 = __importDefault(require("./queue"));
const reports_1 = require("./reports");
const node_crypto_1 = require("node:crypto");
const node_crypto_2 = require("node:crypto");
function guestIdentity() {
    const production = process.env.NODE_ENV === "production";
    const secret = process.env.GUEST_SESSION_SECRET;
    if ((production || secret !== undefined) && (!secret || secret.length < 32)) {
        throw new Error("Set GUEST_SESSION_SECRET to at least 32 random characters");
    }
    const key = secret ?? (0, node_crypto_2.randomBytes)(32);
    const name = production ? "__Host-nv_guest" : "nv_guest_dev";
    const lifetime = 30 * 24 * 60 * 60;
    const sign = (value) => (0, node_crypto_2.createHmac)("sha256", key).update(value).digest("base64url");
    return (cookies = "") => {
        const token = cookies.split(";").map(part => part.trim())
            .find(part => part.startsWith(name + "="))?.slice(name.length + 1);
        const now = Math.floor(Date.now() / 1000);
        if (token && /^[a-f0-9]{32}\.\d{10}\.[\w-]{43}$/.test(token)) {
            const [id, expiry, signature] = token.split(".");
            const expected = sign(id + "." + expiry);
            if (Number(expiry) > now && (0, node_crypto_2.timingSafeEqual)(Buffer.from(signature), Buffer.from(expected))) {
                return { id };
            }
        }
        const id = (0, node_crypto_2.randomBytes)(16).toString("hex");
        const value = id + "." + (now + lifetime);
        const cookie = `${name}=${value}.${sign(value)}; Max-Age=${lifetime}; Path=/; HttpOnly; SameSite=Lax`;
        return { id, cookie: production ? cookie + "; Secure" : cookie };
    };
}
function relayFor(id) {
    const secret = process.env.TURN_SHARED_SECRET;
    const urls = process.env.TURN_URLS?.split(",").map(url => url.trim()).filter(Boolean);
    if (!secret || !urls?.length || !urls.every(url => /^turns?:[^\s]+$/i.test(url)))
        return {};
    const username = `${Math.floor(Date.now() / 1000) + 3600}:${id}`;
    const credential = (0, node_crypto_2.createHmac)("sha1", secret).update(username).digest("base64");
    return { relay: { urls, username, credential } };
}
const moderationKey = (id) => (0, node_crypto_1.createHash)("sha256").update("moderation:" + id).digest("hex");
const initializeSocket = (server, now = () => performance.now(), storeReport = reports_1.saveReport, checkSuspensions = reports_1.suspendedGuests, reviewInterval = 30000) => {
    const onlineUsers = Object.create(null);
    const queues = { text: new queue_1.default(), video: new queue_1.default() };
    const partners = new Map();
    const previous = new Map();
    const blocks = new Map();
    const guestIds = new Map();
    const connectionsPerGuest = new Map();
    let presenceUpdate;
    function updatePresence(guest, delta) {
        const count = (connectionsPerGuest.get(guest) ?? 0) + delta;
        if (count > 0)
            connectionsPerGuest.set(guest, count);
        else
            connectionsPerGuest.delete(guest);
        // Combine bursts of joins and departures into one broadcast.
        if (presenceUpdate)
            return;
        presenceUpdate = setTimeout(() => {
            presenceUpdate = undefined;
            io.emit("online-count", connectionsPerGuest.size);
        }, 500);
        presenceUpdate.unref();
    }
    server.once("close", () => clearTimeout(presenceUpdate));
    const guestBlocks = new Map();
    const blockLifetime = 30 * 24 * 60 * 60 * 1000;
    const pairKey = (a, b) => a < b ? a + ":" + b : b + ":" + a;
    const pruneBlocks = () => {
        const time = now();
        // Entries are inserted in expiry order because all have the same lifetime.
        for (const [key, expiry] of guestBlocks) {
            if (expiry > time)
                break;
            guestBlocks.delete(key);
        }
    };
    const io = new socket_io_1.Server(server, {
        cors: {
            origin: process.env.ORIGIN,
            credentials: true,
            methods: ["GET", "POST"],
        },
    });
    const identify = guestIdentity();
    const guests = new WeakMap();
    io.engine.on("initial_headers", (headers, request) => {
        const guest = identify(request.headers.cookie);
        guests.set(request, guest.id);
        if (guest.cookie)
            headers["set-cookie"] = guest.cookie;
    });
    io.use(async (socket, next) => {
        const guest = guests.get(socket.request);
        if (!guest)
            return next(new Error("moderation-unavailable"));
        const key = moderationKey(guest);
        socket.data.moderationKey = key;
        try {
            const suspended = await checkSuspensions([key]);
            if (suspended.includes(key))
                return next(new Error("guest-suspended"));
        }
        catch {
            return next(new Error("moderation-unavailable"));
        }
        next();
    });
    let checking = false;
    const timer = setInterval(async () => {
        if (checking || !io.sockets.sockets.size)
            return;
        checking = true;
        try {
            const active = Array.from(io.sockets.sockets.values());
            const suspended = new Set(await checkSuspensions(active.map(s => s.data.moderationKey)));
            for (const peer of active) {
                if (peer.connected && suspended.has(peer.data.moderationKey)) {
                    peer.emit("guest-suspended");
                    peer.disconnect(true);
                }
            }
        }
        catch {
            console.warn("Could not refresh guest suspensions");
        }
        finally {
            checking = false;
        }
    }, reviewInterval);
    timer.unref();
    server.once("close", () => clearInterval(timer));
    io.on("connection", (socket) => {
        const guestId = guests.get(socket.request);
        if (!guestId)
            return socket.disconnect(true);
        socket.data.guestId = guestId;
        const userId = (0, uuid_1.v4)();
        guestIds.set(userId, guestId);
        updatePresence(guestId, 1);
        const blocked = new Set();
        let reportAllowedAt = 0;
        const reported = new Set();
        socket.on("report", async (data, ack) => {
            if (typeof ack !== "function")
                return;
            const subject = partners.get(userId);
            if (!subject || subject !== data?.to || !reports_1.reasons.includes(data?.reason))
                return ack("invalid");
            if (reported.has(subject))
                return ack("duplicate");
            if (now() < reportAllowedAt || reported.size >= 100)
                return ack("limited");
            reportAllowedAt = now() + 10000;
            reported.add(subject);
            try {
                const target = guestIds.get(subject);
                if (!target)
                    throw new Error("Partner unavailable");
                await storeReport({ reporter: userId, subject, subjectKey: moderationKey(target),
                    reason: data.reason, createdAt: new Date() });
            }
            catch {
                reported.delete(subject);
                return ack("unavailable");
            }
            ack("saved");
        });
        blocks.set(userId, blocked);
        onlineUsers[userId] = socket.id;
        socket.emit("user_id", userId);
        const messages = [];
        let typingAllowedAt = 0;
        let nextAllowedAt = 0;
        let pendingSearch;
        const leaveQueue = () => {
            clearTimeout(pendingSearch);
            pendingSearch = undefined;
            queues.text.remove(userId);
            queues.video.remove(userId);
        };
        const endMatch = () => {
            const partner = partners.get(userId);
            if (!partner)
                return;
            partners.delete(userId);
            partners.delete(partner);
            previous.set(userId, partner);
            previous.set(partner, userId);
            io.to(onlineUsers[partner]).emit("handle-next");
        };
        const search = (mode) => {
            pendingSearch = undefined;
            const queue = queues[mode];
            pruneBlocks();
            const match = queue.find((id) => {
                const other = guestIds.get(id);
                return !!other && other !== guestId && !guestBlocks.has(pairKey(guestId, other)) &&
                    !blocked.has(id) && previous.get(userId) !== id && previous.get(id) !== userId;
            });
            if (!match) {
                queue.enqueue(userId);
                return;
            }
            queue.remove(match);
            partners.set(userId, match);
            partners.set(match, userId);
            const config = (id) => mode === "video" ? relayFor(id) : {};
            socket.emit("match_found", { userId: match, isMaster: true, ...config(userId) });
            io.to(onlineUsers[match]).emit("match_found", { userId, isMaster: false, ...config(match) });
        };
        socket.on("find_match", (data, ack) => {
            const mode = data?.mode;
            if (mode !== "text" && mode !== "video")
                return;
            const partner = partners.get(userId);
            if (partner && partner !== data.receiverId)
                return;
            if (pendingSearch || queues[mode].find((id) => id === userId))
                return;
            leaveQueue();
            if (partner) {
                if (data.block === true) {
                    blocked.add(partner);
                    blocks.get(partner)?.add(userId);
                    pruneBlocks();
                    const other = guestIds.get(partner);
                    // Keep the session block even when the longer-lived store is full.
                    if (other && guestBlocks.size < 100000) {
                        const key = pairKey(guestId, other);
                        guestBlocks.delete(key);
                        guestBlocks.set(key, now() + blockLifetime);
                        if (typeof ack === "function")
                            ack("blocked");
                    }
                    else if (typeof ack === "function")
                        ack("session-only");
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
        const activePartner = (to) => {
            const partner = partners.get(userId);
            if (!partner || partner !== to)
                return;
            return io.sockets.sockets.get(onlineUsers[partner]);
        };
        socket.on("candidate", (data) => {
            const ice = data?.candidate;
            if (typeof ice?.candidate !== "string" || ice.candidate.length > 4096)
                return;
            if (ice.sdpMid != null && typeof ice.sdpMid !== "string")
                return;
            if (ice.sdpMLineIndex != null && (!Number.isInteger(ice.sdpMLineIndex) || ice.sdpMLineIndex < 0))
                return;
            activePartner(data?.to)?.emit("candidate", {
                candidate: data.candidate,
                from: userId,
                to: data.to,
            });
        });
        socket.on("offer", (data) => {
            if (!validDescription(data?.offer, "offer"))
                return;
            activePartner(data?.to)?.emit("offer", { offer: data.offer, from: userId });
        });
        socket.on("answer", (data) => {
            if (!validDescription(data?.answer, "answer"))
                return;
            activePartner(data?.to)?.emit("answer", { answer: data.answer });
        });
        socket.on("message", (data, ack) => {
            const reply = (status) => {
                if (typeof ack === "function")
                    ack(status);
            };
            const message = data?.message;
            // Match HTML maxLength, which counts UTF-16 code units.
            if (typeof message !== "string" || message.length > 2000 || !message.trim())
                return reply("invalid");
            const recipient = activePartner(data.to);
            if (!recipient)
                return reply("unmatched");
            const time = now();
            while (messages.length && messages[0] <= time - 5000)
                messages.shift();
            if (messages.length >= 10)
                return reply("limited");
            messages.push(time);
            recipient.emit("message", message);
            reply("accepted");
        });
        socket.on("typing", (to) => {
            const recipient = activePartner(to);
            const time = now();
            if (!recipient || time < typingAllowedAt)
                return;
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
            for (const id of blocked)
                blocks.get(id)?.delete(userId);
            blocks.delete(userId);
            guestIds.delete(userId);
            updatePresence(guestId, -1);
            delete onlineUsers[userId];
            leaveQueue();
        });
    });
    return io;
};
function validDescription(value, type) {
    return !!value && typeof value === "object" && "type" in value && value.type === type &&
        "sdp" in value && typeof value.sdp === "string" &&
        value.sdp.length <= 65536 && value.sdp.trim().length > 0;
}
exports.default = initializeSocket;
