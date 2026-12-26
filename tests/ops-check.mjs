// فحص عمليات حي لرواج — يُشغَّل بـ: node tests/ops-check.mjs
// يفحص عناوين عامة فقط، بلا أسرار وبلا بيانات مستخدم، مع إعادة محاولة عند عطل شبكة عابر.
const targets = [
  ["home", "https://rawaj.top/", 200],
  ["privacy", "https://rawaj.top/privacy.html", 200],
  ["terms", "https://rawaj.top/terms.html", 200],
  ["refund", "https://rawaj.top/refund.html", 200],
  ["data-deletion", "https://rawaj.top/data-deletion.html", 200],
  ["robots", "https://rawaj.top/robots.txt", 200],
  ["sitemap", "https://rawaj.top/sitemap.xml", 200],
  ["api-health", "https://rawaj-api.mnea2026.workers.dev/health", 200],
  ["api-ready", "https://rawaj-api.mnea2026.workers.dev/ready", 200],
];

async function check(url) {
  let lastError;
  for (let attempt = 1; attempt <= 3; attempt++) {
    const started = Date.now();
    try {
      const res = await fetch(url, {
        headers: { "user-agent": "RawajOpsCheck/1.0" },
        signal: AbortSignal.timeout(15000),
      });
      const body = await res.text();
      return { status: res.status, ms: Date.now() - started, body, attempt };
    } catch (error) {
      lastError = error;
      if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, 500 * attempt));
    }
  }
  throw lastError;
}

let failures = 0;
for (const [name, url, expected] of targets) {
  try {
    const result = await check(url);
    let ok = result.status === expected;
    if (name === "api-ready") {
      try {
        // /ready مقصود أن يرجع {ok:true} فقط (تصليب: لا تفاصيل داخلية
        // مثل checks.firestore تُكشف للعامة) — أي حقل إضافي فشل.
        const parsed = JSON.parse(result.body);
        ok = ok && parsed.ok === true &&
          Object.keys(parsed).length === 1;
      } catch { ok = false; }
    }
    if (name === "api-health") {
      try {
        const parsed = JSON.parse(result.body);
        ok = ok && parsed.ok === true && parsed.service === "rawaj-api";
      } catch {
        ok = false;
      }
    }
    console.log(ok ? "PASS" : "FAIL", name, result.status, `${result.ms}ms`, `attempt=${result.attempt}`);
    if (!ok) failures++;
  } catch (error) {
    failures++;
    console.log("FAIL", name, String(error && error.message || error));
  }
}
process.exit(failures ? 1 : 0);
