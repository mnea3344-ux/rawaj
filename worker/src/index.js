// Rawaj free backend (Cloudflare Worker)
// - POST /send-verification : styled Arabic verification email (exact navy/gold design)
// - POST /ai/chat           : personal-assistant models (Workers AI free tier), plan credits enforced server-side
// - POST /delete-account    : permanently delete Firestore data + Firebase Auth account
// - POST /admin/users       : owner-only registered-user list (server-authorized)
// - POST /admin/grant       : owner-only plan/generations grant by email
// - POST /auth/facebook/start | /auth/instagram/start : begin official Meta OAuth (verified users)
// - GET  /auth/facebook/callback | /auth/instagram/callback : Meta OAuth callbacks (tokens encrypted server-side)
// - POST /social/status | /social/publish | /social/disconnect : linked-account status, publishing, unlinking
// Meta secrets (Worker secrets only): META_APP_ID, META_APP_SECRET — until set, linking replies «الربط قيد التفعيل».
// - POST /telegram/webhook : بوت «فريق رواج» الواحد (انظر src/telegram.js)
// Secrets (Worker secrets only, never in code/GitHub):
//   FIREBASE_SERVICE_ACCOUNT_JSON, BREVO_API_KEY, BREVO_SENDER_EMAIL

import { telegramWebhook, telegramSetup, telegramNotify } from "./telegram.js";

const PROJECT_ID = "rawaj-470cf";
const MODELS = {
  fast: "@cf/openai/gpt-oss-20b",
  smart: "@cf/openai/gpt-oss-120b",
  marketing: "@cf/qwen/qwen3-30b-a3b-fp8",
};
const FALLBACKS = ["@cf/meta/llama-3.3-70b-instruct-fp8-fast", "@cf/google/gemma-4-26b-a4b-it"];

function corsHeaders(env, request) {
  const allowed = (env.ALLOWED_ORIGINS || "https://rawaj.top")
    .split(",").map((s) => s.trim());
  const origin = request.headers.get("Origin") || "";
  const headers = {
    "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type,Authorization",
    "Vary": "Origin",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
    "Referrer-Policy": "no-referrer",
    "Cache-Control": "no-store",
  };
  if (allowed.includes(origin)) headers["Access-Control-Allow-Origin"] = origin;
  return headers;
}

// كل طلب خارجي بمهلة قصوى حتى لا يعلّق طلب مستخدم على خدمة بطيئة؛
// إشارة صريحة في init تتغلب على الافتراضية.
function ft(url, init = {}) {
  return fetch(url, { ...init, signal: init.signal || AbortSignal.timeout(15000) });
}
async function readJsonBody(request, maxBytes = 131072) {
  // قراءة متدفقة بسقف صارم: لا يُحمَّل جسم ضخم كاملاً قبل رفضه
  if (!request.body) return {};
  const reader = request.body.getReader();
  const chunks = []; let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) { try { await reader.cancel(); } catch {} throw new Error("too_large"); }
    chunks.push(value);
  }
  const buf = new Uint8Array(total); let off = 0;
  for (const c of chunks) { buf.set(c, off); off += c.byteLength; }
  const text = new TextDecoder().decode(buf);
  return text ? JSON.parse(text) : {};
}
function safePath(p) {
  // روابط التوثيق/إعادة التعيين تحمل توكناً في المسار: لا يدخل اللوغات أبداً
  return String(p || "/").replace(/^\/(activation|reset-password)\/[^/]+/, "/$1/[redacted]");
}
function json(env, request, status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...corsHeaders(env, request) },
  });
}


// ---------- عمليات: سجلات منظمة، جاهزية عميقة، تنبيه مالك ----------
// السجلات تحمل المسار والحالة والزمن ورقم الطلب فقط — لا بريد ولا محتوى ولا أسرار.
function logEvent(event, fields = {}) {
  try { console.log(JSON.stringify({ event, at: new Date().toISOString(), ...fields })); } catch {}
}

const alertSeen = new Map(); // مفتاح الخطأ -> آخر تنبيه (منع إغراق المالك)
async function sendOwnerAlert(env, text) {
  const chatId = env.OWNER_TELEGRAM_ID || env.TELEGRAM_NOTIFY_CHAT_ID || env.TELEGRAM_OWNER_USER_ID;
  if (!env.TELEGRAM_BOT_TOKEN || !chatId) return false;
  try {
    const res = await ft(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text: text.slice(0, 1000) }),
      signal: AbortSignal.timeout(8000),
    });
    return res.ok;
  } catch { logEvent("owner_alert_send_failed", {}); return false; }
}
function alertServerError(env, ctx, rawPath, requestId) {
  const path = safePath(rawPath);
  const now = Date.now();
  if (now - (alertSeen.get(path) || 0) < 600_000) return; // تنبيه واحد لكل مسار كل 10 دقائق
  if (alertSeen.size > 200) {
    for (const [k, t] of alertSeen) if (now - t >= 600_000) alertSeen.delete(k);
    if (alertSeen.size > 200) alertSeen.clear();
  }
  alertSeen.set(path, now);
  const text = `تنبيه رواج: خطأ خادم في ${path}\nرقم الطلب: ${requestId}\nالوقت: ${new Date().toISOString()}`;
  const job = sendOwnerAlert(env, text).then(async (ok) => {
    if (!ok) { logEvent("owner_alert_failed", { path, requestId });
      await enqueueOpsJob(env, "owner_alert", { text }); }
  }).catch(() => {});
  if (ctx && ctx.waitUntil) ctx.waitUntil(job);
}


// ---------- طابور مهام دائم (opsJobs في Firestore، لا يقرأه العميل) ----------
// بديل مجاني آمن عن طابور مدفوع: مهام داخلية صغيرة فقط (تنبيه مالك فشل إرساله)،
// إعادة محاولة بتراجع زمني، وسقف محاولات ثم حالة dead للمراجعة اليدوية.
// المعالجة: Cron إن فُعّل، وانتهازياً عند /health بحد مرة كل 5 دقائق لكل نسخة.
async function enqueueOpsJob(env, type, payload) {
  try {
    const access = await googleAccessToken(env);
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    const res = await ft(
      `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents/opsJobs?documentId=${id}`,
      { method: "POST", headers: { Authorization: `Bearer ${access}`, "Content-Type": "application/json" },
        signal: AbortSignal.timeout(8000),
        body: JSON.stringify({ fields: {
          type: { stringValue: String(type).slice(0, 40) },
          status: { stringValue: "pending" },
          attempts: { integerValue: "0" },
          payloadJson: { stringValue: JSON.stringify(payload || {}).slice(0, 900) },
          nextAt: { timestampValue: now },
          createdAt: { timestampValue: now },
        } }) });
    logEvent("ops_job_enqueued", { type, ok: res.ok });
    return res.ok;
  } catch (e) { logEvent("ops_job_enqueue_failed", { type }); return false; }
}

let opsJobsLastRun = 0;
async function processOpsJobs(env, force = false) {
  const nowMs = Date.now();
  if (!force && nowMs - opsJobsLastRun < 300_000) return { skipped: true };
  opsJobsLastRun = nowMs;
  let processed = 0;
  try {
    const access = await googleAccessToken(env);
    const q = await ft(
      `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents:runQuery`,
      { method: "POST", headers: { Authorization: `Bearer ${access}`, "Content-Type": "application/json" },
        signal: AbortSignal.timeout(10000),
        body: JSON.stringify({ structuredQuery: {
          from: [{ collectionId: "opsJobs" }],
          where: { compositeFilter: { op: "AND", filters: [
            { fieldFilter: { field: { fieldPath: "status" }, op: "IN",
              value: { arrayValue: { values: [{ stringValue: "pending" }, { stringValue: "processing" }] } } } },
            { fieldFilter: { field: { fieldPath: "nextAt" }, op: "LESS_THAN_OR_EQUAL",
              value: { timestampValue: new Date(nowMs).toISOString() } } },
          ] } },
          orderBy: [{ field: { fieldPath: "nextAt" } }],
          limit: 10,
        } }) });
    if (!q.ok) { logEvent("ops_jobs_query_failed", { status: q.status }); return { processed }; }
    const rows = await q.json();
    for (const row of Array.isArray(rows) ? rows : []) {
      const doc = row.document;
      if (!doc) continue;
      const status = doc.fields?.status?.stringValue || "";
      if (status !== "pending" && status !== "processing") continue;
      const attempts = Number(doc.fields?.attempts?.integerValue || 0);
      if (attempts >= 5) {
        // استُنفدت المحاولات (مثلاً انهيار بعد المطالبة الأخيرة): dead ولا إعادة معالجة
        await ft(`https://firestore.googleapis.com/v1/${doc.name}?updateMask.fieldPaths=status`,
          { method: "PATCH", headers: { Authorization: `Bearer ${access}`, "Content-Type": "application/json" },
            signal: AbortSignal.timeout(8000),
            body: JSON.stringify({ fields: { status: { stringValue: "dead" } } }) }).catch(() => null);
        continue;
      }
      const type = doc.fields?.type?.stringValue || "";
      let payload = {};
      try { payload = JSON.parse(doc.fields?.payloadJson?.stringValue || "{}"); } catch {}
      // مطالبة ذرية: pending -> processing بشرط updateTime وبمهلة 5 دقائق لاستعادة المهام العالقة
      const leaseUntil = new Date(nowMs + 300_000).toISOString();
      const claim = await ft(
        `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents:commit`,
        { method: "POST", headers: { Authorization: `Bearer ${access}`, "Content-Type": "application/json" },
          signal: AbortSignal.timeout(8000),
          body: JSON.stringify({ writes: [{ update: {
              name: doc.name,
              fields: { status: { stringValue: "processing" },
                attempts: { integerValue: String(attempts + 1) },
                nextAt: { timestampValue: leaseUntil } } },
            updateMask: { fieldPaths: ["status", "attempts", "nextAt"] },
            currentDocument: { updateTime: doc.updateTime } }] }) });
      if (!claim.ok) continue;
      processed++;
      let ok = false;
      if (type === "owner_alert") ok = await sendOwnerAlert(env, String(payload.text || "تنبيه رواج"));
      const docUrl = `https://firestore.googleapis.com/v1/${doc.name}`;
      if (ok) {
        await ft(docUrl, { method: "DELETE", headers: { Authorization: `Bearer ${access}` },
          signal: AbortSignal.timeout(8000) });
        logEvent("ops_job_done", { type, attempts: attempts + 1 });
      } else {
        const dead = attempts + 1 >= 5;
        const nextAt = new Date(nowMs + Math.min(3600_000, 60_000 * 2 ** attempts)).toISOString();
        await ft(docUrl + "?updateMask.fieldPaths=status&updateMask.fieldPaths=nextAt", {
          method: "PATCH", headers: { Authorization: `Bearer ${access}`, "Content-Type": "application/json" },
          signal: AbortSignal.timeout(8000),
          body: JSON.stringify({ fields: {
            status: { stringValue: dead ? "dead" : "pending" },
            nextAt: { timestampValue: dead ? new Date(nowMs + 86400_000).toISOString() : nextAt },
          } }) });
        logEvent("ops_job_retry", { type, attempts: attempts + 1, dead });
      }
    }
  } catch (e) { logEvent("ops_jobs_failed", {}); }
  return { processed };
}

// فحص جاهزية عميق آمن: حالات مكوّنات فقط، بلا قيم أسرار، مع تخزين مؤقت دقيقة
// وحد معدل، حتى لا يتحول الفحص نفسه إلى عبء أو مصدر كشف.
let readyCache = { at: 0, status: 503, body: null };
async function readyCheck(env, request) {
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  if (rateLimited("ready:" + ip, 30, 60_000)) return json(env, request, 429, { error: "rate_limited" });
  if (readyCache.body && Date.now() - readyCache.at < 60_000) {
    return json(env, request, readyCache.status, readyCache.body);
  }
  const checks = {
    firebase: env.FIREBASE_SERVICE_ACCOUNT_JSON ? "configured" : "missing",
    firestore: "down",
    ai: env.AI ? "configured" : "missing",
    mail: (env.MAILJET_API_KEY || env.BREVO_API_KEY) ? "configured" : "missing",
    telegram: env.TELEGRAM_BOT_TOKEN ? "configured" : "missing",
    meta: env.META_APP_SECRET ? "configured" : "missing",
  };
  if (checks.firebase === "configured") {
    try {
      const access = await googleAccessToken(env);
      const res = await ft(
        `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents/opsHealth/ping`,
        { headers: { Authorization: `Bearer ${access}` }, signal: AbortSignal.timeout(5000) });
      // 404 يعني Firestore يرد والمستند غير موجود — هذا وصول سليم
      if (res.ok || res.status === 404) checks.firestore = "ok";
    } catch { checks.firestore = "down"; }
  }
  const ok = checks.firestore === "ok" && checks.firebase === "configured";
  // Public response is {ok} only — internal check details stay in logs.
  const body = { ok };
  readyCache = { at: Date.now(), status: ok ? 200 : 503, body };
  logEvent("ready_check", { ok, firestore: checks.firestore });
  return json(env, request, readyCache.status, body);
}

// ---------- Firebase ID token verification ----------
let jwksCache = { keys: null, at: 0 };
async function getJwks() {
  if (jwksCache.keys && Date.now() - jwksCache.at < 3600_000) return jwksCache.keys;
  const res = await ft("https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com", { signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw new Error("jwks_failed");
  const data = await res.json();
  if (!Array.isArray(data.keys)) throw new Error("jwks_failed");
  jwksCache = { keys: data.keys, at: Date.now() };
  return data.keys;
}
function b64urlToBytes(s) {
  s = s.replace(/-/g, "+").replace(/_/g, "/");
  while (s.length % 4) s += "=";
  const bin = atob(s);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}
function b64urlJson(s) {
  return JSON.parse(new TextDecoder().decode(b64urlToBytes(s)));
}
async function verifyIdToken(request, env) {
  const auth = request.headers.get("Authorization") || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  if (!token) throw new Error("missing_token");
  const parts = token.split(".");
  if (parts.length !== 3) throw new Error("bad_token");
  const [h, p, sig] = parts;
  if (!h || !p || !sig) throw new Error("bad_token");
  let header, payload, sigBytes;
  try {
    header = b64urlJson(h);
    payload = b64urlJson(p);
    sigBytes = b64urlToBytes(sig);
  } catch { throw new Error("bad_token"); }
  if (!header || typeof header !== "object" || !payload || typeof payload !== "object")
    throw new Error("bad_token");
  const now = Math.floor(Date.now() / 1000);
  if (payload.aud !== PROJECT_ID) throw new Error("bad_aud");
  if (payload.iss !== `https://securetoken.google.com/${PROJECT_ID}`) throw new Error("bad_iss");
  if (header.alg !== "RS256") throw new Error("bad_alg");
  if (typeof payload.sub !== "string" || !payload.sub || typeof payload.exp !== "number" || typeof payload.iat !== "number" || payload.exp < now || payload.iat > now + 300) throw new Error("expired");
  let keys;
  try { keys = await getJwks(); } catch { throw new Error("auth_check_unavailable"); }
  const jwk = keys.find((k) => k.kid === header.kid);
  if (!jwk) throw new Error("bad_kid");
  let ok = false;
  try {
    const key = await crypto.subtle.importKey(
      "jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]
    );
    ok = await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5", key, sigBytes,
      new TextEncoder().encode(`${h}.${p}`)
    );
  } catch { throw new Error("bad_sig"); }
  if (!ok) throw new Error("bad_sig");
  // checkRevoked: جلسة أُلغيت بـ«إنهاء كل الجلسات» (validSince) تُرفض فوراً
  // حتى لو رمزها لسا ما انتهى (auth_time قبل لحظة الإلغاء).
  if (env && env.FIREBASE_SERVICE_ACCOUNT_JSON) {
    const validSince = await userValidSince(env, payload.sub);
    if (validSince && (!payload.auth_time || payload.auth_time < validSince))
      throw new Error("token_revoked");
  }
  return payload; // { sub: uid, email, email_verified, ... }
}


// validSince لكل مستخدم (ثوانٍ) مع كاش قصير. عند تعذر الفحص نُغلق
// (fail-closed): يُرفض الطلب مؤقتاً بـ503 بدل تمرير توكن قد يكون ملغى،
// ولا تُخزَّن نتيجة فاشلة في الكاش أبداً.
const validSinceCache = new Map();
async function userValidSince(env, uid) {
  const hit = validSinceCache.get(uid);
  if (hit && Date.now() - hit.at < 60_000) return hit.v;
  let res;
  try {
    const access = await googleAccessToken(env);
    res = await ft(
      `https://identitytoolkit.googleapis.com/v1/projects/${PROJECT_ID}/accounts:lookup`,
      { method: "POST",
        signal: AbortSignal.timeout(6000),
        headers: { Authorization: `Bearer ${access}`, "Content-Type": "application/json" },
        body: JSON.stringify({ localId: [uid] }) });
  } catch { throw new Error("auth_check_unavailable"); }
  if (!res.ok) throw new Error("auth_check_unavailable");
  const data = await res.json().catch(() => null);
  if (!data) throw new Error("auth_check_unavailable");
  const u = data.users && data.users[0];
  if (!u || u.disabled) throw new Error("token_revoked");
  const v = u.validSince ? Number(u.validSince) || 0 : 0;
  if (validSinceCache.size > 1000) validSinceCache.clear();
  validSinceCache.set(uid, { v, at: Date.now() });
  return v;
}
// ---------- الأجهزة المرتبطة ----------
function deviceDocUrl(uid, deviceId) {
  return `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents/deviceSessions/${encodeURIComponent(uid + "__" + deviceId)}`;
}
async function devicesRegister(env, request) {
  const user = await verifyIdToken(request, env);
  if (!user.email_verified && user.provider !== "x") return json(env, request, 403, { error: "email_not_verified" });
  if (await rateLimitedDurable(env, "devreg:" + user.sub, 240, 3600_000)) return json(env, request, 429, { error: "rate_limited" });
  const body = await readJsonBody(request).catch((e) => { if (e && e.message === "too_large") throw e; return {}; });
  const deviceId = String(body.deviceId || "").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 64);
  if (!deviceId) return json(env, request, 400, { error: "bad_device" });
  const access = await googleAccessToken(env);
  const url = deviceDocUrl(user.sub, deviceId);
  const cur = await ft(url, { headers: { Authorization: `Bearer ${access}` } });
  const curData = cur.ok ? await cur.json().catch(() => ({})) : {};
  const f = curData.fields || {};
  const revoked = !!(f.revoked && f.revoked.booleanValue);
  const revokedAt = f.revokedAt && f.revokedAt.timestampValue ? Date.parse(f.revokedAt.timestampValue) / 1000 : 0;
  if (revoked && revokedAt >= (user.auth_time || 0)) return json(env, request, 200, { ok: true, revoked: true });
  const now = new Date().toISOString();
  const fields = {
    uid: { stringValue: user.sub }, deviceId: { stringValue: deviceId },
    label: { stringValue: String(body.label || "جهاز").slice(0, 80) },
    browser: { stringValue: String(body.browser || "").slice(0, 40) },
    lastSeen: { timestampValue: now }, revoked: { booleanValue: false },
  };
  const mask = Object.keys(fields).map((k) => "updateMask.fieldPaths=" + k).join("&");
  const res = await ft(url + "?" + mask, { method: "PATCH",
    headers: { Authorization: `Bearer ${access}`, "Content-Type": "application/json" },
    body: JSON.stringify({ fields }) });
  if (!res.ok) return json(env, request, 502, { error: "device_register_failed" });
  return json(env, request, 200, { ok: true, revoked: false });
}
async function devicesList(env, request) {
  const user = await verifyIdToken(request, env);
  if (!user.email_verified && user.provider !== "x") return json(env, request, 403, { error: "email_not_verified" });
  if (await rateLimitedDurable(env, "devlist:" + user.sub, 240, 3600_000)) return json(env, request, 429, { error: "rate_limited" });
  const access = await googleAccessToken(env);
  const q = await ft(`https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents:runQuery`,
    { method: "POST", headers: { Authorization: `Bearer ${access}`, "Content-Type": "application/json" },
      body: JSON.stringify({ structuredQuery: { from: [{ collectionId: "deviceSessions" }],
        where: { fieldFilter: { field: { fieldPath: "uid" }, op: "EQUAL", value: { stringValue: user.sub } } }, limit: 500 } }) });
  if (!q.ok) return json(env, request, 502, { error: "devices_failed" });
  const rows = await q.json();
  const devices = (Array.isArray(rows) ? rows : []).filter((r) => r.document).map((r) => {
    const f = r.document.fields || {};
    return { deviceId: f.deviceId?.stringValue || "", label: f.label?.stringValue || "جهاز",
      browser: f.browser?.stringValue || "", lastSeen: f.lastSeen?.timestampValue || "",
      revoked: !!(f.revoked && f.revoked.booleanValue) };
  }).filter((d) => d.deviceId && !d.revoked)
    .sort((a, b) => String(b.lastSeen).localeCompare(String(a.lastSeen)))
    .slice(0, 50);
  return json(env, request, 200, { ok: true, devices });
}
async function devicesRevoke(env, request) {
  const user = await verifyIdToken(request, env);
  if (!user.email_verified && user.provider !== "x") return json(env, request, 403, { error: "email_not_verified" });
  if (await rateLimitedDurable(env, "devrevoke:" + user.sub, 20, 3600_000)) return json(env, request, 429, { error: "rate_limited" });
  const body = await readJsonBody(request).catch((e) => { if (e && e.message === "too_large") throw e; return {}; });
  const deviceId = String(body.deviceId || "").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 64);
  if (!deviceId) return json(env, request, 400, { error: "bad_device" });
  const access = await googleAccessToken(env);
  const now = new Date().toISOString();
  const res = await ft(deviceDocUrl(user.sub, deviceId) + "?updateMask.fieldPaths=revoked&updateMask.fieldPaths=revokedAt",
    { method: "PATCH", headers: { Authorization: `Bearer ${access}`, "Content-Type": "application/json" },
      body: JSON.stringify({ fields: { revoked: { booleanValue: true }, revokedAt: { timestampValue: now } } }) });
  if (!res.ok) return json(env, request, 502, { error: "revoke_failed" });
  return json(env, request, 200, { ok: true, revoked: true });
}
// إنهاء كل الجلسات من الخادم: validSince=الآن يبطل رموز التحديث عند Firebase،
// وcheckRevoked أعلاه يرفض رموز الدخول القديمة فوراً عندنا.
async function revokeSessions(env, request) {
  const user = await verifyIdToken(request, env);
  if (!user.email_verified && user.provider !== "x") return json(env, request, 403, { error: "email_not_verified" });
  if (await rateLimitedDurable(env, "revoke:" + user.sub, 10, 3600_000)) return json(env, request, 429, { error: "rate_limited" });
  const access = await googleAccessToken(env);
  const validSince = String(Math.floor(Date.now() / 1000));
  const res = await ft(
    `https://identitytoolkit.googleapis.com/v1/projects/${PROJECT_ID}/accounts:update`,
    { method: "POST",
      headers: { Authorization: `Bearer ${access}`, "Content-Type": "application/json" },
      body: JSON.stringify({ localId: user.sub, validSince }) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) return json(env, request, 502, { error: "revoke_failed" });
  validSinceCache.set(user.sub, { v: Number(validSince), at: Date.now() });
  return json(env, request, 200, { ok: true, revoked: true });
}

// ---------- Google service-account OAuth ----------
let oauthCache = { token: null, exp: 0 };
function pemToBytes(pem) {
  const b64 = pem.replace(/-----BEGIN PRIVATE KEY-----/, "")
    .replace(/-----END PRIVATE KEY-----/, "").replace(/\s/g, "");
  const bin = atob(b64);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}
function bytesToB64url(bytes) {
  let bin = "";
  bytes.forEach((b) => { bin += String.fromCharCode(b); });
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
async function googleAccessToken(env) {
  if (oauthCache.token && Date.now() < oauthCache.exp - 60_000) return oauthCache.token;
  const sa = JSON.parse(env.FIREBASE_SERVICE_ACCOUNT_JSON);
  const now = Math.floor(Date.now() / 1000);
  const enc = (o) => bytesToB64url(new TextEncoder().encode(JSON.stringify(o)));
  const unsigned = `${enc({ alg: "RS256", typ: "JWT" })}.${enc({
    iss: sa.client_email,
    scope: "https://www.googleapis.com/auth/firebase https://www.googleapis.com/auth/datastore https://www.googleapis.com/auth/identitytoolkit" /* identitytoolkit: لازم لتوليد رابط التوثيق المصمم (sendOobCode returnOobLink) وحذف الحساب */,
    aud: "https://oauth2.googleapis.com/token",
    iat: now, exp: now + 3600,
  })}`;
  const key = await crypto.subtle.importKey(
    "pkcs8", pemToBytes(sa.private_key),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]
  );
  const sig = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(unsigned)
  );
  const jwt = `${unsigned}.${bytesToB64url(new Uint8Array(sig))}`;
  const res = await ft("https://oauth2.googleapis.com/token", {
    method: "POST",
    signal: AbortSignal.timeout(10000),
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=${jwt}`,
  });
  const data = await res.json();
  if (!data.access_token) throw new Error("oauth_failed");
  oauthCache = { token: data.access_token, exp: Date.now() + (data.expires_in || 3600) * 1000 };
  return data.access_token;
}


// ---------- Rawaj auth links: rawaj.top only, 60 minutes, single use ----------
const AUTH_LANGS=["ar","en","fr","es","tr","ur","hi","pt","id"];
function authLang(v){const l=String(v||"").toLowerCase().slice(0,2);return AUTH_LANGS.includes(l)?l:"ar";}
const AUTH_TEXT={
ar:{dir:"rtl",verify:{subject:"توثيق بريدك الإلكتروني - rawaj.top",heading:"توثيق بريدك الإلكتروني",intro:"أكّد بريدك الإلكتروني لتفعيل حسابك في رواج. هذا الرابط صالح لمدة 60 دقيقة ويُستخدم مرة واحدة فقط.",button:"توثيق البريد",ignore:"إذا لم تنشئ هذا الحساب، تجاهل هذه الرسالة.",page:"أكّد بريدك الإلكتروني. هذا الرابط صالح لمدة 60 دقيقة ويُستخدم مرة واحدة فقط.",done:"تم توثيق بريدك الإلكتروني."},reset:{subject:"إعادة تعيين كلمة السر - rawaj.top",heading:"إعادة تعيين كلمة السر",intro:"اختر كلمة سر جديدة لحسابك في رواج. هذا الرابط صالح لمدة 60 دقيقة ويُستخدم مرة واحدة فقط.",button:"إعادة تعيين كلمة السر",ignore:"إذا لم تطلب هذا، تجاهل هذه الرسالة ولن تتغير كلمة سرك.",page:"اختر كلمة سر جديدة. هذا الرابط صالح لمدة 60 دقيقة ويُستخدم مرة واحدة فقط.",done:"تمت إعادة تعيين كلمة سرك."},wait:"انتظر قليلاً...",continue:"المتابعة إلى rawaj.top",weak:"يجب أن تكون كلمة السر 8 أحرف على الأقل.",mismatch:"كلمتا السر غير متطابقتين.",newPass:"كلمة السر الجديدة",confirmPass:"تأكيد كلمة السر الجديدة",expired:"انتهت صلاحية هذا الرابط أو استُخدم من قبل. اطلب رابطاً جديداً من rawaj.top.",error:"حدث خطأ. حاول مرة أخرى.",footer:"هذه رسالة تلقائية. يرجى عدم الرد عليها."},
en:{dir:"ltr",verify:{subject:"Verify your email - rawaj.top",heading:"Verify your email",intro:"Confirm your email address to activate your Rawaj account. This link expires in 60 minutes and can be used only once.",button:"Verify email",ignore:"If you did not create this account, ignore this email.",page:"Confirm your email address. This link expires in 60 minutes and can be used only once.",done:"Your email has been verified."},reset:{subject:"Reset your password - rawaj.top",heading:"Reset your password",intro:"Choose a new password for your Rawaj account. This link expires in 60 minutes and can be used only once.",button:"Reset password",ignore:"If you did not request this, ignore this email and your password will not change.",page:"Choose a new password. This link expires in 60 minutes and can be used only once.",done:"Your password has been reset."},wait:"Please wait...",continue:"Continue to rawaj.top",weak:"Password must be at least 8 characters.",mismatch:"Passwords do not match.",newPass:"New password",confirmPass:"Confirm new password",expired:"This link has expired or has already been used. Request a new link from rawaj.top.",error:"Something went wrong. Please try again.",footer:"This is an automated email. Please do not reply."},
fr:{dir:"ltr",verify:{subject:"Vérifiez votre e-mail - rawaj.top",heading:"Vérifiez votre e-mail",intro:"Confirmez votre adresse e-mail pour activer votre compte Rawaj. Ce lien expire dans 60 minutes et ne peut être utilisé qu'une seule fois.",button:"Vérifier l'e-mail",ignore:"Si vous n'avez pas créé ce compte, ignorez cet e-mail.",page:"Confirmez votre adresse e-mail. Ce lien expire dans 60 minutes et ne peut être utilisé qu'une seule fois.",done:"Votre e-mail a été vérifié."},reset:{subject:"Réinitialisez votre mot de passe - rawaj.top",heading:"Réinitialisez votre mot de passe",intro:"Choisissez un nouveau mot de passe pour votre compte Rawaj. Ce lien expire dans 60 minutes et ne peut être utilisé qu'une seule fois.",button:"Réinitialiser le mot de passe",ignore:"Si vous n'avez pas demandé ceci, ignorez cet e-mail et votre mot de passe ne changera pas.",page:"Choisissez un nouveau mot de passe. Ce lien expire dans 60 minutes et ne peut être utilisé qu'une seule fois.",done:"Votre mot de passe a été réinitialisé."},wait:"Veuillez patienter...",continue:"Continuer vers rawaj.top",weak:"Le mot de passe doit contenir au moins 8 caractères.",mismatch:"Les mots de passe ne correspondent pas.",newPass:"Nouveau mot de passe",confirmPass:"Confirmez le nouveau mot de passe",expired:"Ce lien a expiré ou a déjà été utilisé. Demandez un nouveau lien sur rawaj.top.",error:"Une erreur s'est produite. Réessayez.",footer:"Ceci est un e-mail automatique. Merci de ne pas y répondre."},
es:{dir:"ltr",verify:{subject:"Verifica tu correo - rawaj.top",heading:"Verifica tu correo",intro:"Confirma tu dirección de correo para activar tu cuenta de Rawaj. Este enlace caduca en 60 minutos y solo puede usarse una vez.",button:"Verificar correo",ignore:"Si no creaste esta cuenta, ignora este correo.",page:"Confirma tu dirección de correo. Este enlace caduca en 60 minutos y solo puede usarse una vez.",done:"Tu correo ha sido verificado."},reset:{subject:"Restablece tu contraseña - rawaj.top",heading:"Restablece tu contraseña",intro:"Elige una contraseña nueva para tu cuenta de Rawaj. Este enlace caduca en 60 minutos y solo puede usarse una vez.",button:"Restablecer contraseña",ignore:"Si no solicitaste esto, ignora este correo y tu contraseña no cambiará.",page:"Elige una contraseña nueva. Este enlace caduca en 60 minutos y solo puede usarse una vez.",done:"Tu contraseña ha sido restablecida."},wait:"Espera un momento...",continue:"Continuar a rawaj.top",weak:"La contraseña debe tener al menos 8 caracteres.",mismatch:"Las contraseñas no coinciden.",newPass:"Contraseña nueva",confirmPass:"Confirma la contraseña nueva",expired:"Este enlace caducó o ya se usó. Solicita uno nuevo en rawaj.top.",error:"Algo salió mal. Inténtalo de nuevo.",footer:"Este es un correo automático. No respondas."},
tr:{dir:"ltr",verify:{subject:"E-postanızı doğrulayın - rawaj.top",heading:"E-postanızı doğrulayın",intro:"Rawaj hesabınızı etkinleştirmek için e-posta adresinizi onaylayın. Bu bağlantı 60 dakika içinde sona erer ve yalnızca bir kez kullanılabilir.",button:"E-postayı doğrula",ignore:"Bu hesabı siz oluşturmadıysanız bu e-postayı yok sayın.",page:"E-posta adresinizi onaylayın. Bu bağlantı 60 dakika içinde sona erer ve yalnızca bir kez kullanılabilir.",done:"E-postanız doğrulandı."},reset:{subject:"Şifrenizi sıfırlayın - rawaj.top",heading:"Şifrenizi sıfırlayın",intro:"Rawaj hesabınız için yeni bir şifre seçin. Bu bağlantı 60 dakika içinde sona erer ve yalnızca bir kez kullanılabilir.",button:"Şifreyi sıfırla",ignore:"Bunu siz istemediyseniz bu e-postayı yok sayın; şifreniz değişmez.",page:"Yeni bir şifre seçin. Bu bağlantı 60 dakika içinde sona erer ve yalnızca bir kez kullanılabilir.",done:"Şifreniz sıfırlandı."},wait:"Lütfen bekleyin...",continue:"rawaj.top adresine devam et",weak:"Şifre en az 8 karakter olmalıdır.",mismatch:"Şifreler eşleşmiyor.",newPass:"Yeni şifre",confirmPass:"Yeni şifreyi onaylayın",expired:"Bu bağlantının süresi doldu veya zaten kullanıldı. rawaj.top üzerinden yeni bir bağlantı isteyin.",error:"Bir şeyler ters gitti. Lütfen tekrar deneyin.",footer:"Bu otomatik bir e-postadır. Lütfen yanıtlamayın."},
ur:{dir:"rtl",verify:{subject:"اپنا ای میل تصدیق کریں - rawaj.top",heading:"اپنا ای میل تصدیق کریں",intro:"اپنا Rawaj اکاؤنٹ فعال کرنے کے لیے اپنا ای میل ایڈریس تصدیق کریں۔ یہ لنک 60 منٹ میں ختم ہو جاتا ہے اور صرف ایک بار استعمال ہو سکتا ہے۔",button:"ای میل تصدیق کریں",ignore:"اگر آپ نے یہ اکاؤنٹ نہیں بنایا تو اس ای میل کو نظر انداز کریں۔",page:"اپنا ای میل ایڈریس تصدیق کریں۔ یہ لنک 60 منٹ میں ختم ہو جاتا ہے اور صرف ایک بار استعمال ہو سکتا ہے۔",done:"آپ کا ای میل تصدیق ہو گیا ہے۔"},reset:{subject:"اپنا پاس ورڈ دوبارہ ترتیب دیں - rawaj.top",heading:"اپنا پاس ورڈ دوبارہ ترتیب دیں",intro:"اپنے Rawaj اکاؤنٹ کے لیے نیا پاس ورڈ منتخب کریں۔ یہ لنک 60 منٹ میں ختم ہو جاتا ہے اور صرف ایک بار استعمال ہو سکتا ہے۔",button:"پاس ورڈ دوبارہ ترتیب دیں",ignore:"اگر آپ نے یہ درخواست نہیں کی تو اس ای میل کو نظر انداز کریں؛ آپ کا پاس ورڈ نہیں بدلے گا۔",page:"نیا پاس ورڈ منتخب کریں۔ یہ لنک 60 منٹ میں ختم ہو جاتا ہے اور صرف ایک بار استعمال ہو سکتا ہے۔",done:"آپ کا پاس ورڈ دوبارہ ترتیب دے دیا گیا ہے۔"},wait:"براہ کرم انتظار کریں...",continue:"rawaj.top پر جاری رکھیں",weak:"پاس ورڈ کم از کم 8 حروف کا ہونا چاہیے۔",mismatch:"پاس ورڈ مماثل نہیں ہیں۔",newPass:"نیا پاس ورڈ",confirmPass:"نئے پاس ورڈ کی تصدیق کریں",expired:"اس لنک کی میعاد ختم ہو گئی ہے یا یہ پہلے استعمال ہو چکا ہے۔ rawaj.top سے نیا لنک طلب کریں۔",error:"کچھ غلط ہو گیا۔ دوبارہ کوشش کریں۔",footer:"یہ خودکار ای میل ہے۔ براہ کرم جواب نہ دیں۔"},
hi:{dir:"ltr",verify:{subject:"अपना ईमेल सत्यापित करें - rawaj.top",heading:"अपना ईमेल सत्यापित करें",intro:"अपना Rawaj खाता सक्रिय करने के लिए अपना ईमेल पता पुष्टि करें। यह लिंक 60 मिनट में समाप्त हो जाता है और केवल एक बार उपयोग किया जा सकता है।",button:"ईमेल सत्यापित करें",ignore:"यदि आपने यह खाता नहीं बनाया है, तो इस ईमेल को अनदेखा करें।",page:"अपना ईमेल पता पुष्टि करें। यह लिंक 60 मिनट में समाप्त हो जाता है और केवल एक बार उपयोग किया जा सकता है।",done:"आपका ईमेल सत्यापित हो गया है।"},reset:{subject:"अपना पासवर्ड रीसेट करें - rawaj.top",heading:"अपना पासवर्ड रीसेट करें",intro:"अपने Rawaj खाते के लिए नया पासवर्ड चुनें। यह लिंक 60 मिनट में समाप्त हो जाता है और केवल एक बार उपयोग किया जा सकता है।",button:"पासवर्ड रीसेट करें",ignore:"यदि आपने यह अनुरोध नहीं किया है, तो इस ईमेल को अनदेखा करें; आपका पासवर्ड नहीं बदलेगा।",page:"नया पासवर्ड चुनें। यह लिंक 60 मिनट में समाप्त हो जाता है और केवल एक बार उपयोग किया जा सकता है।",done:"आपका पासवर्ड रीसेट हो गया है।"},wait:"कृपया प्रतीक्षा करें...",continue:"rawaj.top पर जारी रखें",weak:"पासवर्ड कम से कम 8 अक्षरों का होना चाहिए।",mismatch:"पासवर्ड मेल नहीं खाते।",newPass:"नया पासवर्ड",confirmPass:"नए पासवर्ड की पुष्टि करें",expired:"यह लिंक समाप्त हो गया है या पहले ही उपयोग किया जा चुका है। rawaj.top से नया लिंक मांगें।",error:"कुछ गलत हो गया। कृपया फिर से प्रयास करें।",footer:"यह स्वचालित ईमेल है। कृपया उत्तर न दें।"},
pt:{dir:"ltr",verify:{subject:"Verifique seu e-mail - rawaj.top",heading:"Verifique seu e-mail",intro:"Confirme seu endereço de e-mail para ativar sua conta Rawaj. Este link expira em 60 minutos e só pode ser usado uma vez.",button:"Verificar e-mail",ignore:"Se você não criou esta conta, ignore este e-mail.",page:"Confirme seu endereço de e-mail. Este link expira em 60 minutos e só pode ser usado uma vez.",done:"Seu e-mail foi verificado."},reset:{subject:"Redefina sua senha - rawaj.top",heading:"Redefina sua senha",intro:"Escolha uma nova senha para sua conta Rawaj. Este link expira em 60 minutos e só pode ser usado uma vez.",button:"Redefinir senha",ignore:"Se você não solicitou isto, ignore este e-mail e sua senha não mudará.",page:"Escolha uma nova senha. Este link expira em 60 minutos e só pode ser usado uma vez.",done:"Sua senha foi redefinida."},wait:"Aguarde...",continue:"Continuar para rawaj.top",weak:"A senha deve ter pelo menos 8 caracteres.",mismatch:"As senhas não coincidem.",newPass:"Nova senha",confirmPass:"Confirme a nova senha",expired:"Este link expirou ou já foi usado. Solicite um novo em rawaj.top.",error:"Algo deu errado. Tente novamente.",footer:"Este é um e-mail automático. Não responda."},
id:{dir:"ltr",verify:{subject:"Verifikasi email Anda - rawaj.top",heading:"Verifikasi email Anda",intro:"Konfirmasi alamat email Anda untuk mengaktifkan akun Rawaj. Tautan ini kedaluwarsa dalam 60 menit dan hanya dapat digunakan sekali.",button:"Verifikasi email",ignore:"Jika Anda tidak membuat akun ini, abaikan email ini.",page:"Konfirmasi alamat email Anda. Tautan ini kedaluwarsa dalam 60 menit dan hanya dapat digunakan sekali.",done:"Email Anda telah diverifikasi."},reset:{subject:"Atur ulang kata sandi Anda - rawaj.top",heading:"Atur ulang kata sandi Anda",intro:"Pilih kata sandi baru untuk akun Rawaj Anda. Tautan ini kedaluwarsa dalam 60 menit dan hanya dapat digunakan sekali.",button:"Atur ulang kata sandi",ignore:"Jika Anda tidak memintanya, abaikan email ini dan kata sandi Anda tidak akan berubah.",page:"Pilih kata sandi baru. Tautan ini kedaluwarsa dalam 60 menit dan hanya dapat digunakan sekali.",done:"Kata sandi Anda telah diatur ulang."},wait:"Mohon tunggu...",continue:"Lanjutkan ke rawaj.top",weak:"Kata sandi harus minimal 8 karakter.",mismatch:"Kata sandi tidak cocok.",newPass:"Kata sandi baru",confirmPass:"Konfirmasi kata sandi baru",expired:"Tautan ini telah kedaluwarsa atau sudah digunakan. Minta tautan baru dari rawaj.top.",error:"Terjadi kesalahan. Silakan coba lagi.",footer:"Ini email otomatis. Mohon jangan dibalas."}
};
function authCopy(lang,type){const t=AUTH_TEXT[authLang(lang)];return {...t,...t[type]};}

async function createAuthLink(env, type, oobLink, lang) {
  lang = authLang(lang);
  const code = new URL(oobLink).searchParams.get("oobCode");
  if (!code) throw new Error("oob_missing");
  const token = bytesToB64url(crypto.getRandomValues(new Uint8Array(32)));
  const id = await sha256Hex(token);
  const access = await googleAccessToken(env);
  const now = Date.now();
  const res = await ft(
    `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents/authLinks?documentId=${id}`,
    { method: "POST", headers: { Authorization: `Bearer ${access}`, "Content-Type": "application/json" },
      body: JSON.stringify({ fields: {
        type: { stringValue: type },
        vault: { stringValue: await encryptSocial(env, { oobCode: code }) },
        used: { booleanValue: false }, lang: { stringValue: lang },
        expiresAt: { timestampValue: new Date(now + 3600_000).toISOString() },
        createdAt: { timestampValue: new Date(now).toISOString() },
      } }) });
  if (!res.ok) throw new Error("auth_link_store_failed");
  return `https://rawaj.top/${type === "verify" ? "activation" : "reset-password"}/${token}?lang=${lang}`;
}
async function consumeAuthLink(env, request, type) {
  const body = await readJsonBody(request).catch(() => ({}));
  const token = typeof body.token === "string" ? body.token : "";
  const password = typeof body.password === "string" ? body.password : "";
  if (!/^[A-Za-z0-9_-]{40,60}$/.test(token)) return json(env, request, 410, { error: "link_invalid_or_expired" });
  if (type === "reset" && password.length < 8) return json(env, request, 400, { error: "weak_password" });
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  if (await rateLimitedDurable(env, "auth-link-ip:" + ip, 30, 3600_000)) return json(env, request, 429, { error: "rate_limited" });
  const id = await sha256Hex(token);
  const access = await googleAccessToken(env);
  const docUrl = `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents/authLinks/${id}`;
  const got = await ft(docUrl, { headers: { Authorization: `Bearer ${access}` } });
  if (!got.ok) return json(env, request, 410, { error: "link_invalid_or_expired" });
  const doc = await got.json(); const f = doc.fields || {};
  if (f.type?.stringValue !== type || f.used?.booleanValue || Date.parse(f.expiresAt?.timestampValue || "") <= Date.now())
    return json(env, request, 410, { error: "link_invalid_or_expired" });
  const claim = await ft(`https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents:commit`, {
    method: "POST", headers: { Authorization: `Bearer ${access}`, "Content-Type": "application/json" },
    body: JSON.stringify({ writes: [{ update: { name: doc.name, fields: {
      used: { booleanValue: true }, usedAt: { timestampValue: new Date().toISOString() } } },
      updateMask: { fieldPaths: ["used", "usedAt"] }, currentDocument: { updateTime: doc.updateTime } }] }) });
  if (!claim.ok) return json(env, request, 410, { error: "link_invalid_or_expired" });
  let oobCode = "";
  try { oobCode = (await decryptSocial(env, f.vault?.stringValue))?.oobCode || ""; } catch {}
  const endpoint = type === "verify" ? "accounts:update" : "accounts:resetPassword";
  const payload = type === "verify" ? { oobCode } : { oobCode, newPassword: password };
  let res;
  try {
    res = await ft(`https://identitytoolkit.googleapis.com/v1/${endpoint}`, {
      method: "POST", headers: { Authorization: `Bearer ${access}`, "Content-Type": "application/json" },
      body: JSON.stringify(payload) });
  } catch { res = null; }
  if (!res || !res.ok) {
    const data = res ? await res.json().catch(() => ({})) : {};
    const code = String(data?.error?.message || "");
    if (!res || res.status >= 500) {
      await ft(docUrl + "?updateMask.fieldPaths=used", { method: "PATCH",
        headers: { Authorization: `Bearer ${access}`, "Content-Type": "application/json" },
        body: JSON.stringify({ fields: { used: { booleanValue: false } } }) }).catch(() => null);
      return json(env, request, 502, { error: "try_again" });
    }
    return json(env, request, 410, { error: "link_invalid_or_expired" });
  }
  return json(env, request, 200, { ok: true });
}


function authPage(type, lang) {
  lang = authLang(lang);
  const c = authCopy(lang, type);
  const verify = type === "verify";
  const body = verify
    ? `<p>${c.page}</p><div id="form"><button id="go">${c.button}</button></div>`
    : `<p>${c.page}</p><div id="form"><input id="p1" type="password" autocomplete="new-password" placeholder="${c.newPass}"><input id="p2" type="password" autocomplete="new-password" placeholder="${c.confirmPass}"><button id="go">${c.button}</button></div>`;
  const script = verify
    ? `document.getElementById('go').onclick=()=>send('');`
    : `document.getElementById('go').onclick=()=>{const a=document.getElementById('p1').value,b=document.getElementById('p2').value;if(a!==b){msg.textContent=${JSON.stringify(c.mismatch)};return;}send(a);};`;
  return new Response(`<!doctype html><html lang="${lang}" dir="${c.dir}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><title>${c.subject}</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#120826;color:#fff;font-family:Arial,sans-serif;padding:20px;box-sizing:border-box}main{width:min(440px,100%);background:#1d0f3d;border:1px solid #f2b63c66;border-radius:24px;padding:36px;box-sizing:border-box;text-align:center}h1{margin:0 0 12px;font-size:30px}p{color:#ddd6fe;line-height:1.6}input{width:100%;box-sizing:border-box;padding:14px;margin:8px 0;border-radius:12px;border:1px solid #8b5cf6;font-size:16px}button,a.btn{display:block;width:100%;box-sizing:border-box;padding:15px;margin-top:16px;border:0;border-radius:999px;background:linear-gradient(135deg,#f2b63c,#ffd76a);color:#2a1060;font-weight:700;font-size:17px;text-decoration:none;cursor:pointer}.logo{color:#ffd76a;font-size:42px;font-weight:800;margin-bottom:18px}.site{color:#c4b5fd;margin-bottom:24px}</style></head><body><main><div class="logo">Rawaj</div><div class="site">rawaj.top</div><h1>${c.heading}</h1>${body}<p id="msg" role="status"></p></main><script>
const token=location.pathname.split('/').filter(Boolean).pop()||'';
try{localStorage.setItem('rawaj-lang',${JSON.stringify(lang)})}catch(e){}
history.replaceState(null,'','/${verify ? "activation" : "reset-password"}');
const msg=document.getElementById('msg');
async function send(password){msg.textContent=${JSON.stringify(c.wait)};try{const r=await fetch('/auth/${verify ? "verify-email" : "reset-password"}',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({token,password})});const d=await r.json().catch(()=>({}));
if(r.ok){msg.textContent=${JSON.stringify(c.done)};document.getElementById('form').innerHTML='<a class="btn" href="https://rawaj.top/">${c.continue}</a>';}
else if(d.error==='weak_password')msg.textContent=${JSON.stringify(c.weak)};
else if(d.error==='try_again')msg.textContent=${JSON.stringify(c.error)};
else msg.textContent=${JSON.stringify(c.expired)};}catch(e){msg.textContent=${JSON.stringify(c.error)};}}
${script}</script></body></html>`, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff", "X-Frame-Options": "DENY", "Strict-Transport-Security": "max-age=31536000; includeSubDomains", "Content-Security-Policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'" } });
}

// ---------- Styled verification email (exact approved design) ----------
function verificationEmailHtml(link, opts = {}) {
  const lang = authLang(opts.lang);
  const c = authCopy(lang, opts.type || "verify");
  const title = c.subject;
  const heading = c.heading;
  const intro = c.intro;
  const button = c.button;
  const ignore = c.ignore;
  const safe = link.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
  return `<!DOCTYPE html><html lang="${lang}" dir="${c.dir}"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title></head>
<body style="margin:0;padding:0;background:#eef1f6;font-family:'Segoe UI',Tahoma,Arial,sans-serif;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#eef1f6;padding:24px 12px;"><tr><td align="center">
<table role="presentation" width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background:#ffffff;border-radius:24px;overflow:hidden;">
<tr><td style="background:#0a192f;border-top:8px solid #c9a227;padding:36px 32px 30px;text-align:center;">
<div style="font-size:52px;font-weight:800;color:#e8c55a;line-height:1.2;">Rawaj</div>
<div style="font-size:16px;color:#ffffff;margin-top:6px;">rawaj.top</div></td></tr>
<tr><td style="padding:34px 36px 8px;text-align:${c.dir === "rtl" ? "right" : "left"};">
<div style="font-size:26px;font-weight:800;color:#0a192f;">${heading}</div>
<p style="font-size:17px;line-height:1.9;color:#1b2230;margin:14px 0 0;">${intro}</p></td></tr>
<tr><td style="padding:26px 36px;text-align:center;">
<a href="${safe}" style="display:inline-block;background:#c9a227;color:#0a192f;font-size:19px;font-weight:800;text-decoration:none;padding:16px 64px;border-radius:999px;">${button}</a></td></tr>
<tr><td style="padding:4px 36px 10px;text-align:center;">
<p style="font-size:14px;line-height:1.9;color:#6b7280;margin:0;">${ignore}</p>
<p style="font-size:12px;line-height:1.8;color:#9aa3b2;margin:14px 0 0;direction:ltr;word-break:break-all;">${safe}</p></td></tr>
<tr><td style="padding:18px 36px 30px;text-align:center;border-top:1px solid #e5e7eb;">
<div style="font-size:15px;font-weight:700;color:#102a4c;">Rawaj - rawaj.top</div>
<div style="font-size:13px;color:#6b7280;margin-top:5px;">${c.footer}</div></td></tr>
</table></td></tr></table></body></html>`;
}

// إرسال بريد: Mailjet أولاً ثم Brevo احتياطياً عند فشله. يعيد true/false فقط.
function mailConfigured(env) {
  const sender = env.SENDER_EMAIL || env.BREVO_SENDER_EMAIL;
  return Boolean(sender && ((env.MAILJET_API_KEY && env.MAILJET_SECRET_KEY) || env.BREVO_API_KEY));
}
async function sendMail(env, to, subject, html, text) {
  const senderEmail = env.SENDER_EMAIL || env.BREVO_SENDER_EMAIL;
  if (!senderEmail) return false;
  if (env.MAILJET_API_KEY && env.MAILJET_SECRET_KEY) {
    try {
      const res = await ft("https://api.mailjet.com/v3.1/send", {
        method: "POST", signal: AbortSignal.timeout(10000),
        headers: { Authorization: "Basic " + btoa(`${env.MAILJET_API_KEY}:${env.MAILJET_SECRET_KEY}`),
          "Content-Type": "application/json" },
        body: JSON.stringify({ Messages: [{ From: { Email: senderEmail, Name: "Rawaj" },
          To: [{ Email: to }], Subject: subject, HTMLPart: html, TextPart: text }] }),
      });
      if (res.ok) return true;
      logEvent("mailjet_send_failed", { status: res.status });
    } catch { logEvent("mailjet_send_failed", {}); }
  }
  if (env.BREVO_API_KEY) {
    try {
      const res = await ft("https://api.brevo.com/v3/smtp/email", {
        method: "POST", signal: AbortSignal.timeout(10000),
        headers: { "api-key": env.BREVO_API_KEY, "Content-Type": "application/json" },
        body: JSON.stringify({ sender: { name: "Rawaj", email: senderEmail },
          to: [{ email: to }], subject, htmlContent: html, textContent: text }),
      });
      if (res.ok) return true;
      logEvent("brevo_send_failed", { status: res.status });
    } catch { logEvent("brevo_send_failed", {}); }
  }
  return false;
}

async function sendVerification(env, request) {
  const user = await verifyIdToken(request, env);
  if (!user.email) return json(env, request, 400, { error: "no_email" });
  if (await rateLimitedDurable(env, "verify:" + user.sub, 3, 3600_000)) return json(env, request, 429, { error: "rate_limited" });
  if (user.email_verified) return json(env, request, 200, { ok: true, already: true });
  if (!mailConfigured(env)) return json(env, request, 503, { error: "mail_not_configured" });
  const reqBody = await readJsonBody(request).catch((e) => { if (e && e.message === "too_large") throw e; return {}; });
  const lang = authLang(reqBody.lang);
  const c = authCopy(lang, "verify");
  const access = await googleAccessToken(env);
  const linkRes = await ft("https://identitytoolkit.googleapis.com/v1/accounts:sendOobCode", {
    method: "POST",
    signal: AbortSignal.timeout(10000),
    headers: { Authorization: `Bearer ${access}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      requestType: "VERIFY_EMAIL",
      email: user.email,
      returnOobLink: true,
      targetProjectId: PROJECT_ID,
      continueUrl: env.APP_URL || "https://rawaj.top/",
    }),
  });
  const linkData = await linkRes.json().catch(() => ({}));
  if (!linkRes.ok || !linkData.oobLink) return json(env, request, 502, { error: "link_failed" });
  const rawajLink = await createAuthLink(env, "verify", linkData.oobLink, lang);
  const html = verificationEmailHtml(rawajLink, { lang, type: "verify" });
  const text = `${c.subject}\n${rawajLink}\n${c.intro}`;
  if (!(await sendMail(env, user.email, c.subject, html, text)))
    return json(env, request, 502, { error: "mail_failed" });
  return json(env, request, 200, { ok: true });
}

async function sendPasswordReset(env, request) {
  const body = await readJsonBody(request).catch((e) => { if (e && e.message === "too_large") throw e; return {}; });
  const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
  const lang = authLang(body.lang);
  const c = authCopy(lang, "reset");
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return json(env, request, 400, { error: "bad_email" });
  // غياب إعداد البريد يُعلن للجميع قبل أي فحص حساب: لا يكشف وجود الحساب
  if (!mailConfigured(env)) return json(env, request, 503, { error: "mail_not_configured" });
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  if (await rateLimitedDurable(env, "reset:" + email, 3, 3600_000) || await rateLimitedDurable(env, "reset-ip:" + ip, 10, 3600_000)) return json(env, request, 200, { ok: true });
  const access = await googleAccessToken(env);
  const linkRes = await ft("https://identitytoolkit.googleapis.com/v1/accounts:sendOobCode", {
    method: "POST",
    signal: AbortSignal.timeout(10000),
    headers: { Authorization: `Bearer ${access}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      requestType: "PASSWORD_RESET",
      email,
      returnOobLink: true,
      targetProjectId: PROJECT_ID,
      continueUrl: env.APP_URL || "https://rawaj.top/",
    }),
  });
  const linkData = await linkRes.json().catch(() => ({}));
  if (!linkData.oobLink) {
    // حساب غير موجود أو خطأ عابر: نفس الرد الخارجي حتى لا نكشف وجود الحساب،
    // لكن الخطأ العابر يُسجَّل ويُنبَّه المالك بدل ابتلاعه بصمت.
    if (linkRes.status >= 500) {
      logEvent("password_reset_link_failed", { status: linkRes.status });
      await enqueueOpsJob(env, "owner_alert", { text: "تنبيه رواج: تعذّر توليد رابط إعادة تعيين كلمة السر (خطأ خادم عند مزوّد الهوية)." });
    }
    return json(env, request, 200, { ok: true });
  }
  const rawajLink = await createAuthLink(env, "reset", linkData.oobLink, lang);
  const html = verificationEmailHtml(rawajLink, { lang, type: "reset" });
  const text = `${c.subject}\n${rawajLink}\n${c.intro}`;
  if (!(await sendMail(env, email, c.subject, html, text))) {
    // لا نعيد خطأً هنا حتى لا نكشف أن الحساب موجود؛ نسجّل وننبّه المالك.
    logEvent("password_reset_mail_failed", {});
    await enqueueOpsJob(env, "owner_alert", { text: "تنبيه رواج: فشل إرسال بريد إعادة تعيين كلمة السر عبر كل المزوّدين." });
  }
  return json(env, request, 200, { ok: true });
}

// ---------- رصد أخطاء خفيف من المتصفح (بدون محتوى المستخدم) ----------
async function clientError(env, request) {
  const origin = request.headers.get("Origin") || "";
  const allowed = String(env.ALLOWED_ORIGINS || "https://rawaj.top,https://www.rawaj.top")
    .split(",").map((s) => s.trim()).filter(Boolean);
  if (!allowed.includes(origin)) return json(env, request, 403, { error: "bad_origin" });
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  if (await rateLimitedDurable(env, "clienterr:" + ip, 20, 3600_000)) return json(env, request, 429, { error: "rate_limited" });
  // سقف عالمي يومي لكل الأخطاء مجتمعة، حتى لا يغرق أي توزيع IP المجموعة
  if (await rateLimitedDurable(env, "clienterr-global", 500, 86400_000)) return json(env, request, 429, { error: "rate_limited" });
  let body = {};
  try { body = await readJsonBody(request, 2048); } catch (e) {
    if (e && e.message === "too_large") return json(env, request, 413, { error: "too_large" });
    return json(env, request, 400, { error: "bad_body" });
  }
  const clean = (s, n) => String(s || "")
    .replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, "[email]")
    .replace(/\/(activation|reset-password)\/[^\s"'/]+/g, "/$1/[redacted]")
    .replace(/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, "[token]")
    .replace(/(oobCode|token|password)=[^\s&"']+/gi, "$1=[redacted]")
    .slice(0, n);
  const message = clean(body.message, 300);
  const source = clean(String(body.source || "").split("?")[0], 200);
  const line = Math.max(0, Math.min(1000000, body.line | 0));
  const ua = clean(request.headers.get("User-Agent"), 160);
  const access = await googleAccessToken(env);
  // إزالة التكرار: نفس الخطأ (رسالة+مصدر+سطر) مستند واحد بعدّاد،
  // معرفه بصمة SHA-256، والكتابة مشروطة بـupdateTime عند التزامن.
  const digest = await crypto.subtle.digest("SHA-256",
    new TextEncoder().encode(message + "|" + source + "|" + line));
  const fp = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 40);
  const url = `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents/clientErrors/${fp}`;
  for (let attempt = 0; attempt < 3; attempt++) {
    const existing = await ft(url, { headers: { Authorization: `Bearer ${access}` } });
    let count = 0, updateTime = null, firstAt = new Date().toISOString();
    if (existing.ok) {
      const doc = await existing.json();
      updateTime = doc.updateTime;
      count = Number(doc.fields?.count?.integerValue || 0);
      firstAt = doc.fields?.firstAt?.timestampValue || doc.fields?.at?.timestampValue || firstAt;
    } else if (existing.status !== 404) return json(env, request, 502, { error: "store_failed" });
    const nowIso = new Date().toISOString();
    const write = { update: {
        name: `projects/${PROJECT_ID}/databases/(default)/documents/clientErrors/${fp}`,
        fields: {
          message: { stringValue: message },
          source: { stringValue: source },
          line: { integerValue: String(line) },
          ua: { stringValue: ua },
          count: { integerValue: String(count + 1) },
          firstAt: { timestampValue: firstAt },
          lastAt: { timestampValue: nowIso },
          at: { timestampValue: nowIso },
        } },
      updateMask: { fieldPaths: ["message", "source", "line", "ua", "count", "firstAt", "lastAt", "at"] },
      currentDocument: updateTime ? { updateTime } : { exists: false } };
    const commit = await ft(
      `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents:commit`,
      { method: "POST", headers: { Authorization: `Bearer ${access}`, "Content-Type": "application/json" },
        body: JSON.stringify({ writes: [write] }) });
    if (commit.ok) return json(env, request, 200, { ok: true });
    if (commit.status !== 409 && commit.status !== 400) return json(env, request, 502, { error: "store_failed" });
  }
  return json(env, request, 502, { error: "store_failed" });
}

// ---------- Plan limits enforced server-side ----------
const PLAN_CREDITS = { free: 2, pro: 300, business: 1000 }; // المجانية: توليدان يومياً
function firestoreDocUrl(uid) {
  return `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents/users/${encodeURIComponent(uid)}`;
}
async function readUserWork(env, uid) {
  const access = await googleAccessToken(env);
  const res = await ft(firestoreDocUrl(uid), { headers: { Authorization: `Bearer ${access}` } });
  if (res.status === 404) return { access, work: null };
  if (!res.ok) throw new Error("firestore_read_failed");
  const doc = await res.json();
  const raw = doc?.fields?.data?.stringValue;
  let work = null;
  try { work = raw ? JSON.parse(raw) : null; } catch { work = null; }
  return { access, work };
}
async function writeUserWork(access, uid, work) {
  const res = await ft(firestoreDocUrl(uid) + "?updateMask.fieldPaths=data&updateMask.fieldPaths=updatedAt", {
    method: "PATCH",
    headers: { Authorization: `Bearer ${access}`, "Content-Type": "application/json" },
    body: JSON.stringify({ fields: {
      data: { stringValue: JSON.stringify(work) },
      updatedAt: { timestampValue: new Date().toISOString() },
    } }),
  });
  if (!res.ok) throw new Error("firestore_write_failed");
}
function entitlementDocUrl(uid) {
  return `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents/entitlements/${encodeURIComponent(uid)}`;
}
async function readEntitlement(env, uid) {
  const access = await googleAccessToken(env);
  const res = await ft(entitlementDocUrl(uid), { headers: { Authorization: `Bearer ${access}` } });
  if (res.status === 404) return { access, ent: null };
  if (!res.ok) throw new Error("entitlement_read_failed");
  const doc = await res.json();
  const f = doc?.fields || {};
  return { access, ent: parseEntitlementFields(f) };
}
function parseEntitlementFields(f = {}) {
  const intVal = (v) => typeof v?.integerValue === "string" ? Number(v.integerValue) : undefined;
  return {
    plan: f.plan?.stringValue || "free",
    credits: intVal(f.credits),
    extraCredits: Math.max(0, intVal(f.extraCredits) || 0),
    unlimited: !!f.unlimited?.booleanValue,
    unlimitedExpiresAt: f.unlimitedExpiresAt?.timestampValue || null,
    creditPeriod: f.creditPeriod?.stringValue || "",
    billingPeriod: (f.billingPeriod?.stringValue === "monthly" || f.billingPeriod?.stringValue === "yearly") ? f.billingPeriod.stringValue : null,
    expiresAt: f.expiresAt?.timestampValue || null,
  };
}
async function writeEntitlement(access, uid, ent) {
  const fields = {
    plan: { stringValue: ent.plan },
    credits: { integerValue: String(ent.credits) },
    creditPeriod: { stringValue: ent.creditPeriod },
    extraCredits: { integerValue: String(Math.max(0, Math.floor(ent.extraCredits || 0))) },
    unlimited: { booleanValue: !!ent.unlimited },
    updatedAt: { timestampValue: new Date().toISOString() },
  };
  if (ent.lastBinanceClaim) fields.lastBinanceClaim = { stringValue: String(ent.lastBinanceClaim) };
  fields.billingPeriod = ent.billingPeriod ? { stringValue: ent.billingPeriod } : { nullValue: null };
  fields.expiresAt = ent.expiresAt ? { timestampValue: ent.expiresAt } : { nullValue: null };
  fields.unlimitedExpiresAt = ent.unlimitedExpiresAt ? { timestampValue: ent.unlimitedExpiresAt } : { nullValue: null };
  const mask = Object.keys(fields).map((k) => `updateMask.fieldPaths=${k}`).join("&");
  const res = await ft(entitlementDocUrl(uid) + "?" + mask, {
    method: "PATCH",
    headers: { Authorization: `Bearer ${access}`, "Content-Type": "application/json" },
    body: JSON.stringify({ fields }),
  });
  if (!res.ok) throw new Error("entitlement_write_failed");
}
// مالك المنصة: لا بريد صريح في الكود العام. إن ضُبط سرّ OWNER_EMAILS
// (أو الاسم الأقدم OWNER_BUSINESS_EMAILS، مفصولة بفواصل) يُستخدم هو؛
// وإلا تُقارن بصمة SHA-256 للبريد المُطبَّع (trim + lowercase) ببصمة
// المالك الثابتة أدناه، فيعمل تقييد الإدارة ببريد المالك الموثّق دون أي إعداد.
const OWNER_EMAIL_SHA256 = "90dd69e14dae8a18334fe9a7fa148d9fd9348fa222e63d249233ae311acfc245";
async function isOwnerBusiness(env, user) {
  const email = String(user?.email || "").trim().toLowerCase();
  if (!email || !user?.email_verified) return false;
  const list = String(env?.OWNER_EMAILS || env?.OWNER_BUSINESS_EMAILS || "")
    .split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (list.length) return list.includes(email);
  return timingSafeEqual(await sha256Hex(email), OWNER_EMAIL_SHA256);
}
async function ensureOwnerEntitlement(env, user) {
  if (!(await isOwnerBusiness(env, user))) return null;
  const { access, ent } = await readEntitlement(env, user.sub);
  const period = new Date().toISOString().slice(0, 7);
  if (ent && ent.plan === "business" && ent.unlimited && !ent.unlimitedExpiresAt) return ent;
  const upgraded = { ...(ent || {}), plan: "business", credits: PLAN_CREDITS.business,
    creditPeriod: period, unlimited: true, unlimitedExpiresAt: null, expiresAt: null };
  await writeEntitlement(access, user.sub, upgraded);
  return upgraded;
}
// منح مجاني محدد المدة بقرار صاحب الموقع: قائمة COMP_GRANTS_JSON السرية
// (Worker secret) بصيغة [{"email":"...","plan":"business","billingPeriod":"yearly","expiresAt":"ISO"}]
// لا بريد في الكود العام. يطبق عند أول دخول موثّق بنفس البريد، وينتهي بتاريخه.
async function ensureCompGrant(env, user) {
  const email = String(user?.email || "").trim().toLowerCase();
  if (!email || !user?.email_verified || !env.COMP_GRANTS_JSON) return null;
  let grants;
  try { grants = JSON.parse(env.COMP_GRANTS_JSON); } catch { return null; }
  if (!Array.isArray(grants)) return null;
  const g = grants.find((x) => String(x?.email || "").trim().toLowerCase() === email
    && Object.hasOwn(PLAN_CREDITS, x?.plan) && x.plan !== "free"
    && x?.expiresAt && Date.parse(x.expiresAt) > Date.now());
  if (!g) return null;
  const { access, ent } = await readEntitlement(env, user.sub);
  const period = new Date().toISOString().slice(0, 7);
  const billingPeriod = g.billingPeriod === "monthly" ? "monthly" : "yearly";
  if (ent && ent.plan === g.plan && ent.billingPeriod === billingPeriod && ent.expiresAt === g.expiresAt) return ent;
  const credits = ent && ent.plan === g.plan && ent.creditPeriod === period && typeof ent.credits === "number"
    ? ent.credits : PLAN_CREDITS[g.plan];
  const granted = { ...(ent || {}), plan: g.plan, credits, creditPeriod: period, billingPeriod, expiresAt: g.expiresAt };
  await writeEntitlement(access, user.sub, granted);
  return granted;
}
async function ensureGrantedEntitlement(env, user) {
  return (await ensureOwnerEntitlement(env, user)) ||
    (await ensurePendingAdminGrant(env, user)) || (await ensureCompGrant(env, user));
}


function adminGrantDocUrl(id) {
  return `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents/adminGrants/${id}`;
}
function applyGrantToEntitlement(ent, grant) {
  const now = Date.now();
  const current = planState(ent || { plan: "free" });
  const next = { ...(ent || {}), plan: current.plan, credits: current.baseCredits,
    creditPeriod: current.period, extraCredits: current.extraCredits,
    unlimited: current.unlimited, unlimitedExpiresAt: ent?.unlimitedExpiresAt || null,
    billingPeriod: ent?.billingPeriod || null, expiresAt: ent?.expiresAt || null };
  if (grant.plan) {
    const days = Number(grant.durationDays || 0);
    const expiresAt = days > 0 ? new Date(now + days * 86400_000).toISOString() : null;
    if (grant.plan === "unlimited") {
      next.plan = "business"; next.credits = PLAN_CREDITS.business;
      next.creditPeriod = new Date().toISOString().slice(0, 7);
      next.unlimited = true; next.unlimitedExpiresAt = expiresAt;
      next.billingPeriod = days >= 365 ? "yearly" : days > 0 ? "monthly" : null;
      next.expiresAt = expiresAt;
    } else {
      next.plan = grant.plan;
      next.credits = PLAN_CREDITS[grant.plan];
      next.creditPeriod = grant.plan === "free" ? new Date().toISOString().slice(0, 10)
        : new Date().toISOString().slice(0, 7);
      next.unlimited = false; next.unlimitedExpiresAt = null;
      next.billingPeriod = grant.plan === "free" ? null : days >= 365 ? "yearly" : days > 0 ? "monthly" : null;
      next.expiresAt = grant.plan === "free" ? null : expiresAt;
    }
  }
  if (grant.generations > 0) next.extraCredits += grant.generations;
  return next;
}
async function grantEntitlementByUid(env, uid, grant) {
  const access = await googleAccessToken(env);
  for (let attempt = 0; attempt < 5; attempt++) {
    const res = await ft(entitlementDocUrl(uid), { headers: { Authorization: `Bearer ${access}` } });
    let ent = null, updateTime = null;
    if (res.ok) { const doc = await res.json(); updateTime = doc.updateTime; ent = parseEntitlementFields(doc.fields || {}); }
    else if (res.status !== 404) throw new Error("entitlement_read_failed");
    const next = applyGrantToEntitlement(ent, grant);
    const fields = {
      plan: { stringValue: next.plan }, credits: { integerValue: String(next.credits) },
      extraCredits: { integerValue: String(next.extraCredits) },
      unlimited: { booleanValue: !!next.unlimited },
      creditPeriod: { stringValue: next.creditPeriod },
      updatedAt: { timestampValue: new Date().toISOString() },
    };
    fields.billingPeriod = next.billingPeriod ? { stringValue: next.billingPeriod } : { nullValue: null };
    fields.expiresAt = next.expiresAt ? { timestampValue: next.expiresAt } : { nullValue: null };
    fields.unlimitedExpiresAt = next.unlimitedExpiresAt ? { timestampValue: next.unlimitedExpiresAt } : { nullValue: null };
    const name = `projects/${PROJECT_ID}/databases/(default)/documents/entitlements/${uid}`;
    const commit = await ft(`https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents:commit`, {
      method: "POST", headers: { Authorization: `Bearer ${access}`, "Content-Type": "application/json" },
      body: JSON.stringify({ writes: [{ update: { name, fields },
        updateMask: { fieldPaths: Object.keys(fields) },
        currentDocument: updateTime ? { updateTime } : { exists: false } }] }) });
    if (commit.ok) return next;
    if (commit.status !== 409 && commit.status !== 400) throw new Error("grant_write_failed");
  }
  throw new Error("grant_conflict");
}
async function ensurePendingAdminGrant(env, user) {
  const email = String(user?.email || "").trim().toLowerCase();
  if (!email || !user?.email_verified) return null;
  const id = await sha256Hex(email);
  const access = await googleAccessToken(env);
  const res = await ft(adminGrantDocUrl(id), { headers: { Authorization: `Bearer ${access}` } });
  if (res.status === 404) return null;
  if (!res.ok) return null;
  const doc = await res.json().catch(() => null);
  if (!doc) return null;
  const f = doc.fields || {};
  const grant = { plan: f.plan?.stringValue || "",
    generations: Number(f.generations?.integerValue || 0),
    durationDays: Number(f.durationDays?.integerValue || 0) };
  // مطالبة ذرية: حذف مشروط حتى لا يُطبق المنح مرتين.
  const claim = await ft(`https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents:commit`, {
    method: "POST", headers: { Authorization: `Bearer ${access}`, "Content-Type": "application/json" },
    body: JSON.stringify({ writes: [{ delete: doc.name, currentDocument: { updateTime: doc.updateTime } }] }) });
  if (!claim.ok) return null;
  try {
    return await grantEntitlementByUid(env, user.sub, grant);
  } catch (e) {
    // إعادة المنح المعلّق حتى لا يضيع عند فشل الكتابة.
    await ft(adminGrantDocUrl(id), { method: "PATCH",
      headers: { Authorization: `Bearer ${access}`, "Content-Type": "application/json" },
      body: JSON.stringify({ fields: f }) }).catch(() => null);
    throw e;
  }
}
async function adminGrant(env, request) {
  const user = await verifyIdToken(request, env);
  if (!user.email_verified || !(await isOwnerBusiness(env, user)))
    return json(env, request, 403, { error: "forbidden" });
  if (await rateLimitedDurable(env, "admingrant:" + user.sub, 120, 3600_000))
    return json(env, request, 429, { error: "rate_limited" });
  const body = await readJsonBody(request, 8192).catch((e) => { if (e && e.message === "too_large") throw e; return {}; });
  const email = String(body.email || "").trim().toLowerCase();
  const plan = ["free", "pro", "business", "unlimited"].includes(body.plan) ? body.plan : "";
  const generations = Math.max(0, Math.min(100000, Math.floor(Number(body.generations) || 0)));
  const rawDays = body.durationDays;
  const parsedDays = (rawDays === "" || rawDays === null || rawDays === undefined) ? NaN : Number(rawDays);
  const durationDays = [0, 30, 365].includes(parsedDays) ? parsedDays : 30;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || (!plan && !generations))
    return json(env, request, 400, { error: "bad_request" });
  const access = await googleAccessToken(env);
  const lookup = await ft(
    `https://identitytoolkit.googleapis.com/v1/projects/${PROJECT_ID}/accounts:lookup`,
    { method: "POST", headers: { Authorization: `Bearer ${access}`, "Content-Type": "application/json" },
      body: JSON.stringify({ email: [email] }), signal: AbortSignal.timeout(10000) });
  if (!lookup.ok) return json(env, request, 502, { error: "grant_lookup_failed" });
  const data = await lookup.json().catch(() => ({}));
  const account = Array.isArray(data.users) ? data.users[0] : null;
  const grant = { plan, generations, durationDays };
  if (account?.localId) {
    const ent = await grantEntitlementByUid(env, account.localId, grant);
    logEvent("admin_grant_applied", { plan, generations });
    return json(env, request, 200, { ok: true, applied: true, pending: false,
      plan: ent.plan, unlimited: !!ent.unlimited, extraCredits: ent.extraCredits });
  }
  const id = await sha256Hex(email);
  const prevRes = await ft(adminGrantDocUrl(id), { headers: { Authorization: `Bearer ${access}` } });
  const prev = prevRes.ok ? ((await prevRes.json().catch(() => null))?.fields || {}) : {};
  const mergedPlan = plan || prev.plan?.stringValue || "";
  const mergedGenerations = Math.min(100000, generations + Number(prev.generations?.integerValue || 0));
  const prevDays = prev.durationDays ? Number(prev.durationDays.integerValue) : NaN;
  const mergedDays = plan ? durationDays
    : ([0, 30, 365].includes(prevDays) ? prevDays : durationDays);
  const save = await ft(adminGrantDocUrl(id), { method: "PATCH",
    headers: { Authorization: `Bearer ${access}`, "Content-Type": "application/json" },
    body: JSON.stringify({ fields: {
      email: { stringValue: email }, plan: { stringValue: mergedPlan },
      generations: { integerValue: String(mergedGenerations) },
      durationDays: { integerValue: String(mergedDays) },
      createdAt: { timestampValue: new Date().toISOString() } } }) });
  if (!save.ok) return json(env, request, 502, { error: "grant_save_failed" });
  logEvent("admin_grant_pending", { plan: mergedPlan, generations: mergedGenerations });
  return json(env, request, 200, { ok: true, applied: false, pending: true });
}

// ---------- إدارة المالك: المستخدمون المسجلون ----------
// الصلاحية من الخادم فقط: توكن Firebase موثّق + بريد المالك الوحيد.
// لا تُعاد أي أسرار أو محتوى عمل؛ فقط بيانات حساب أساسية وخطة ونشاط.
function adminIsoFromMs(value) {
  const n = Number(value || 0);
  return Number.isFinite(n) && n > 0 ? new Date(n).toISOString() : null;
}
function latestIso(values) {
  let best = null, bestMs = 0;
  for (const value of values) {
    const ms = Date.parse(value || "");
    if (Number.isFinite(ms) && ms > bestMs) { bestMs = ms; best = new Date(ms).toISOString(); }
  }
  return best;
}
async function adminUsers(env, request) {
  const user = await verifyIdToken(request, env);
  if (!user.email_verified || !(await isOwnerBusiness(env, user)))
    return json(env, request, 403, { error: "forbidden" });
  if (await rateLimitedDurable(env, "adminusers:" + user.sub, 120, 3600_000))
    return json(env, request, 429, { error: "rate_limited" });
  const body = await readJsonBody(request, 8192).catch((e) => { if (e && e.message === "too_large") throw e; return {}; });
  const limit = Math.max(1, Math.min(25, Number(body.limit) || 25));
  const pageToken = String(body.pageToken || "").slice(0, 4096);
  const access = await googleAccessToken(env);
  const params = new URLSearchParams({ maxResults: String(limit) });
  if (pageToken) params.set("nextPageToken", pageToken);
  const authRes = await ft(
    `https://identitytoolkit.googleapis.com/v1/projects/${PROJECT_ID}/accounts:batchGet?${params}`,
    { headers: { Authorization: `Bearer ${access}` }, signal: AbortSignal.timeout(10000) });
  if (!authRes.ok) return json(env, request, 502, { error: "admin_users_failed" });
  const authData = await authRes.json().catch(() => ({}));
  const accounts = Array.isArray(authData.users) ? authData.users : [];
  const uids = accounts.map((u) => String(u.localId || "")).filter(Boolean);

  // الخطة وآخر تحديث للعمل عبر batchGet بماسك حقول ضيق، بدون قراءة محتوى العمل.
  const plans = new Map(), workUpdated = new Map();
  if (uids.length) {
    const names = [];
    for (const uid of uids) {
      names.push(`projects/${PROJECT_ID}/databases/(default)/documents/entitlements/${uid}`);
      names.push(`projects/${PROJECT_ID}/databases/(default)/documents/users/${uid}`);
    }
    const batchRes = await ft(
      `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents:batchGet`,
      { method: "POST", headers: { Authorization: `Bearer ${access}`, "Content-Type": "application/json" },
        body: JSON.stringify({ documents: names,
          mask: { fieldPaths: ["plan", "credits", "extraCredits", "unlimited", "unlimitedExpiresAt", "creditPeriod", "billingPeriod", "expiresAt", "updatedAt"] } }),
        signal: AbortSignal.timeout(10000) });
    if (batchRes.ok) {
      const rows = await batchRes.json().catch(() => []);
      for (const row of Array.isArray(rows) ? rows : []) {
        const doc = row && row.found;
        if (!doc || !doc.name) continue;
        const parts = String(doc.name).split("/");
        const collection = parts[parts.length - 2], uid = parts[parts.length - 1];
        const f = doc.fields || {};
        if (collection === "entitlements") {
          const ent = parseEntitlementFields(f);
          const ps = planState(ent);
          plans.set(uid, { plan: ps.plan, credits: ps.credits, extraCredits: ps.extraCredits,
            unlimited: ps.unlimited, billingPeriod: ent.billingPeriod, expiresAt: ent.expiresAt });
        } else if (collection === "users" && f.updatedAt?.timestampValue) {
          workUpdated.set(uid, f.updatedAt.timestampValue);
        }
      }
    }
  }

  // آخر ظهور جهاز معروف لهذه الصفحة فقط.
  const deviceSeen = new Map();
  if (uids.length) {
    const q = await ft(
      `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents:runQuery`,
      { method: "POST", headers: { Authorization: `Bearer ${access}`, "Content-Type": "application/json" },
        body: JSON.stringify({ structuredQuery: { from: [{ collectionId: "deviceSessions" }],
          where: { fieldFilter: { field: { fieldPath: "uid" }, op: "IN",
            value: { arrayValue: { values: uids.map((uid) => ({ stringValue: uid })) } } } },
          limit: 500 } }), signal: AbortSignal.timeout(10000) });
    if (q.ok) {
      const rows = await q.json().catch(() => []);
      for (const row of Array.isArray(rows) ? rows : []) {
        const f = row?.document?.fields || {};
        const uid = f.uid?.stringValue || "", seen = f.lastSeen?.timestampValue || "";
        if (uid && seen && (!deviceSeen.has(uid) || seen > deviceSeen.get(uid)))
          deviceSeen.set(uid, seen);
      }
    }
  }

  const users = accounts.map((u) => {
    const uid = String(u.localId || "");
    const ent = plans.get(uid) || { plan: "free", billingPeriod: null, expiresAt: null };
    return {
      name: String(u.displayName || "").slice(0, 120),
      email: String(u.email || "").slice(0, 254),
      emailVerified: !!u.emailVerified,
      disabled: !!u.disabled,
      plan: ent.plan,
      credits: ent.credits ?? null, extraCredits: ent.extraCredits || 0,
      unlimited: !!ent.unlimited,
      billingPeriod: ent.billingPeriod,
      planExpiresAt: ent.expiresAt,
      signedUpAt: adminIsoFromMs(u.createdAt),
      lastActiveAt: latestIso([
        adminIsoFromMs(u.lastRefreshAt), adminIsoFromMs(u.lastLoginAt),
        deviceSeen.get(uid), workUpdated.get(uid)]),
    };
  }).sort((a, b) => String(b.signedUpAt || "").localeCompare(String(a.signedUpAt || "")));
  logEvent("admin_users_listed", { count: users.length });
  return json(env, request, 200, { ok: true, users,
    nextPageToken: authData.nextPageToken || null });
}
async function reserveCredit(env, uid) {
  const access = await googleAccessToken(env);
  for (let attempt = 0; attempt < 4; attempt++) {
    const res = await ft(entitlementDocUrl(uid), { headers: { Authorization: `Bearer ${access}` } });
    let ent = null, updateTime = null;
    if (res.ok) { const doc = await res.json(); updateTime = doc.updateTime;
      const f = doc.fields || {};
      ent = parseEntitlementFields(f);
    } else if (res.status !== 404) throw new Error("entitlement_read_failed");
    const ps = planState(ent);
    if (ps.unlimited) return { access, ps, reserved: true };
    if (ps.credits <= 0) return { access, ps, reserved: false };
    const nextBase = ps.baseCredits > 0 ? ps.baseCredits - 1 : 0;
    const nextExtra = ps.baseCredits > 0 ? ps.extraCredits : ps.extraCredits - 1;
    const source = ps.baseCredits > 0 ? "base" : "extra";
    const name = `projects/${PROJECT_ID}/databases/(default)/documents/entitlements/${uid}`;
    const write = { update: { name, fields: {
        plan: { stringValue: ps.plan }, credits: { integerValue: String(nextBase) },
        extraCredits: { integerValue: String(nextExtra) },
        unlimited: { booleanValue: false },
        creditPeriod: { stringValue: ps.period }, updatedAt: { timestampValue: new Date().toISOString() } } },
      updateMask: { fieldPaths: ["plan","credits","extraCredits","unlimited","creditPeriod","updatedAt"] },
      currentDocument: updateTime ? { updateTime } : { exists: false } };
    const commit = await ft(`https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents:commit`,
      { method: "POST", headers: { Authorization: `Bearer ${access}`, "Content-Type": "application/json" },
        body: JSON.stringify({ writes: [write] }) });
    if (commit.ok) return { access, ps: { ...ps, credits: ps.credits - 1, baseCredits: nextBase, extraCredits: nextExtra }, reserved: true, source };
    if (commit.status !== 409 && commit.status !== 400) throw new Error("credit_reserve_failed");
  }
  throw new Error("credit_reserve_conflict");
}
async function refundCredit(env, uid, plan, period, source = "base") {
  // رصيد شهر قديم لا يُرد على شهر جديد للرصيد الأساسي؛ أما extraCredits فلا تنتهي.
  const currentPeriod = plan === "free" ? new Date().toISOString().slice(0, 10)
    : new Date().toISOString().slice(0, 7);
  if (source !== "extra" && period && period !== currentPeriod) return true;
  // إرجاع الرصيد بمعاملة مشروطة مع إعادة محاولة، حتى لا يضيع الإرجاع
  // عند تزامن الطلبات ولا يتجاوز الرصيد حد الخطة.
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const access = await googleAccessToken(env);
      const res = await ft(entitlementDocUrl(uid), { headers: { Authorization: `Bearer ${access}` } });
      if (res.status === 404) return true;
      if (!res.ok) continue;
      const doc = await res.json();
      const f = doc.fields || {};
      const ent = parseEntitlementFields(f);
      if (!ent.plan) ent.plan = plan;
      const ps = planState(ent);
      if (ps.unlimited) return true;
      let nextBase = ps.baseCredits;
      let nextExtra = ps.extraCredits;
      if (source === "extra") {
        nextExtra += 1;
      } else {
        if (ps.baseCredits >= PLAN_CREDITS[ps.plan]) return true;
        nextBase += 1;
      }
      const name = `projects/${PROJECT_ID}/databases/(default)/documents/entitlements/${uid}`;
      const write = { update: { name, fields: {
          plan: { stringValue: ps.plan }, credits: { integerValue: String(nextBase) },
          extraCredits: { integerValue: String(nextExtra) },
          creditPeriod: { stringValue: ps.period }, updatedAt: { timestampValue: new Date().toISOString() } } },
        updateMask: { fieldPaths: ["plan","credits","extraCredits","creditPeriod","updatedAt"] },
        currentDocument: { updateTime: doc.updateTime } };
      const commit = await ft(`https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents:commit`,
        { method: "POST", headers: { Authorization: `Bearer ${access}`, "Content-Type": "application/json" },
          body: JSON.stringify({ writes: [write] }) });
      if (commit.ok) return true;
    } catch {}
  }
  return false;
}
// إرجاع رصيد تعذّر بعد كل المحاولات يُسجَّل خادمياً (pendingRefunds، لا يقرأه العميل)
// ويُسوّى تلقائياً عند أول طلب رصيد/مساعد لاحق لنفس الحساب، حتى لا يضيع بصمت.
async function recordPendingRefund(env, uid, plan, period, source = "base") {
  try {
    const access = await googleAccessToken(env);
    const id = `${uid}_${crypto.randomUUID()}`;
    const res = await ft(
      `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents/pendingRefunds?documentId=${encodeURIComponent(id)}`,
      { method: "POST", headers: { Authorization: `Bearer ${access}`, "Content-Type": "application/json" },
        body: JSON.stringify({ fields: {
          uid: { stringValue: uid }, plan: { stringValue: plan },
          period: { stringValue: period },
          source: { stringValue: source === "extra" ? "extra" : "base" },
          createdAt: { timestampValue: new Date().toISOString() },
        } }) });
    if (!res.ok) console.error("pending_refund_record_failed", res.status);
  } catch (e) { console.error("pending_refund_record_failed", String(e && e.message || e)); }
}
async function listPendingRefunds(env, uid) {
  const access = await googleAccessToken(env);
  const res = await ft(
    `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents:runQuery`,
    { method: "POST", headers: { Authorization: `Bearer ${access}`, "Content-Type": "application/json" },
      body: JSON.stringify({ structuredQuery: {
        from: [{ collectionId: "pendingRefunds" }],
        where: { fieldFilter: { field: { fieldPath: "uid" }, op: "EQUAL", value: { stringValue: uid } } },
        limit: 10,
      } }) });
  if (!res.ok) return [];
  const rows = await res.json().catch(() => []);
  return (Array.isArray(rows) ? rows : []).filter((r) => r.document).map((r) => r.document);
}
const lastReconcileByUid = new Map(); // تهدئة الاستعلام لكل حساب (أفضل جهد)
async function reconcilePendingRefunds(env, uid) {
  const now = Date.now();
  if (lastReconcileByUid.size > 1000) lastReconcileByUid.clear();
  if (now - (lastReconcileByUid.get(uid) || 0) < 600_000) return;
  lastReconcileByUid.set(uid, now);
  try {
    const docs = await listPendingRefunds(env, uid);
    for (const doc of docs) {
      const f = doc.fields || {};
      // مطالبة ذرية بالمستند قبل الإرجاع: حذف مشروط بـupdateTime، فطلبان
      // متزامنان لا يرجعان نفس الرصيد مرتين — واحد فقط ينجح بالمطالبة.
      const access = await googleAccessToken(env);
      const claim = await ft(
        `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents:commit`,
        { method: "POST", headers: { Authorization: `Bearer ${access}`, "Content-Type": "application/json" },
          body: JSON.stringify({ writes: [{ delete: doc.name,
            currentDocument: { updateTime: doc.updateTime } }] }) });
      if (!claim.ok) continue;
      const src = f.source?.stringValue === "extra" ? "extra" : "base";
      const ok = await refundCredit(env, uid, f.plan?.stringValue || "free", f.period?.stringValue || "", src);
      if (!ok) await recordPendingRefund(env, uid, f.plan?.stringValue || "free", f.period?.stringValue || "", src);
    }
  } catch (e) { console.error("pending_refund_reconcile_failed", String(e && e.message || e)); }
}
function planState(work) {
  const expired = work && work.expiresAt && Date.parse(work.expiresAt) <= Date.now();
  const plan = !expired && work && Object.hasOwn(PLAN_CREDITS, work.plan) ? work.plan : "free";
  const baseLimit = PLAN_CREDITS[plan];
  const period = plan === "free" ? new Date().toISOString().slice(0, 10)
    : new Date().toISOString().slice(0, 7);
  let baseCredits = work && typeof work.credits === "number" ? work.credits : baseLimit;
  if (work && work.creditPeriod && work.creditPeriod !== period) baseCredits = baseLimit;
  baseCredits = Math.max(0, Math.min(baseLimit, baseCredits));
  const extraCredits = Math.max(0, Math.floor(work?.extraCredits || 0));
  const unlimited = !!(work?.unlimited &&
    (!work.unlimitedExpiresAt || Date.parse(work.unlimitedExpiresAt) > Date.now()));
  return { plan, limit: baseLimit + extraCredits, baseLimit, baseCredits,
    extraCredits, credits: baseCredits + extraCredits, unlimited, period };
}

async function deleteAccount(env, request) {
  const user = await verifyIdToken(request, env);
  if (await rateLimitedDurable(env, "delete:" + user.sub, 10, 3600_000)) return json(env, request, 429, { error: "rate_limited" });
  if (!user.email_verified && user.provider !== "x") return json(env, request, 403, { error: "email_not_verified" });
  const body = await readJsonBody(request).catch((e) => { if (e && e.message === "too_large") throw e; return {}; });
  if (body.confirm !== "حذف") return json(env, request, 400, { error: "confirm_required" });
  if (!user.auth_time || Date.now() / 1000 - user.auth_time > 900)
    return json(env, request, 403, { error: "reauth_required" });
  const access = await googleAccessToken(env);
  // سبب الحذف (اختياري): يُحفظ مجهولاً تماماً — سبب ووقت فقط، بدون اسم أو بريد أو معرف حساب، ولا يمنع الحذف أبداً.
  const REASONS = ["no_longer_needed", "price", "alternative", "technical", "other"];
  if (REASONS.includes(body.reason)) {
    try {
      const rid = crypto.randomUUID();
      await ft(`https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents/deletionReasons?documentId=${rid}`, {
        method: "POST", headers: { Authorization: `Bearer ${access}`, "Content-Type": "application/json" },
        body: JSON.stringify({ fields: { reason: { stringValue: body.reason }, at: { timestampValue: new Date().toISOString() } } }),
      });
    } catch { /* السبب اختياري ولا يعطّل الحذف */ }
  }
  // 1) Delete the user's Firestore document (all saved work + plan).
  const delDoc = await ft(firestoreDocUrl(user.sub), {
    method: "DELETE", headers: { Authorization: `Bearer ${access}` },
  });
  if (!delDoc.ok && delDoc.status !== 404) return json(env, request, 502, { error: "data_delete_failed" });
  // 1b) Delete linked social tokens + entitlement (server-only docs).
  for (const url of [socialDocUrl(user.sub), entitlementDocUrl(user.sub)]) {
    const r = await ft(url, { method: "DELETE", headers: { Authorization: `Bearer ${access}` } });
    if (!r.ok && r.status !== 404) return json(env, request, 502, { error: "data_delete_failed" });
  }
  // 1c) تنظيف بدفعات حتى الفراغ (لا سقف دفعة واحدة): إرجاعات معلّقة،
  // جلسات أجهزة، ومطالبات دفع تُجهَّل (تبقى فقط لمنع إعادة استخدام TxID).
  // أي فشل هنا يوقف الحذف قبل حذف حساب الدخول، فيمكن إعادة المحاولة.
  const queryByUid = async (collection, limit) => {
    const q = await ft(`https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents:runQuery`,
      { method: "POST", headers: { Authorization: `Bearer ${access}`, "Content-Type": "application/json" },
        body: JSON.stringify({ structuredQuery: { from: [{ collectionId: collection }],
          where: { fieldFilter: { field: { fieldPath: "uid" }, op: "EQUAL", value: { stringValue: user.sub } } }, limit } }) });
    if (!q.ok) return null;
    const rows = await q.json().catch(() => null);
    if (!Array.isArray(rows)) return null;
    return rows.filter((r) => r.document).map((r) => r.document);
  };
  for (let batch = 0; batch < 50; batch++) {
    const docs = await queryByUid("pendingRefunds", 100);
    if (!docs) return json(env, request, 502, { error: "data_delete_failed" });
    if (!docs.length) break;
    for (const doc of docs) {
      const r = await ft(`https://firestore.googleapis.com/v1/${doc.name}`,
        { method: "DELETE", headers: { Authorization: `Bearer ${access}` } });
      if (!r.ok && r.status !== 404) return json(env, request, 502, { error: "data_delete_failed" });
    }
    if (batch === 49) return json(env, request, 502, { error: "data_delete_failed" });
  }
  for (let batch = 0; batch < 50; batch++) {
    const docs = await queryByUid("deviceSessions", 200);
    if (!docs) return json(env, request, 502, { error: "data_delete_failed" });
    if (!docs.length) break;
    for (const doc of docs) {
      const r = await ft(`https://firestore.googleapis.com/v1/${doc.name}`,
        { method: "DELETE", headers: { Authorization: `Bearer ${access}` } });
      if (!r.ok && r.status !== 404) return json(env, request, 502, { error: "data_delete_failed" });
    }
    if (batch === 49) return json(env, request, 502, { error: "data_delete_failed" });
  }
  for (let batch = 0; batch < 50; batch++) {
    const docs = await queryByUid("cryptoPayments", 200);
    if (!docs) return json(env, request, 502, { error: "data_delete_failed" });
    if (!docs.length) break;
    for (const doc of docs) {
      const r = await ft(`https://firestore.googleapis.com/v1/${doc.name}?updateMask.fieldPaths=uid`,
        { method: "PATCH", headers: { Authorization: `Bearer ${access}`, "Content-Type": "application/json" },
          body: JSON.stringify({ fields: { uid: { stringValue: "deleted" } } }) });
      if (!r.ok) return json(env, request, 502, { error: "data_delete_failed" });
    }
    if (batch === 49) return json(env, request, 502, { error: "data_delete_failed" });
  }
  // 1d) منح إداري معلّق مرتبط بالبريد لا يبقى بعد حذف الحساب
  if (user.email) {
    const grantId = await sha256Hex(String(user.email).trim().toLowerCase());
    const r = await ft(adminGrantDocUrl(grantId),
      { method: "DELETE", headers: { Authorization: `Bearer ${access}` } });
    if (!r.ok && r.status !== 404) return json(env, request, 502, { error: "data_delete_failed" });
  }
  // 2) Delete the Firebase Auth account itself.
  const delAuth = await ft(
    `https://identitytoolkit.googleapis.com/v1/projects/${PROJECT_ID}/accounts:batchDelete`,
    { method: "POST",
      headers: { Authorization: `Bearer ${access}`, "Content-Type": "application/json" },
      body: JSON.stringify({ localIds: [user.sub], force: true }) });
  if (!delAuth.ok) return json(env, request, 502, { error: "auth_delete_failed" });
  const delBody = await delAuth.json().catch(() => ({}));
  if (Array.isArray(delBody.errors) && delBody.errors.length)
    return json(env, request, 502, { error: "auth_delete_failed" });
  // تحقق فعلي قبل إعلان النجاح: المستندات محذوفة والحساب غير موجود
  for (const url of [firestoreDocUrl(user.sub), socialDocUrl(user.sub), entitlementDocUrl(user.sub)]) {
    const chk = await ft(url, { headers: { Authorization: `Bearer ${access}` } });
    if (chk.status !== 404) return json(env, request, 502, { error: "delete_unverified" });
  }
  const lookup = await ft(
    `https://identitytoolkit.googleapis.com/v1/projects/${PROJECT_ID}/accounts:lookup`,
    { method: "POST", headers: { Authorization: `Bearer ${access}`, "Content-Type": "application/json" },
      body: JSON.stringify({ localId: [user.sub] }) });
  if (!lookup.ok) return json(env, request, 502, { error: "delete_unverified" });
  const lb = await lookup.json().catch(() => null);
  if (!lb || (Array.isArray(lb.users) && lb.users.length))
    return json(env, request, 502, { error: "delete_unverified" });
  validSinceCache.delete(user.sub);
  lastReconcileByUid.delete(user.sub);
  return json(env, request, 200, { ok: true, deleted: true });
}

// ---------- Personal assistant ----------
const rate = new Map(); // طبقة ذاكرة سريعة (أفضل جهد لكل isolate)
function rateLimited(uid, limit = 30, windowMs = 3600_000) {
  const now = Date.now();
  if (rate.size > 2000) {
    for (const [k, list] of rate) {
      const kept = list.filter((t) => now - t < 3600_000);
      if (kept.length) rate.set(k, kept); else rate.delete(k);
    }
    if (rate.size > 2000) rate.clear();
  }
  const arr = (rate.get(uid) || []).filter((t) => now - t < windowMs);
  if (arr.length >= limit) return true;
  arr.push(now);
  rate.set(uid, arr);
  return false;
}
// حد معدل دائم في Firestore (مجموعة rateLimits، لا يقرأها العميل):
// عدّاد لكل مفتاح ونافذة زمنية، بكتابة مشروطة بـupdateTime حتى لا
// تتجاوزه نسخ Worker المتزامنة. المفتاح يُخزَّن بصمة SHA-256 فقط
// (لا إيميلات ولا عناوين IP صريحة). عند تعذر Firestore نُغلق
// (fail-closed): الطلب يُرفض كأنه تجاوز الحد ويُعاد لاحقاً، بدل فتح
// الباب بلا حد أثناء العطل.
async function rateLimitedDurable(env, key, limit = 30, windowMs = 3600_000) {
  if (rateLimited(key, limit, windowMs)) return true;
  try {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
    const id = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
    const bucket = Math.floor(Date.now() / windowMs);
    const docId = `${id}_${bucket}`;
    const access = await googleAccessToken(env);
    const url = `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents/rateLimits/${docId}`;
    for (let attempt = 0; attempt < 3; attempt++) {
      const res = await ft(url, { headers: { Authorization: `Bearer ${access}` } });
      let count = 0, updateTime = null;
      if (res.ok) {
        const doc = await res.json();
        updateTime = doc.updateTime;
        count = Number(doc.fields?.count?.integerValue || 0);
      } else if (res.status !== 404) return true; // fail-closed عند عطل Firestore
      if (count >= limit) return true;
      const name = `projects/${PROJECT_ID}/databases/(default)/documents/rateLimits/${docId}`;
      const write = { update: { name, fields: {
          count: { integerValue: String(count + 1) },
          expiresAt: { timestampValue: new Date((bucket + 2) * windowMs).toISOString() } } },
        updateMask: { fieldPaths: ["count", "expiresAt"] },
        currentDocument: updateTime ? { updateTime } : { exists: false } };
      const commit = await ft(
        `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents:commit`,
        { method: "POST", headers: { Authorization: `Bearer ${access}`, "Content-Type": "application/json" },
          body: JSON.stringify({ writes: [write] }) });
      if (commit.ok) return false;
      if (commit.status !== 409 && commit.status !== 400) return true; // fail-closed
    }
    return true; // تزامن شديد على نفس المفتاح: الأقرب أنه تجاوز
  } catch { return true; } // fail-closed: تعذر التحقق = رفض مؤقت
}

async function aiChat(env, request) {
  const user = await verifyIdToken(request, env);
  if (!user.email_verified && user.provider !== "x") return json(env, request, 403, { error: "email_not_verified" });
  if (await rateLimitedDurable(env, "ai:" + user.sub)) return json(env, request, 429, { error: "rate_limited" });
  const body = await readJsonBody(request).catch((e) => { if (e && e.message === "too_large") throw e; return {}; });
  const messages = Array.isArray(body.messages) ? body.messages.slice(-12) : [];
  const clean = messages
    .filter((m) => m && (m.role === "user" || m.role === "assistant") && typeof m.content === "string")
    .map((m) => ({ role: m.role, content: m.content.slice(0, 4000) }));
  if (!clean.length) return json(env, request, 400, { error: "empty" });
  await reconcilePendingRefunds(env, user.sub);
  await ensureGrantedEntitlement(env, user);
  const reserved = await reserveCredit(env, user.sub);
  const ps = reserved.ps;
  if (!reserved.reserved) return json(env, request, 402, { error: "plan_limit", plan: ps.plan, limit: ps.limit, credits: 0, unlimited: false });
  let context = "";
  try {
    const c = typeof body.context === "string" ? JSON.parse(body.context) : body.context;
    if (c && typeof c === "object") {
      const b = c.brand || {};
      const cleanBrand = {};
      for (const k of ["name","audience","edge","dialect","avoid"])
        if (typeof b[k] === "string") cleanBrand[k] = b[k].slice(0, 200);
      const products = Array.isArray(c.products) ? c.products.slice(0, 20).map((x) => ({
        name: String(x?.name || "").slice(0, 120), price: String(x?.price || "").slice(0, 40) })) : [];
      context = JSON.stringify({ brand: cleanBrand, products });
    }
  } catch { context = ""; }
  const system = [
    "أنت مساعد رواج الشخصي للبائعين وصنّاع المحتوى العرب.",
    "رد بالعربية وباللهجة التي يطلبها المستخدم، بأسلوب بشري طبيعي جاهز للنشر، بدون كلام عام وبدون ذكر أنك نموذج ذكاء اصطناعي إلا إذا سُئلت مباشرة.",
    "اعتمد على بيانات علامة المستخدم التالية إذا وُجدت، ولا تخترع أسعاراً أو معلومات عن منتجاته:",
    context || "(لا توجد بيانات علامة بعد)",
  ].join("\n");
  const model = Object.hasOwn(MODELS, body.model) ? MODELS[body.model] : MODELS.marketing;
  const tries = [model, ...FALLBACKS.filter((m) => m !== model)];
  let lastErr = null;
  for (const m of tries) {
    try {
      const result = await env.AI.run(m, {
        messages: [{ role: "system", content: system }, ...clean],
        max_tokens: 1200,
        temperature: 0.7,
      });
      const text = result?.response
        || result?.choices?.[0]?.message?.content
        || result?.result?.response || "";
      if (text) {
        return json(env, request, 200, { ok: true, reply: String(text).trim(), model: m,
          plan: ps.plan, limit: ps.limit, credits: ps.credits, unlimited: ps.unlimited });
      }
    } catch (e) { lastErr = e; }
  }
  if (!ps.unlimited) {
    const refunded = await refundCredit(env, user.sub, ps.plan, ps.period, reserved.source);
    if (!refunded) await recordPendingRefund(env, user.sub, ps.plan, ps.period, reserved.source);
  }
  return json(env, request, 502, { error: "ai_unavailable" });
}


// ---------- Facebook / Instagram linking (official Meta OAuth only) ----------
// Tokens are AES-GCM encrypted with a key derived from the service-account secret
// and stored in Firestore collection socialAccounts/{uid}, which client rules do
// not expose (only the server service account can read it). Rawaj never asks
// for or stores social passwords; users approve on Meta itself.
const GRAPH = "https://graph.facebook.com/v21.0";
const META_SCOPES = "public_profile,pages_show_list,pages_manage_posts,instagram_basic,instagram_content_publish";
const LINKING_PENDING = "الربط قيد التفعيل — نجهّز الربط الرسمي مع فيسبوك وإنستغرام، وسيعمل كاملاً بعد مراجعة Meta. لحد وقتها انسخ محتواك وانشره يدوياً.";
function metaConfigured(env) { return Boolean(env.META_APP_ID && env.META_APP_SECRET); }
function socialDocUrl(uid) {
  return `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents/socialAccounts/${encodeURIComponent(uid)}`;
}
// مفتاح تشفير التوكنات: سرّ مخصص SOCIAL_TOKEN_KEY إن ضُبط، وإلا الاشتقاق
// الأقدم من سرّ حساب الخدمة (توافق خلفي). فك التشفير يجرّب المخصص ثم
// الأقدم، فلا تضيع خزائن محفوظة قبل ضبط السرّ المخصص.
async function socialKey(env, legacy = false) {
  const secret = !legacy && env.SOCIAL_TOKEN_KEY
    ? "rawaj-social-key:" + env.SOCIAL_TOKEN_KEY
    : "rawaj-social:" + (env.FIREBASE_SERVICE_ACCOUNT_JSON || "");
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret));
  return crypto.subtle.importKey("raw", digest, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}
function bytesToB64(bytes) {
  let bin = ""; bytes.forEach((b) => { bin += String.fromCharCode(b); }); return btoa(bin);
}
async function encryptSocial(env, obj) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await socialKey(env);
  const cipher = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key,
    new TextEncoder().encode(JSON.stringify(obj)));
  return bytesToB64(iv) + "." + bytesToB64(new Uint8Array(cipher));
}
async function decryptSocial(env, stored) {
  if (!stored || !stored.includes(".")) return null;
  const [ivB64, dataB64] = stored.split(".");
  const iv = Uint8Array.from(atob(ivB64), (c) => c.charCodeAt(0));
  const data = Uint8Array.from(atob(dataB64), (c) => c.charCodeAt(0));
  const tries = env.SOCIAL_TOKEN_KEY ? [false, true] : [true];
  let lastErr = null;
  for (const legacy of tries) {
    try {
      const key = await socialKey(env, legacy);
      const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, data);
      return JSON.parse(new TextDecoder().decode(plain));
    } catch (e) { lastErr = e; }
  }
  throw lastErr || new Error("social_decrypt_failed");
}
async function readSocial(env, uid) {
  const access = await googleAccessToken(env);
  const res = await ft(socialDocUrl(uid), { headers: { Authorization: `Bearer ${access}` } });
  if (res.status === 404) return { access, data: {} };
  if (!res.ok) throw new Error("social_read_failed");
  const doc = await res.json();
  const stored = doc?.fields?.vault?.stringValue;
  let data = {};
  if (stored) {
    try { data = (await decryptSocial(env, stored)) || {}; }
    catch {
      // خزانة لا تُفك: خطأ صريح بدل {} صامت قد يُكتب فوقه فيضيع الربط
      logEvent("social_vault_decrypt_failed", {});
      throw new Error("social_decrypt_failed");
    }
  }
  return { access, data };
}
async function writeSocial(env, access, uid, data) {
  const vault = await encryptSocial(env, data);
  const res = await ft(socialDocUrl(uid) + "?updateMask.fieldPaths=vault&updateMask.fieldPaths=updatedAt", {
    method: "PATCH",
    headers: { Authorization: `Bearer ${access}`, "Content-Type": "application/json" },
    body: JSON.stringify({ fields: {
      vault: { stringValue: vault },
      updatedAt: { timestampValue: new Date().toISOString() },
    } }),
  });
  if (!res.ok) throw new Error("social_write_failed");
}
// Signed, short-lived OAuth state binding the callback to the Rawaj user.
async function signState(env, payload) {
  const body = bytesToB64url(new TextEncoder().encode(JSON.stringify(payload)));
  const key = await crypto.subtle.importKey("raw",
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode("rawaj-state:" + (env.FIREBASE_SERVICE_ACCOUNT_JSON || ""))),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body));
  return body + "." + bytesToB64url(new Uint8Array(sig));
}
async function verifyState(env, state) {
  const [body, sig] = String(state || "").split(".");
  if (!body || !sig) return null;
  const key = await crypto.subtle.importKey("raw",
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode("rawaj-state:" + (env.FIREBASE_SERVICE_ACCOUNT_JSON || ""))),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
  const ok = await crypto.subtle.verify("HMAC", key, b64urlToBytes(sig), new TextEncoder().encode(body));
  if (!ok) return null;
  const payload = b64urlJson(body);
  if (!payload.uid || !payload.exp || payload.exp < Math.floor(Date.now() / 1000)) return null;
  return payload;
}
function callbackUrl(request, provider) {
  return new URL(request.url).origin + `/auth/${provider}/callback`;
}
async function sha256Hex(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function timingSafeEqual(a, b) {
  const ba = new TextEncoder().encode(String(a || "")), bb = new TextEncoder().encode(String(b || ""));
  let diff = ba.length ^ bb.length;
  const len = Math.max(ba.length, bb.length);
  for (let i = 0; i < len; i++) diff |= (ba[i] || 0) ^ (bb[i] || 0);
  return diff === 0;
}
async function socialStart(env, request, provider) {
  const user = await verifyIdToken(request, env);
  if (!user.email_verified && user.provider !== "x") return json(env, request, 403, { error: "email_not_verified", message: "وثّق إيميلك أولاً عشان تربط حساباتك." });
  if (!metaConfigured(env)) return json(env, request, 503, { error: "linking_pending", message: LINKING_PENDING });
  if (await rateLimitedDurable(env, "social-start:" + user.sub, 10, 3600_000)) return json(env, request, 429, { error: "rate_limited" });
  // ربط بجلسة المتصفح: المتصفح يولّد nonce ويحتفظ به عنده، وبصمته
  // داخل state الموقّع. الربط لا يُفعَّل إلا بطلب موثّق من نفس الحساب
  // يحمل نفس الـnonce (انظر socialConfirm) — رابط يبدأه مهاجم بحسابه
  // ويكمله غيره لا يخزّن توكنات الغير عند المهاجم.
  const body = await readJsonBody(request).catch((e) => { if (e && e.message === "too_large") throw e; return {}; });
  const nonce = typeof body.nonce === "string" ? body.nonce : "";
  if (!/^[A-Za-z0-9_-]{16,128}$/.test(nonce)) return json(env, request, 400, { error: "bad_nonce" });
  const state = await signState(env, { uid: user.sub, provider, nh: await sha256Hex(nonce),
    exp: Math.floor(Date.now() / 1000) + 600 });
  const params = new URLSearchParams({
    client_id: env.META_APP_ID,
    redirect_uri: callbackUrl(request, provider),
    state, scope: META_SCOPES, response_type: "code",
  });
  return json(env, request, 200, { ok: true, url: `https://www.facebook.com/v21.0/dialog/oauth?${params}` });
}
function socialRedirect(env, provider, status) {
  const base = env.APP_URL || "https://rawaj.top/";
  const sep = base.includes("?") ? "&" : "?";
  return Response.redirect(`${base}${sep}social=${status}&provider=${provider}#social`, 302);
}
async function socialCallback(env, request, provider) {
  const url = new URL(request.url);
  if (!metaConfigured(env)) {
    return new Response(`<!DOCTYPE html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>رواج — ربط الحسابات</title></head><body style="margin:0;background:#0a192f;color:#fff;font-family:Tahoma,Arial,sans-serif;display:grid;place-items:center;min-height:100vh"><div style="max-width:520px;padding:36px;text-align:center"><div style="font-size:44px;font-weight:800;color:#e8c55a">رواج</div><p style="font-size:18px;line-height:1.9">${LINKING_PENDING}</p><a href="${env.APP_URL || "https://rawaj.top/"}" style="color:#e8c55a;font-weight:700">ارجع لرواج</a></div></body></html>`,
      { status: 503, headers: { "Content-Type": "text/html; charset=utf-8", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "Cache-Control": "no-store", "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'" } });
  }
  try {
    const code = url.searchParams.get("code");
    const state = await verifyState(env, url.searchParams.get("state"));
    if (!code || !state || state.provider !== provider || !state.nh) return socialRedirect(env, provider, "failed");
    const tokenParams = new URLSearchParams({
      client_id: env.META_APP_ID, client_secret: env.META_APP_SECRET,
      redirect_uri: callbackUrl(request, provider), code,
    });
    const tokenRes = await ft(`${GRAPH}/oauth/access_token?${tokenParams}`, { signal: AbortSignal.timeout(10000) });
    const tokenData = await tokenRes.json();
    if (!tokenData.access_token) return socialRedirect(env, provider, "failed");
    // Exchange for a long-lived user token (best effort).
    let userToken = tokenData.access_token;
    const longParams = new URLSearchParams({
      grant_type: "fb_exchange_token", client_id: env.META_APP_ID,
      client_secret: env.META_APP_SECRET, fb_exchange_token: userToken,
    });
    const longRes = await ft(`${GRAPH}/oauth/access_token?${longParams}`, { signal: AbortSignal.timeout(10000) });
    const longData = await longRes.json().catch(() => ({}));
    if (longData.access_token) userToken = longData.access_token;
    const meRes = await ft(`${GRAPH}/me?fields=id,name`, { headers: { Authorization: `Bearer ${userToken}` }, signal: AbortSignal.timeout(10000) });
    const me = await meRes.json().catch(() => ({}));
    const pagesRes = await ft(`${GRAPH}/me/accounts?fields=id,name,access_token,instagram_business_account{id,username}&limit=50`, { headers: { Authorization: `Bearer ${userToken}` }, signal: AbortSignal.timeout(10000) });
    const pagesData = await pagesRes.json().catch(() => ({}));
    const pages = (pagesData.data || []).map((pg) => ({
      id: pg.id, name: pg.name, token: pg.access_token,
      ig: pg.instagram_business_account
        ? { id: pg.instagram_business_account.id, username: pg.instagram_business_account.username || "" }
        : null,
    }));
    const { access, data } = await readSocial(env, state.uid);
    // معلّق لا مفعّل: التفعيل فقط من جلسة المتصفح التي بدأت الربط
    data.pending = {
      provider, nh: state.nh, exp: Date.now() + 600_000,
      entry: {
        userId: me.id || "", name: me.name || "", userToken, pages,
        connectedAt: new Date().toISOString(),
      },
    };
    await writeSocial(env, access, state.uid, data);
    return socialRedirect(env, provider, "connected");
  } catch {
    return socialRedirect(env, provider, "failed");
  }
}
function publicSocial(data) {
  const view = (entry) => entry ? {
    connected: true, name: entry.name || "", connectedAt: entry.connectedAt || null, via: entry.via || "connect",
    pages: (entry.pages || []).map((pg) => ({
      id: pg.id, name: pg.name,
      instagram: pg.ig ? { id: pg.ig.id, username: pg.ig.username } : null,
    })),
  } : { connected: false, pages: [] };
  const identity = (entry) => entry ? {
    connected: true, name: entry.name || "", username: entry.username || "",
    connectedAt: entry.connectedAt || null, via: entry.via || "connect", pages: [],
  } : { connected: false, pages: [] };
  return { facebook: view(data.facebook), instagram: view(data.instagram),
    google: identity(data.google), microsoft: identity(data.microsoft),
    yahoo: identity(data.yahoo), x: identity(data.x) };
}
async function socialStatus(env, request) {
  const user = await verifyIdToken(request, env);
  if (await rateLimitedDurable(env, "social-status:" + user.sub, 120, 3600_000)) return json(env, request, 429, { error: "rate_limited" });
  if (!user.email_verified && user.provider !== "x") return json(env, request, 403, { error: "email_not_verified" });
  const { data } = await readSocial(env, user.sub);
  return json(env, request, 200, { ok: true, configured: metaConfigured(env),
    message: metaConfigured(env) ? "" : LINKING_PENDING, ...publicSocial(data) });
}
async function socialConfirm(env, request) {
  const user = await verifyIdToken(request, env);
  if (await rateLimitedDurable(env, "social-confirm:" + user.sub, 30, 3600_000)) return json(env, request, 429, { error: "rate_limited" });
  if (!user.email_verified && user.provider !== "x") return json(env, request, 403, { error: "email_not_verified" });
  const body = await readJsonBody(request).catch((e) => { if (e && e.message === "too_large") throw e; return {}; });
  const provider = body.provider === "instagram" ? "instagram" : "facebook";
  const nonce = typeof body.nonce === "string" ? body.nonce : "";
  const { access, data } = await readSocial(env, user.sub);
  const pending = data.pending;
  if (!pending || pending.provider !== provider || !pending.exp || pending.exp < Date.now() ||
      !timingSafeEqual(await sha256Hex(nonce), pending.nh || "")) {
    if (pending && pending.exp && pending.exp < Date.now()) {
      delete data.pending;
      await writeSocial(env, access, user.sub, data).catch(() => {});
    }
    return json(env, request, 409, { error: "confirm_failed",
      message: "ما اكتمل الربط من نفس الجلسة. ابدأ الربط من جديد من نفس المتصفح." });
  }
  data[provider] = pending.entry;
  delete data.pending;
  await writeSocial(env, access, user.sub, data);
  return json(env, request, 200, { ok: true, ...publicSocial(data) });
}
// ربط تلقائي عند تسجيل الدخول بمزوّد اجتماعي: من دخل بفيسبوك لا يحتاج
// ضغط «اربط» — توكن الدخول نفسه (ضمن صلاحيات الدخول) يُحفظ مشفّراً هنا
// مع الصفحات/إنستغرام المتاحة به. النشر التلقائي يبقى بحاجة صلاحيات
// Meta إضافية (pages_manage_posts / instagram_content_publish) ومراجعة Meta.
async function fetchMetaEntry(env, userToken) {
  let token = userToken;
  if (metaConfigured(env)) {
    const longParams = new URLSearchParams({
      grant_type: "fb_exchange_token", client_id: env.META_APP_ID,
      client_secret: env.META_APP_SECRET, fb_exchange_token: userToken,
    });
    const longData = await (await ft(`${GRAPH}/oauth/access_token?${longParams}`, { signal: AbortSignal.timeout(10000) })).json().catch(() => ({}));
    if (longData.access_token) token = longData.access_token;
  }
  const me = await (await ft(`${GRAPH}/me?fields=id,name,email`,
    { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10000) })).json().catch(() => ({}));
  if (!me.id) return null;
  const pagesData = await (await ft(
    `${GRAPH}/me/accounts?fields=id,name,access_token,instagram_business_account{id,username}&limit=50`,
    { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10000) })).json().catch(() => ({}));
  const pages = (pagesData.data || []).map((pg) => ({
    id: pg.id, name: pg.name, token: pg.access_token,
    ig: pg.instagram_business_account
      ? { id: pg.instagram_business_account.id, username: pg.instagram_business_account.username || "" }
      : null,
  }));
  return { userId: me.id, name: me.name || "", userToken: token, pages,
    connectedAt: new Date().toISOString(), via: "login" };
}
async function socialAutoLink(env, request) {
  const user = await verifyIdToken(request, env);
  if (!user.email_verified && user.provider !== "x") return json(env, request, 403, { error: "email_not_verified" });
  const body = await readJsonBody(request).catch((e) => { if (e && e.message === "too_large") throw e; return {}; });
  const provider = ["facebook", "google", "microsoft", "yahoo"].includes(body.provider)
    ? body.provider : "";
  if (!provider) return json(env, request, 400, { error: "bad_provider" });
  if (await rateLimitedDurable(env, "social-autolink:" + user.sub, 30, 3600_000))
    return json(env, request, 429, { error: "rate_limited" });
  const identities = (user.firebase && user.firebase.identities) || {};
  const identityKey = { facebook: "facebook.com", google: "google.com",
    microsoft: "microsoft.com", yahoo: "yahoo.com" }[provider];
  const identityIds = identities[identityKey] || [];
  if (!identityIds.length)
    return json(env, request, 403, { error: "provider_mismatch" });
  const { access, data } = await readSocial(env, user.sub);
  if (provider === "facebook") {
    const accessToken = typeof body.accessToken === "string" ? body.accessToken : "";
    if (!accessToken) return json(env, request, 400, { error: "missing_token" });
    const entry = await fetchMetaEntry(env, accessToken);
    if (!entry || !identityIds.map(String).includes(String(entry.userId)))
      return json(env, request, 403, { error: "provider_mismatch" });
    data.facebook = { ...entry, pages: entry.pages.map((pg) => ({ ...pg })) };
    if (entry.pages.some((pg) => pg.ig)) {
      data.instagram = { ...entry, pages: entry.pages.filter((pg) => pg.ig).map((pg) => ({ ...pg })) };
    }
  } else {
    data[provider] = { userId: String(identityIds[0]), name: user.name || "",
      email: user.email || "", connectedAt: new Date().toISOString(), via: "login" };
  }
  await writeSocial(env, access, user.sub, data);
  return json(env, request, 200, { ok: true, ...publicSocial(data) });
}
async function socialDisconnect(env, request) {
  const user = await verifyIdToken(request, env);
  if (!user.email_verified && user.provider !== "x") return json(env, request, 403, { error: "email_not_verified" });
  if (await rateLimitedDurable(env, "social-disconnect:" + user.sub, 30, 3600_000)) return json(env, request, 429, { error: "rate_limited" });
  const body = await readJsonBody(request).catch((e) => { if (e && e.message === "too_large") throw e; return {}; });
  const provider = ["facebook", "instagram", "google", "microsoft", "yahoo", "x"]
    .includes(body.provider) ? body.provider : "facebook";
  let access, data;
  try { ({ access, data } = await readSocial(env, user.sub)); }
  catch (e) {
    if (!e || e.message !== "social_decrypt_failed") throw e;
    access = await googleAccessToken(env);
    await ft(socialDocUrl(user.sub), { method: "DELETE", headers: { Authorization: `Bearer ${access}` } });
    return json(env, request, 200, { ok: true, ...publicSocial({}) });
  }
  delete data[provider];
  if (data.pending && data.pending.provider === provider) delete data.pending;
  if (!["facebook","instagram","google","microsoft","yahoo","x"].some((k) => data[k])) {
    if (!data.pending) await ft(socialDocUrl(user.sub), { method: "DELETE", headers: { Authorization: `Bearer ${access}` } });
    else await writeSocial(env, access, user.sub, data);
  } else {
    await writeSocial(env, access, user.sub, data);
  }
  return json(env, request, 200, { ok: true, ...publicSocial(data) });
}
async function graphPost(path, token, params) {
  const res = await ft(`${GRAPH}/${path}`, {
    method: "POST",
    signal: AbortSignal.timeout(15000),
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ ...params, access_token: token }).toString(),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.error) throw new Error(data?.error?.message || "graph_failed");
  return data;
}
async function socialPublish(env, request) {
  const user = await verifyIdToken(request, env);
  if (!user.email_verified && user.provider !== "x") return json(env, request, 403, { error: "email_not_verified" });
  if (!metaConfigured(env)) return json(env, request, 503, { error: "linking_pending", message: LINKING_PENDING });
  const body = await readJsonBody(request).catch((e) => { if (e && e.message === "too_large") throw e; return {}; });
  const provider = body.provider === "instagram" ? "instagram" : "facebook";
  const message = typeof body.message === "string" ? body.message.slice(0, 5000).trim() : "";
  const imageUrl = typeof body.imageUrl === "string" ? body.imageUrl.trim().slice(0, 2000) : "";
  if (imageUrl) {
    let u = null; try { u = new URL(imageUrl); } catch {}
    const host = u ? u.hostname.toLowerCase() : "";
    if (!u || u.protocol !== "https:" || u.username || u.password ||
        host === "localhost" || host.endsWith(".local") || host.endsWith(".internal") ||
        /^\d+\.\d+\.\d+\.\d+$/.test(host) || host.includes(":"))
      return json(env, request, 400, { error: "bad_image_url" });
  }
  if (await rateLimitedDurable(env, "publish:" + user.sub, 60, 3600_000)) return json(env, request, 429, { error: "rate_limited" });
  if (!message && !imageUrl) return json(env, request, 400, { error: "empty_post", message: "اكتب نص المنشور أولاً." });
  const { data } = await readSocial(env, user.sub);
  // لا نستخدم حساب منصة أخرى بديلاً بعد فصل المنصة المطلوبة
  const entry = data[provider];
  const pages = entry?.pages || [];
  // صفحة مختارة غير موجودة: توقّف، لا تحويل لصفحة ثانية
  const page = body.pageId
    ? pages.find((pg) => String(pg.id) === String(body.pageId))
    : pages[0];
  if (body.pageId && !page)
    return json(env, request, 409, { error: "page_not_found",
      message: "الصفحة المختارة مش موجودة بحسابك المرتبط. اختر صفحة ثانية أو أعد الربط." });
  if (!page) return json(env, request, 409, { error: "not_connected", message: "اربط حسابك أولاً من قسم ربط الحسابات." });
  try {
    if (provider === "instagram") {
      if (!page.ig) return json(env, request, 409, { error: "no_instagram", message: "ما في حساب إنستغرام مهني مرتبط بصفحتك." });
      if (!imageUrl) return json(env, request, 400, { error: "image_required", message: "إنستغرام بيحتاج صورة مع المنشور." });
      const container = await graphPost(`${page.ig.id}/media`, page.token,
        { image_url: imageUrl, caption: message });
      const published = await graphPost(`${page.ig.id}/media_publish`, page.token,
        { creation_id: container.id });
      return json(env, request, 200, { ok: true, provider, id: published.id });
    }
    const posted = imageUrl
      ? await graphPost(`${page.id}/photos`, page.token, { url: imageUrl, caption: message })
      : await graphPost(`${page.id}/feed`, page.token, { message });
    return json(env, request, 200, { ok: true, provider, id: posted.post_id || posted.id });
  } catch (e) {
    return json(env, request, 502, { error: "publish_failed",
      message: "ما قدرنا ننشر هلق. تأكد إنو حسابك لسا مرتبط وصلاحياته شغالة، وجرّب تاني.",
    });
  }
}

// ---------- X (Twitter) OAuth 2.0 login ----------
// Firebase Twitter provider يعتمد OAuth 1.0a الذي أوقفه X للتطبيقات الجديدة،
// فالدخول هنا OAuth 2.0 Authorization Code + PKCE عبر الـWorker،
// ثم Firebase custom token. الأسرار (Worker secrets فقط): X_CLIENT_ID, X_CLIENT_SECRET.
// Callback المطلوب في تطبيق X: https://rawaj-api.mnea2026.workers.dev/auth/x/callback
const X_REDIRECT_URI = "https://rawaj-api.mnea2026.workers.dev/auth/x/callback";
const X_APP_URL = "https://rawaj.top/";

async function xStateKey(env) {
  const raw = await crypto.subtle.digest("SHA-256",
    new TextEncoder().encode("rawaj-x-state:" + env.X_CLIENT_SECRET));
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}
async function xSealState(env, payload) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await xStateKey(env),
    new TextEncoder().encode(JSON.stringify(payload)));
  return bytesToB64url(iv) + "." + bytesToB64url(new Uint8Array(ct));
}
async function xOpenState(env, state) {
  const [ivB64, ctB64] = String(state || "").split(".");
  if (!ivB64 || !ctB64) throw new Error("bad_state");
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: b64urlToBytes(ivB64) },
    await xStateKey(env), b64urlToBytes(ctB64));
  const payload = JSON.parse(new TextDecoder().decode(pt));
  if (!payload.v || payload.exp < Date.now()) throw new Error("state_expired");
  return payload;
}
function xRedirect(fragment) {
  return new Response(null, { status: 302, headers: {
    Location: X_APP_URL + "#" + fragment, "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff",
  }});
}
async function xLoginStart(env) {
  if (!env.X_CLIENT_ID || !env.X_CLIENT_SECRET) return xRedirect("xlogin_error=not_configured");
  const verifier = bytesToB64url(crypto.getRandomValues(new Uint8Array(48)));
  const challenge = bytesToB64url(new Uint8Array(await crypto.subtle.digest(
    "SHA-256", new TextEncoder().encode(verifier))));
  const nonce = bytesToB64url(crypto.getRandomValues(new Uint8Array(24)));
  const state = await xSealState(env, { v: verifier, n: nonce, exp: Date.now() + 10 * 60_000 });
  const params = new URLSearchParams({
    response_type: "code", client_id: env.X_CLIENT_ID, redirect_uri: X_REDIRECT_URI,
    scope: "tweet.read users.read", state,
    code_challenge: challenge, code_challenge_method: "S256",
  });
  return new Response(null, { status: 302, headers: {
    Location: "https://x.com/i/oauth2/authorize?" + params,
    "Cache-Control": "no-store", "Referrer-Policy": "no-referrer",
    // ربط البداية بنفس المتصفح: الكولباك لازم يحمل نفس الكوكي
    "Set-Cookie": `rawaj_x_nonce=${nonce}; Path=/auth/x; Max-Age=600; Secure; HttpOnly; SameSite=Lax`,
  }});
}
async function firebaseCustomToken(env, uid, claims) {
  const sa = JSON.parse(env.FIREBASE_SERVICE_ACCOUNT_JSON);
  const now = Math.floor(Date.now() / 1000);
  const enc = (o) => bytesToB64url(new TextEncoder().encode(JSON.stringify(o)));
  const unsigned = `${enc({ alg: "RS256", typ: "JWT" })}.${enc({
    iss: sa.client_email, sub: sa.client_email,
    aud: "https://identitytoolkit.googleapis.com/google.identity.identitytoolkit.v1.IdentityToolkit",
    iat: now, exp: now + 3600, uid, claims,
  })}`;
  const key = await crypto.subtle.importKey("pkcs8", pemToBytes(sa.private_key),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key,
    new TextEncoder().encode(unsigned));
  return `${unsigned}.${bytesToB64url(new Uint8Array(sig))}`;
}
async function xLoginCallback(env, request) {
  try {
    if (!env.X_CLIENT_ID || !env.X_CLIENT_SECRET) return xRedirect("xlogin_error=not_configured");
    const url = new URL(request.url);
    const code = url.searchParams.get("code");
    if (!code) return xRedirect("xlogin_error=denied");
    const { v: verifier, n: nonce } = await xOpenState(env, url.searchParams.get("state"));
    const cookie = /(?:^|;\s*)rawaj_x_nonce=([^;]+)/.exec(request.headers.get("Cookie") || "");
    if (!nonce || !cookie || !timingSafeEqual(cookie[1], nonce)) return xRedirect("xlogin_error=browser_mismatch");
    const tokenRes = await ft("https://api.x.com/2/oauth2/token", {
      method: "POST",
      signal: AbortSignal.timeout(10000),
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Authorization: "Basic " + btoa(env.X_CLIENT_ID + ":" + env.X_CLIENT_SECRET),
      },
      body: new URLSearchParams({
        grant_type: "authorization_code", code, redirect_uri: X_REDIRECT_URI,
        code_verifier: verifier,
      }),
    });
    const token = await tokenRes.json().catch(() => ({}));
    if (!tokenRes.ok || !token.access_token) return xRedirect("xlogin_error=token_failed");
    const meRes = await ft(
      "https://api.x.com/2/users/me?user.fields=name,username,profile_image_url",
      { headers: { Authorization: "Bearer " + token.access_token }, signal: AbortSignal.timeout(10000) });
    const me = await meRes.json().catch(() => ({}));
    const xu = me && me.data;
    if (!meRes.ok || !xu || !xu.id) return xRedirect("xlogin_error=user_failed");
    try {
      const { access, data } = await readSocial(env, "x_" + xu.id);
      data.x = { userId: String(xu.id), name: xu.name || "", username: xu.username || "",
        connectedAt: new Date().toISOString(), via: "login" };
      await writeSocial(env, access, "x_" + xu.id, data);
    } catch { /* الربط التلقائي لا يعطّل الدخول */ }
    const custom = await firebaseCustomToken(env, "x_" + xu.id, {
      provider: "x", x_username: xu.username || "", x_name: xu.name || "",
    });
    return xRedirect("xlogin=" + encodeURIComponent(custom));
  } catch (e) {
    logEvent("x_login_error", { message: String(e && e.message || e).slice(0, 80) });
    return xRedirect("xlogin_error=failed");
  }
}

// بروكسي مساعد مصادقة Firebase تحت نطاق رواج نفسه، حتى تظهر شاشات
// الدخول (Google/Yahoo/Facebook/Microsoft) باسم rawaj.top بدل firebaseapp.com.
// يتطلب Route في Cloudflare: rawaj.top/__/auth/* و rawaj.top/__/firebase/*
// وإضافة https://rawaj.top/__/auth/handler لروابط إعادة التوجيه عند كل مزود.
async function firebaseAuthProxy(request) {
  const url = new URL(request.url);
  const target = "https://" + PROJECT_ID + ".firebaseapp.com" + url.pathname + url.search;
  const headers = new Headers(request.headers);
  headers.delete("host");
  const init = { method: request.method, headers, redirect: "manual" };
  if (request.method !== "GET" && request.method !== "HEAD") {
    const contentLen = Number(request.headers.get("Content-Length") || 0);
    if (contentLen > 131072) return new Response("Payload too large", { status: 413 });
    // قراءة متدفقة بسقف صارم: Content-Length قد يكذب أو يغيب (chunked)
    if (request.body) {
      const reader = request.body.getReader();
      const chunks = []; let total = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > 131072) { try { await reader.cancel(); } catch {}
          return new Response("Payload too large", { status: 413 }); }
        chunks.push(value);
      }
      const buf = new Uint8Array(total); let off = 0;
      for (const c of chunks) { buf.set(c, off); off += c.byteLength; }
      init.body = buf;
    }
  }
  const res = await ft(target, init);
  const out = new Headers(res.headers);
  const loc = out.get("location");
  if (loc) out.set("location", loc.replace("https://" + PROJECT_ID + ".firebaseapp.com", "https://rawaj.top"));
  out.delete("content-encoding");
  out.delete("content-length");
  return new Response(res.body, { status: res.status, headers: out });
}

// ---------- دفع Binance USDT: تحقق تلقائي برقم العملية ----------
// العناوين علنية (محفظة استلام فقط). التحقق من الشبكة مباشرة بدون مفاتيح مدفوعة:
// TRON عبر TronGrid العام، وBSC عبر RPC عام. كل عملية تُستخدم مرة واحدة
// (مستند cryptoPayments ذري الإنشاء)، والتفعيل خادمي فقط.
const BINANCE_PAY = {
  tron: { address: "TWZMefKbcbcTqRnsti1JXKMdSqRFpx2fq6",
    addressHex: "e1d7e0ac5803fc9558ad30239cfae82ded40a3d6",
    contractHex: "41a614f803b6fd780986a42c78ec9c7f77e6ded13c", decimals: 6 },
  bsc: { address: "0xe1d7e0ac5803fc9558ad30239cfae82ded40a3d6",
    contract: "0x55d398326f99059ff775485246999027b3197955", decimals: 18 },
};
const BINANCE_PRICES = { pro: { monthly: "9.99", yearly: "99.90" },
  business: { monthly: "24.99", yearly: "249.90" } };
const TRANSFER_TOPIC = "ddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
function priceUnits(price, decimals) {
  const [whole, frac = ""] = price.split(".");
  return BigInt(whole) * 10n ** BigInt(decimals)
    + BigInt((frac + "0".repeat(decimals)).slice(0, decimals) || "0");
}
async function verifyTronPayment(txid) {
  const res = await ft("https://api.trongrid.io/wallet/gettransactioninfobyid", {
    method: "POST",
    signal: AbortSignal.timeout(12000),
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ value: txid }) });
  if (!res.ok) throw new Error("chain_unavailable");
  const info = await res.json().catch(() => ({}));
  if (!info || !info.id) return { ok: false, error: "tx_not_found" };
  if (info.receipt && info.receipt.result && info.receipt.result !== "SUCCESS")
    return { ok: false, error: "tx_failed" };
  const ts = Number(info.blockTimeStamp || 0);
  let amount = 0n;
  for (const log of info.log || []) {
    const topics = log.topics || [];
    if (String(log.address || "").toLowerCase() !== BINANCE_PAY.tron.contractHex) continue;
    if (String(topics[0] || "").toLowerCase() !== TRANSFER_TOPIC) continue;
    if (!String(topics[2] || "").toLowerCase().endsWith(BINANCE_PAY.tron.addressHex)) continue;
    const rawHex = String(log.data || "").replace(/^0x/i, "");
    if (!rawHex || !/^[0-9a-f]+$/i.test(rawHex)) continue;
    amount += BigInt("0x" + rawHex);
  }
  if (amount === 0n) return { ok: false, error: "no_transfer_to_us" };
  return { ok: true, amount, timestamp: ts };
}
async function bscRpc(method, params) {
  const res = await ft("https://bsc-dataseed.binance.org", {
    method: "POST",
    signal: AbortSignal.timeout(12000),
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  if (!res.ok) throw new Error("chain_unavailable");
  const out = await res.json().catch(() => ({}));
  if (out.error) throw new Error("chain_unavailable");
  return out.result;
}
async function verifyBscPayment(txid) {
  const receipt = await bscRpc("eth_getTransactionReceipt", ["0x" + txid]);
  if (!receipt) return { ok: false, error: "tx_not_found" };
  if (receipt.status !== "0x1") return { ok: false, error: "tx_failed" };
  if (!receipt.blockNumber) return { ok: false, error: "tx_pending" };
  const latest = parseInt(await bscRpc("eth_blockNumber", []), 16);
  if (latest - parseInt(receipt.blockNumber, 16) < 3)
    return { ok: false, error: "tx_pending" };
  const block = await bscRpc("eth_getBlockByNumber", [receipt.blockNumber, false]);
  if (!block || !block.timestamp) throw new Error("chain_unavailable");
  const ts = parseInt(block.timestamp, 16) * 1000;
  let amount = 0n;
  for (const log of receipt.logs || []) {
    if (String(log.address || "").toLowerCase() !== BINANCE_PAY.bsc.contract) continue;
    const topics = log.topics || [];
    if (String(topics[0] || "").toLowerCase() !== "0x" + TRANSFER_TOPIC) continue;
    if (!String(topics[2] || "").toLowerCase().endsWith(BINANCE_PAY.bsc.address.slice(2))) continue;
    const rawHex = String(log.data || "").replace(/^0x/i, "");
    if (!rawHex || !/^[0-9a-f]+$/i.test(rawHex)) continue;
    amount += BigInt("0x" + rawHex);
  }
  if (amount === 0n) return { ok: false, error: "no_transfer_to_us" };
  return { ok: true, amount, timestamp: ts };
}
async function binanceVerify(env, request) {
  const user = await verifyIdToken(request, env);
  if (!user.email_verified && user.provider !== "x")
    return json(env, request, 403, { error: "email_not_verified" });
  if (await rateLimitedDurable(env, "binancepay:" + user.sub, 20, 3600_000))
    return json(env, request, 429, { error: "rate_limited" });
  const body = await readJsonBody(request).catch((e) => {
    if (e && e.message === "too_large") throw e; return {}; });
  const network = body.network === "bsc" ? "bsc" : body.network === "tron" ? "tron" : "";
  const plan = body.plan === "business" ? "business" : body.plan === "pro" ? "pro" : "";
  const billingPeriod = body.billingPeriod === "yearly" ? "yearly"
    : body.billingPeriod === "monthly" ? "monthly" : "";
  const txid = String(body.txid || "").trim().toLowerCase().replace(/^0x/, "");
  if (!network || !plan || !billingPeriod || !/^[0-9a-f]{64}$/.test(txid))
    return json(env, request, 400, { error: "bad_request" });
  let verified;
  try {
    verified = network === "tron" ? await verifyTronPayment(txid) : await verifyBscPayment(txid);
  } catch { return json(env, request, 502, { error: "chain_unavailable" }); }
  if (!verified.ok) return json(env, request, 400, { error: verified.error });
  const needed = priceUnits(BINANCE_PRICES[plan][billingPeriod], BINANCE_PAY[network].decimals);
  if (verified.amount < needed)
    return json(env, request, 400, { error: "amount_too_low" });
  const ageMs = Date.now() - verified.timestamp;
  if (!verified.timestamp || ageMs < -3600_000 || ageMs > 30 * 86400_000)
    return json(env, request, 400, { error: "tx_too_old" });
  // فحص الخطة قبل المطالبة: عملية صحيحة لا تُحرق إن كانت الخطة المطلوبة أدنى من الحالية.
  const { ent } = await readEntitlement(env, user.sub);
  const rank = { free: 0, pro: 1, business: 2 };
  const currentActive = ent && ent.expiresAt && Date.parse(ent.expiresAt) > Date.now();
  if (currentActive && rank[ent.plan] > rank[plan])
    return json(env, request, 400, { error: "plan_lower_than_current" });
  // مطالبة ذرية بالعملية: أول مطالبة فقط تنجح، فلا تُستخدم مرتين.
  const access = await googleAccessToken(env);
  const claimId = network + "_" + txid;
  const claimName = `projects/${PROJECT_ID}/databases/(default)/documents/cryptoPayments/${claimId}`;
  const claim = await ft(
    `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents:commit`,
    { method: "POST", headers: { Authorization: `Bearer ${access}`, "Content-Type": "application/json" },
      body: JSON.stringify({ writes: [{ update: { name: claimName, fields: {
        uid: { stringValue: user.sub }, network: { stringValue: network },
        txid: { stringValue: txid }, plan: { stringValue: plan },
        billingPeriod: { stringValue: billingPeriod },
        amount: { stringValue: verified.amount.toString() },
        activated: { booleanValue: false },
        createdAt: { timestampValue: new Date().toISOString() } } },
        currentDocument: { exists: false } }] }) });
  if (!claim.ok) {
    if (claim.status !== 409 && claim.status !== 400) {
      return json(env, request, 502, { error: "payment_store_unavailable" });
    }
    // موجودة قبل: لنفس الحساب ونفس الخطة وغير مفعّلة = إعادة محاولة تفعيل فقط.
    const existing = await ft(
      `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents/cryptoPayments/${claimId}`,
      { headers: { Authorization: `Bearer ${access}` } });
    if (!existing.ok) {
      return json(env, request, 502, { error: "payment_store_unavailable" });
    }
    const doc = await existing.json().catch(() => null);
    const f = doc && doc.fields || {};
    if (!doc || f.uid?.stringValue !== user.sub)
      return json(env, request, 409, { error: "tx_already_used" });
    if (f.activated?.booleanValue)
      return json(env, request, 409, { error: "tx_already_used" });
    if (f.plan?.stringValue !== plan || f.billingPeriod?.stringValue !== billingPeriod)
      return json(env, request, 409, { error: "tx_already_used" });
  }
  const days = billingPeriod === "yearly" ? 365 : 30;
  // علامة عدم تكرار: إن طُبّقت هذه العملية على الاستحقاق سابقاً وفشل فقط
  // وسمها activated، لا نمدّد المدة مرة ثانية عند إعادة المحاولة.
  let alreadyApplied = false;
  {
    const chk = await ft(entitlementDocUrl(user.sub), { headers: { Authorization: `Bearer ${access}` } });
    if (chk.ok) {
      const chkDoc = await chk.json().catch(() => null);
      alreadyApplied = chkDoc?.fields?.lastBinanceClaim?.stringValue === claimId;
    }
  }
  const base = currentActive && ent.plan === plan ? Date.parse(ent.expiresAt) : Date.now();
  const expiresAt = alreadyApplied && ent?.expiresAt
    ? ent.expiresAt : new Date(base + days * 86400_000).toISOString();
  const period = new Date().toISOString().slice(0, 7);
  if (!alreadyApplied) await writeEntitlement(access, user.sub, {
    ...(ent || {}),
    plan,
    credits: PLAN_CREDITS[plan],
    creditPeriod: period,
    billingPeriod,
    expiresAt,
    extraCredits: ent?.extraCredits || 0,
    unlimited: !!ent?.unlimited,
    unlimitedExpiresAt: ent?.unlimitedExpiresAt || null,
    lastBinanceClaim: claimId,
  });
  const markRes = await ft(
    `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents/cryptoPayments/${claimId}?updateMask.fieldPaths=activated&updateMask.fieldPaths=activatedAt`,
    { method: "PATCH", headers: { Authorization: `Bearer ${access}`, "Content-Type": "application/json" },
      body: JSON.stringify({ fields: { activated: { booleanValue: true },
        activatedAt: { timestampValue: new Date().toISOString() } } }) }).catch(() => null);
  // الخطة فُعّلت فعلاً؛ فشل العلامة يُسجَّل ولا يُفشل الرد (إعادة المحاولة بنفس
  // الحساب والخطة تعيد التفعيل ذاته دون حرق العملية)
  if (!markRes || !markRes.ok) logEvent("binance_mark_activated_failed", { network, plan });
  logEvent("binance_payment_activated", { network, plan, billingPeriod });
  return json(env, request, 200, { ok: true, plan, billingPeriod, expiresAt,
    credits: PLAN_CREDITS[plan] + (ent?.extraCredits || 0) });
}

async function routeRequest(request, env, ctx) {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname.startsWith("/activation/")) return authPage("verify", url.searchParams.get("lang"));
    if (request.method === "GET" && url.pathname.startsWith("/reset-password/")) return authPage("reset", url.searchParams.get("lang"));
    if (url.pathname.startsWith("/__/auth/") || url.pathname.startsWith("/__/firebase/")) {
      return await firebaseAuthProxy(request);
    }
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(env, request) });
    }
    try {
      const len = Number(request.headers.get("Content-Length") || 0);
      if (request.method === "POST" && len > 131072) return json(env, request, 413, { error: "too_large" });
      if (url.pathname === "/telegram/webhook" && request.method === "POST") return await telegramWebhook(env, request, ctx);
      if ((url.pathname === "/telegram/setup" || url.pathname === "/telegram/notify") && request.method === "POST") {
        if (rateLimited("tgadmin:" + (request.headers.get("CF-Connecting-IP") || "unknown"), 20, 3600_000))
          return json(env, request, 429, { error: "rate_limited" });
        return url.pathname === "/telegram/setup" ? await telegramSetup(env, request) : await telegramNotify(env, request);
      }
      if (url.pathname === "/client-error" && request.method === "POST") return await clientError(env, request);
      if (url.pathname === "/health") {
        if (rateLimited("health:" + (request.headers.get("CF-Connecting-IP") || "unknown"), 120, 60_000)) return json(env, request, 429, { error: "rate_limited" });
        if (ctx && ctx.waitUntil) ctx.waitUntil(processOpsJobs(env));
        return json(env, request, 200, { ok: true, service: "rawaj-api" });
      }
      if (url.pathname === "/ready") return await readyCheck(env, request);
      if (url.pathname === "/send-verification" && request.method === "POST") return await sendVerification(env, request);
      if (url.pathname === "/send-password-reset" && request.method === "POST") return await sendPasswordReset(env, request);
      if (url.pathname === "/auth/verify-email" && request.method === "POST") return await consumeAuthLink(env, request, "verify");
      if (url.pathname === "/auth/reset-password" && request.method === "POST") return await consumeAuthLink(env, request, "reset");
      if (url.pathname === "/ai/chat" && request.method === "POST") return await aiChat(env, request);
      if (url.pathname === "/account/entitlement" && request.method === "POST") {
        const user = await verifyIdToken(request, env);
        if (!user.email_verified && user.provider !== "x") return json(env, request, 403, { error: "email_not_verified" });
        if (await rateLimitedDurable(env, "entitlement:" + user.sub, 240, 3600_000)) return json(env, request, 429, { error: "rate_limited" });
        await reconcilePendingRefunds(env, user.sub);
        const ownerEnt = await ensureGrantedEntitlement(env, user);
        const { ent } = ownerEnt ? { ent: ownerEnt } : await readEntitlement(env, user.sub);
        const ps = planState(ent);
        return json(env, request, 200, { ok: true, plan: ps.plan, limit: ps.limit, credits: ps.credits, extraCredits: ps.extraCredits, unlimited: ps.unlimited, billingPeriod: ent && ent.billingPeriod ? ent.billingPeriod : null, isOwner: await isOwnerBusiness(env, user) });
      }
      if (url.pathname === "/pay/binance/verify" && request.method === "POST") return await binanceVerify(env, request);
      if (url.pathname === "/admin/users" && request.method === "POST") return await adminUsers(env, request);
      if (url.pathname === "/admin/grant" && request.method === "POST") return await adminGrant(env, request);
      if (url.pathname === "/devices/register" && request.method === "POST") return await devicesRegister(env, request);
      if (url.pathname === "/devices/list" && request.method === "POST") return await devicesList(env, request);
      if (url.pathname === "/devices/revoke" && request.method === "POST") return await devicesRevoke(env, request);
      if (url.pathname === "/revoke-sessions" && request.method === "POST") return await revokeSessions(env, request);
      if (url.pathname === "/delete-account" && request.method === "POST") return await deleteAccount(env, request);
      if (url.pathname === "/auth/x/start" && request.method === "GET") return await xLoginStart(env);
      if (url.pathname === "/auth/x/callback" && request.method === "GET") return await xLoginCallback(env, request);
      if (url.pathname === "/auth/facebook/start" && request.method === "POST") return await socialStart(env, request, "facebook");
      if (url.pathname === "/auth/instagram/start" && request.method === "POST") return await socialStart(env, request, "instagram");
      if (url.pathname === "/auth/facebook/callback" && request.method === "GET") return await socialCallback(env, request, "facebook");
      if (url.pathname === "/auth/instagram/callback" && request.method === "GET") return await socialCallback(env, request, "instagram");
      if (url.pathname === "/social/status" && request.method === "POST") return await socialStatus(env, request);
      if (url.pathname === "/social/auto-link" && request.method === "POST") return await socialAutoLink(env, request);
      if (url.pathname === "/social/confirm" && request.method === "POST") return await socialConfirm(env, request);
      if (url.pathname === "/social/publish" && request.method === "POST") return await socialPublish(env, request);
      if (url.pathname === "/social/disconnect" && request.method === "POST") return await socialDisconnect(env, request);
      return json(env, request, 404, { error: "not_found" });
    } catch (e) {
      const msg = String(e && e.message || e);
      const AUTH_ERRORS = new Set(["missing_token", "bad_token", "bad_aud", "bad_iss", "bad_alg", "expired", "bad_kid", "bad_sig", "token_revoked"]);
      const status = msg === "too_large" ? 413 : AUTH_ERRORS.has(msg) ? 401
        : msg === "auth_check_unavailable" ? 503 : 500;
      return json(env, request, status, { error: status === 401 ? "unauthorized"
        : status === 413 ? "too_large" : status === 503 ? "auth_check_unavailable" : "server_error" });
    }
}

export default {
  async fetch(request, env, ctx) {
    const started = Date.now();
    const requestId = crypto.randomUUID();
    const path = safePath(new URL(request.url).pathname);
    let response;
    try {
      response = await routeRequest(request, env, ctx);
    } catch (e) {
      logEvent("unhandled_error", { requestId, path, method: request.method });
      alertServerError(env, ctx, path, requestId);
      response = json(env, request, 500, { error: "server_error", requestId });
    }
    const headers = new Headers(response.headers);
    headers.set("X-Request-Id", requestId);
    if (!path.startsWith("/__/auth/") && !path.startsWith("/__/firebase/")) {
      if (!headers.has("Strict-Transport-Security")) headers.set("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
      if (!headers.has("X-Frame-Options")) headers.set("X-Frame-Options", "DENY");
      if (!headers.has("X-Content-Type-Options")) headers.set("X-Content-Type-Options", "nosniff");
      if (!headers.has("Referrer-Policy")) headers.set("Referrer-Policy", "no-referrer");
    }
    logEvent("request", {
      requestId, path, method: request.method,
      status: response.status, ms: Date.now() - started,
    });
    if (response.status >= 500) alertServerError(env, ctx, path, requestId);
    return new Response(response.body, { status: response.status, headers });
  },
  // يعمل إذا فُعّل Cron Trigger في Cloudflare؛ بدونه تغطي المعالجة الانتهازية عند /health.
  async scheduled(event, env, ctx) {
    ctx.waitUntil(processOpsJobs(env, true));
  },
};

// rawaj-security-revoke-2026-12
