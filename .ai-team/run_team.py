#!/usr/bin/env python3
"""نقاش منظم بين نماذج ذكاء اصطناعي عبر OpenRouter حول مهمة رواج.

يقرأ المهمة من .ai-team/TASK.md، أو من Issue/PR إذا توفرت بيانات الحدث
(متغيرات البيئة التي يمررها سير العمل). يدير بحد أقصى 3 جولات نقاش بين:
Claude (مراجع معماري)، ChatGPT (مبرمج أساسي)،
DeepSeek (مصلّح أخطاء ومختبِر)، Gemini (مراجع سياق المشروع الكامل)،
Llama (مراجع تجربة المستخدم والمحتوى العربي)،
Qwen (مهندس برمجة ثانٍ)، Grok (ناقد صريح وكاشف افتراضات).
يكتب النقاش في .ai-team/DISCUSSION.md، وينشر ملخصاً كتعليق على
الـ Issue/PR عبر GITHUB_TOKEN إن توفر، ويرسله أيضاً إلى تلغرام عبر
خادم رواج (الوجهة محفوظة عند الخادم؛ فشل الإرسال لا يوقف النقاش).

المفاتيح من البيئة فقط (GitHub Secrets) — لا مفاتيح في الكود أبداً:
  OPENROUTER_API_KEY  (مطلوب)
  GITHUB_TOKEN        (اختياري، للتعليق على Issue/PR)
  GITHUB_REPOSITORY   (owner/repo، يوفره GitHub Actions)
  ISSUE_NUMBER        (رقم الـ Issue/PR، يوفره سير العمل)
  ISSUE_TITLE / ISSUE_BODY (اختياري، نص المهمة من الـ Issue)
  AI_TEAM_ROUNDS      (عدد الجولات، افتراضي 3، حد أقصى 3)
  AI_TEAM_MODEL_<NAME> (اختياري، تجاوز نموذج أي عضو؛ مثال AI_TEAM_MODEL_LLAMA)
  AI_TEAM_FALLBACK_MODEL (اختياري، افتراضي openrouter/free عند تعذر النموذج الأساسي)
"""

import hashlib
import hmac
import json
import os
import sys
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

OPENROUTER_URL = "https://openrouter.ai/api/v1/chat/completions"
TELEGRAM_NOTIFY_URL = "https://rawaj-api.mnea2026.workers.dev/telegram/notify"
MAX_ROUNDS = 3
ROOT = Path(__file__).resolve().parent.parent
TASK_FILE = ROOT / ".ai-team" / "TASK.md"
DISCUSSION_FILE = ROOT / ".ai-team" / "DISCUSSION.md"

# أسماء النماذج على OpenRouter؛ الافتراضي نسخ مجانية (:free) لأن الحساب
# بلا رصيد، ويمكن تجاوز أي نموذج بمتغير بيئة AI_TEAM_MODEL_<NAME>
# (مثال: AI_TEAM_MODEL_CLAUDE=anthropic/claude-sonnet-4.5 بعد شراء رصيد).
# ملاحظة: توفر النسخ المجانية لكل علامة يتغير على OpenRouter؛ عند تعذر
# النموذج الأساسي يجرّب السكربت نموذجاً احتياطياً مجانياً (انظر ask_model).
TEAM = [
    {
        "name": "Claude",
        "role": "مراجع معماري",
        "model": os.environ.get("AI_TEAM_MODEL_CLAUDE", "anthropic/claude-sonnet-4.5:free"),
        "focus": "البنية والتصميم والمخاطر المعمارية والبدائل الأفضل.",
    },
    {
        "name": "ChatGPT",
        "role": "مبرمج أساسي",
        "model": os.environ.get("AI_TEAM_MODEL_CHATGPT", "openai/gpt-5:free"),
        "focus": "خطة تنفيذ عملية خطوة بخطوة والكود المقترح.",
    },
    {
        "name": "DeepSeek",
        "role": "مصلّح أخطاء ومختبِر",
        "model": os.environ.get("AI_TEAM_MODEL_DEEPSEEK", "deepseek/deepseek-chat-v3.1:free"),
        "focus": "الحالات الحدّية والأخطاء المحتملة وخطة الاختبار.",
    },
    {
        "name": "Gemini",
        "role": "مراجع سياق المشروع الكامل",
        "model": os.environ.get("AI_TEAM_MODEL_GEMINI", "google/gemini-2.5-pro:free"),
        "focus": "الاتساق مع بقية مشروع رواج وعدم كسر أي وظيفة قائمة.",
    },
    {
        "name": "Llama",
        "role": "مراجع تجربة المستخدم والمحتوى العربي",
        "model": os.environ.get(
            "AI_TEAM_MODEL_LLAMA", "meta-llama/llama-3.3-70b-instruct:free"
        ),
        "focus": "وضوح الواجهة والنصوص العربية وتجربة البائعين وصنّاع المحتوى على الجوال.",
    },
    {
        "name": "Qwen",
        "role": "مهندس برمجة ثانٍ",
        "model": os.environ.get("AI_TEAM_MODEL_QWEN", "qwen/qwen3-coder:free"),
        "focus": "حلول برمجية بديلة ومراجعة الكود المقترح من زاوية تنفيذية ثانية.",
    },
    {
        "name": "Grok",
        "role": "ناقد صريح وكاشف افتراضات",
        "model": os.environ.get("AI_TEAM_MODEL_GROK", "x-ai/grok-4-fast:free"),
        "focus": "تحدي الافتراضات، كشف المخاطر والثغرات، واقتراح فرص نمو غير تقليدية.",
    },
]

# نموذج احتياطي مجاني يُجرَّب فقط إذا تعذر النموذج الأساسي للعضو،
# حتى لا يتوقف النقاش إذا اختفت نسخة :free لعلامة معينة من OpenRouter.
FALLBACK_MODEL = os.environ.get("AI_TEAM_FALLBACK_MODEL", "openrouter/free")
# بدائل مجانية موجودة فعلياً في كتالوج OpenRouter؛ أسماء :free لبعض
# العلامات قد لا تكون متاحة، فنجرب السلسلة بدل إسقاط مشاركة العضو.
FREE_FALLBACKS = [
    "openrouter/free",
    "nvidia/nemotron-3-ultra-550b-a55b:free",
    "z-ai/glm-5.3:free",
    "google/gemma-4-31b-it:free",
    "nvidia/nemotron-3.5-lightning:free",
]


def http_json(url, payload, headers):
    req = urllib.request.Request(
        url,
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json", **headers},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=180) as resp:
        return json.loads(resp.read().decode("utf-8"))


def extract_content(data):
    """يستخرج نص الرد بأمان: content قد يكون None أو قائمة أجزاء أو غائباً.

    لا strip() على None أبداً (Issue #7): أي شكل غير متوقع يرجع نصاً
    فارغاً فيجرّب المستدعي النموذج الاحتياطي بدل الانهيار.
    """
    if not isinstance(data, dict):
        return ""
    choices = data.get("choices")
    if not isinstance(choices, list) or not choices:
        return ""
    first = choices[0]
    if not isinstance(first, dict):
        return ""
    message = first.get("message")
    if not isinstance(message, dict):
        return ""
    content = message.get("content")
    if isinstance(content, str):
        return content.strip()
    if isinstance(content, list):
        parts = []
        for part in content:
            if isinstance(part, str):
                parts.append(part)
            elif isinstance(part, dict):
                text = part.get("text") or part.get("content")
                if isinstance(text, str):
                    parts.append(text)
        return "".join(parts).strip()
    return ""


def ask_model(api_key, member, task, transcript, round_no):
    system = (
        f"أنت {member['name']}، {member['role']} في فريق تطوير منصة رواج "
        f"(منصة عربية لاشتراكات المحتوى للبائعين وصنّاع المحتوى). "
        f"تركيزك: {member['focus']} "
        "اقرأ المهمة ونقاش الجولات السابقة، وابنِ عليها دون تكرار. "
        "كن عملياً ومختصراً، واذكر أي خطر أو اعتراض بوضوح. "
        "لا تقترح وضع أسرار في الكود، ولا كسر وظائف قائمة."
    )
    user = (
        f"## المهمة\n{task}\n\n"
        f"## نقاش الجولات السابقة\n{transcript or '(لا نقاش بعد — هذه أول مشاركة)'}\n\n"
        f"هذه الجولة {round_no}. قدّم رأيك واقتراحاتك من زاوية دورك."
    )
    def call(model):
        data = http_json(
            OPENROUTER_URL,
            {
                "model": model,
                "messages": [
                    {"role": "system", "content": system},
                    {"role": "user", "content": user},
                ],
                "max_tokens": 1200,
            },
            {
                "Authorization": f"Bearer {api_key}",
                "HTTP-Referer": "https://rawaj.top",
                "X-Title": "Rawaj AI Team",
            },
        )
        text = extract_content(data)
        if not text:
            raise ValueError("empty_model_response")
        return text

    candidates = []
    for candidate in [member["model"], FALLBACK_MODEL, *FREE_FALLBACKS]:
        if candidate and candidate not in candidates:
            candidates.append(candidate)
    last_error = None
    for candidate in candidates:
        try:
            return call(candidate)
        except Exception as exc:  # جرّب البديل التالي بدل إسقاط العضو
            last_error = exc
    raise last_error


def load_task():
    title = os.environ.get("ISSUE_TITLE", "").strip()
    body = os.environ.get("ISSUE_BODY", "").strip()
    if title or body:
        return f"# {title}\n\n{body}".strip()
    if TASK_FILE.exists():
        return TASK_FILE.read_text(encoding="utf-8")
    return ""


def post_github_comment(text):
    token = os.environ.get("GITHUB_TOKEN", "").strip()
    repo = os.environ.get("GITHUB_REPOSITORY", "").strip()
    issue = os.environ.get("ISSUE_NUMBER", "").strip()
    if not (token and repo and issue):
        print("تخطي تعليق GitHub: GITHUB_TOKEN/GITHUB_REPOSITORY/ISSUE_NUMBER غير مكتملة.")
        return
    url = f"https://api.github.com/repos/{repo}/issues/{issue}/comments"
    try:
        http_json(
            url,
            {"body": text},
            {
                "Authorization": f"Bearer {token}",
                "Accept": "application/vnd.github+json",
                "X-GitHub-Api-Version": "2022-11-28",
            },
        )
        print(f"نُشر ملخص النقاش كتعليق على #{issue}.")
    except urllib.error.HTTPError as exc:
        print(f"تعذر نشر التعليق على GitHub: HTTP {exc.code}", file=sys.stderr)


def telegram_admin_token(api_key):
    """سر إداري منفصل إن وُجد، وإلا توكن HMAC مشتق لا يكشف المفتاح الخام."""
    admin = os.environ.get("TELEGRAM_ADMIN_SECRET", "").strip()
    if admin:
        return admin
    return hmac.new(
        api_key.encode("utf-8"), b"rawaj-telegram-admin-v1", hashlib.sha256
    ).hexdigest()


def notify_telegram(api_key, summary):
    """يرسل ملخص النقاش إلى تلغرام عبر خادم رواج.

    الوجهة محفوظة عند الخادم نفسه (حفظها صاحب البوت تلقائياً بأمر /id)،
    فلا نرسل أي معرف محادثة من هنا. التوثيق بسر إداري منفصل
    (TELEGRAM_ADMIN_SECRET) إن ضُبط في GitHub والـWorker معاً، وإلا بتوكن
    مشتق بـHMAC من مفتاح OpenRouter — المفتاح الخام نفسه لا يُرسل أبداً
    ولا يقبله الخادم. أي فشل يُسجَّل فقط ولا يوقف النقاش أو تعليق GitHub.
    """
    repo = os.environ.get("GITHUB_REPOSITORY", "").strip()
    issue = os.environ.get("ISSUE_NUMBER", "").strip()
    title = os.environ.get("ISSUE_TITLE", "").strip()
    lines = ["🤖 اكتمل نقاش فريق رواج"]
    if title:
        lines.append(f"المهمة: {title}")
    if repo and issue:
        lines.append(f"https://github.com/{repo}/issues/{issue}")
    lines.append("لا تنفيذ ولا دمج إلا بعد موافقتك.")
    text = "\n".join(lines) + "\n\n" + summary[:9000]
    try:
        result = http_json(
            TELEGRAM_NOTIFY_URL,
            {"text": text},
            {"Authorization": f"Bearer {telegram_admin_token(api_key)}"},
        )
        if result.get("ok"):
            print("أُرسل ملخص النقاش إلى تلغرام.")
        else:
            print(f"تعذر إرسال ملخص النقاش إلى تلغرام: {result}", file=sys.stderr)
    except Exception as exc:  # الإشعار لا يوقف النقاش أبداً
        print(f"تعذر إرسال ملخص النقاش إلى تلغرام: {exc}", file=sys.stderr)


def main():
    api_key = os.environ.get("OPENROUTER_API_KEY", "").strip()
    if not api_key:
        print(
            "OPENROUTER_API_KEY غير موجود. أضفه في إعدادات المستودع: "
            "Settings > Secrets and variables > Actions.",
            file=sys.stderr,
        )
        return 1

    task = load_task()
    if not task.strip():
        print("لا مهمة: .ai-team/TASK.md فارغ ولا بيانات Issue.", file=sys.stderr)
        return 1

    try:
        rounds = int(os.environ.get("AI_TEAM_ROUNDS", str(MAX_ROUNDS)))
    except ValueError:
        rounds = MAX_ROUNDS
    rounds = max(1, min(rounds, MAX_ROUNDS))  # حد أقصى 3 جولات لتوفير الرصيد

    stamp = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M UTC")
    sections = [f"\n## نقاش جديد — {stamp}\n"]
    transcript = ""

    for round_no in range(1, rounds + 1):
        sections.append(f"\n### الجولة {round_no}\n")
        for member in TEAM:
            try:
                reply = ask_model(api_key, member, task, transcript, round_no)
            except Exception as exc:  # نموذج واحد يفشل لا يوقف الفريق
                reply = f"(تعذرت مشاركة {member['name']} هذه الجولة: {exc})"
            entry = f"\n#### {member['name']} — {member['role']}\n\n{reply}\n"
            sections.append(entry)
            transcript += entry
            print(f"الجولة {round_no}: {member['name']} انتهى.")

    discussion = "".join(sections)
    with DISCUSSION_FILE.open("a", encoding="utf-8") as fh:
        fh.write(discussion)
    print(f"كُتب النقاش في {DISCUSSION_FILE.relative_to(ROOT)}.")

    summary = (
        "## 🤖 ملخص نقاش فريق الذكاء الاصطناعي\n\n"
        f"اكتمل نقاش من {rounds} جولة بين {' و'.join(m['name'] for m in TEAM)} "
        "حول هذه المهمة. النقاش الكامل في `.ai-team/DISCUSSION.md` على الفرع، "
        "وقائد الفريق سيعتمد أفضل حل ويكتب القرار في `.ai-team/REVIEW.md`. "
        "لا دمج إلى `main` إلا بموافقة صاحب المستودع صراحة.\n"
        + discussion[:6000]
    )
    post_github_comment(summary)
    notify_telegram(api_key, summary)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
