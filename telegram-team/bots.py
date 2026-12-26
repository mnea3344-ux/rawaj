#!/usr/bin/env python3
"""بوتات تلغرام لفريق رواج: بوت لكل نموذج، في قروب واحد.

سبعة بوتات (Claude، ChatGPT، DeepSeek، Gemini، Llama، Qwen، Grok) تعمل
في عملية واحدة بخيوط منفصلة، وكل بوت يرد بنموذجه عبر OpenRouter
بالنسخ المجانية (:free) مع احتياطي مجاني عند تعذر النموذج الأساسي.

كيف يرد البوت في القروب (حتى لا يتحول القروب لفوضى):
  - /team <سؤالك>   أو /فريق <سؤالك>  -> السبعة كلهم يردون، كلٌّ من زاويته.
  - منشن بوتاً بعينه (@اسم_البوت سؤالك) -> هذا البوت فقط يرد.
  - ردّ على رسالة بوت -> نفس البوت يكمل معك.
  - محادثة خاصة مع أي بوت -> يرد دائماً.
البوتات تتجاهل رسائل البوتات الأخرى تماماً حتى لا تدخل في حلقة ردود.

المفاتيح من متغيرات البيئة فقط — لا مفاتيح في الكود أبداً:
  OPENROUTER_API_KEY            (مطلوب، موجود أصلاً في أسرار المستودع)
  TELEGRAM_BOT_TOKEN_CLAUDE     (مطلوب لكل بوت تريد تشغيله)
  TELEGRAM_BOT_TOKEN_CHATGPT
  TELEGRAM_BOT_TOKEN_DEEPSEEK
  TELEGRAM_BOT_TOKEN_GEMINI
  TELEGRAM_BOT_TOKEN_LLAMA
  TELEGRAM_BOT_TOKEN_QWEN
  TELEGRAM_BOT_TOKEN_GROK
  TELEGRAM_ALLOWED_CHAT_IDS     (اختياري، أرقام قروبات مفصولة بفواصل؛
                                 إن حُددت لا يرد البوت إلا فيها وفي الخاص)
  TELEGRAM_ALLOWED_USER_IDS     (اختياري، أرقام مستخدمين مفصولة بفواصل)
  AI_TEAM_MODEL_<NAME>          (اختياري، تجاوز نموذج أي عضو)
  AI_TEAM_FALLBACK_MODEL        (اختياري، افتراضي openrouter/free)

ملاحظة تلغرام: حتى ترى البوتات رسائل القروب العادية والمنشن، عطّل
وضع الخصوصية لكل بوت عند BotFather بأمر /setprivacy ثم Disable،
أو اجعل البوتات مشرفة في القروب. أوامر /team تصلها حتى مع الخصوصية.

التشغيل: python3 telegram-team/bots.py   (بلا أي مكتبات خارجية)
البوتات تحتاج جهازاً يعمل دائماً (حاسوبك، أو خادم صغير)؛ GitHub
Actions وحده لا يكفي للتشغيل الدائم لأن الجلسة الواحدة محدودة بساعات.
"""

import json
import os
import re
import threading
import time
import urllib.error
import urllib.request

OPENROUTER_URL = "https://openrouter.ai/api/v1/chat/completions"
TELEGRAM_API = "https://api.telegram.org/bot{token}/{method}"
MAX_HISTORY = 8          # آخر رسائل محفوظة لكل بوت في كل محادثة
MAX_HISTORY_CHATS = 500  # أقصى محادثات محفوظة لكل بوت (إخلاء FIFO)
MAX_HISTORY_CHARS = 4000  # أقصى طول لرسالة واحدة داخل التاريخ
MAX_REPLY_CHARS = 3500   # حد رسالة تلغرام 4096 حرفاً
MIN_SECONDS_BETWEEN = 3  # تهدئة بسيطة لحماية الحصة المجانية

TEAM = [
    {
        "name": "Claude",
        "role": "مراجع معماري",
        "token_env": "TELEGRAM_BOT_TOKEN_CLAUDE",
        "model": os.environ.get(
            "AI_TEAM_MODEL_CLAUDE", "anthropic/claude-sonnet-4.5:free"
        ),
        "focus": "البنية والتصميم والمخاطر المعمارية والبدائل الأفضل",
    },
    {
        "name": "ChatGPT",
        "role": "مبرمج أساسي",
        "token_env": "TELEGRAM_BOT_TOKEN_CHATGPT",
        "model": os.environ.get("AI_TEAM_MODEL_CHATGPT", "openai/gpt-5:free"),
        "focus": "خطة تنفيذ عملية خطوة بخطوة والكود المقترح",
    },
    {
        "name": "DeepSeek",
        "role": "مصلّح أخطاء ومختبِر",
        "token_env": "TELEGRAM_BOT_TOKEN_DEEPSEEK",
        "model": os.environ.get(
            "AI_TEAM_MODEL_DEEPSEEK", "deepseek/deepseek-chat-v3.1:free"
        ),
        "focus": "الحالات الحدّية والأخطاء المحتملة وخطة الاختبار",
    },
    {
        "name": "Gemini",
        "role": "مراجع سياق المشروع الكامل",
        "token_env": "TELEGRAM_BOT_TOKEN_GEMINI",
        "model": os.environ.get(
            "AI_TEAM_MODEL_GEMINI", "google/gemini-2.5-pro:free"
        ),
        "focus": "الاتساق مع بقية مشروع رواج وعدم كسر أي وظيفة قائمة",
    },
    {
        "name": "Llama",
        "role": "مراجع تجربة المستخدم والمحتوى العربي",
        "token_env": "TELEGRAM_BOT_TOKEN_LLAMA",
        "model": os.environ.get(
            "AI_TEAM_MODEL_LLAMA", "meta-llama/llama-3.3-70b-instruct:free"
        ),
        "focus": "وضوح الواجهة والنصوص العربية وتجربة البائعين وصنّاع المحتوى",
    },
    {
        "name": "Qwen",
        "role": "مهندس برمجة ثانٍ",
        "token_env": "TELEGRAM_BOT_TOKEN_QWEN",
        "model": os.environ.get("AI_TEAM_MODEL_QWEN", "qwen/qwen3-coder:free"),
        "focus": "حلول برمجية بديلة ومراجعة الكود من زاوية تنفيذية ثانية",
    },
    {
        "name": "Grok",
        "role": "ناقد صريح وكاشف افتراضات",
        "token_env": "TELEGRAM_BOT_TOKEN_GROK",
        "model": os.environ.get("AI_TEAM_MODEL_GROK", "x-ai/grok-4-fast:free"),
        "focus": "تحدي الافتراضات وكشف المخاطر واقتراح فرص نمو غير تقليدية",
    },
]

FALLBACK_MODEL = os.environ.get("AI_TEAM_FALLBACK_MODEL", "openrouter/free")


def _id_set(env_name):
    raw = os.environ.get(env_name, "").strip()
    if not raw:
        return None
    out = set()
    for part in raw.split(","):
        part = part.strip()
        if part:
            try:
                out.add(int(part))
            except ValueError:
                # لا نطبع القيمة نفسها في السجل، يكفي اسم المتغير
                print(f"تحذير: قيمة غير صالحة في {env_name} تُجاهل.", flush=True)
    # إذا ضُبط المتغير ولم تبقَ أي قيمة صالحة، نرجع set() لإغلاق الوصول (fail-closed)
    return out


ALLOWED_CHATS = _id_set("TELEGRAM_ALLOWED_CHAT_IDS")
ALLOWED_USERS = _id_set("TELEGRAM_ALLOWED_USER_IDS")


def http_json(url, payload=None, headers=None, timeout=60):
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    req = urllib.request.Request(url, data=data, method="POST" if data else "GET")
    req.add_header("Content-Type", "application/json")
    for key, value in (headers or {}).items():
        req.add_header(key, value)
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


def ask_openrouter(api_key, member, history, question):
    """يسأل نموذج العضو، وعند تعذره يجرّب الاحتياطي المجاني مرة واحدة."""
    system = (
        f"أنت {member['name']}، عضو في فريق رواج على تلغرام، ودورك: "
        f"{member['role']}. ركّز على: {member['focus']}. "
        "رواج منصة عربية باشتراكات لصناعة المحتوى للبائعين وصنّاع المحتوى "
        "(rawaj.top). رد بالعربية باختصار ووضوح من زاوية دورك فقط، "
        "ولا تكرر كلام بقية الأعضاء."
    )
    messages = [{"role": "system", "content": system}]
    messages.extend(history)
    messages.append({"role": "user", "content": question})
    headers = {
        "Authorization": f"Bearer {api_key}",
        "HTTP-Referer": "https://rawaj.top",
        "X-Title": "Rawaj AI Team Telegram",
    }
    last_error = None
    for model in (member["model"], FALLBACK_MODEL):
        try:
            result = http_json(
                OPENROUTER_URL,
                {"model": model, "messages": messages, "max_tokens": 700},
                headers=headers,
                timeout=120,
            )
            choices = result.get("choices") if isinstance(result, dict) else None
            first = choices[0] if isinstance(choices, list) and choices else {}
            message = first.get("message") if isinstance(first, dict) else {}
            content = message.get("content") if isinstance(message, dict) else None
            if isinstance(content, list):
                content = "".join(
                    part if isinstance(part, str)
                    else str(part.get("text") or "")
                    if isinstance(part, dict) else ""
                    for part in content
                )
            text = content.strip() if isinstance(content, str) else ""
            if text:
                return text
            last_error = "رد فارغ"
        except Exception as exc:  # نموذج مجاني غير متاح حالياً غالباً
            last_error = str(exc)[:200]
    raise RuntimeError(last_error or "تعذر الوصول للنموذج")


class Bot:
    def __init__(self, member, token, api_key):
        self.member = member
        self.token = token
        self.api_key = api_key
        self.username = None
        self.bot_id = None
        self.history = {}       # chat_id -> [{role, content}]
        self.last_reply_at = {}  # chat_id -> timestamp
        self.lock = threading.Lock()

    def call(self, method, payload=None, timeout=70):
        return http_json(
            TELEGRAM_API.format(token=self.token, method=method),
            payload or {},
            timeout=timeout,
        )

    def send(self, chat_id, text, reply_to=None):
        payload = {"chat_id": chat_id, "text": text[:MAX_REPLY_CHARS]}
        if reply_to:
            payload["reply_to_message_id"] = reply_to
        try:
            self.call("sendMessage", payload, timeout=30)
        except Exception as exc:
            print(f"[{self.member['name']}] فشل الإرسال: {exc}", flush=True)

    def should_reply(self, message):
        """يرجع نص السؤال إن كان على هذا البوت أن يرد، وإلا None."""
        sender = message.get("from") or {}
        if sender.get("is_bot"):
            return None  # لا ردود على بوتات: منع حلقات لا نهائية
        if ALLOWED_USERS is not None and sender.get("id") not in ALLOWED_USERS:
            return None
        chat = message.get("chat") or {}
        chat_id = chat.get("id")
        if (
            ALLOWED_CHATS is not None
            and chat.get("type") != "private"
            and chat_id not in ALLOWED_CHATS
        ):
            return None
        text = (message.get("text") or "").strip()
        if not text:
            return None
        lowered = text.lower()
        for command in ("/team", "/فريق"):
            # صيغة تلغرام عند تعدد البوتات: /team@BotName — مقارنة بلا
            # حساسية لحالة الأحرف، وأمر لبوت آخر يُتجاهل تماماً حتى لو
            # لم يُعرف اسم هذا البوت بعد (fail-closed لا fail-open).
            if lowered.startswith(command + "@"):
                first = text.split(None, 1)[0]
                target = first.split("@", 1)[1]
                if not self.username or target.lower() != self.username.lower():
                    return None
                rest = text.split(None, 1)
                return rest[1].strip() if len(rest) > 1 else "ما رأيك؟"
            if lowered == command or lowered.startswith(command + " "):
                return text[len(command):].strip() or "ما رأيك؟"
        if chat.get("type") == "private":
            return text
        if self.username:
            # منشن على حدود اسم مستخدم حقيقية: @mybot لا يطابق @mybot2،
            # والمقارنة بلا حساسية لحالة الأحرف على النص الأصلي.
            match = re.search(
                r"(?<![A-Za-z0-9_@])@" + re.escape(self.username) +
                r"(?![A-Za-z0-9_])",
                text,
                flags=re.IGNORECASE,
            )
            if match:
                cleaned = (text[:match.start()] + text[match.end():]).strip()
                return cleaned or "ما رأيك؟"
        reply_to = message.get("reply_to_message") or {}
        if (reply_to.get("from") or {}).get("id") == self.bot_id:
            return text
        return None

    def handle(self, message):
        question = self.should_reply(message)
        if question is None:
            return
        chat_id = message["chat"]["id"]
        now = time.time()
        with self.lock:
            cutoff = now - 3600
            self.last_reply_at = {
                k: v for k, v in self.last_reply_at.items() if v >= cutoff
            }
            while len(self.last_reply_at) > MAX_HISTORY_CHATS:
                self.last_reply_at.pop(next(iter(self.last_reply_at)), None)
            while len(self.history) > MAX_HISTORY_CHATS:
                self.history.pop(next(iter(self.history)), None)
            if now - self.last_reply_at.get(chat_id, 0) < MIN_SECONDS_BETWEEN:
                return
            self.last_reply_at[chat_id] = now
            history = list(self.history.get(chat_id, []))
        try:
            self.call(
                "sendChatAction",
                {"chat_id": chat_id, "action": "typing"},
                timeout=15,
            )
        except Exception:
            pass
        ok = True
        try:
            answer = ask_openrouter(self.api_key, self.member, history, question)
        except Exception as exc:
            ok = False
            answer = (
                f"تعذر عليّ الرد الآن ({self.member['name']})، "
                f"غالباً حد النماذج المجانية اليومي. جرّب بعد قليل. [{exc}]"
            )
        self.send(chat_id, answer, reply_to=message.get("message_id"))
        if ok:
            with self.lock:
                # إعادة الإدراج تجعل المحادثة النشطة أحدث ما في FIFO
                turns = self.history.pop(chat_id, [])
                turns.append({
                    "role": "user",
                    "content": question[:MAX_HISTORY_CHARS],
                })
                turns.append({
                    "role": "assistant",
                    "content": answer[:MAX_HISTORY_CHARS],
                })
                del turns[:-MAX_HISTORY]
                self.history[chat_id] = turns
                while len(self.history) > MAX_HISTORY_CHATS:
                    self.history.pop(next(iter(self.history)), None)

    def run(self):
        me = self.call("getMe", timeout=30)["result"]
        self.username = me.get("username")
        self.bot_id = me.get("id")
        print(
            f"[{self.member['name']}] يعمل: @{self.username} "
            f"بنموذج {self.member['model']}",
            flush=True,
        )
        offset = None
        while True:
            try:
                payload = {"timeout": 50, "allowed_updates": ["message"]}
                if offset is not None:
                    payload["offset"] = offset
                updates = self.call("getUpdates", payload, timeout=70).get(
                    "result", []
                )
                for update in updates:
                    offset = update["update_id"] + 1
                    message = update.get("message")
                    if message:
                        threading.Thread(
                            target=self.handle, args=(message,), daemon=True
                        ).start()
            except Exception as exc:
                print(f"[{self.member['name']}] خطأ مؤقت: {exc}", flush=True)
                time.sleep(5)


def main():
    api_key = os.environ.get("OPENROUTER_API_KEY", "").strip()
    if not api_key:
        raise SystemExit("OPENROUTER_API_KEY غير موجود في متغيرات البيئة.")
    bots = []
    for member in TEAM:
        token = os.environ.get(member["token_env"], "").strip()
        if token:
            bots.append(Bot(member, token, api_key))
        else:
            print(f"تخطي {member['name']}: {member['token_env']} غير موجود.")
    if not bots:
        raise SystemExit(
            "لا يوجد أي مفتاح بوت. أنشئ البوتات عند BotFather وضع مفاتيحها "
            "في متغيرات البيئة (انظر telegram-team/README-AR.md)."
        )
    threads = [
        threading.Thread(target=bot.run, daemon=True, name=bot.member["name"])
        for bot in bots
    ]
    for thread in threads:
        thread.start()
    print(f"فريق تلغرام يعمل: {len(bots)} بوت. اكتب /team وسؤالك في القروب.")
    for thread in threads:
        thread.join()


if __name__ == "__main__":
    main()
