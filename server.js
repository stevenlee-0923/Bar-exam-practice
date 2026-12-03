const http = require("http");
const fs = require("fs");
const path = require("path");

const PORT = Number(process.env.PORT) || 8765;
const HOST = process.env.HOST || "0.0.0.0";
const ROOT_DIR = __dirname;
const DATA_DIR = path.join(ROOT_DIR, "data");
const EXP_JSON_PATH = path.join(DATA_DIR, "ai_explanations.json");
const EXP_JS_PATH = path.join(DATA_DIR, "ai_explanations.js");

// Storage configuration (auto-detected from env vars)
const UPSTASH_URL = (process.env.UPSTASH_REDIS_REST_URL || "").replace(/\/+$/, "");
const UPSTASH_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || "";
const UPSTASH_HASH_KEY = process.env.UPSTASH_HASH_KEY || "bar_exam_explanations";

const SUPABASE_URL = (process.env.SUPABASE_URL || "").replace(/\/+$/, "");
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_ANON_KEY || "";
const SUPABASE_TABLE = process.env.SUPABASE_TABLE || "ai_explanations";

const SERVER_GEMINI_KEY = process.env.GEMINI_API_KEY || "";

const STORAGE_MODE = (UPSTASH_URL && UPSTASH_TOKEN)
  ? "upstash"
  : (SUPABASE_URL && SUPABASE_KEY)
    ? "supabase"
    : "local";

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".gif": "image/gif",
  ".ico": "image/x-icon"
};

// --- Storage Layer (Upstash / Supabase / Local Disk) ---

function readLocalExplanations() {
  try {
    if (!fs.existsSync(EXP_JSON_PATH)) return {};
    const raw = fs.readFileSync(EXP_JSON_PATH, "utf8");
    return raw.trim() ? JSON.parse(raw) : {};
  } catch (err) {
    console.error("Failed to read ai_explanations.json:", err);
    return {};
  }
}

function writeLocalExplanations(data) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const jsonStr = JSON.stringify(data, null, 2);
  fs.writeFileSync(EXP_JSON_PATH, jsonStr, "utf8");
  fs.writeFileSync(EXP_JS_PATH, `window.AI_EXPLANATIONS = ${jsonStr};\n`, "utf8");
}

async function upstashCmd(commandArray) {
  const res = await fetch(UPSTASH_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${UPSTASH_TOKEN}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify(commandArray)
  });
  if (!res.ok) {
    throw new Error(`Upstash HTTP ${res.status}: ${await res.text()}`);
  }
  const data = await res.json();
  if (data.error) throw new Error(`Upstash error: ${data.error}`);
  return data.result;
}

async function getAllExplanations() {
  if (STORAGE_MODE === "upstash") {
    const raw = await upstashCmd(["HGETALL", UPSTASH_HASH_KEY]);
    const out = {};
    if (Array.isArray(raw)) {
      for (let i = 0; i < raw.length; i += 2) {
        try {
          out[raw[i]] = JSON.parse(raw[i + 1]);
        } catch {}
      }
    }
    return out;
  }

  if (STORAGE_MODE === "supabase") {
    const url = `${SUPABASE_URL}/rest/v1/${encodeURIComponent(SUPABASE_TABLE)}?select=key,record`;
    const res = await fetch(url, {
      headers: {
        apikey: SUPABASE_KEY,
        Authorization: `Bearer ${SUPABASE_KEY}`
      }
    });
    if (!res.ok) throw new Error(`Supabase GET HTTP ${res.status}: ${await res.text()}`);
    const rows = await res.json();
    const out = {};
    for (const row of rows) {
      if (row && row.key && row.record) out[row.key] = row.record;
    }
    return out;
  }

  return readLocalExplanations();
}

async function getOneExplanation(key) {
  if (STORAGE_MODE === "upstash") {
    const val = await upstashCmd(["HGET", UPSTASH_HASH_KEY, key]);
    return val ? JSON.parse(val) : null;
  }
  if (STORAGE_MODE === "supabase") {
    const url = `${SUPABASE_URL}/rest/v1/${encodeURIComponent(SUPABASE_TABLE)}?key=eq.${encodeURIComponent(key)}&select=record`;
    const res = await fetch(url, {
      headers: {
        apikey: SUPABASE_KEY,
        Authorization: `Bearer ${SUPABASE_KEY}`
      }
    });
    if (!res.ok) return null;
    const rows = await res.json();
    return rows[0]?.record || null;
  }
  const all = readLocalExplanations();
  return all[key] || null;
}

async function saveOneExplanation(key, record) {
  if (STORAGE_MODE === "upstash") {
    await upstashCmd(["HSET", UPSTASH_HASH_KEY, key, JSON.stringify(record)]);
    return;
  }

  if (STORAGE_MODE === "supabase") {
    const url = `${SUPABASE_URL}/rest/v1/${encodeURIComponent(SUPABASE_TABLE)}`;
    const res = await fetch(url, {
      method: "POST",
      headers: {
        apikey: SUPABASE_KEY,
        Authorization: `Bearer ${SUPABASE_KEY}`,
        "Content-Type": "application/json",
        Prefer: "resolution=merge-duplicates"
      },
      body: JSON.stringify({ key, record, updated_at: new Date().toISOString() })
    });
    if (!res.ok) throw new Error(`Supabase UPSERT HTTP ${res.status}: ${await res.text()}`);
    return;
  }

  const current = readLocalExplanations();
  current[key] = record;
  writeLocalExplanations(current);
}

async function saveBulkExplanations(bulkObj) {
  const entries = Object.entries(bulkObj || {});
  if (entries.length === 0) return;

  if (STORAGE_MODE === "upstash") {
    const args = ["HSET", UPSTASH_HASH_KEY];
    for (const [k, v] of entries) {
      args.push(k, JSON.stringify(v));
    }
    await upstashCmd(args);
    return;
  }

  if (STORAGE_MODE === "supabase") {
    const url = `${SUPABASE_URL}/rest/v1/${encodeURIComponent(SUPABASE_TABLE)}`;
    const rows = entries.map(([key, record]) => ({
      key,
      record,
      updated_at: new Date().toISOString()
    }));
    const res = await fetch(url, {
      method: "POST",
      headers: {
        apikey: SUPABASE_KEY,
        Authorization: `Bearer ${SUPABASE_KEY}`,
        "Content-Type": "application/json",
        Prefer: "resolution=merge-duplicates"
      },
      body: JSON.stringify(rows)
    });
    if (!res.ok) throw new Error(`Supabase BULK HTTP ${res.status}: ${await res.text()}`);
    return;
  }

  const current = readLocalExplanations();
  Object.assign(current, bulkObj);
  writeLocalExplanations(current);
}

// --- Gemini AI Proxy ---

function buildPrompt(q) {
  const ansStr = Array.isArray(q.answers) ? q.answers.join("、") : "";
  const ansSlash = Array.isArray(q.answers) ? q.answers.join("/") : "";
  return `你是台灣司法官、律師國家考試的專業法學講師。請針對以下第一試選擇題，用繁體中文回傳純 JSON 物件（不要加 Markdown 圍欄），格式如下：
{
  "legalBasis": [
    {
      "article": "法條條號或實務見解字號（例如：民法第 144 條、司法院釋字第 756 號解釋）",
      "text": "該法條的完整條文內容（逐條逐項完整引用，不可只寫大意；若為憲法法庭判決或釋字，請寫出解釋文／判決主文與核心理由）"
    }
  ],
  "explanation": "請將援引法條的「條號與完整條文內容」直接寫在解析答案中，再詳細說明為什麼選 (${ansSlash}) 的法學理由。格式範例：【援引法條】民法第 144 條第 1 項：「時效完成後，債務人得拒絕給付。」第 2 項：「請求權已經時效消滅，債務人仍為履行之給付者，不得以不知時效為理由，請求返還；其以契約承認該債務或提出擔保者亦同。」\\n\\n【解析理由】……",
  "optionExplanations": {
    "A": "說明 (A) 為何正確或錯誤，並寫明對應法條條號及相關條文內容",
    "B": "說明 (B) 為何正確或錯誤，並寫明對應法條條號及相關條文內容",
    "C": "說明 (C) 為何正確或錯誤，並寫明對應法條條號及相關條文內容",
    "D": "說明 (D) 為何正確或錯誤，並寫明對應法條條號及相關條文內容"
  }
}

務必確認：
1. 每個重要法條都必須附上「完整條文及條號」，並直接寫在 explanation 解析答案中。
2. 若為法學英文題目，請同時附上對應我國或英美法相關法條條號與完整條文／法理原則。

題目：${q.stem || ""}
(A) ${q.options?.A || ""}
(B) ${q.options?.B || ""}
(C) ${q.options?.C || ""}
(D) ${q.options?.D || ""}
標準答案：${ansStr}`;
}

async function callGeminiAPI({ apiKey, model, question }) {
  const safeModel = model || "gemini-2.5-flash";
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(safeModel)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      contents: [{ parts: [{ text: buildPrompt(question) }] }],
      generationConfig: { responseMimeType: "application/json" }
    })
  });
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Gemini HTTP ${res.status}: ${errText.slice(0, 200)}`);
  }
  const data = await res.json();
  const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
  if (!rawText) throw new Error("Gemini API 未回傳內容");

  let parsed = null;
  try {
    const cleaned = rawText.replace(/^```json\s*/i, "").replace(/```$/i, "").trim();
    parsed = JSON.parse(cleaned);
  } catch {
    parsed = null;
  }

  return parsed && typeof parsed === "object" && parsed.explanation
    ? {
        legalBasis: Array.isArray(parsed.legalBasis) ? parsed.legalBasis : [],
        explanation: String(parsed.explanation),
        optionExplanations: parsed.optionExplanations || null,
        isAI: true,
        model: safeModel,
        updatedAt: Date.now()
      }
    : {
        legalBasis: [],
        explanation: rawText,
        optionExplanations: null,
        isAI: true,
        model: safeModel,
        updatedAt: Date.now()
      };
}

// --- HTTP Helpers ---

function sendJSON(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store"
  });
  res.end(body);
}

function readRequestBody(req, maxBytes = 10 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
      if (body.length > maxBytes) {
        reject(new Error("Payload too large"));
        req.destroy();
      }
    });
    req.on("end", () => resolve(body));
    req.on("error", reject);
  });
}

const server = http.createServer(async (req, res) => {
  const urlPath = (req.url || "/").split("?")[0];

  try {
    // Health check (for Render)
    if (req.method === "GET" && urlPath === "/healthz") {
      return sendJSON(res, 200, { ok: true, storageMode: STORAGE_MODE });
    }

    // Config endpoint (never exposes API keys!)
    if (req.method === "GET" && urlPath === "/api/config") {
      return sendJSON(res, 200, {
        serverAiEnabled: Boolean(SERVER_GEMINI_KEY),
        storageMode: STORAGE_MODE
      });
    }

    // GET /api/explanations
    if (req.method === "GET" && urlPath === "/api/explanations") {
      const all = await getAllExplanations();
      return sendJSON(res, 200, all);
    }

    // POST /api/explanations
    if (req.method === "POST" && urlPath === "/api/explanations") {
      const body = await readRequestBody(req);
      const payload = JSON.parse(body || "{}");
      if (payload.bulk && typeof payload.bulk === "object") {
        await saveBulkExplanations(payload.bulk);
      } else if (payload.key && payload.record) {
        await saveOneExplanation(payload.key, payload.record);
      } else {
        return sendJSON(res, 400, { error: "Missing key/record" });
      }
      return sendJSON(res, 200, { ok: true, storageMode: STORAGE_MODE });
    }

    // POST /api/ai-explain (server-side Gemini proxy + persistent cache)
    if (req.method === "POST" && urlPath === "/api/ai-explain") {
      const body = await readRequestBody(req);
      const { key, question, model, force, clientApiKey } = JSON.parse(body || "{}");
      if (!key || !question) {
        return sendJSON(res, 400, { error: "Missing key or question" });
      }

      if (!force) {
        const cached = await getOneExplanation(key);
        if (cached && cached.explanation) {
          return sendJSON(res, 200, { record: cached, cached: true, storageMode: STORAGE_MODE });
        }
      }

      const apiKey = clientApiKey || SERVER_GEMINI_KEY;
      if (!apiKey) {
        return sendJSON(res, 400, { error: "伺服器未設定 GEMINI_API_KEY，且前端未提供金鑰。" });
      }

      const record = await callGeminiAPI({ apiKey, model, question });
      await saveOneExplanation(key, record);
      return sendJSON(res, 200, { record, cached: false, storageMode: STORAGE_MODE });
    }

    // Static file serving (block sensitive files & path traversal)
    const relPath = urlPath === "/" ? "index.html" : decodeURIComponent(urlPath).replace(/^\/+/, "");
    const blocked = ["server.js", "package.json", "render.yaml", ".env", ".gitignore"];
    if (blocked.includes(relPath) || relPath.startsWith(".") || relPath.startsWith("第一試題目")) {
      res.writeHead(403);
      return res.end("Forbidden");
    }

    const filePath = path.resolve(ROOT_DIR, relPath);
    if (!filePath.startsWith(ROOT_DIR)) {
      res.writeHead(403);
      return res.end("Forbidden");
    }

    fs.readFile(filePath, (err, content) => {
      if (err) {
        res.writeHead(err.code === "ENOENT" ? 404 : 500);
        return res.end(err.code === "ENOENT" ? "Not Found" : "Internal Server Error");
      }
      const ext = path.extname(filePath).toLowerCase();
      res.writeHead(200, {
        "Content-Type": MIME_TYPES[ext] || "application/octet-stream",
        "Cache-Control": "no-cache"
      });
      res.end(content);
    });
  } catch (err) {
    console.error("Request error:", err);
    return sendJSON(res, 500, { error: err.message || "Internal Server Error" });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`Bar Exam Practice Server running at http://${HOST}:${PORT} (storage=${STORAGE_MODE}, serverAI=${Boolean(SERVER_GEMINI_KEY)})`);
});
