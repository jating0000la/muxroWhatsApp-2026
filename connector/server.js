// ═══════════════════════════════════════════════════════════════════════════════
//  Muxro WhatsApp Connector v1.0.0
//  Local proxy that bridges Google Sheets → WhatsApp REST API (localhost:3000)
//  Same pattern as Muxro AI Connector (Ollama bridge)
// ═══════════════════════════════════════════════════════════════════════════════

const express = require("express");
const cors = require("cors");
const http = require("http");

const CONFIG = {
  proxyPort: parseInt(process.env.PROXY_PORT || "9200", 10),
  waHost: process.env.WA_HOST || "127.0.0.1",
  waPort: parseInt(process.env.WA_PORT || "3000", 10),
  apiKey: process.env.WA_API_KEY || "your-secret-api-key",
  verbose: process.argv.includes("--verbose"),
};

const app = express();

// ─── CORS for Google Apps Script / Workspace addons ─────────────────────────
app.use(
  cors({
    origin: "*",
    methods: ["GET", "POST", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization", "x-api-key"],
  })
);
app.use(express.json({ limit: "50mb" }));

// ─── Forward helper ─────────────────────────────────────────────────────────
function forwardToWhatsApp(method, urlPath, body) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const options = {
      hostname: CONFIG.waHost,
      port: CONFIG.waPort,
      path: urlPath,
      method: method,
      headers: {
        "Content-Type": "application/json",
        "x-api-key": CONFIG.apiKey,
      },
      timeout: 30000,
    };
    if (payload) {
      options.headers["Content-Length"] = Buffer.byteLength(payload);
    }

    const req = http.request(options, (res) => {
      let data = "";
      res.on("data", (chunk) => (data += chunk));
      res.on("end", () => {
        try {
          resolve({ status: res.statusCode, body: JSON.parse(data) });
        } catch {
          resolve({ status: res.statusCode, body: data });
        }
      });
    });

    req.on("timeout", () => {
      req.destroy();
      reject(new Error("Request to WhatsApp server timed out"));
    });
    req.on("error", (err) => reject(err));

    if (payload) {
      req.write(payload);
    }
    req.end();
  });
}

// ─── Health check ───────────────────────────────────────────────────────────
app.get("/", (req, res) => {
  res.json({
    service: "Muxro WhatsApp Connector",
    version: "1.0.0",
    whatsapp: `http://${CONFIG.waHost}:${CONFIG.waPort}`,
    status: "running",
  });
});

// ─── WhatsApp status ────────────────────────────────────────────────────────
app.get("/api/status", async (req, res) => {
  try {
    const result = await forwardToWhatsApp("GET", "/api/status");
    res.status(result.status).json(result.body);
  } catch (err) {
    res.status(502).json({ error: "WhatsApp server unreachable", details: err.message });
  }
});

// ─── Send text message ──────────────────────────────────────────────────────
app.post("/api/send/text", async (req, res) => {
  try {
    const { phone, message } = req.body;
    if (!phone || !message) {
      return res.status(400).json({ error: "Missing required fields: phone, message" });
    }
    const result = await forwardToWhatsApp("POST", "/api/send/text", {
      phone: String(phone),
      message: String(message),
    });
    res.status(result.status).json(result.body);
  } catch (err) {
    res.status(502).json({ error: "WhatsApp server unreachable", details: err.message });
  }
});

// ─── Send media by URL ──────────────────────────────────────────────────────
app.post("/api/send/media-url", async (req, res) => {
  try {
    const { phone, url, caption, filename } = req.body;
    if (!phone || !url) {
      return res.status(400).json({ error: "Missing required fields: phone, url" });
    }
    const result = await forwardToWhatsApp("POST", "/api/send/media-url", {
      phone: String(phone),
      url,
      caption: caption || "",
      filename: filename || "",
    });
    res.status(result.status).json(result.body);
  } catch (err) {
    res.status(502).json({ error: "WhatsApp server unreachable", details: err.message });
  }
});

// ─── Send media by base64 ──────────────────────────────────────────────────
app.post("/api/send/media-base64", async (req, res) => {
  try {
    const { phone, data, mimetype, filename, caption } = req.body;
    if (!phone || !data || !mimetype) {
      return res.status(400).json({ error: "Missing required fields: phone, data, mimetype" });
    }
    const result = await forwardToWhatsApp("POST", "/api/send/media-base64", {
      phone: String(phone),
      base64: data,
      mimetype,
      filename: filename || "",
      caption: caption || "",
    });
    res.status(result.status).json(result.body);
  } catch (err) {
    res.status(502).json({ error: "WhatsApp server unreachable", details: err.message });
  }
});

// ─── Send VCard ─────────────────────────────────────────────────────────────
app.post("/api/send/vcard", async (req, res) => {
  try {
    const { phone, contactName, contactPhone } = req.body;
    if (!phone || !contactName || !contactPhone) {
      return res.status(400).json({ error: "Missing required fields: phone, contactName, contactPhone" });
    }
    const result = await forwardToWhatsApp("POST", "/api/send/vcard", {
      phone: String(phone),
      contactName,
      contactPhone: String(contactPhone),
    });
    res.status(result.status).json(result.body);
  } catch (err) {
    res.status(502).json({ error: "WhatsApp server unreachable", details: err.message });
  }
});

// ─── Send location ──────────────────────────────────────────────────────────
app.post("/api/send/location", async (req, res) => {
  try {
    const { phone, latitude, longitude, description } = req.body;
    if (!phone || latitude == null || longitude == null) {
      return res.status(400).json({ error: "Missing required fields: phone, latitude, longitude" });
    }
    const result = await forwardToWhatsApp("POST", "/api/send/location", {
      phone: String(phone),
      latitude: Number(latitude),
      longitude: Number(longitude),
      description: description || "",
    });
    res.status(result.status).json(result.body);
  } catch (err) {
    res.status(502).json({ error: "WhatsApp server unreachable", details: err.message });
  }
});

// ─── Bulk send (Google Sheets primary use case) ─────────────────────────────
app.post("/api/send/bulk", async (req, res) => {
  try {
    const { messages } = req.body;
    if (!Array.isArray(messages) || messages.length === 0) {
      return res.status(400).json({ error: "Missing required field: messages (array)" });
    }
    if (messages.length > 500) {
      return res.status(400).json({ error: "Maximum 500 messages per bulk request" });
    }
    const result = await forwardToWhatsApp("POST", "/api/send/bulk", { messages });
    res.status(result.status).json(result.body);
  } catch (err) {
    res.status(502).json({ error: "WhatsApp server unreachable", details: err.message });
  }
});

// ─── Check if phone is on WhatsApp ──────────────────────────────────────────
app.get("/api/check/:phone", async (req, res) => {
  try {
    const phone = req.params.phone.replace(/\D/g, "");
    if (!phone || phone.length < 7 || phone.length > 15) {
      return res.status(400).json({ error: "Invalid phone number" });
    }
    const result = await forwardToWhatsApp("GET", `/api/check/${phone}`);
    res.status(result.status).json(result.body);
  } catch (err) {
    res.status(502).json({ error: "WhatsApp server unreachable", details: err.message });
  }
});

// ─── Queue status ───────────────────────────────────────────────────────────
app.get("/api/queue", async (req, res) => {
  try {
    const result = await forwardToWhatsApp("GET", "/api/queue");
    res.status(result.status).json(result.body);
  } catch (err) {
    res.status(502).json({ error: "WhatsApp server unreachable", details: err.message });
  }
});

// ─── Google Sheets: Send from spreadsheet rows ──────────────────────────────
// Expects: { rows: [{ phone, message, mediaUrl?, caption? }, ...] }
// This is a convenience endpoint that processes sheet rows into messages
app.post("/api/sheets/send", async (req, res) => {
  try {
    const { rows } = req.body;
    if (!Array.isArray(rows) || rows.length === 0) {
      return res.status(400).json({ error: "Missing required field: rows (array of {phone, message})" });
    }
    if (rows.length > 500) {
      return res.status(400).json({ error: "Maximum 500 rows per request" });
    }

    const results = [];
    let sent = 0;
    let failed = 0;

    for (const row of rows) {
      const phone = String(row.phone || "").replace(/\D/g, "");
      if (!phone || phone.length < 7) {
        results.push({ phone: row.phone, status: "error", error: "Invalid phone number" });
        failed++;
        continue;
      }

      try {
        if (row.mediaUrl) {
          // Send media with optional caption
          const r = await forwardToWhatsApp("POST", "/api/send/media-url", {
            phone,
            url: row.mediaUrl,
            caption: row.caption || row.message || "",
            filename: row.filename || "",
          });
          results.push({ phone, status: r.status < 300 ? "queued" : "error", response: r.body });
        } else {
          // Send text
          const msg = String(row.message || "");
          if (!msg) {
            results.push({ phone, status: "error", error: "Empty message" });
            failed++;
            continue;
          }
          const r = await forwardToWhatsApp("POST", "/api/send/text", { phone, message: msg });
          results.push({ phone, status: r.status < 300 ? "queued" : "error", response: r.body });
        }
        sent++;
      } catch (err) {
        results.push({ phone, status: "error", error: err.message });
        failed++;
      }
    }

    res.json({ total: rows.length, sent, failed, results });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── Google Sheets: Check multiple phones ───────────────────────────────────
app.post("/api/sheets/check", async (req, res) => {
  try {
    const { phones } = req.body;
    if (!Array.isArray(phones) || phones.length === 0) {
      return res.status(400).json({ error: "Missing required field: phones (array)" });
    }
    if (phones.length > 200) {
      return res.status(400).json({ error: "Maximum 200 phones per request" });
    }

    const results = [];
    for (const phone of phones) {
      const cleaned = String(phone).replace(/\D/g, "");
      if (!cleaned || cleaned.length < 7) {
        results.push({ phone, registered: false, error: "Invalid number" });
        continue;
      }
      try {
        const r = await forwardToWhatsApp("GET", `/api/check/${cleaned}`);
        results.push({ phone, ...r.body });
      } catch (err) {
        results.push({ phone, registered: false, error: err.message });
      }
    }

    res.json({ total: phones.length, results });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── Error handling ─────────────────────────────────────────────────────────
app.use((err, req, res, next) => {
  console.error("[Server Error]", err);
  res.status(500).json({ error: "Internal server error", details: err.message });
});

// ─── Start Server ───────────────────────────────────────────────────────────
app.listen(CONFIG.proxyPort, () => {
  console.log("╔══════════════════════════════════════════════════════╗");
  console.log("║       Muxro WhatsApp Connector v1.0.0              ║");
  console.log("╠══════════════════════════════════════════════════════╣");
  console.log(`║  Proxy    : http://localhost:${CONFIG.proxyPort}                  ║`);
  console.log(`║  WhatsApp : http://${CONFIG.waHost}:${CONFIG.waPort}               ║`);
  console.log("╠══════════════════════════════════════════════════════╣");
  console.log("║  Endpoints:                                         ║");
  console.log("║   GET  /              - Health check                 ║");
  console.log("║   GET  /api/status    - WhatsApp connection status   ║");
  console.log("║   POST /api/send/text - Send text message            ║");
  console.log("║   POST /api/send/media-url    - Send media by URL    ║");
  console.log("║   POST /api/send/media-base64 - Send media base64    ║");
  console.log("║   POST /api/send/vcard    - Send contact card        ║");
  console.log("║   POST /api/send/location - Send location            ║");
  console.log("║   POST /api/send/bulk     - Bulk send messages       ║");
  console.log("║   GET  /api/check/:phone  - Check WhatsApp number    ║");
  console.log("║   GET  /api/queue         - Queue status             ║");
  console.log("║   POST /api/sheets/send   - Send from sheet rows     ║");
  console.log("║   POST /api/sheets/check  - Check multiple phones    ║");
  console.log("╚══════════════════════════════════════════════════════╝");
  console.log("");
  console.log("Keep this running while using Google Sheets addon.");
  console.log("Press Ctrl+C to stop.");
});
