import datetime as dt
import json
import os
import re
import time
import requests
import firebase_admin
from firebase_admin import credentials, firestore
from google import genai

GEMINI_KEY = os.environ["GEMINI_API_KEY"]
TG_TOKEN = os.environ["TELEGRAM_BOT_TOKEN"]
SA_JSON = os.environ["FIREBASE_SERVICE_ACCOUNT_JSON"]
JOB_MODE = os.environ.get("JOB_MODE", "auto_daily").strip()
TARGET_DATE = os.environ.get("TARGET_DATE", "").strip()

ADMIN_IDS = {
    x.strip()
    for x in os.environ.get("ADMIN_CHAT_IDS", "").split(",")
    if x.strip()
}

client = genai.Client(api_key=GEMINI_KEY)

if not firebase_admin._apps:
    cred = credentials.Certificate(json.loads(SA_JSON))
    firebase_admin.initialize_app(cred)
db = firestore.client()

IST = dt.timezone(dt.timedelta(hours=5, minutes=30))
OPT_MAP = {"A": 0, "B": 1, "C": 2, "D": 3}

EXAM_PROMPT_TEMPLATE = """
ROLE: SENIOR EXAM ANALYST & CURRENT AFFAIRS CONTENT STRATEGIST
Specialising in BPSC 70th / 71st / Upcoming BPSC, UPSC CSE, SSC CGL / CHSL, IBPS PO / Clerk, RBI Grade B.

Research and filter verified news for exact date: {date_str}
Prioritise official sources (PIB, PRS India, Bihar IPRD/Portals, Ministries, RBI, ECI, ISRO) and Bihar Special + Static GS connects.
Do not invent facts. Clearly distinguish proposals vs implementation.

Output strictly in these 3 independent sections + Research Sources:
FIELD 1: EVENT-WISE CURRENT AFFAIRS
(Use ### headings, exact date/location, ministries, figures, [Static Connect], [Exam Angle], Bihar relevance)

FIELD 2: EXAM TRAPS
(20-30 bullet traps: • Trap 1: ...)

FIELD 3: DAILY MCQs
(30 MCQs: 10 Statement-Based, 5 Match the Following, 5 Assertion-Reason, 5 SSC/Banking Factual, 5 Advanced BPSC/UPSC.
Exact format:
Q1. Question?
A) ...
B) ...
C) ...
D) ...
Answer: B
[Explanation:
• ...])

RESEARCH SOURCES
(Direct URLs only; mark unverified facts clearly)
"""


def is_admin(chat_id) -> bool:
    return str(chat_id) in ADMIN_IDS


def ist_today_str() -> str:
    return dt.datetime.now(IST).date().isoformat()


def last_n_dates(n=12):
    today = dt.datetime.now(IST).date()
    return [(today - dt.timedelta(days=i)).isoformat() for i in range(n)]


def get_tg_offset() -> int:
    snap = db.collection("bot_state").document("telegram").get()
    if not snap.exists:
        return 0
    return int((snap.to_dict() or {}).get("offset", 0))


def set_tg_offset(offset: int):
    db.collection("bot_state").document("telegram").set({"offset": int(offset)}, merge=True)


def user_keyboard():
    dates = last_n_dates(12)
    rows = [
        [
            {"text": f"TODAY ({dates[0]})", "callback_data": f"get:{dates[0]}"},
            {"text": f"YESTERDAY ({dates[1]})", "callback_data": f"get:{dates[1]}"},
        ]
    ]
    for i in range(2, len(dates), 2):
        row = [{"text": dates[i], "callback_data": f"get:{dates[i]}"}]
        if i + 1 < len(dates):
            row.append({"text": dates[i + 1], "callback_data": f"get:{dates[i + 1]}"})
        rows.append(row)
    rows.append([{"text": "✍️ Write Date (YYYY-MM-DD)", "callback_data": "ask_user_date"}])
    return {"inline_keyboard": rows}


def admin_panel_keyboard():
    return {
        "inline_keyboard": [
            [{"text": "➕ Add CA (Enter Date)", "callback_data": "adm_add_ca"}],
            [{"text": "♻️ Overwrite / Regenerate Date", "callback_data": "adm_regen_ca"}],
            [{"text": "🗑️ Delete Date", "callback_data": "adm_del_ca"}],
            [{"text": "👁️ User Menu View", "callback_data": "back_user_menu"}],
        ]
    }


def set_admin_state(chat_id: str, state: str):
    db.collection("bot_admin_states").document(str(chat_id)).set(
        {"state": state, "updatedAt": int(dt.datetime.now(dt.timezone.utc).timestamp() * 1000)},
        merge=True,
    )


def get_admin_state(chat_id: str) -> str:
    snap = db.collection("bot_admin_states").document(str(chat_id)).get()
    return (snap.to_dict() or {}).get("state", "") if snap.exists else ""


def clear_admin_state(chat_id: str):
    db.collection("bot_admin_states").document(str(chat_id)).delete()


def parse_mcqs(mcq_text: str):
    blocks = re.split(r"\n(?=(?:Q|Question)\s*\d+[\.\)])", mcq_text.strip(), flags=re.I)
    out = []
    for b in blocks:
        lines = [l.strip() for l in b.splitlines() if l.strip()]
        if not lines:
            continue
        q = re.sub(r"^(?:Q|Question)\s*\d+[\.\)]\s*", "", lines[0], flags=re.I)
        opts = ["", "", "", ""]
        ans = 0
        exp = []
        for l in lines[1:]:
            om = re.match(r"^([A-D])[\)\.\:]\s*(.+)", l, re.I)
            am = re.match(r"^(?:Answer|Ans)\s*[:\-]\s*([A-D])", l, re.I)
            if om:
                opts[OPT_MAP.get(om.group(1).upper(), 0)] = om.group(2).strip()
            elif am:
                ans = OPT_MAP.get(am.group(1).upper(), 0)
            else:
                exp.append(re.sub(r"^\[?\s*Explanation\s*[:\-]?|\]$", "", l, flags=re.I).strip())
        if len([x for x in opts if x]) >= 2:
            out.append({"question": q, "options": opts, "answer": ans, "explanation": "\n".join(filter(None, exp))})
    return out


def generate_ca_pack(date_str: str) -> str:
    res = client.models.generate_content(
        model="gemini-2.5-flash",
        contents=EXAM_PROMPT_TEMPLATE.format(date_str=date_str),
        config={"tools": [{"google_search": {}}]},
    )
    return res.text or ""


def save_ca_to_firestore(date_str: str, pack_text: str, source_tag: str = "bot_auto"):
    f1 = re.search(r"FIELD\s*1[\s\S]*?(?=FIELD\s*2|$)", pack_text, re.I)
    f2 = re.search(r"FIELD\s*2[\s\S]*?(?=FIELD\s*3|$)", pack_text, re.I)
    f3 = re.search(r"FIELD\s*3[\s\S]*?(?=RESEARCH SOURCES|$)", pack_text, re.I)
    f4 = re.search(r"RESEARCH SOURCES[\s\S]*$", pack_text, re.I)

    events_raw = re.sub(r"^FIELD\s*1[^\n]*\n?", "", f1.group(0), flags=re.I).strip() if f1 else pack_text
    traps_raw = re.sub(r"^FIELD\s*2[^\n]*\n?", "", f2.group(0), flags=re.I).strip() if f2 else ""
    mcqs_raw = re.sub(r"^FIELD\s*3[^\n]*\n?", "", f3.group(0), flags=re.I).strip() if f3 else ""
    sources_raw = re.sub(r"^RESEARCH SOURCES[^\n]*\n?", "", f4.group(0), flags=re.I).strip() if f4 else ""

    db.collection("daily_current_affairs").document(date_str).set(
        {
            "dateId": date_str,
            "eventsRaw": events_raw,
            "trapsRaw": traps_raw,
            "mcqs": parse_mcqs(mcqs_raw),
            "sourcesRaw": sources_raw,
            "rawPack": pack_text,
            "source": source_tag,
            "updatedAt": int(dt.datetime.now(dt.timezone.utc).timestamp() * 1000),
        },
        merge=True,
    )


def format_firestore_ca_for_chat(date_str: str) -> str | None:
    snap = db.collection("daily_current_affairs").document(date_str).get()
    if not snap.exists:
        return None
    d = snap.to_dict() or {}
    events = (d.get("eventsRaw") or "").strip()
    traps = (d.get("trapsRaw") or "").strip()
    mcqs = d.get("mcqs") or []
    if not events and not traps and not mcqs:
        return None

    mcq_preview = "\n\n".join(
        f"Q{i+1}. {m.get('question','')}\nAnswer: {'ABCD'[int(m.get('answer', 0)) % 4]}"
        for i, m in enumerate(mcqs[:5])
    )
    text = f"📅 Daily Current Affairs: {date_str}\n\n"
    if events:
        text += events[:2200] + ("\n..." if len(events) > 2200 else "") + "\n\n"
    if traps:
        text += "⚠️ Exam Traps:\n" + traps[:700] + "\n\n"
    if mcqs:
        text += f"📝 MCQs ({len(mcqs)} total, preview):\n" + mcq_preview
    return text


def tg_answer_callback(callback_query_id: str, text: str = ""):
    requests.post(
        f"https://api.telegram.org/bot{TG_TOKEN}/answerCallbackQuery",
        json={"callback_query_id": callback_query_id, "text": text[:200]},
        timeout=10,
    )


def tg_send(chat_id, text, reply_markup=None):
    chunks = [text[i : i + 3900] for i in range(0, len(text), 3900)] or [""]
    for idx, ch in enumerate(chunks):
        payload = {"chat_id": chat_id, "text": ch}
        if reply_markup and idx == len(chunks) - 1:
            payload["reply_markup"] = reply_markup
        requests.post(f"https://api.telegram.org/bot{TG_TOKEN}/sendMessage", json=payload, timeout=20)


def handle_user_date_request(chat_id, date_str: str):
    if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", date_str):
        tg_send(chat_id, "Invalid date format. Use YYYY-MM-DD (e.g., 2026-12-27).")
        return
    formatted = format_firestore_ca_for_chat(date_str)
    if not formatted:
        tg_send(chat_id, f"❌ Not available: {date_str} ka Current Affairs website par abhi available nahi hai.")
        return
    tg_send(chat_id, formatted)


def run_auto_daily():
    target = TARGET_DATE or ist_today_str()
    snap = db.collection("daily_current_affairs").document(target).get()
    if snap.exists and (snap.to_dict() or {}).get("eventsRaw"):
        return
    pack = generate_ca_pack(target)
    save_ca_to_firestore(target, pack, source_tag="cron_5am_ist")


def poll_telegram_once(continuous: bool = False):
    offset = get_tg_offset()
    while True:
        try:
            resp = requests.get(
                f"https://api.telegram.org/bot{TG_TOKEN}/getUpdates",
                params={"offset": offset, "timeout": 20},
                timeout=30,
            ).json()
        except Exception:
            if not continuous:
                break
            time.sleep(3)
            continue

        updates = resp.get("result", [])
        if not updates:
            if not continuous:
                break
            continue

        for upd in updates:
            offset = int(upd["update_id"]) + 1
            set_tg_offset(offset)

            if "message" in upd:
                msg = upd["message"]
                chat_id = str(msg["chat"]["id"])
                txt = (msg.get("text") or "").strip()

                if txt == "/start":
                    if is_admin(chat_id):
                        tg_send(chat_id, "👑 Admin Mode\nCommands: /admin, /addca YYYY-MM-DD, /ca YYYY-MM-DD", admin_panel_keyboard())
                    else:
                        tg_send(chat_id, "📰 Daily CA\nCommands: /start, /ca YYYY-MM-DD", user_keyboard())
                    continue

                if txt == "/admin":
                    tg_send(
                        chat_id,
                        "👑 Admin Panel:" if is_admin(chat_id) else "⛔ Admin only.",
                        admin_panel_keyboard() if is_admin(chat_id) else None,
                    )
                    continue

                if txt.startswith("/addca"):
                    if not is_admin(chat_id):
                        tg_send(chat_id, "⛔ Admin only.")
                        continue
                    parts = txt.split(maxsplit=1)
                    if len(parts) < 2 or not re.fullmatch(r"\d{4}-\d{2}-\d{2}", parts[1].strip()):
                        tg_send(chat_id, "Use: /addca YYYY-MM-DD")
                        continue
                    d_str = parts[1].strip()
                    save_ca_to_firestore(d_str, generate_ca_pack(d_str), source_tag="admin_bot")
                    tg_send(chat_id, f"✅ Set on website: {d_str}", admin_panel_keyboard())
                    continue

                if txt.startswith("/ca"):
                    parts = txt.split(maxsplit=1)
                    handle_user_date_request(chat_id, parts[1].strip() if len(parts) > 1 else "")
                    continue

                if is_admin(chat_id):
                    state = get_admin_state(chat_id)
                    if state in ("WAIT_ADD_CA", "WAIT_REGEN_CA"):
                        clear_admin_state(chat_id)
                        if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", txt):
                            tg_send(chat_id, "❌ YYYY-MM-DD likhein.", admin_panel_keyboard())
                            continue
                        exists = db.collection("daily_current_affairs").document(txt).get().exists
                        if state == "WAIT_ADD_CA" and exists:
                            tg_send(chat_id, f"ℹ️ {txt} pehle se hai. Overwrite option use karein.", admin_panel_keyboard())
                            continue
                        save_ca_to_firestore(txt, generate_ca_pack(txt), source_tag="admin_bot")
                        tg_send(chat_id, f"✅ {txt} set on website!", admin_panel_keyboard())
                        continue
                    if state == "WAIT_DEL_CA":
                        clear_admin_state(chat_id)
                        if re.fullmatch(r"\d{4}-\d{2}-\d{2}", txt):
                            db.collection("daily_current_affairs").document(txt).delete()
                            tg_send(chat_id, f"🗑️ {txt} deleted.", admin_panel_keyboard())
                        continue

                if re.fullmatch(r"\d{4}-\d{2}-\d{2}", txt):
                    handle_user_date_request(chat_id, txt)
                else:
                    tg_send(chat_id, "YYYY-MM-DD bhejein ya /start dabayein.", user_keyboard())

            elif "callback_query" in upd:
                cq = upd["callback_query"]
                cq_id = cq.get("id", "")
                chat_id = str(cq["message"]["chat"]["id"])
                data = cq.get("data", "")
                tg_answer_callback(cq_id)

                if data.startswith("get:"):
                    handle_user_date_request(chat_id, data.split(":", 1)[1])
                elif data == "ask_user_date":
                    tg_send(chat_id, "YYYY-MM-DD likhein.")
                elif data == "back_user_menu":
                    tg_send(chat_id, "User Menu:", user_keyboard())
                elif data == "adm_add_ca" and is_admin(chat_id):
                    set_admin_state(chat_id, "WAIT_ADD_CA")
                    tg_send(chat_id, "➕ Date (YYYY-MM-DD) likhein:")
                elif data == "adm_regen_ca" and is_admin(chat_id):
                    set_admin_state(chat_id, "WAIT_REGEN_CA")
                    tg_send(chat_id, "♻️ Overwrite date (YYYY-MM-DD) likhein:")
                elif data == "adm_del_ca" and is_admin(chat_id):
                    set_admin_state(chat_id, "WAIT_DEL_CA")
                    tg_send(chat_id, "🗑️ Delete date (YYYY-MM-DD) likhein:")
                else:
                    tg_send(chat_id, "⛔ Admin only.")


if __name__ == "__main__":
    if JOB_MODE == "poll_bot":
        poll_telegram_once(continuous=False)
    elif JOB_MODE == "poll_forever":
        poll_telegram_once(continuous=True)
    else:
        run_auto_daily()
