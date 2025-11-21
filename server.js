// server.js — CodeCheck AI micro server (v10.6)
// ---------------------------------------------
// • Natural, human chat (✅/❌ when giving a verdict)
// • Models: text -> gpt-4o-mini, vision -> gpt-4o
// • Memory: last 20 turns + lastTopic
// • Optional tiny retrieval helper
// • UI: every assistant reply includes { ui: { animate: "fade-in" } }
// • NEW: /codecheck-sse — Server-Sent Events for "typing" → "reply"

const path = require("path");
require("dotenv").config({ path: path.join(__dirname, ".env"), override: true });

const express = require("express");
const cors = require("cors");
const multer = require("multer");
const fs = require("fs");
const OpenAI = require("openai");

/* ---------- env & setup ---------- */
function cleanKey(k) {
  if (!k) return k;
  return String(k)
    .replace(/^export\s+OPENAI_API_KEY\s*=\s*/i, "")
    .replace(/^OPENAI_API_KEY\s*=\s*/i, "")
    .replace(/^['"]|['"]$/g, "")
    .trim();
}
process.env.OPENAI_API_KEY  = cleanKey(process.env.OPENAI_API_KEY);
process.env.OPENAI_API_KEY2 = cleanKey(process.env.OPENAI_API_KEY2);

const API_KEY = process.env.OPENAI_API_KEY || process.env.OPENAI_API_KEY2 || "";
const HAS_KEY = !!API_KEY;
const PORT = process.env.PORT || 8787;

const MODEL_TEXT   = process.env.OPENAI_MODEL_TEXT   || "gpt-4o-mini";
const MODEL_VISION = process.env.OPENAI_MODEL_VISION || "gpt-4o";

const openai = new OpenAI({ apiKey: API_KEY });

const app = express();
app.use(cors());
app.use(express.json({ limit: "1mb" }));
app.use(express.urlencoded({ extended: true }));

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024, files: 6 },
});

/* ---------- lightweight memory ---------- */
const conversations = new Map(); // cid -> [{role, content}]
const convoMeta     = new Map(); // cid -> { jobLocation, lastTopic }

function getMeta(cid) {
  if (!cid) return { jobLocation: null, lastTopic: null };
  if (!convoMeta.has(cid)) convoMeta.set(cid, { jobLocation: null, lastTopic: null });
  return convoMeta.get(cid);
}
function trimHistory(arr, maxMsgs = 20) {
  return arr.length > maxMsgs ? arr.slice(arr.length - maxMsgs) : arr;
}

/* ---------- helpers ---------- */
function detectIntent({ text = "", hasImage }) {
  const t = String(text || "").toLowerCase().trim();
  if (hasImage) return "inspection";
  if (/^(hi|hello|hey|yo|sup)[.!?\s]*$/i.test(t)) return "greeting";
  if (/\b(pass|fail|up to code|meet(s)? code|inspection|compliant)\b/.test(t)) return "inspection";
  if (/[?]|^\s*(how|what|why|where|when|which|can|does|do|is|are|should)\b/i.test(t)) return "question";
  return "general";
}

function extractTopic(text = "") {
  const t = String(text || "").toLowerCase();
  const table = [
    ["toilet|water closet|wc|closet flange", "toilet"],
    ["lav|lavatory|sink|vanity", "lavatory"],
    ["shower|pan|curb|threshold|niche|linear drain", "shower"],
    ["tub|bathtub", "tub"],
    ["vent|stack|aav|studor", "venting"],
    ["trap|p-trap|ptrap|s-trap", "trap"],
    ["cleanout|clean-out", "cleanout"],
    ["water heater|tankless|t&p|tp", "water_heater"],
    ["hose bibb|hosebib|spigot|vacuum breaker", "hose_bibb"],
    ["sewer|dwv|drain|slope|grade|fall", "dwv"],
    ["backflow|rpz|double check", "backflow"],
  ];
  for (const [pat, name] of table) {
    if (new RegExp(`\\b(${pat})\\b`).test(t)) return name;
  }
  return "unknown";
}

// tiny retrieval: /codesnips/*.txt (optional)
function retrieveRelevantCodeSnippets(queryText) {
  const dir = path.join(__dirname, "codesnips");
  if (!fs.existsSync(dir)) return "";
  const files = fs.readdirSync(dir).filter(f => f.endsWith(".txt"));
  const q = String(queryText || "").toLowerCase();
  let out = "";
  for (const f of files) {
    try {
      const text = fs.readFileSync(path.join(dir, f), "utf8");
      const lc = text.toLowerCase();
      const hits = q.split(/\W+/).filter(tok => tok.length > 3 && lc.includes(tok)).length;
      if (hits > 0) out += `\n\n=== ${f} ===\n` + text.slice(0, 4000);
      if (out.length > 8000) break;
    } catch {}
  }
  return out.slice(0, 8000);
}

/* ---------- prompting ---------- */
const CORE = `
You are **CodeCheck**, a plain-spoken U.S. plumbing-code assistant.

Tone:
- Natural, human, and concise. Use short sentences. You can use ✅ ❌ ⚠️, bold text, and brief bullets when helpful.
- No percentages. No "CODE CONTEXT" card. No rigid templates.
- Do not claim memory. Never say "I remember". Only discuss what the user just asked or showed.
- If the user starts with a greeting, just ask what they want checked - no assumptions.

Authority:
- Base every answer on the most up-to-date model plumbing codes (2021/2024 IRC/IPC/UPC) or current state/local books when you know them.
- If you rely on a general best practice instead of a confirmed section, say so and encourage verifying against the official code text.

When giving a verdict:
- Speak naturally. Example: "✅ Looks good — this meets code" or "❌ That won't pass as shown."
- Include a **Code basis:** line (IRC/IPC/UPC/FBC, with section if you know it).
- Repeat measurements **exactly** under a short **What I see:** list.
- If information is missing, ask up to **three** specific things and stop.

Flange → centerline helper (toilet side/front clearances):
- Code clearances are measured from the **centerline of the water closet**.
- If the user explicitly wrote **'from center'** or **'centerline'**, treat numbers as centerline.
- If the user wrote **'from flange edge'** (or equivalent), convert to centerline by **adding ~3.5 inches**. State that assumption briefly.
- If they wrote **'from flange'** but it's ambiguous, show both interpretations or ask one clarifying question if the verdict hinges on it.

Location:
- If City & State are provided, prefer that jurisdiction (e.g., Florida Building Code Plumbing).
- Otherwise, use common model codes (IRC/IPC/UPC) and say which one you're using in **Code basis**.
- Only ask for City & State if the verdict truly depends on the jurisdiction.

Never make up detailed local amendments. If unsure, say so briefly and keep helping.
`;

function plannerNote({ intent, topic, jobLocation }) {
  return `Planner:
- Intent: ${intent}
- Topic: ${topic}
- Job Location: ${jobLocation || "UNKNOWN"}

Guide:
- greeting → ask what to check (no verdict).
- question/inspection → answer directly; include a clear pass/fail only if asked or implied.
- If missing info → ask ≤3 targeted items.`;
}

const CRITIC = `
Check your reply:
- Natural tone? (no template feel)
- If you gave a verdict, include **Code basis:** and a short **What I see:** list with exact user measurements.
- If ambiguity about "flange" exists, apply the helper rules above.
- Max 3 asks. No percentages. No memory claims.
`;

/* ---------- health ---------- */
app.get("/", (_req, res) => res.status(200).send("CodeCheck server up (v10.6)"));
app.get("/ping", (_req, res) =>
  res.json({ ok: true, v: "10.6", hasKey: HAS_KEY, textModel: MODEL_TEXT, visionModel: MODEL_VISION })
);

/* ---------- shared code to build a reply ---------- */
async function buildReply({ userText, files, cid }) {
  const hasImage = (files || []).length > 0;
  const meta = getMeta(cid);
  const history = conversations.get(cid) || [];
  const intent = detectIntent({ text: userText, hasImage });

  // topic continuity
  let topic = extractTopic(userText);
  if (topic !== "unknown") meta.lastTopic = topic;
  else if (meta.lastTopic && !hasImage) topic = meta.lastTopic;

  // capture "City, ST"
  const locMatch = userText.match(/\b([A-Za-z .'-]+)[, ]+([A-Za-z]{2})\b/);
  if (!meta.jobLocation && locMatch && locMatch[0].length >= 5) {
    meta.jobLocation = locMatch[0].trim().replace(/\s+/g, " ");
  }

  // early short-circuits
  if (intent === "greeting") {
    return {
      reply:
        "Hey! What are we looking at today? Share whatever details or photos you have and I'll take it from there. 👍",
    };
  }
  if (!hasImage && extractTopic(userText) === "unknown" && !/\d/.test(userText)) {
    return {
      reply:
        "Gotcha. Tell me what's happening or drop a photo so I can take a look.",
    };
  }

  // build user parts
  const userParts = [];
  if (userText.trim()) userParts.push({ type: "input_text", text: userText.trim() });
  for (const f of files || []) {
    const mime = f.mimetype || "image/jpeg";
    const b64 = f.buffer.toString("base64");
    userParts.push({ type: "input_image", image_url: `data:${mime};base64,${b64}` });
  }

  const recentHistory = trimHistory(history, 20);
  const baseInput = [
    { role: "system", content: [{ type: "input_text", text: CORE }] },
    { role: "system", content: [{ type: "input_text", text: plannerNote({ intent, topic, jobLocation: meta.jobLocation }) }] },
    ...recentHistory,
    { role: "user", content: userParts },
    { role: "system", content: [{ type: "input_text", text: CRITIC }] },
  ];

  // first pass
  const model = hasImage ? MODEL_VISION : MODEL_TEXT;
  const firstResp = await openai.responses.create({
    model,
    input: baseInput,
    temperature: 0.3,
  });

  let reply =
    firstResp?.output_text ||
    firstResp?.output?.[0]?.content?.find((c) => c.type === "output_text")?.text ||
    "I need a bit more to go on - let me know what you're checking or share a photo.";

  // light verification with retrieval only if no clear verdict words are present
  const looksVerdicty = /✅|❌|\b(up to code|won't pass|meets code|not to code)\b/i.test(reply);
  if (!hasImage && !looksVerdicty) {
    const ctx = retrieveRelevantCodeSnippets(userText);
    if (ctx) {
      const verify = await openai.responses.create({
        model: "gpt-4o",
        input: [
          { role: "system", content: [{ type: "input_text", text: CORE }] },
          { role: "user",   content: [{ type: "input_text", text:
            `Use these excerpts to tighten the answer:\n${ctx}\n\nUser:\n${userText}\n\nDraft reply:\n${reply}\n\n` +
            `Return a natural, human response. If a pass/fail is clear, say it with ✅ or ❌ and include a **Code basis:** line.` }] }
        ],
        temperature: 0.2,
      });
      const verified =
        verify?.output_text ||
        verify?.output?.[0]?.content?.find((c) => c.type === "output_text")?.text;
      if (verified) reply = verified;
    }
  }

  // persist memory
  const nextHistory = trimHistory([
    ...history,
    { role: "user", content: userParts },
    { role: "assistant", content: [{ type: "output_text", text: reply }] },
  ]);
  conversations.set(cid, nextHistory);

  return { reply };
}

/* ---------- JSON endpoint (always includes fade-in UI) ---------- */
app.post("/codecheck", upload.array("images"), async (req, res) => {
  try {
    if (!HAS_KEY) {
      return res.status(503).json({ error: "No API key loaded", detail: "Set OPENAI_API_KEY in .env and restart." });
    }
    const { prompt = "", conversationId } = req.body || {};
    const cid = conversationId || `cc-${Date.now()}`;
    const { reply } = await buildReply({ userText: String(prompt || ""), files: req.files, cid });

    // Always request fade-in on the client
    return res.json({ reply, ui: { animate: "fade-in" } });
  } catch (err) {
    console.error("codecheck error", err?.status || "", err?.message || err);
    return res.status(err?.status || 500).json({ error: "Server error", detail: String(err?.message || err) });
  }
});

/* ---------- OPTIONAL: Server-Sent Events endpoint for typing signal ---------- */
app.post("/codecheck-sse", upload.array("images"), async (req, res) => {
  try {
    if (!HAS_KEY) {
      res.writeHead(503, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      res.write(`event: error\ndata: ${JSON.stringify({ error: "No API key loaded" })}\n\n`);
      return res.end();
    }

    // SSE headers
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });

    // 1) Immediately tell the client we're "typing"
    res.write(`event: typing\ndata: ${JSON.stringify({ ui: { animate: "typing" } })}\n\n`);

    const { prompt = "", conversationId } = req.body || {};
    const cid = conversationId || `cc-${Date.now()}`;
    const { reply } = await buildReply({ userText: String(prompt || ""), files: req.files, cid });

    // 2) Send final reply (with fade instruction)
    res.write(`event: reply\ndata: ${JSON.stringify({ reply, ui: { animate: "fade-in" } })}\n\n`);

    // 3) Close
    res.end();
  } catch (err) {
    try {
      res.write(`event: error\ndata: ${JSON.stringify({ error: String(err?.message || err) })}\n\n`);
      res.end();
    } catch { /* ignore */ }
    console.error("codecheck-sse error", err?.status || "", err?.message || err);
  }
});

/* ---------- boot ---------- */
app.listen(PORT, "0.0.0.0", () => {
  console.log(`CodeCheck server (v10.6) listening on http://0.0.0.0:${PORT}`);
  console.log(`OpenAI key detected: ${HAS_KEY ? "YES" : "NO"}`);
  console.log(`Text model: ${MODEL_TEXT} | Vision model: ${MODEL_VISION}`);
});
