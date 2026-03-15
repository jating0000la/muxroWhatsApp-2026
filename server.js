const path = require("path");
const fs = require("fs");
const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const { Client, LocalAuth, MessageMedia, Buttons, List, Location } = require("whatsapp-web.js");
const QRCode = require("qrcode");
const multer = require("multer");

const app = express();
const server = http.createServer(app);
const io = new Server(server);

const PORT = process.env.PORT || 3000;
const API_KEY = process.env.API_KEY || "your-secret-api-key";

// --- Middleware ---
app.use(express.static(path.join(__dirname, "public")));
app.use(express.json({ limit: "50mb" }));

// Multer for file uploads
const upload = multer({
  dest: path.join(__dirname, "uploads"),
  limits: { fileSize: 64 * 1024 * 1024 }
});

// Ensure uploads dir exists
const uploadsDir = path.join(__dirname, "uploads");
if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir);

// --- State ---
let connectionState = "starting";
let lastQrDataUrl = null;
let chatsCache = [];
const messagesByChat = new Map();
const messageQueue = [];
let queueProcessing = false;
let clientRestarting = false;

// --- Validation ---
const CHAT_ID_RE = /^[\w\-]+@[a-z.]+$/;
function isValidChatId(id) {
  return typeof id === "string" && id.length < 100 && CHAT_ID_RE.test(id);
}

function formatChatId(phone) {
  // Accept raw phone number or already formatted ID
  if (CHAT_ID_RE.test(phone)) return phone;
  const digits = String(phone).replace(/\D/g, "");
  if (digits.length >= 7 && digits.length <= 15) return digits + "@c.us";
  return null;
}

// --- URL validation (SSRF prevention) ---
function isAllowedUrl(url) {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

// --- API Key middleware ---
function requireApiKey(req, res, next) {
  const key = req.headers["x-api-key"];
  if (!key || key !== API_KEY) {
    return res.status(401).json({ error: "Invalid or missing API key" });
  }
  next();
}

// --- WhatsApp Client ---
const client = new Client({
  authStrategy: new LocalAuth(),
  webVersionCache: {
    type: "local",
    path: path.join(__dirname, ".wwebjs_cache")
  },
  puppeteer: {
    headless: true,
    args: [
      "--no-sandbox",
      "--disable-setuid-sandbox",
      "--disable-dev-shm-usage",
      "--disable-accelerated-2d-canvas",
      "--no-first-run",
      "--no-zygote",
      "--disable-gpu",
      "--single-process",
      "--disable-extensions"
    ]
  }
});

// --- Helpers ---
function toChatSummary(chat) {
  return {
    id: chat.id._serialized,
    name: chat.name || chat.formattedTitle || "Unknown",
    isGroup: chat.isGroup,
    unreadCount: chat.unreadCount || 0,
    timestamp: chat.timestamp || 0
  };
}

function toMessageSummary(msg) {
  return {
    id: msg.id?._serialized || `${Date.now()}-${Math.random()}`,
    fromMe: !!msg.fromMe,
    body: msg.body || "",
    type: msg.type || "chat",
    hasMedia: !!msg.hasMedia,
    timestamp: msg.timestamp || Math.floor(Date.now() / 1000)
  };
}

function upsertMessage(chatId, messageSummary) {
  if (!messagesByChat.has(chatId)) messagesByChat.set(chatId, []);
  const list = messagesByChat.get(chatId);
  if (!list.some((m) => m.id === messageSummary.id)) list.push(messageSummary);
  if (list.length > 200) list.splice(0, list.length - 200);
}

async function refreshChats() {
  try {
    const chats = await client.getChats();
    chatsCache = chats
      .map(toChatSummary)
      .sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
    io.emit("chats", chatsCache);
  } catch (err) {
    console.error("refreshChats error:", err.message);
  }
}

// =============================================
// MESSAGE QUEUE
// =============================================
function enqueue(task) {
  return new Promise((resolve, reject) => {
    messageQueue.push({ task, resolve, reject });
    processQueue();
  });
}

async function processQueue() {
  if (queueProcessing) return;
  queueProcessing = true;
  while (messageQueue.length > 0) {
    const { task, resolve, reject } = messageQueue.shift();
    try {
      const result = await task();
      resolve(result);
    } catch (err) {
      reject(err);
    }
    // Small delay to avoid rate limiting
    await new Promise((r) => setTimeout(r, 300));
  }
  queueProcessing = false;
}

function clearQueue() {
  const count = messageQueue.length;
  while (messageQueue.length > 0) {
    const { reject } = messageQueue.shift();
    reject(new Error("Queue cleared"));
  }
  queueProcessing = false;
  return count;
}

// =============================================
// SOCKET.IO (UI)
// =============================================
io.on("connection", (socket) => {
  socket.emit("state", connectionState);
  socket.emit("qr", lastQrDataUrl);
  socket.emit("chats", chatsCache);
  socket.emit("queue-size", messageQueue.length);

  socket.on("select-chat", async (chatId) => {
    if (!isValidChatId(chatId)) {
      socket.emit("server-error", "Invalid chat ID.");
      return;
    }
    const cached = messagesByChat.get(chatId) || [];
    if (cached.length > 0) {
      socket.emit("messages", { chatId, messages: cached });
      return;
    }
    try {
      const chat = await client.getChatById(chatId);
      const msgs = await chat.fetchMessages({ limit: 50 });
      const summarized = msgs.map(toMessageSummary);
      messagesByChat.set(chatId, summarized);
      socket.emit("messages", { chatId, messages: summarized });
    } catch (err) {
      socket.emit("server-error", "Could not load messages.");
    }
  });

  socket.on("send-message", async (payload) => {
    if (clientRestarting) {
      socket.emit("server-error", "Client is restarting. Please wait.");
      return;
    }
    if (!payload || typeof payload !== "object") {
      socket.emit("server-error", "Invalid payload.");
      return;
    }
    const { chatId, text } = payload;
    if (!isValidChatId(chatId)) {
      socket.emit("server-error", "Invalid chat ID.");
      return;
    }
    if (!text || typeof text !== "string" || !text.trim()) {
      socket.emit("server-error", "Message text is required.");
      return;
    }
    const trimmed = text.trim().slice(0, 5000);
    try {
      const sent = await enqueue(() => client.sendMessage(chatId, trimmed));
      const summary = toMessageSummary(sent);
      upsertMessage(chatId, summary);
      io.emit("new-message", { chatId, message: summary });
      io.emit("queue-size", messageQueue.length);
      await refreshChats();
    } catch (err) {
      socket.emit("server-error", "Failed to send message.");
    }
  });

  socket.on("clear-queue", () => {
    const cleared = clearQueue();
    socket.emit("queue-cleared", cleared);
    io.emit("queue-size", 0);
  });

  socket.on("reboot", async () => {
    if (clientRestarting) {
      socket.emit("server-error", "Already restarting. Please wait.");
      return;
    }
    clientRestarting = true;
    try {
      socket.emit("server-info", "Rebooting WhatsApp client...");
      clearQueue();
      messagesByChat.clear();
      chatsCache = [];
      connectionState = "starting";
      io.emit("state", connectionState);
      io.emit("chats", []);
      io.emit("queue-size", 0);
      await client.destroy();
      await client.initialize();
    } catch (err) {
      connectionState = "disconnected";
      io.emit("state", connectionState);
      socket.emit("server-error", "Reboot failed: " + err.message);
      // Try to recover
      try { await client.initialize(); } catch (_) {}
    } finally {
      clientRestarting = false;
    }
  });

  socket.on("logout", async () => {
    if (clientRestarting) {
      socket.emit("server-error", "Already restarting. Please wait.");
      return;
    }
    clientRestarting = true;
    try {
      socket.emit("server-info", "Logging out...");
      clearQueue();
      messagesByChat.clear();
      chatsCache = [];
      connectionState = "starting";
      io.emit("state", connectionState);
      io.emit("chats", []);
      io.emit("queue-size", 0);
      await client.logout();
      // Re-initialize so a new QR code appears
      await client.initialize();
    } catch (err) {
      connectionState = "disconnected";
      io.emit("state", connectionState);
      socket.emit("server-error", "Logout failed: " + err.message);
      try { await client.initialize(); } catch (_) {}
    } finally {
      clientRestarting = false;
    }
  });
});

// =============================================
// EXTERNAL REST API
// =============================================

// --- Status ---
app.get("/api/status", requireApiKey, (req, res) => {
  res.json({
    state: connectionState,
    queueSize: messageQueue.length,
    chatsLoaded: chatsCache.length
  });
});

// --- Send Text ---
app.post("/api/send/text", requireApiKey, async (req, res) => {
  try {
    const { phone, chatId: rawId, message } = req.body;
    const chatId = formatChatId(rawId || phone);
    if (!chatId) return res.status(400).json({ error: "Invalid phone/chatId" });
    if (!message || typeof message !== "string") return res.status(400).json({ error: "message is required" });

    const sent = await enqueue(() => client.sendMessage(chatId, message.slice(0, 5000)));
    const summary = toMessageSummary(sent);
    upsertMessage(chatId, summary);
    io.emit("new-message", { chatId, message: summary });
    io.emit("queue-size", messageQueue.length);

    res.json({ success: true, messageId: summary.id, chatId });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- Send Media (file) by upload ---
app.post("/api/send/file", requireApiKey, upload.single("file"), async (req, res) => {
  try {
    const { phone, chatId: rawId, caption } = req.body;
    const chatId = formatChatId(rawId || phone);
    if (!chatId) {
      if (req.file) fs.unlink(req.file.path, () => {});
      return res.status(400).json({ error: "Invalid phone/chatId" });
    }
    if (!req.file) return res.status(400).json({ error: "file is required" });

    const media = MessageMedia.fromFilePath(req.file.path);
    const sent = await enqueue(() => client.sendMessage(chatId, media, { caption: caption || "" }));
    const summary = toMessageSummary(sent);
    upsertMessage(chatId, summary);
    io.emit("new-message", { chatId, message: summary });
    io.emit("queue-size", messageQueue.length);

    // Clean up uploaded file
    fs.unlink(req.file.path, () => {});

    res.json({ success: true, messageId: summary.id, chatId });
  } catch (err) {
    if (req.file) fs.unlink(req.file.path, () => {});
    res.status(500).json({ error: err.message });
  }
});

// --- Send Media by URL ---
app.post("/api/send/media-url", requireApiKey, async (req, res) => {
  try {
    const { phone, chatId: rawId, url, caption, filename } = req.body;
    const chatId = formatChatId(rawId || phone);
    if (!chatId) return res.status(400).json({ error: "Invalid phone/chatId" });
    if (!url) return res.status(400).json({ error: "url is required" });
    if (!isAllowedUrl(url)) return res.status(400).json({ error: "Only http/https URLs are allowed" });

    const media = await MessageMedia.fromUrl(url, { unsafeMime: true, filename: filename || undefined });
    const sent = await enqueue(() => client.sendMessage(chatId, media, { caption: caption || "" }));
    const summary = toMessageSummary(sent);
    upsertMessage(chatId, summary);
    io.emit("new-message", { chatId, message: summary });
    io.emit("queue-size", messageQueue.length);

    res.json({ success: true, messageId: summary.id, chatId });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- Send Media by Base64 ---
app.post("/api/send/media-base64", requireApiKey, async (req, res) => {
  try {
    const { phone, chatId: rawId, base64, mimetype, filename, caption } = req.body;
    const chatId = formatChatId(rawId || phone);
    if (!chatId) return res.status(400).json({ error: "Invalid phone/chatId" });
    if (!base64 || !mimetype) return res.status(400).json({ error: "base64 and mimetype are required" });

    const media = new MessageMedia(mimetype, base64, filename || undefined);
    const sent = await enqueue(() => client.sendMessage(chatId, media, { caption: caption || "" }));
    const summary = toMessageSummary(sent);
    upsertMessage(chatId, summary);
    io.emit("new-message", { chatId, message: summary });
    io.emit("queue-size", messageQueue.length);

    res.json({ success: true, messageId: summary.id, chatId });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- Send vCard ---
app.post("/api/send/vcard", requireApiKey, async (req, res) => {
  try {
    const { phone, chatId: rawId, vcard, displayName } = req.body;
    const chatId = formatChatId(rawId || phone);
    if (!chatId) return res.status(400).json({ error: "Invalid phone/chatId" });

    // Accept raw vCard string or build one from fields
    let vcardStr = vcard;
    if (!vcardStr) {
      const { contactName, contactPhone } = req.body;
      if (!contactName || !contactPhone) {
        return res.status(400).json({ error: "Provide vcard string, or contactName + contactPhone" });
      }
      vcardStr = [
        "BEGIN:VCARD",
        "VERSION:3.0",
        `FN:${contactName}`,
        `TEL;type=CELL;type=VOICE;waid=${String(contactPhone).replace(/\D/g, "")}:+${String(contactPhone).replace(/\D/g, "")}`,
        "END:VCARD"
      ].join("\n");
    }

    const sent = await enqueue(() =>
      client.sendMessage(chatId, vcardStr, {
        parseVCards: true,
        extra: { displayName: displayName || "Contact" }
      })
    );
    const summary = toMessageSummary(sent);
    upsertMessage(chatId, summary);
    io.emit("new-message", { chatId, message: summary });
    io.emit("queue-size", messageQueue.length);

    res.json({ success: true, messageId: summary.id, chatId });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- Send Location ---
app.post("/api/send/location", requireApiKey, async (req, res) => {
  try {
    const { phone, chatId: rawId, latitude, longitude, description } = req.body;
    const chatId = formatChatId(rawId || phone);
    if (!chatId) return res.status(400).json({ error: "Invalid phone/chatId" });
    if (latitude == null || longitude == null) return res.status(400).json({ error: "latitude and longitude required" });

    const location = new Location(Number(latitude), Number(longitude), description || "");
    const sent = await enqueue(() => client.sendMessage(chatId, location));
    const summary = toMessageSummary(sent);
    upsertMessage(chatId, summary);
    io.emit("new-message", { chatId, message: summary });
    io.emit("queue-size", messageQueue.length);

    res.json({ success: true, messageId: summary.id, chatId });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- Send Buttons ---
app.post("/api/send/buttons", requireApiKey, async (req, res) => {
  try {
    const { phone, chatId: rawId, body: bodyText, buttons, title, footer } = req.body;
    const chatId = formatChatId(rawId || phone);
    if (!chatId) return res.status(400).json({ error: "Invalid phone/chatId" });
    if (!bodyText) return res.status(400).json({ error: "body text is required" });
    if (!Array.isArray(buttons) || buttons.length === 0) return res.status(400).json({ error: "buttons array is required" });

    const btnObjects = buttons.slice(0, 3).map((b, i) => ({
      id: b.id || `btn_${i}`,
      body: b.body || b.text || `Button ${i + 1}`
    }));

    const msg = new Buttons(bodyText, btnObjects, title || "", footer || "");
    const sent = await enqueue(() => client.sendMessage(chatId, msg));
    const summary = toMessageSummary(sent);
    upsertMessage(chatId, summary);
    io.emit("new-message", { chatId, message: summary });
    io.emit("queue-size", messageQueue.length);

    res.json({ success: true, messageId: summary.id, chatId });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- Send List ---
app.post("/api/send/list", requireApiKey, async (req, res) => {
  try {
    const { phone, chatId: rawId, body: bodyText, buttonText, sections, title, footer } = req.body;
    const chatId = formatChatId(rawId || phone);
    if (!chatId) return res.status(400).json({ error: "Invalid phone/chatId" });
    if (!bodyText) return res.status(400).json({ error: "body text is required" });
    if (!Array.isArray(sections) || sections.length === 0) return res.status(400).json({ error: "sections array is required" });

    const msg = new List(bodyText, buttonText || "Menu", sections, title || "", footer || "");
    const sent = await enqueue(() => client.sendMessage(chatId, msg));
    const summary = toMessageSummary(sent);
    upsertMessage(chatId, summary);
    io.emit("new-message", { chatId, message: summary });
    io.emit("queue-size", messageQueue.length);

    res.json({ success: true, messageId: summary.id, chatId });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- Bulk Send ---
app.post("/api/send/bulk", requireApiKey, async (req, res) => {
  try {
    const { phones, message } = req.body;
    if (!Array.isArray(phones) || phones.length === 0) return res.status(400).json({ error: "phones array required" });
    if (!message) return res.status(400).json({ error: "message required" });

    const results = [];

    for (const phone of phones.slice(0, 500)) {
      const chatId = formatChatId(phone);
      if (!chatId) {
        results.push({ phone, success: false, error: "Invalid phone" });
        continue;
      }
      try {
        const sent = await enqueue(() => client.sendMessage(chatId, message.slice(0, 5000)));
        results.push({ phone, success: true, messageId: sent.id._serialized });
      } catch (err) {
        results.push({ phone, success: false, error: err.message });
      }
    }

    io.emit("queue-size", messageQueue.length);
    res.json({ success: true, total: results.length, results });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- Get Chats ---
app.get("/api/chats", requireApiKey, async (req, res) => {
  try {
    if (chatsCache.length === 0) await refreshChats();
    res.json({ chats: chatsCache });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- Get Messages for a chat ---
app.get("/api/messages/:chatId", requireApiKey, async (req, res) => {
  try {
    const chatId = req.params.chatId;
    if (!isValidChatId(chatId)) return res.status(400).json({ error: "Invalid chatId" });

    const cached = messagesByChat.get(chatId);
    if (cached && cached.length > 0) return res.json({ chatId, messages: cached });

    const chat = await client.getChatById(chatId);
    const msgs = await chat.fetchMessages({ limit: 50 });
    const summarized = msgs.map(toMessageSummary);
    messagesByChat.set(chatId, summarized);
    res.json({ chatId, messages: summarized });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- Clear Queue ---
app.post("/api/queue/clear", requireApiKey, (req, res) => {
  const cleared = clearQueue();
  io.emit("queue-size", 0);
  res.json({ success: true, cleared });
});

// --- Queue Status ---
app.get("/api/queue", requireApiKey, (req, res) => {
  res.json({ size: messageQueue.length, processing: queueProcessing });
});

// --- Reboot ---
app.post("/api/reboot", requireApiKey, async (req, res) => {
  if (clientRestarting) return res.status(409).json({ error: "Already restarting" });
  clientRestarting = true;
  try {
    clearQueue();
    messagesByChat.clear();
    chatsCache = [];
    connectionState = "starting";
    io.emit("state", connectionState);
    io.emit("chats", []);
    io.emit("queue-size", 0);
    await client.destroy();
    await client.initialize();
    res.json({ success: true, message: "Client rebooting" });
  } catch (err) {
    connectionState = "disconnected";
    io.emit("state", connectionState);
    try { await client.initialize(); } catch (_) {}
    res.status(500).json({ error: err.message });
  } finally {
    clientRestarting = false;
  }
});

// --- Logout ---
app.post("/api/logout", requireApiKey, async (req, res) => {
  if (clientRestarting) return res.status(409).json({ error: "Already restarting" });
  clientRestarting = true;
  try {
    clearQueue();
    messagesByChat.clear();
    chatsCache = [];
    connectionState = "starting";
    io.emit("state", connectionState);
    io.emit("chats", []);
    io.emit("queue-size", 0);
    await client.logout();
    await client.initialize();
    res.json({ success: true, message: "Logged out, scan QR to reconnect" });
  } catch (err) {
    connectionState = "disconnected";
    io.emit("state", connectionState);
    try { await client.initialize(); } catch (_) {}
    res.status(500).json({ error: err.message });
  } finally {
    clientRestarting = false;
  }
});

// --- Check if number is on WhatsApp ---
app.get("/api/check/:phone", requireApiKey, async (req, res) => {
  try {
    const chatId = formatChatId(req.params.phone);
    if (!chatId) return res.status(400).json({ error: "Invalid phone" });
    const isRegistered = await client.isRegisteredUser(chatId);
    res.json({ phone: req.params.phone, chatId, registered: isRegistered });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- Get contact info ---
app.get("/api/contact/:chatId", requireApiKey, async (req, res) => {
  try {
    const chatId = req.params.chatId;
    if (!isValidChatId(chatId)) return res.status(400).json({ error: "Invalid chatId" });
    const contact = await client.getContactById(chatId);
    res.json({
      id: contact.id._serialized,
      name: contact.name || contact.pushname || "Unknown",
      number: contact.number,
      isGroup: contact.isGroup,
      isMyContact: contact.isMyContact,
      isBlocked: contact.isBlocked
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- Get profile picture ---
app.get("/api/profile-pic/:chatId", requireApiKey, async (req, res) => {
  try {
    const chatId = req.params.chatId;
    if (!isValidChatId(chatId)) return res.status(400).json({ error: "Invalid chatId" });
    const url = await client.getProfilePicUrl(chatId);
    res.json({ chatId, profilePicUrl: url || null });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// =============================================
// WHATSAPP CLIENT EVENTS
// =============================================
client.on("qr", async (qr) => {
  try {
    connectionState = "qr";
    lastQrDataUrl = await QRCode.toDataURL(qr);
    io.emit("state", connectionState);
    io.emit("qr", lastQrDataUrl);
  } catch (err) {
    console.error("QR generation failed:", err.message);
  }
});

client.on("authenticated", () => {
  connectionState = "authenticated";
  io.emit("state", connectionState);
});

client.on("ready", async () => {
  try {
    connectionState = "ready";
    lastQrDataUrl = null;
    io.emit("state", connectionState);
    io.emit("qr", null);
    await refreshChats();
  } catch (err) {
    console.error("Error during ready handler:", err.message);
  }
});

client.on("message", async (msg) => {
  try {
    const chatId = msg.fromMe ? msg.to : msg.from;
    const summary = toMessageSummary(msg);
    upsertMessage(chatId, summary);
    io.emit("new-message", { chatId, message: summary });
    await refreshChats();
  } catch (err) {
    console.error("Error handling incoming message:", err.message);
  }
});

client.on("message_ack", (msg, ack) => {
  // ack: 0 = error, 1 = pending, 2 = server, 3 = delivered, 4 = read
  const chatId = msg.fromMe ? msg.to : msg.from;
  const msgId = msg.id?._serialized;
  if (msgId) {
    io.emit("message-ack", { chatId, messageId: msgId, ack });
  }
});

client.on("disconnected", (reason) => {
  console.log("WhatsApp disconnected:", reason);
  connectionState = "disconnected";
  chatsCache = [];
  messagesByChat.clear();
  io.emit("state", connectionState);
  io.emit("chats", chatsCache);
});

client.initialize();

server.listen(PORT, () => {
  console.log(`WhatsApp Classic UI running on http://localhost:${PORT}`);
  console.log(`REST API available at http://localhost:${PORT}/api/`);
});
