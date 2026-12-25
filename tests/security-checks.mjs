// فحوصات أمنية ثابتة — تُشغَّل بـ: node tests/security-checks.mjs
import { readFileSync } from "node:fs";
const html = readFileSync("index.html", "utf8");
const worker = readFileSync("worker/src/index.js", "utf8");
const tg = readFileSync("worker/src/telegram.js", "utf8");
const runTeam = readFileSync(".ai-team/run_team.py", "utf8");
const workflow = readFileSync(".github/workflows/ai-team.yml", "utf8");
const rules = readFileSync("firestore.rules", "utf8");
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
  ["qr sri present", html.includes('integrity="sha384-') || html.includes('sc.integrity = "sha384-')],
  ["telegram constant-time compare", tg.includes("timingSafeEqual")],
  ["durable rate limit", worker.includes("rateLimitedDurable") && worker.includes("rateLimits")],
  ["no business_management scope", !worker.includes("business_management")],
  ["hasOwn model guard", worker.includes("Object.hasOwn(MODELS, body.model)")],
  ["no owner email hash in code", !worker.includes("OWNER_BUSINESS_EMAIL_HASHES") && worker.includes("OWNER_BUSINESS_EMAILS")],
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
  ["deep ready check no secrets", worker.includes('url.pathname === "/ready"') && worker.includes("opsHealth/ping") && !worker.includes("checks.firebase = env.")],
  ["owner alert deduped", worker.includes("alertServerError") && worker.includes("600_000")],
  ["durable ops queue retry", worker.includes("enqueueOpsJob") && worker.includes("processOpsJobs") && worker.includes('"dead"')],
  ["ops queue atomic claim", worker.includes("pending -> processing") && worker.includes("currentDocument: { updateTime: doc.updateTime }")],
  ["admin users owner-only", worker.includes('url.pathname === "/admin/users"') && worker.includes("!user.email_verified || !(await isOwnerBusiness(env, user))") && html.includes('id="ownerAdminBtn" hidden')],
  ["sidebar labels wrap", html.includes(".side-nav .side-link{white-space:normal")],
];
let fail = 0;
for (const [name, ok] of checks) { console.log(ok ? "PASS" : "FAIL", name); if (!ok) fail++; }
process.exit(fail ? 1 : 0);
