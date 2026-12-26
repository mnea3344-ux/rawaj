// بوت تلغرام واحد «فريق رواج» على نفس Cloudflare Worker (rawaj-api) عبر webhook.
// - /فريق سؤالك  (أو /team)  -> رد واحد بسبع فقرات، كل فقرة باسم نموذجها ودوره.
// - منشن نموذج (Claude / كلود / /claude ...) -> يرد هذا النموذج فقط.
// النماذج مجانية عبر OpenRouter، مع سلسلة بدائل مجانية حقيقية عند تعذر الأساسي.
// الأسرار (Worker secrets فقط، لا في الكود ولا GitHub أبداً):
//   TELEGRAM_BOT_TOKEN      مفتاح البوت من @BotFather
//   OPENROUTER_API_KEY      نفس مفتاح OpenRouter (يُحفظ أيضاً سراً في الـWorker)
//   TELEGRAM_WEBHOOK_SECRET اختياري: إذا غاب يولّد الخادم سر الـwebhook بنفسه
//                           من مفتاح البوت (SHA-256) بدون أي خطوة من صاحب البوت
// اختياري: TELEGRAM_ALLOWED_CHAT_IDS / TELEGRAM_ALLOWED_USER_IDS (فواصل)
//           AI_TEAM_MODEL_<NAME> لتجاوز نموذج أي عضو، AI_TEAM_FALLBACK_MODEL للاحتياطي.
//           TELEGRAM_NOTIFY_CHAT_ID معرف محادثة/قروب تصل إليه ملخصات نقاش GitHub
//           (ليس سراً). OWNER_TELEGRAM_ID (أو الاسم القديم
//           TELEGRAM_OWNER_USER_ID) هو صاحب البوت الوحيد المسموح
//           له بتغيير وجهة الإشعارات تلقائياً بأمر /id؛ تُحفظ الوجهة الجديدة
//           في Firestore الخاص بالخادم وتتقدّم على المتغير عند الإرسال.
//           TELEGRAM_BOT_USERNAME اختياري (وإلا يُجلب بـgetMe): به
//           تُتجاهل الأوامر الموجّهة لبوت آخر (/team@OtherBot).
// POST /telegram/notify — سير عمل GitHub يرسل ملخص النقاش هنا بعد اكتماله،
// والخادم يوصله بالبوت. التوثيق: سر إداري منفصل (TELEGRAM_ADMIN_SECRET)
// إن ضُبط في الطرفين، وإلا توكن مشتق بـHMAC من مفتاح OpenRouter —
// المفتاح الخام نفسه لا يُقبل أبداً كاعتماد إداري، ومفتاح البوت لا يغادر الخادم.

const OPENROUTER_URL = "https://openrouter.ai/api/v1/chat/completions";
const MAX_QUESTION_CHARS = 2000;
const MAX_ANSWER_CHARS = 520; // حتى تتسع سبع فقرات في رسالة تلغرام واحدة غالباً
const TELEGRAM_LIMIT = 4000; // أقل من حد تلغرام 4096 بهامش أمان
const OWNER_CACHE_TTL_MS = 300_000;
const OWNER_CACHE_NEGATIVE_TTL_MS = 60_000; // نتيجة فارغة تُحفظ أيضاً حتى لا نقرأ Firestore كل رسالة
const OPENROUTER_TOTAL_BUDGET_MS = 25_000; // ضمن مهلة waitUntil بعد رد الـwebhook
const OPENROUTER_ATTEMPT_MS = 9_000;
const OPENROUTER_MAX_CANDIDATES = 4;
const TEAM_CONCURRENCY = 3;
const MAX_TRACKED_KEYS = 500;

export const TEAM = [
  { key: "CLAUDE", name: "Claude", role: "مراجع معماري",
    model: "anthropic/claude-sonnet-4.5:free",
    focus: "البنية والتصميم والمخاطر المعمارية والبدائل الأفضل.",
    aliases: ["claude", "كلود"] },
  { key: "CHATGPT", name: "ChatGPT", role: "مبرمج أساسي",
    model: "openai/gpt-5:free",
    focus: "خطة تنفيذ عملية خطوة بخطوة والكود المقترح.",
    aliases: ["chatgpt", "gpt", "تشات جي بي تي", "شات جي بي تي"] },
  { key: "DEEPSEEK", name: "DeepSeek", role: "مصلّح أخطاء ومختبِر",
    model: "deepseek/deepseek-chat-v3.1:free",
    focus: "الحالات الحدّية والأخطاء المحتملة وخطة الاختبار.",
    aliases: ["deepseek", "ديب سيك", "ديبسيك"] },
  { key: "GEMINI", name: "Gemini", role: "مراجع سياق المشروع الكامل",
    model: "google/gemini-2.5-pro:free",
    focus: "الاتساق مع بقية مشروع رواج وعدم كسر أي وظيفة قائمة.",
    aliases: ["gemini", "جيميناي", "جمناي"] },
  { key: "LLAMA", name: "Llama", role: "مراجع تجربة المستخدم والمحتوى العربي",
    model: "meta-llama/llama-3.3-70b-instruct:free",
    focus: "وضوح الواجهة والنصوص العربية وتجربة البائعين وصنّاع المحتوى على الجوال.",
    aliases: ["llama", "لاما"] },
  { key: "QWEN", name: "Qwen", role: "مهندس برمجة ثانٍ",
    model: "qwen/qwen3-coder:free",
    focus: "حلول برمجية بديلة ومراجعة الكود المقترح من زاوية تنفيذية ثانية.",
    aliases: ["qwen", "كوين"] },
  { key: "GROK", name: "Grok", role: "ناقد صريح وكاشف افتراضات",
    model: "x-ai/grok-4-fast:free",
    focus: "تحدي الافتراضات، كشف المخاطر والثغرات، واقتراح فرص نمو غير تقليدية.",
    aliases: ["grok", "غروك", "جروك"] },
];

const HELP = [
  "أهلاً فيك بفريق رواج 👋",
  "اكتب: /فريق سؤالك — وبيرد الفريق السبعة، كل واحد بفقرة باسمه.",
  "أو نادِ نموذجاً باسمه (مثلاً: كلود، شو رأيك؟) وبيرد هو فقط.",
  "الأعضاء: Claude، ChatGPT، DeepSeek، Gemini، Llama، Qwen، Grok.",
].join("\n");

// حماية بسيطة داخل الذاكرة (أفضل جهد، لكل نسخة Worker)
const seenUpdates = new Set();
const lastCallByChat = new Map();

// سر الـwebhook: اليدوي إذا أُضيف، وإلا محسوب من مفتاح البوت نفسه
// (SHA-256 hex، ٦٤ حرفاً ضمن حدود تلغرام) فلا يحتاج صاحب البوت كتابة أي سر.
async function webhookSecret(env) {
  if (env.TELEGRAM_WEBHOOK_SECRET) return env.TELEGRAM_WEBHOOK_SECRET;
  const data = new TextEncoder().encode(`${env.TELEGRAM_BOT_TOKEN}:rawaj-telegram-webhook-v1`);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// الاعتماد الإداري لsetup/notify: سر منفصل إن ضُبط، وإلا HMAC مشتق من
// مفتاح OpenRouter (نفس الاشتقاق في .ai-team/run_team.py). لا fallback
// للمفتاح الخام: تسريب توكن الإدارة لا يكشف مفتاح OpenRouter.
async function adminToken(env) {
  if (env.TELEGRAM_ADMIN_SECRET) return env.TELEGRAM_ADMIN_SECRET;
  if (!env.OPENROUTER_API_KEY) return "";
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(env.OPENROUTER_API_KEY),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign(
    "HMAC", key, new TextEncoder().encode("rawaj-telegram-admin-v1"));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
// مقارنة بزمن ثابت حتى لا يتسرب السر من توقيت الرد
function timingSafeEqual(a, b) {
  const enc = new TextEncoder();
  const ba = enc.encode(String(a || "")), bb = enc.encode(String(b || ""));
  let diff = ba.length ^ bb.length;
  const len = Math.max(ba.length, bb.length);
  for (let i = 0; i < len; i++) diff |= (ba[i] || 0) ^ (bb[i] || 0);
  return diff === 0;
}
async function isAdmin(env, given) {
  if (!given) return false;
  const expected = await adminToken(env);
  if (!expected) return false;
  return timingSafeEqual(given, expected);
}
function extractBearerToken(request) {
  const auth = request?.headers.get("Authorization") || "";
  // لا يُقبل إلا مخطط Bearer صراحة وبقيمة واحدة بلا فراغات داخلية؛
  // أي صيغة أخرى (سر خام، Basic، ...) تُرفض ولا تصل للمقارنة أصلاً.
  const match = auth.match(/^Bearer[ \t]+([^\s]+)$/i);
  return match ? match[1] : "";
}

// إخلاء FIFO محدود الحجم بدل clear() الكلي الذي يسمح بتكرار المعالجة
// أو يصفّر تهدئة كل المحادثات دفعة واحدة.
function pruneOldest(mapOrSet, max = MAX_TRACKED_KEYS) {
  while (mapOrSet.size > max) {
    const oldest = mapOrSet.keys().next().value;
    if (oldest === undefined) break;
    mapOrSet.delete(oldest);
  }
}

function logTelegram(event, fields = {}) {
  try { console.log(JSON.stringify({ event, ...fields })); } catch {}
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// يفسّر نص الرسالة: { kind: "help"|"team"|"member"|"id"|"none", member?, question, addressedToBot }
// botUsername اختياري: إن عُرف، أمر موجّه لبوت آخر (/team@OtherBot) يُتجاهل.
export function parseMessage(text, botUsername = "") {
  const raw = String(text || "").trim();
  if (!raw) return { kind: "none", question: "" };
  // أمر تلغرام: /فريق أو /team أو /claude مع لاحقة @BotName اختيارية
  const cmd = raw.match(/^\/([^\s@]+)(?:@([A-Za-z0-9_]+))?(?:\s+([\s\S]*))?$/);
  if (cmd) {
    const name = cmd[1].toLowerCase();
    const addressedTo = (cmd[2] || "").toLowerCase();
    const ownName = String(botUsername || "").replace(/^@/, "").toLowerCase();
    if (addressedTo && ownName && addressedTo !== ownName) {
      return { kind: "none", question: "" }; // أمر لبوت آخر في نفس القروب
    }
    const addressedToBot = Boolean(addressedTo && ownName && addressedTo === ownName);
    const rest = (cmd[3] || "").trim();
    if (name === "start" || name === "help" || name === "مساعدة") {
      return { kind: "help", question: "", addressedToBot };
    }
    if (name === "id" || name === "chatid" || name === "معرفي") {
      return { kind: "id", question: "", addressedToBot };
    }
    if (name === "فريق" || name === "team") {
      return { kind: "team", question: rest, addressedToBot };
    }
    const member = TEAM.find((m) => m.aliases.includes(name) || m.key.toLowerCase() === name);
    if (member) return { kind: "member", member, question: rest, addressedToBot };
    return { kind: "none", question: "" };
  }
  // منشن اسم نموذج داخل النص (عربي أو إنجليزي) على حدود كلمة حقيقية:
  // الشرطة السفلية و@ جزء من أسماء المستخدمين، فلا يطابق my_claude_bot
  // ولا @claude_bot، بينما يطابق «كلود،» و"claude:".
  const lower = raw.toLowerCase();
  for (const member of TEAM) {
    for (const alias of member.aliases) {
      const re = new RegExp(
        `(^|[^\\p{L}\\p{N}_@])${escapeRegExp(alias)}(?=$|[^\\p{L}\\p{N}_])`, "iu");
      if (re.test(lower)) {
        const question = raw.replace(re, "$1").replace(/^[\s،,:؛-]+/, "").trim();
        return { kind: "member", member, question: question || raw };
      }
    }
  }
  return { kind: "none", question: "" };
}

// معرف صاحب البوت من البيئة: الاسم الجديد OWNER_TELEGRAM_ID أولاً،
// والقديم TELEGRAM_OWNER_USER_ID احتياطاً حتى يكتمل نقل الإعدادات.
function ownerTelegramId(env) {
  return validTelegramId(env?.OWNER_TELEGRAM_ID) ||
    validTelegramId(env?.TELEGRAM_OWNER_USER_ID);
}

// قفل البوت على صاحبه: قوائم سماح صريحة إن ضُبطت، وإلا صاحب البوت
// وحده (OWNER_TELEGRAM_ID أو المحفوظ بإعدادات الإشعارات).
// إذا لم يُعرف صاحب بعد، الرفض مغلق (fail-closed) حتى لا يحرق أي
// غريب حصة OpenRouter المجانية.
let ownerCache = { id: "", at: 0 };
async function allowed(env, chatId, userId) {
  const chats = String(env.TELEGRAM_ALLOWED_CHAT_IDS || "").split(",").map((s) => s.trim()).filter(Boolean);
  const users = String(env.TELEGRAM_ALLOWED_USER_IDS || "").split(",").map((s) => s.trim()).filter(Boolean);
  if (chats.length || users.length) {
    return chats.includes(String(chatId)) || users.includes(String(userId));
  }
  const given = validTelegramId(userId);
  if (!given) return false;
  if (ownerTelegramId(env) === given) return true;
  // النتيجة الفارغة تُحفظ بمهلة أقصر أيضاً (negative cache): بلا هذا
  // كانت كل رسالة من غريب تعيد قراءة Firestore من جديد.
  const ttl = ownerCache.id ? OWNER_CACHE_TTL_MS : OWNER_CACHE_NEGATIVE_TTL_MS;
  if (!ownerCache.at || Date.now() - ownerCache.at > ttl) {
    const config = await readNotifyConfig(env);
    ownerCache = { id: validTelegramId(config?.ownerUserId), at: Date.now() };
  }
  return Boolean(ownerCache.id) && ownerCache.id === given;
}

async function telegram(env, method, payload) {
  try {
    const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
      method: "POST",
      signal: AbortSignal.timeout(10000),
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (!res.ok) logTelegram("telegram_api_failed", { method, status: res.status });
    return res.ok;
  } catch (err) {
    // لا يُسجَّل الرابط أبداً (فيه مفتاح البوت)، فقط الطريقة ونوع الخطأ
    logTelegram("telegram_api_error", { method, error: String(err?.name || "error") });
    return false;
  }
}

// يقسم نصاً أطول من حد تلغرام على حدود فقرة/سطر/كلمة قدر الإمكان،
// وقطعاً صلباً عند الحاجة، دون كسر زوج surrogate ودون تجاوز الحد أبداً.
export function splitLongText(text, limit = TELEGRAM_LIMIT) {
  let rest = String(text || "");
  const chunks = [];
  while (rest.length > limit) {
    const window = rest.slice(0, limit);
    let cut = window.lastIndexOf("\n\n");
    if (cut < limit * 0.5) cut = window.lastIndexOf("\n");
    if (cut < limit * 0.5) cut = window.lastIndexOf(" ");
    if (cut < limit * 0.5) cut = limit;
    // لا نقطع بين نصفي حرف خارج BMP (إيموجي مثلاً)
    const before = rest.charCodeAt(cut - 1);
    if (before >= 0xd800 && before <= 0xdbff) cut -= 1;
    const chunk = rest.slice(0, cut).replace(/\s+$/, "");
    if (chunk) chunks.push(chunk);
    rest = rest.slice(cut).replace(/^\s+/, "");
    if (!rest) break;
  }
  if (rest) chunks.push(rest);
  return chunks;
}

async function sendLong(env, chatId, text, replyTo) {
  const chunks = splitLongText(text, TELEGRAM_LIMIT);
  if (!chunks.length) return false;
  for (let i = 0; i < chunks.length; i++) {
    const sent = await telegram(env, "sendMessage", {
      chat_id: chatId,
      text: chunks[i],
      // الرد على الرسالة الأصلية في أول جزء فقط حتى لا تتكرر الإشارة
      ...(i === 0 && replyTo ? { reply_to_message_id: replyTo } : {}),
      disable_web_page_preview: true,
    });
    // نتوقف عند أول فشل: إرسال الباقي يصل ناقصاً وبترتيب مضلل
    if (!sent) return false;
  }
  return true;
}


// ---------- وجهة إشعارات النقاش: حفظ تلقائي محمي بصاحب البوت ----------
// تُحفظ في Firestore (telegramNotify/config) بحساب خدمة Firebase الموجود
// أصلاً سراً في الـWorker؛ لا يستطيع العملاء قراءتها أو كتابتها. المتغير
// TELEGRAM_NOTIFY_CHAT_ID هو الوجهة الابتدائية/الاحتياطية عند غياب المحفوظة.
const FIREBASE_PROJECT_ID = "rawaj-470cf";
let googleOauthCache = { token: null, exp: 0 };
const lastNotifyTestByChat = new Map();

function pemToBytes(pem) {
  const b64 = String(pem || "").replace(/-----BEGIN PRIVATE KEY-----/, "")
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
  if (googleOauthCache.token && Date.now() < googleOauthCache.exp - 60_000) {
    return googleOauthCache.token;
  }
  if (!env.FIREBASE_SERVICE_ACCOUNT_JSON) throw new Error("firebase_not_configured");
  const sa = JSON.parse(env.FIREBASE_SERVICE_ACCOUNT_JSON);
  const now = Math.floor(Date.now() / 1000);
  const enc = (o) => bytesToB64url(new TextEncoder().encode(JSON.stringify(o)));
  const unsigned = `${enc({ alg: "RS256", typ: "JWT" })}.${enc({
    iss: sa.client_email,
    scope: "https://www.googleapis.com/auth/datastore",
    aud: "https://oauth2.googleapis.com/token",
    iat: now,
    exp: now + 3600,
  })}`;
  const key = await crypto.subtle.importKey(
    "pkcs8", pemToBytes(sa.private_key),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]
  );
  const sig = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(unsigned)
  );
  const jwt = `${unsigned}.${bytesToB64url(new Uint8Array(sig))}`;
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=${jwt}`,
  });
  const data = await res.json().catch(() => null);
  if (!data?.access_token) throw new Error("oauth_failed");
  googleOauthCache = {
    token: data.access_token,
    exp: Date.now() + (data.expires_in || 3600) * 1000,
  };
  return data.access_token;
}

function notifyConfigUrl() {
  return `https://firestore.googleapis.com/v1/projects/${FIREBASE_PROJECT_ID}` +
    "/databases/(default)/documents/telegramNotify/config";
}

function validTelegramId(value) {
  const id = String(value ?? "").trim();
  return /^-?\d+$/.test(id) ? id : "";
}

async function readNotifyConfig(env) {
  try {
    const access = await googleAccessToken(env);
    const res = await fetch(notifyConfigUrl(), {
      headers: { Authorization: `Bearer ${access}` },
    });
    if (res.status === 404) return null;
    if (!res.ok) return { unavailable: true };
    const data = await res.json().catch(() => null);
    const fields = data?.fields || {};
    return {
      chatId: validTelegramId(fields.chatId?.stringValue),
      ownerUserId: validTelegramId(fields.ownerUserId?.stringValue),
      confirmedChatId: validTelegramId(fields.confirmedChatId?.stringValue),
    };
  } catch {
    return { unavailable: true };
  }
}

async function writeNotifyConfig(env, config) {
  try {
    const access = await googleAccessToken(env);
    const masks = ["chatId", "ownerUserId", "confirmedChatId", "updatedAt"]
      .map((field) => `updateMask.fieldPaths=${field}`).join("&");
    const res = await fetch(`${notifyConfigUrl()}?${masks}`, {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${access}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        fields: {
          chatId: { stringValue: validTelegramId(config.chatId) },
          ownerUserId: { stringValue: validTelegramId(config.ownerUserId) },
          confirmedChatId: { stringValue: validTelegramId(config.confirmedChatId) },
          updatedAt: { timestampValue: new Date().toISOString() },
        },
      }),
    });
    return res.ok;
  } catch {
    return false;
  }
}

async function resolveNotifyDestination(env) {
  const config = await readNotifyConfig(env);
  return {
    config,
    chatId: config?.chatId || validTelegramId(env.TELEGRAM_NOTIFY_CHAT_ID),
  };
}

function isTelegramOwner(env, userId, config) {
  const given = validTelegramId(userId);
  if (!given) return false;
  const owners = [
    ownerTelegramId(env),
    validTelegramId(config?.ownerUserId),
  ].filter(Boolean);
  return owners.includes(given);
}

// بدائل مجانية موجودة فعلياً في كتالوج OpenRouter (تُفحص دورياً)؛
// أسماء :free لبعض العلامات قد لا تكون متاحة، فلا نترك العضو بلا رد.
const FREE_FALLBACKS = [
  "openrouter/free",
  "nvidia/nemotron-3-ultra-550b-a55b:free",
  "z-ai/glm-5.3:free",
  "google/gemma-4-31b-it:free",
  "nvidia/nemotron-3.5-lightning:free",
];

const MODEL_UNAVAILABLE =
  "تعذّر الرد هلق (النموذج المجاني مش متاح مؤقتاً)، جرّب بعد شوي.";

function modelAnswerText(content) {
  if (typeof content === "string") return content.trim();
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === "string" ? part : part?.text || ""))
      .join("")
      .trim();
  }
  return "";
}

// deadline مشترك لكل الفريق: سلسلة البدائل لا تتجاوز مهلة waitUntil
// مهما طالت، وكل محاولة مقيدة بما تبقى من الميزانية.
async function askModel(env, member, question, deadline = Date.now() + OPENROUTER_TOTAL_BUDGET_MS) {
  if (!env.OPENROUTER_API_KEY) {
    logTelegram("openrouter_not_configured", { member: member.key });
    return MODEL_UNAVAILABLE;
  }
  const model = env[`AI_TEAM_MODEL_${member.key}`] || member.model;
  const candidates = [...new Set([
    model,
    env.AI_TEAM_FALLBACK_MODEL,
    ...FREE_FALLBACKS,
  ].filter(Boolean))].slice(0, OPENROUTER_MAX_CANDIDATES);
  const system =
    `أنت ${member.name}، ${member.role} في فريق تطوير منصة رواج ` +
    `(منصة عربية لاشتراكات المحتوى للبائعين وصنّاع المحتوى). تركيزك: ${member.focus} ` +
    `أجب بالعربية بفقرة واحدة مركزة لا تتجاوز ٦٠٠ حرف، من زاوية دورك فقط، ` +
    `بدون مقدمات وبدون تكرار السؤال.`;
  for (const candidate of candidates) {
    const remaining = deadline - Date.now();
    if (remaining < 1_000) {
      logTelegram("openrouter_deadline", { member: member.key, model: candidate });
      break;
    }
    const started = Date.now();
    try {
      const res = await fetch(OPENROUTER_URL, {
        method: "POST",
        signal: AbortSignal.timeout(Math.min(OPENROUTER_ATTEMPT_MS, remaining)),
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${env.OPENROUTER_API_KEY}`,
          "HTTP-Referer": "https://rawaj.top",
          "X-Title": "Rawaj AI Team",
        },
        body: JSON.stringify({
          model: candidate,
          max_tokens: 400,
          messages: [
            { role: "system", content: system },
            { role: "user", content: question.slice(0, MAX_QUESTION_CHARS) },
          ],
        }),
      });
      if (!res.ok) {
        logTelegram("openrouter_attempt_failed", {
          member: member.key, model: candidate, status: res.status,
          ms: Date.now() - started,
        });
        continue;
      }
      const data = await res.json().catch(() => null);
      const answer = modelAnswerText(data?.choices?.[0]?.message?.content);
      if (answer) return answer.slice(0, MAX_ANSWER_CHARS);
      logTelegram("openrouter_empty_answer", {
        member: member.key, model: candidate, ms: Date.now() - started,
      });
    } catch (err) {
      logTelegram("openrouter_attempt_error", {
        member: member.key, model: candidate,
        error: String(err?.name || "error"), ms: Date.now() - started,
      });
    }
  }
  return MODEL_UNAVAILABLE;
}

// الفريق كله بتوازٍ محدود ومهلة واحدة، مع حفظ ترتيب الأعضاء في الرد.
async function askTeam(env, question) {
  const deadline = Date.now() + OPENROUTER_TOTAL_BUDGET_MS;
  const answers = new Array(TEAM.length);
  let next = 0;
  async function worker() {
    while (next < TEAM.length) {
      const i = next++;
      answers[i] = await askModel(env, TEAM[i], question, deadline);
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(TEAM_CONCURRENCY, TEAM.length) }, worker));
  return answers;
}

// اسم البوت لتمييز الأوامر الموجّهة له عن أوامر بوتات أخرى في القروب:
// من البيئة إن ضُبط، وإلا getMe مرة واحدة مع تخزين مؤقت (نتيجة فارغة
// تُحفظ دقيقة حتى لا نضرب API تلغرام مع كل أمر عند عطل).
let botUsernameCache = { name: "", at: 0 };
async function resolveBotUsername(env) {
  const configured = String(env.TELEGRAM_BOT_USERNAME || "").replace(/^@/, "");
  if (configured) return configured;
  const ttl = botUsernameCache.name ? 3_600_000 : 60_000;
  if (botUsernameCache.at && Date.now() - botUsernameCache.at < ttl) {
    return botUsernameCache.name;
  }
  let name = "";
  try {
    const res = await fetch(
      `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/getMe`,
      { signal: AbortSignal.timeout(5000) });
    const data = await res.json().catch(() => null);
    if (res.ok && data?.ok) name = String(data.result?.username || "");
    else logTelegram("telegram_getme_failed", { status: res.status });
  } catch (err) {
    logTelegram("telegram_getme_error", { error: String(err?.name || "error") });
  }
  botUsernameCache = { name, at: Date.now() };
  return name;
}

async function handleUpdate(env, update) {
  const msg = update?.message; // الرسائل المعدّلة لا تحرّك البوت أبداً
  if (!msg || msg.from?.is_bot || typeof msg.text !== "string") return;
  const chatId = msg.chat?.id;
  if (!chatId) return;

  const botUsername = msg.text.trimStart().startsWith("/")
    ? await resolveBotUsername(env) : "";
  const parsed = parseMessage(msg.text, botUsername);
  if (parsed.kind === "none") return;
  if (parsed.kind === "help") {
    // المساعدة للمالك فقط، وفي الخاص فقط — في القروب لا يرد البوت بـHELP
    // على أي محادثة إلا إذا وُجّه الأمر له صراحة (/help@BotName معروف).
    const isPrivate = msg.chat?.type === "private";
    if ((isPrivate || parsed.addressedToBot) &&
        await allowed(env, chatId, msg.from?.id)) {
      await sendLong(env, chatId, HELP, msg.message_id);
    }
    return;
  }
  if (parsed.kind === "id") {
    // بوابة المالك قبل أي رد: الغريب لا يعرف حتى معرف محادثته من البوت
    const config = await readNotifyConfig(env);
    const userId = validTelegramId(msg.from?.id);
    if (!isTelegramOwner(env, userId, config)) {
      return; // الغريب لا يتلقى أي رد (fail-closed)
    }
    ownerCache = { id: userId, at: Date.now() };
    const saved = await writeNotifyConfig(env, {
      chatId: String(chatId),
      ownerUserId: userId,
      confirmedChatId:
        config?.confirmedChatId === String(chatId) ? String(chatId) : "",
    });
    const alreadyConfigured =
      validTelegramId(env.TELEGRAM_NOTIFY_CHAT_ID) === String(chatId);
    await sendLong(
      env,
      chatId,
      saved || alreadyConfigured
        ? `✅ انحفظت هذه المحادثة تلقائياً (${chatId}) لاستقبال ملخصات نقاش فريق رواج.`
        : `معرف هذه المحادثة: ${chatId}\nتعذّر حفظها تلقائياً هلق، جرّب /id بعد شوي.`,
      msg.message_id
    );
    return;
  }
  if (!(await allowed(env, chatId, msg.from?.id))) return;
  if (!parsed.question) {
    await sendLong(env, chatId, "اكتب سؤالك بعد الأمر، مثلاً: /فريق شو أفضل طريقة نزيد المشتركين؟", msg.message_id);
    return;
  }

  // تهدئة لحماية الحصة المجانية
  const now = Date.now();
  const wait = parsed.kind === "team" ? 10000 : 3000;
  const coolKey = `${chatId}:${parsed.kind}`;
  pruneOldest(lastCallByChat);
  if (now - (lastCallByChat.get(coolKey) || 0) < wait) {
    await sendLong(env, chatId, "استنى شوي بين الأسئلة عشان الحصة المجانية 🙏", msg.message_id);
    return;
  }
  lastCallByChat.set(coolKey, now);

  await telegram(env, "sendChatAction", { chat_id: chatId, action: "typing" }).catch(() => {});

  if (parsed.kind === "member") {
    const answer = await askModel(env, parsed.member, parsed.question);
    await sendLong(env, chatId, `🔹 ${parsed.member.name} — ${parsed.member.role}\n${answer}`, msg.message_id);
    return;
  }

  const answers = await askTeam(env, parsed.question);
  const text = TEAM.map((m, i) => `🔹 ${m.name} — ${m.role}\n${answers[i]}`).join("\n\n");
  await sendLong(env, chatId, text, msg.message_id);
}

// POST /telegram/webhook — يتحقق من سر الـwebhook ويرد 200 فوراً، والمعالجة بالخلفية.
export async function telegramWebhook(env, request, ctx) {
  const ok = (body, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });
  // مفتاح OpenRouter مطلوب لردود الفريق فقط؛ /id والمساعدة والإشعارات
  // تعمل بدونه، فلا نعطّل الـwebhook كله لغيابه.
  if (!env.TELEGRAM_BOT_TOKEN) {
    return ok({ ok: false, error: "telegram_not_configured" }, 503);
  }
  const expectedSecret = await webhookSecret(env);
  const given = request.headers.get("X-Telegram-Bot-Api-Secret-Token") || "";
  if (!timingSafeEqual(given, expectedSecret)) {
    return ok({ ok: false }, 401);
  }
  let update;
  try {
    const raw = await request.text();
    if (raw.length > 65536) return ok({ ok: false, error: "too_large" }, 413);
    update = JSON.parse(raw);
  } catch {
    return ok({ ok: false, error: "bad_json" }, 400);
  }
  if (update?.update_id != null) {
    if (seenUpdates.has(update.update_id)) return ok({ ok: true, duplicate: true });
    seenUpdates.add(update.update_id);
    pruneOldest(seenUpdates); // FIFO: الأقدم فقط، لا مسح كلي يسمح بالتكرار
  }
  const work = handleUpdate(env, update).catch((err) => {
    try { console.log(JSON.stringify({ event: "telegram_update_failed", msg: String(err && err.message || "").slice(0, 80) })); } catch {}
  });
  if (ctx?.waitUntil) ctx.waitUntil(work);
  else await work;
  return ok({ ok: true });
}

// POST /telegram/setup — الخادم يربط البوت بنفسه بالأسرار المحفوظة عنده،
// حتى لا يحتاج صاحب البوت لصق أي مفتاح أو تبديل أي كلمة داخل رابط.
// وجهة الربط ثابتة في الكود (خادم رواج نفسه)، والرد لا يكشف أي سر أبداً.
const WEBHOOK_URL = "https://rawaj-api.mnea2026.workers.dev/telegram/webhook";

export async function telegramSetup(env, request) {
  const reply = (body, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });
  if (!env.TELEGRAM_BOT_TOKEN || (!env.TELEGRAM_ADMIN_SECRET && !env.OPENROUTER_API_KEY)) {
    return reply({ ok: false, error: "telegram_not_configured" }, 503);
  }
  const given = extractBearerToken(request);
  if (!(await isAdmin(env, given))) {
    return reply({ ok: false, error: "unauthorized" }, 401);
  }
  // secret_configured تعني سراً صريحاً مضبوطاً فقط؛ السر المشتق من
  // مفتاح البوت يُذكر باسمه حتى لا يوحي الرد بإعداد غير موجود.
  const secretConfigured = Boolean(env.TELEGRAM_WEBHOOK_SECRET);
  try {
    const infoRes = await fetch(
      `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/getWebhookInfo`,
      { signal: AbortSignal.timeout(10000) }
    );
    const info = await infoRes.json().catch(() => null);
    const already = Boolean(info?.ok && info.result?.url === WEBHOOK_URL);
    // نعيد setWebhook دائماً (نفس الوجهة الثابتة) حتى يتحدث secret_token
    // إذا أُضيف سر الـwebhook لاحقاً، وإلا انكسر الربط عند إضافته.
    const payload = {
      url: WEBHOOK_URL,
      allowed_updates: ["message"],
      secret_token: await webhookSecret(env),
    };
    const setRes = await fetch(
      `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/setWebhook`,
      {
        method: "POST",
        signal: AbortSignal.timeout(10000),
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      }
    );
    const set = await setRes.json().catch(() => null);
    if (!set?.ok) return reply({ ok: false, error: "set_webhook_failed" }, 502);
    const body = request ? await request.json().catch(() => ({})) : {};
    const destination = await resolveNotifyDestination(env);
    const base = {
      ok: true,
      already,
      secret_configured: secretConfigured,
      webhook_secret_mode: secretConfigured ? "configured" : "derived",
      notify_chat_configured: Boolean(destination.chatId),
    };
    if (body?.test_notify !== true) return reply(base);
    if (!destination.chatId) {
      return reply({ ...base, ok: false, error: "chat_id_missing" }, 502);
    }
    if (destination.config?.confirmedChatId === destination.chatId) {
      return reply({ ...base, notify_test_sent: false, already_confirmed: true });
    }
    const now = Date.now();
    pruneOldest(lastNotifyTestByChat, 200);
    if (now - (lastNotifyTestByChat.get(destination.chatId) || 0) < 3600_000) {
      return reply(
        { ...base, ok: false, error: "rate_limited", notify_test_sent: false }, 429);
    }
    lastNotifyTestByChat.set(destination.chatId, now);
    const sent = await sendLong(
      env,
      destination.chatId,
      "✅ تم حفظ هذه المحادثة لاستقبال ملخصات نقاش فريق رواج.\n" +
        "لا تنفيذ ولا دمج إلا بعد موافقتك.",
      undefined
    );
    if (!sent) {
      return reply({ ...base, ok: false, error: "notify_test_failed" }, 502);
    }
    const markerSaved = await writeNotifyConfig(env, {
      chatId: destination.chatId,
      ownerUserId:
        destination.config?.ownerUserId || ownerTelegramId(env),
      confirmedChatId: destination.chatId,
    });
    if (!markerSaved) {
      return reply(
        { ...base, ok: false, error: "marker_save_failed",
          notify_test_sent: true, marker_saved: false }, 502);
    }
    return reply({ ...base, notify_test_sent: true, marker_saved: true });
  } catch {
    return reply({ ok: false, error: "telegram_unreachable" }, 502);
  }
}

// POST /telegram/notify — ملخص نقاش فريق GitHub يصل تلغرام بعد اكتمال النقاش.
// الجسم: { text } — الوجهة دائماً المحفوظة عند الخادم (Firestore ثم
// TELEGRAM_NOTIFY_CHAT_ID)، ولا تُقبل وجهة بديلة من جسم الطلب.
// التوثيق إلزامي بسر الإدارة (منفصل أو مشتق بـHMAC، لا المفتاح الخام)
// حتى لا يستطيع أي غريب إرسال رسائل باسم البوت. الرد لا يكشف أي سر أبداً.
const NOTIFY_MAX_CHARS = 12000;
const lastNotifyByChat = new Map();

export async function telegramNotify(env, request) {
  const reply = (body, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });
  if (!env.TELEGRAM_BOT_TOKEN || (!env.TELEGRAM_ADMIN_SECRET && !env.OPENROUTER_API_KEY)) {
    return reply({ ok: false, error: "telegram_not_configured" }, 503);
  }
  const given = extractBearerToken(request);
  if (!(await isAdmin(env, given))) {
    return reply({ ok: false, error: "unauthorized" }, 401);
  }
  let body;
  try {
    body = await request.json();
  } catch {
    return reply({ ok: false, error: "bad_json" }, 400);
  }
  const destination = await resolveNotifyDestination(env);
  const chatId = destination.chatId;
  const text = String(body?.text || "").trim();
  if (!/^-?\d+$/.test(chatId)) {
    return reply({ ok: false, error: "chat_id_missing" }, 503);
  }
  if (!text) return reply({ ok: false, error: "text_missing" }, 400);
  // لا قصّ صامت: نص أطول من الحد يُرفض صراحة بدل وصوله ناقصاً
  if (text.length > NOTIFY_MAX_CHARS) {
    return reply({ ok: false, error: "text_too_long" }, 413);
  }
  // تهدئة بسيطة ضد الإغراق (أفضل جهد داخل الذاكرة)
  const now = Date.now();
  pruneOldest(lastNotifyByChat, 200);
  if (now - (lastNotifyByChat.get(chatId) || 0) < 5000) {
    return reply({ ok: false, error: "rate_limited" }, 429);
  }
  lastNotifyByChat.set(chatId, now);
  let sent;
  try {
    sent = await sendLong(env, chatId, text, undefined);
  } catch {
    return reply({ ok: false, error: "telegram_unreachable" }, 502);
  }
  if (!sent) return reply({ ok: false, error: "send_failed" }, 502);
  return reply({ ok: true });
}
