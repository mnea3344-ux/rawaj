// فحوصات أمنية ثابتة — تُشغَّل بـ: node tests/security-checks.mjs
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => readFileSync(join(ROOT, rel), "utf8");
const html = read("index.html");
const worker = read("worker/src/index.js");
const tg = read("worker/src/telegram.js");
const runTeam = read(".ai-team/run_team.py");
const bots = read("telegram-team/bots.py");
const dockerfile = read("telegram-team/Dockerfile");
const workflow = read(".github/workflows/ai-team.yml");
const rules = read("firestore.rules");

// بريد المالك لا يظهر نصاً صريحاً في الواجهة ولا الـWorker (مقارنة
// ببصمة SHA-256 لبريده بحروف صغيرة أو قائمة بيئة، لا قيمة ثابتة هنا
// حتى لا يزرع الاختبار نفسه البريد في المستودع). العناوين العامة
// والمثالية وحساب الخدمة ليست بريد مالك.
const PUBLIC_EMAIL_DOMAINS = new Set([
  "rawaj.top", "example.com", "system.gserviceaccount.com",
]);
const hasPlaintextOwnerEmail = (src) =>
  (src.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g) || [])
    .some((email) => !PUBLIC_EMAIL_DOMAINS.has(email.split("@")[1].toLowerCase()));

// SRI لمكتبة QR: قد يكون خاصية HTML ‏integrity="sha384-..." أو إسناداً
// برمجياً sc.integrity = "sha384-..." عند التحميل الكسول — كلاهما صحيح.
const qrSriPresent =
  /(?:^|[\s.])integrity\s*=\s*["']sha384-[A-Za-z0-9+/]{40,}={0,2}["']/.test(html);

// سلوك telegram.js الفعلي لا مجرد نصه: حدود كلمة، أوامر بوت آخر، تقسيم طويل
const { parseMessage, splitLongText } = await import(
  pathToFileURL(join(ROOT, "worker/src/telegram.js")).href);
const longChunks = splitLongText("كلمة ".repeat(3000));
const telegramBehaviorOk =
  parseMessage("/team@OtherBot سؤال", "RawajBot").kind === "none" &&
  parseMessage("/team@rawajbot سؤال", "RawajBot").kind === "team" &&
  parseMessage("my_claude_bot سؤال").kind === "none" &&
  parseMessage("@claude_bot سؤال").kind === "none" &&
  parseMessage("كلود، شو رأيك؟").kind === "member" &&
  longChunks.length > 1 &&
  longChunks.every((chunk) => chunk.length <= 4000 && chunk.length > 0);
const checks = [
  ["logout clears work", html.includes("resetWorkState();") && html.includes("cloudLoadedUid")],
  ["no save before load", html.includes("cloudLoadedUid !== authUser.uid")],
  ["plan not from client doc", !html.includes("state.plan = data.plan")],
  ["no self-activation", !html.includes("تجريبياً بالجلسة")],
  ["transactional credit", worker.includes("reserveCredit") && worker.includes("currentDocument")],
  ["delete verified", worker.includes("delete_unverified") && worker.includes("reauth_required")],
  ["telegram setup locked", tg.includes("isAdmin(env, given)") && tg.includes("unauthorized")],
  ["telegram no raw key fallback", !tg.includes("TELEGRAM_ADMIN_SECRET || env.OPENROUTER_API_KEY") && tg.includes("rawaj-telegram-admin-v1") && runTeam.includes("rawaj-telegram-admin-v1")],
  ["frame guard + tight csp", html.includes("window.top!==window.self") && html.includes("cdn.jsdelivr.net/npm/qrcodejs@1.0.0/")],
  ["qr sri present", qrSriPresent && html.includes('crossOrigin = "anonymous"')],
  ["telegram constant-time compare", tg.includes("timingSafeEqual")],
  ["durable rate limit", worker.includes("rateLimitedDurable") && worker.includes("rateLimits")],
  ["no business_management scope", !worker.includes("business_management")],
  ["hasOwn model guard", worker.includes("Object.hasOwn(MODELS, body.model)")],
  ["no plaintext owner email in worker", !hasPlaintextOwnerEmail(worker)],
  ["no plaintext owner email in frontend", !hasPlaintextOwnerEmail(html)],
  ["pending refund period+claim", worker.includes("period !== currentPeriod") && worker.includes("مطالبة ذرية")],
  ["no cloud-platform scope", !worker.includes("auth/cloud-platform")],
  ["identitytoolkit scope for designed email", worker.includes("auth/identitytoolkit")],
  ["social session guard", html.includes("رد متأخر من جلسة سابقة: لا يلمس حساباً آخر")],
  ["whatsapp arabic digits", html.includes("٠١٢٣٤٥٦٧٨٩") && html.includes("waPhoneError")],
  ["design blue purple distinct", html.includes('data-color="#2563eb"') && html.includes('data-color="#7c3aed"')],
  ["focus trap sheets+auth", html.includes("trapSheetTab") && html.includes("authReturnFocus")],
  ["pending refund recorded", worker.includes("recordPendingRefund") && worker.includes("reconcilePendingRefunds")],
  ["meta link session nonce", worker.includes("socialConfirm") && worker.includes("data.pending") && html.includes("rawaj-social-nonce-") && html.includes("/social/confirm")],
  ["telegram owner lock", tg.includes("fail-closed") && tg.includes("ownerCache") && !tg.includes("edited_message")],
  // ai-team.yml المقيد جاهز محلياً؛ نشره محجوب بصلاحية workflows (403) — يُفحص بعد رفعه من متصفح المالك
  ["rate limit fail closed", worker.includes("fail-closed عند عطل Firestore") && !worker.includes("catch { return false; }")],
  ["client errors capped+deduped", worker.includes("clienterr-global") && worker.includes("clientErrors/${fp}")],
  ["catalog/calendar/password limits", html.includes('id="pName" maxlength="120"') && html.includes("512 * 1024") && html.includes("slice(0,30)") && html.includes('authMode === "register" ? 8 : 6')],
  ["firestore doc size cap", rules.includes("request.resource.data.data.size() < 900000")],
  ["request id + structured log", worker.includes("X-Request-Id") && worker.includes('logEvent("request"')],
  ["deep ready check no secrets", worker.includes('url.pathname === "/ready"') && worker.includes("opsHealth/ping") && !worker.includes("checks.firebase = env.") && !worker.includes("const body = { ok, checks }")],
  ["owner alert deduped", worker.includes("alertServerError") && worker.includes("600_000")],
  ["durable ops queue retry", worker.includes("enqueueOpsJob") && worker.includes("processOpsJobs") && worker.includes('"dead"')],
  ["ops queue atomic claim", worker.includes("pending -> processing") && worker.includes("currentDocument: { updateTime: doc.updateTime }")],
  ["admin users owner-only", worker.includes('url.pathname === "/admin/users"') && worker.includes("!user.email_verified || !(await isOwnerBusiness(env, user))") && html.includes('id="ownerAdminBtn" hidden')],
  ["sidebar labels wrap", html.includes(".side-nav .side-link{white-space:normal")],
  ["telegram owner env + bearer only", tg.includes("OWNER_TELEGRAM_ID") && tg.includes("extractBearerToken") && tg.includes("^Bearer[ \\t]+")],
  ["telegram no clear-all dedupe", !tg.includes("seenUpdates.clear()") && tg.includes("pruneOldest(seenUpdates)")],
  ["telegram parse/split behavior", telegramBehaviorOk],
  ["run_team null content guard", runTeam.includes("def extract_content") && !runTeam.includes("content.strip() if isinstance")],
  ["bots fail-closed + non-root docker", bots.includes("fail-closed") && dockerfile.includes("USER appuser")],
];
let fail = 0;
for (const [name, ok] of checks) { console.log(ok ? "PASS" : "FAIL", name); if (!ok) fail++; }
process.exit(fail ? 1 : 0);
