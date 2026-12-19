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
  ["telegram setup locked", tg.includes('given !== env.OPENROUTER_API_KEY')],
  ["no cloud-platform scope", !worker.includes("auth/cloud-platform")],
];
let fail = 0;
for (const [name, ok] of checks) { console.log(ok ? "PASS" : "FAIL", name); if (!ok) fail++; }
process.exit(fail ? 1 : 0);
