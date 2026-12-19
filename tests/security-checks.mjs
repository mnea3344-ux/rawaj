// فحوصات أمنية ثابتة — تُشغَّل بـ: node tests/security-checks.mjs
import { readFileSync } from "node:fs";
const html = readFileSync("index.html", "utf8");
const worker = readFileSync("worker/src/index.js", "utf8");
const tg = readFileSync("worker/src/telegram.js", "utf8");
const checks = [
  ["logout clears work", html.includes("resetWorkState();") && html.includes("cloudLoadedUid")],
  ["no save before load", html.includes("cloudLoadedUid !== authUser.uid")],
  ["plan not from client doc", !html.includes("state.plan = data.plan")],
  ["no self-activation", !html.includes("تجريبياً بالجلسة")],
  ["transactional credit", worker.includes("reserveCredit") && worker.includes("currentDocument")],
  ["delete verified", worker.includes("delete_unverified") && worker.includes("reauth_required")],
  ["telegram setup locked", tg.includes('env.TELEGRAM_ADMIN_SECRET || env.OPENROUTER_API_KEY') && tg.includes('unauthorized')],
  ["no cloud-platform scope", !worker.includes("auth/cloud-platform")],
  ["social session guard", html.includes("رد متأخر من جلسة سابقة: لا يلمس حساباً آخر")],
  ["whatsapp arabic digits", html.includes("٠١٢٣٤٥٦٧٨٩") && html.includes("waPhoneError")],
  ["design blue purple distinct", html.includes('data-color="#2563eb"') && html.includes('data-color="#7c3aed"')],
  ["focus trap sheets+auth", html.includes("trapSheetTab") && html.includes("authReturnFocus")],
  ["pending refund recorded", worker.includes("recordPendingRefund") && worker.includes("reconcilePendingRefunds")],
];
let fail = 0;
for (const [name, ok] of checks) { console.log(ok ? "PASS" : "FAIL", name); if (!ok) fail++; }
process.exit(fail ? 1 : 0);
