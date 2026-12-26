// تمرين نسخ/استعادة قابل للاختبار — يُشغَّل بـ: node tests/backup-restore-drill.mjs
// لا يلمس بيانات حقيقية: يتحقق من سلامة دورة تصدير/استيراد JSON لشكل مستند عمل،
// ومن جاهزية الخادم الحي، ومن وجود إجراءات الاستعادة في دليل التشغيل.
// النسخ الآلي الكامل لقاعدة Firestore ما زال خطوة لاحقة (يحتاج تفعيلاً في Firebase).
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
let fail = 0;
const check = (name, ok) => { console.log(ok ? "PASS" : "FAIL", name); if (!ok) fail++; };

// 1) دورة تصدير/استيراد: بصمة قبل وبعد يجب أن تتطابق
const work = { projects: [{ id: "drill-1", name: "تمرين استعادة" }], posts: [], products: [] };
const exported = JSON.stringify({ app: "rawaj", version: 1, exportedAt: new Date().toISOString(), work });
const hash = (s) => createHash("sha256").update(s).digest("hex");
const before = hash(JSON.stringify(work));
const restored = JSON.parse(exported).work;
check("export/import roundtrip identical", hash(JSON.stringify(restored)) === before);
const parsedExport = JSON.parse(exported);
check("export carries app+version marker",
  parsedExport.app === "rawaj" && parsedExport.version === 1);

// 2) الخادم الحي جاهز قبل أي استعادة حقيقية. /ready يرجع {ok:true}
// فقط قصداً (لا checks داخلية مكشوفة)، فلا نطلب أكثر من ذلك.
try {
  const res = await fetch("https://rawaj-api.mnea2026.workers.dev/ready",
    { signal: AbortSignal.timeout(15000) });
  const body = await res.json();
  check("live /ready ok",
    res.ok && body.ok === true && Object.keys(body).length === 1);
  check("live response has request id", Boolean(res.headers.get("x-request-id")));
} catch {
  check("live /ready ok", false);
  check("live response has request id", false);
}

// 3) إجراءات الاستعادة موثقة في دليل التشغيل
const runbook = readFileSync(join(ROOT, "docs/OPERATIONS_RUNBOOK_AR.md"), "utf8");
check("runbook has backup section", runbook.includes("## النسخ الاحتياطي والاستعادة"));
check("runbook has restore drill", runbook.includes("تمرين استعادة"));

process.exit(fail ? 1 : 0);
