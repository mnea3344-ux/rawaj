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
//           (يظهر للمستخدم بأمر /id عند البوت؛ ليس سراً).
// POST /telegram/notify — سير عمل GitHub يرسل ملخص النقاش هنا بعد اكتماله،
// والخادم يوصله بالبوت. التوثيق: Bearer بنفس OPENROUTER_API_KEY المحفوظ
// أصلاً في الطرفين (أسرار GitHub وأسرار الـWorker) — لا مفتاح جديد،
// ومفتاح البوت نفسه لا يغادر الخادم أبداً.

const OPENROUTER_URL = "https://openrouter.ai/api/v1/chat/completions";
const MAX_QUESTION_CHARS = 2000;
const MAX_ANSWER_CHARS = 520; // حتى تتسع سبع فقرات في رسالة تلغرام واحدة غالباً
const TELEGRAM_LIMIT = 4000;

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

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// يفسّر نص الرسالة: { kind: "help"|"team"|"member"|"none", member?, question }
export function parseMessage(text) {
  const raw = String(text || "").trim();
  if (!raw) return { kind: "none", question: "" };
  // أمر تلغرام: /فريق أو /team أو /claude مع لاحقة @BotName اختيارية
  const cmd = raw.match(/^\/([^\s@]+)(?:@[A-Za-z0-9_]+)?\s*([\s\S]*)$/);
  if (cmd) {
    const name = cmd[1].toLowerCase();
    const rest = (cmd[2] || "").trim();
    if (name === "start" || name === "help" || name === "مساعدة") {
      return { kind: "help", question: "" };
    }
    if (name === "id" || name === "chatid" || name === "معرفي") {
      return { kind: "id", question: "" };
    }
    if (name === "فريق" || name === "team") {
      return { kind: "team", question: rest };
    }
    const member = TEAM.find((m) => m.aliases.includes(name) || m.key.toLowerCase() === name);
    if (member) return { kind: "member", member, question: rest };
    return { kind: "none", question: "" };
  }
  // منشن اسم نموذج داخل النص (عربي أو إنجليزي)
  const lower = raw.toLowerCase();
  for (const member of TEAM) {
    for (const alias of member.aliases) {
      const re = new RegExp(`(^|[^\\p{L}\\p{N}])${escapeRegExp(alias)}(?=$|[^\\p{L}\\p{N}])`, "iu");
      if (re.test(lower)) {
        const question = raw.replace(new RegExp(escapeRegExp(alias), "iu"), "").replace(/^[\s،,:؛-]+/, "").trim();
        return { kind: "member", member, question: question || raw };
      }
    }
  }
  return { kind: "none", question: "" };
}

function allowed(env, chatId, userId) {
  const chats = String(env.TELEGRAM_ALLOWED_CHAT_IDS || "").split(",").map((s) => s.trim()).filter(Boolean);
  const users = String(env.TELEGRAM_ALLOWED_USER_IDS || "").split(",").map((s) => s.trim()).filter(Boolean);
  if (!chats.length && !users.length) return true;
  return chats.includes(String(chatId)) || users.includes(String(userId));
}

async function telegram(env, method, payload) {
  const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  return res.ok;
}

async function sendLong(env, chatId, text, replyTo) {
  // يقسم على حدود الفقرات حتى لا تتجاوز رسالة حد تلغرام
  const chunks = [];
  let current = "";
  for (const part of text.split("\n\n")) {
    if (current && current.length + part.length + 2 > TELEGRAM_LIMIT) {
      chunks.push(current);
      current = part;
    } else {
      current = current ? `${current}\n\n${part}` : part;
    }
  }
  if (current) chunks.push(current);
  let allOk = true;
  for (const chunk of chunks) {
    const sent = await telegram(env, "sendMessage", {
      chat_id: chatId,
      text: chunk.slice(0, 4096),
      reply_to_message_id: replyTo,
      disable_web_page_preview: true,
    });
    if (!sent) allOk = false;
  }
  return allOk;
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

async function askModel(env, member, question) {
  const model = env[`AI_TEAM_MODEL_${member.key}`] || member.model;
  const candidates = [...new Set([
    model,
    env.AI_TEAM_FALLBACK_MODEL,
    ...FREE_FALLBACKS,
  ].filter(Boolean))];
  const system =
    `أنت ${member.name}، ${member.role} في فريق تطوير منصة رواج ` +
    `(منصة عربية لاشتراكات المحتوى للبائعين وصنّاع المحتوى). تركيزك: ${member.focus} ` +
    `أجب بالعربية بفقرة واحدة مركزة لا تتجاوز ٦٠٠ حرف، من زاوية دورك فقط، ` +
    `بدون مقدمات وبدون تكرار السؤال.`;
  for (const candidate of candidates) {
    try {
      const res = await fetch(OPENROUTER_URL, {
        method: "POST",
        signal: AbortSignal.timeout(30000),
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
      if (!res.ok) continue;
      const data = await res.json();
      const answer = data?.choices?.[0]?.message?.content?.trim();
      if (answer) return answer.slice(0, MAX_ANSWER_CHARS);
    } catch {
      // جرّب الاحتياطي
    }
  }
  return "تعذّر الرد هلق (النموذج المجاني مش متاح مؤقتاً)، جرّب بعد شوي.";
}

async function handleUpdate(env, update) {
  const msg = update?.message || update?.edited_message;
  if (!msg || msg.from?.is_bot || typeof msg.text !== "string") return;
  const chatId = msg.chat?.id;
  if (!chatId || !allowed(env, chatId, msg.from?.id)) return;

  const parsed = parseMessage(msg.text);
  if (parsed.kind === "none") {
    if (msg.chat?.type === "private") await sendLong(env, chatId, HELP, msg.message_id);
    return;
  }
  if (parsed.kind === "help") {
    await sendLong(env, chatId, HELP, msg.message_id);
    return;
  }
  if (parsed.kind === "id") {
    await sendLong(
      env,
      chatId,
      `معرف هذه المحادثة: ${chatId}\n` +
        "حط هالرقم مرة واحدة عشان توصلك ملخصات نقاش الفريق هون: " +
        "إما متغير TELEGRAM_NOTIFY_CHAT_ID في خادم رواج (Cloudflare)، " +
        "أو سر TELEGRAM_CHAT_ID في أسرار مستودع GitHub.",
      msg.message_id
    );
    return;
  }
  if (!parsed.question) {
    await sendLong(env, chatId, "اكتب سؤالك بعد الأمر، مثلاً: /فريق شو أفضل طريقة نزيد المشتركين؟", msg.message_id);
    return;
  }

  // تهدئة لحماية الحصة المجانية
  const now = Date.now();
  const wait = parsed.kind === "team" ? 10000 : 3000;
  const coolKey = `${chatId}:${parsed.kind}`;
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

  const answers = await Promise.all(TEAM.map((m) => askModel(env, m, parsed.question)));
  const text = TEAM.map((m, i) => `🔹 ${m.name} — ${m.role}\n${answers[i]}`).join("\n\n");
  await sendLong(env, chatId, text, msg.message_id);
}

// POST /telegram/webhook — يتحقق من سر الـwebhook ويرد 200 فوراً، والمعالجة بالخلفية.
export async function telegramWebhook(env, request, ctx) {
  const ok = (body) =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });
  if (!env.TELEGRAM_BOT_TOKEN || !env.OPENROUTER_API_KEY) {
    return ok({ ok: false, error: "telegram_not_configured" });
  }
  const expectedSecret = await webhookSecret(env);
  const given = request.headers.get("X-Telegram-Bot-Api-Secret-Token") || "";
  if (given !== expectedSecret) {
    return new Response(JSON.stringify({ ok: false }), {
      status: 401,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });
  }
  let update;
  try {
    update = await request.json();
  } catch {
    return ok({ ok: false, error: "bad_json" });
  }
  if (update?.update_id != null) {
    if (seenUpdates.has(update.update_id)) return ok({ ok: true, duplicate: true });
    seenUpdates.add(update.update_id);
    if (seenUpdates.size > 500) seenUpdates.clear();
  }
  const work = handleUpdate(env, update).catch(() => {});
  if (ctx?.waitUntil) ctx.waitUntil(work);
  else await work;
  return ok({ ok: true });
}

// POST /telegram/setup — الخادم يربط البوت بنفسه بالأسرار المحفوظة عنده،
// حتى لا يحتاج صاحب البوت لصق أي مفتاح أو تبديل أي كلمة داخل رابط.
// وجهة الربط ثابتة في الكود (خادم رواج نفسه)، والرد لا يكشف أي سر أبداً.
const WEBHOOK_URL = "https://rawaj-api.mnea2026.workers.dev/telegram/webhook";

export async function telegramSetup(env) {
  const reply = (body, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });
  if (!env.TELEGRAM_BOT_TOKEN || !env.OPENROUTER_API_KEY) {
    return reply({ ok: false, error: "telegram_not_configured" });
  }
  const secretConfigured = true; // يدوي أو محسوب من مفتاح البوت — دائماً موجود
  try {
    const infoRes = await fetch(
      `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/getWebhookInfo`
    );
    const info = await infoRes.json().catch(() => null);
    const already = Boolean(info?.ok && info.result?.url === WEBHOOK_URL);
    // نعيد setWebhook دائماً (نفس الوجهة الثابتة) حتى يتحدث secret_token
    // إذا أُضيف سر الـwebhook لاحقاً، وإلا انكسر الربط عند إضافته.
    const payload = {
      url: WEBHOOK_URL,
      allowed_updates: ["message", "edited_message"],
      secret_token: await webhookSecret(env),
    };
    const setRes = await fetch(
      `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/setWebhook`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      }
    );
    const set = await setRes.json().catch(() => null);
    if (!set?.ok) return reply({ ok: false, error: "set_webhook_failed" });
    return reply({ ok: true, already, secret_configured: secretConfigured });
  } catch {
    return reply({ ok: false, error: "telegram_unreachable" });
  }
}

// POST /telegram/notify — ملخص نقاش فريق GitHub يصل تلغرام بعد اكتمال النقاش.
// الجسم: { text, chat_id? } — chat_id من الجسم أو من TELEGRAM_NOTIFY_CHAT_ID.
// التوثيق إلزامي: Authorization: Bearer <OPENROUTER_API_KEY> (نفس المفتاح
// المحفوظ أصلاً في أسرار GitHub وأسرار الـWorker) حتى لا يستطيع أي غريب
// إرسال رسائل باسم البوت. الرد لا يكشف أي سر أبداً.
const NOTIFY_MAX_CHARS = 12000;
const lastNotifyByChat = new Map();

export async function telegramNotify(env, request) {
  const reply = (body, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });
  if (!env.TELEGRAM_BOT_TOKEN || !env.OPENROUTER_API_KEY) {
    return reply({ ok: false, error: "telegram_not_configured" });
  }
  const given = (request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  if (!given || given !== env.OPENROUTER_API_KEY) {
    return reply({ ok: false, error: "unauthorized" }, 401);
  }
  let body;
  try {
    body = await request.json();
  } catch {
    return reply({ ok: false, error: "bad_json" }, 400);
  }
  const chatId = String(body?.chat_id || env.TELEGRAM_NOTIFY_CHAT_ID || "").trim();
  const text = String(body?.text || "").trim();
  if (!/^-?\d+$/.test(chatId)) {
    return reply({ ok: false, error: "chat_id_missing" });
  }
  if (!text) return reply({ ok: false, error: "text_missing" }, 400);
  // تهدئة بسيطة ضد الإغراق (أفضل جهد داخل الذاكرة)
  const now = Date.now();
  if (now - (lastNotifyByChat.get(chatId) || 0) < 5000) {
    return reply({ ok: false, error: "rate_limited" }, 429);
  }
  lastNotifyByChat.set(chatId, now);
  let sent;
  try {
    sent = await sendLong(env, chatId, text.slice(0, NOTIFY_MAX_CHARS), undefined);
  } catch {
    return reply({ ok: false, error: "telegram_unreachable" }, 502);
  }
  if (!sent) return reply({ ok: false, error: "send_failed" }, 502);
  return reply({ ok: true });
}
