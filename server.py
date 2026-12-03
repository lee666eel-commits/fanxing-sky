import http.server
import json
import os
import re
import secrets
import socket
import secrets
import socketserver
import subprocess
import threading
import time
import webbrowser
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import parse_qs, urlparse

BASE_DIR = Path(__file__).resolve().parent
DATA_FILE = BASE_DIR / "data" / "cards.json"
PRIVATE_DIR = BASE_DIR / "private"
WHISPER_FILE = PRIVATE_DIR / "whispers.json"
PRIVATE_DIR.mkdir(parents=True, exist_ok=True)
(BASE_DIR / "data").mkdir(parents=True, exist_ok=True)

PASSCODE_FILE = PRIVATE_DIR / "passcode.txt"


def load_or_create_teacher_passcode():
    env_pw = os.environ.get("FANXING_TEACHER_PASS", "").strip()
    if env_pw:
        return env_pw
    if PASSCODE_FILE.exists():
        saved = PASSCODE_FILE.read_text(encoding="utf-8").strip()
        if saved:
            return saved
    generated = "".join(str(secrets.randbelow(10)) for _ in range(6))
    PASSCODE_FILE.write_text(generated, encoding="utf-8")
    return generated


TEACHER_PASSCODE = load_or_create_teacher_passcode()
AUTO_PUSH_GITHUB = os.environ.get("FANXING_AUTO_PUSH", "1") == "1"

# Extract exact 50 pattern IDs from assets/shared_data.js so server and frontend stay 100% synced
def load_pattern_ids():
    txt = (BASE_DIR / "assets" / "shared_data.js").read_text(encoding="utf-8")
    m = re.search(r"export const PATTERNS = (\[.*?\]);\n", txt, re.S)
    if not m:
        raise RuntimeError("Could not parse PATTERNS from assets/shared_data.js")
    pats = json.loads(m.group(1))
    return [p["id"] for p in pats], {p["id"]: p for p in pats}

PATTERN_IDS, PATTERN_MAP = load_pattern_ids()
LOCK = threading.Lock()
GIT_LOCK = threading.Lock()
LAST_GH_SYNC = ""


def get_lan_ip():
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("8.8.8.8", 80))
        ip = s.getsockname()[0]
        s.close()
        return ip
    except Exception:
        return "127.0.0.1"


def load_public_cards():
    if not DATA_FILE.exists():
        return []
    try:
        obj = json.loads(DATA_FILE.read_text(encoding="utf-8"))
        return obj.get("students", []) if isinstance(obj, dict) else []
    except Exception:
        return []


def save_public_cards(students):
    # HARD PRIVACY GUARD: Strip any 'whisper' field before saving to public data/cards.json!
    sanitized = []
    for stu in students:
        clean = {k: v for k, v in stu.items() if k != "whisper"}
        sanitized.append(clean)
    payload = {
        "format": "fanxing-class-archive",
        "version": 4,
        "updatedAt": datetime.now(timezone.utc).isoformat(),
        "students": sanitized,
    }
    raw = json.dumps(payload, ensure_ascii=False, indent=2)
    assert '"whisper"' not in raw, "Privacy invariant violated: whisper key detected in public payload!"
    DATA_FILE.write_text(raw, encoding="utf-8")


def load_whispers():
    if not WHISPER_FILE.exists():
        return {}
    try:
        return json.loads(WHISPER_FILE.read_text(encoding="utf-8"))
    except Exception:
        return {}


def save_whisper(stu_id, name, text):
    if not text or not text.strip():
        return
    whispers = load_whispers()
    whispers[stu_id] = {
        "id": stu_id,
        "name": name,
        "text": text.strip(),
        "time": datetime.now().strftime("%Y-%m-%d %H:%M"),
    }
    WHISPER_FILE.write_text(json.dumps(whispers, ensure_ascii=False, indent=2), encoding="utf-8")


def fnv1a(s: str) -> int:
    h = 2166136261
    for ch in s:
        h ^= ord(ch)
        h = (h * 16777619) & 0xFFFFFFFF
    return h


def pick_unique_pattern(name, pts, used_ids, preferred_id=None):
    if preferred_id and preferred_id in PATTERN_MAP and preferred_id not in used_ids:
        return preferred_id
    avail = [pid for pid in PATTERN_IDS if pid not in used_ids]
    if not avail:
        return None
    sig = ";".join(f"{round(p[0]*100)},{round(p[1]*100)}" for p in (pts or []))
    return avail[fnv1a(f"{name}|{sig}") % len(avail)]


def find_free_slot(students, preferred=None):
    used = {s.get("slotIndex") for s in students}
    if isinstance(preferred, int) and 0 <= preferred < 50 and preferred not in used:
        return preferred
    for i in range(50):
        if i not in used:
            return i
    return len(students) % 50


def sync_to_github():
    global LAST_GH_SYNC
    if not (BASE_DIR / ".git").exists():
        return False, "Not a git repo"
    with GIT_LOCK:
        try:
            # Double-check private/ is NEVER staged; ONLY stage data/cards.json
            raw = DATA_FILE.read_text(encoding="utf-8") if DATA_FILE.exists() else ""
            if '"whisper"' in raw:
                return False, "Privacy guard blocked whisper leak"
            subprocess.run(["git", "add", "data/cards.json"], cwd=str(BASE_DIR), check=True, capture_output=True)
            diff = subprocess.run(["git", "diff", "--cached", "--quiet"], cwd=str(BASE_DIR))
            if diff.returncode != 0:
                msg = f"Update class star story cards ({datetime.now().strftime('%H:%M:%S')})"
                subprocess.run(["git", "commit", "-m", msg], cwd=str(BASE_DIR), check=True, capture_output=True)
                subprocess.run(["git", "push", "origin", "main"], cwd=str(BASE_DIR), check=True, capture_output=True, timeout=30)
            LAST_GH_SYNC = datetime.now().strftime("%H:%M:%S")
            return True, LAST_GH_SYNC
        except Exception as ex:
            return False, str(ex)


def trigger_async_github_sync():
    if AUTO_PUSH_GITHUB and (BASE_DIR / ".git").exists():
        threading.Thread(target=sync_to_github, daemon=True).start()


class ThreadingHTTPServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True


class ClassroomHandler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(BASE_DIR), **kwargs)

    def log_message(self, format, *args):
        pass

    def send_json(self, code, obj):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def read_json(self):
        length = int(self.headers.get("Content-Length", "0"))
        if length <= 0 or length > 12 * 1024 * 1024:
            return None
        return json.loads(self.rfile.read(length).decode("utf-8"))

    def do_GET(self):
        parsed = urlparse(self.path)
        if parsed.path == "/api/info":
            port = self.server.server_address[1]
            lan_ip = get_lan_ip()
            self.send_json(200, {
                "ok": True,
                "lanIp": lan_ip,
                "port": port,
                "lanCardUrl": f"http://{lan_ip}:{port}/card.html",
                "lastGithubSync": LAST_GH_SYNC,
            })
            return

        if parsed.path == "/api/cards":
            with LOCK:
                students = load_public_cards()
                whispers = load_whispers()
            self.send_json(200, {"students": students, "whisperCount": len(whispers)})
            return

        if parsed.path == "/api/whispers":
            qs = parse_qs(parsed.query)
            pw = (qs.get("pass") or [""])[0]
            if pw != TEACHER_PASSCODE:
                self.send_json(403, {"ok": False, "error": "Invalid passcode"})
                return
            with LOCK:
                whispers = list(load_whispers().values())
            self.send_json(200, {"ok": True, "whispers": whispers})
            return

        super().do_GET()

    def do_POST(self):
        parsed = urlparse(self.path)

        # Stage 1: Atomic lock of 1 unique constellation pattern out of 50!
        if parsed.path == "/api/lock":
            data = self.read_json()
            if not data or not str(data.get("name", "")).strip():
                self.send_json(400, {"ok": False, "error": "Name required"})
                return
            name = str(data["name"]).strip()
            pts = data.get("points") or []
            with LOCK:
                students = load_public_cards()
                used = {s.get("patternId") for s in students if s.get("patternId")}
                pid = pick_unique_pattern(name, pts, used)
                if not pid:
                    self.send_json(409, {"ok": False, "error": "All 50 unique constellations assigned"})
                    return
                slot_idx = find_free_slot(students)
                stu_id = f"stu_{int(time.time()*1000)}_{fnv1a(name + str(time.time())) % 9999:04d}"
                pat = PATTERN_MAP[pid]
                now_iso = datetime.now(timezone.utc).isoformat()
                rec = {
                    "format": "fanxing-star-story-card",
                    "version": 4,
                    "id": stu_id,
                    "slotIndex": slot_idx,
                    "name": name,
                    "surname": data.get("surname") or name[0],
                    "strokes": data.get("strokes"),
                    "starCount": len(pts) if pts else int(data.get("starCount") or 5),
                    "points": pts[:8],
                    "patternId": pid,
                    "patternNameZh": pat["nameZh"],
                    "patternNameEn": pat["nameEn"],
                    "birthday": "",
                    "residency": "",
                    "favoriteFood": "",
                    "hasFriend": "",
                    "friendName": "",
                    "association": "",
                    "audio": None,
                    "createdAt": now_iso,
                    "updatedAt": now_iso,
                }
                students.append(rec)
                save_public_cards(students)
            self.send_json(200, {"ok": True, "id": stu_id, "slotIndex": slot_idx, "patternId": pid})
            return

        # Stage 2: Full Star Story Card submit (public data -> cards.json + GitHub; whisper -> private/whispers.json ONLY!)
        if parsed.path == "/api/submit":
            data = self.read_json()
            if not data or not str(data.get("name", "")).strip():
                self.send_json(400, {"ok": False, "error": "Name required"})
                return
            name = str(data["name"]).strip()
            whisper_text = str(data.get("whisper") or "").strip()

            with LOCK:
                students = load_public_cards()
                req_id = data.get("id")
                existing_idx = next((i for i, s in enumerate(students) if s.get("id") == req_id), -1)
                used = {s.get("patternId") for i, s in enumerate(students) if i != existing_idx and s.get("patternId")}

                pts = data.get("points") or (students[existing_idx]["points"] if existing_idx >= 0 else [])
                pref_pid = data.get("patternId") or (students[existing_idx]["patternId"] if existing_idx >= 0 else None)
                pid = pick_unique_pattern(name, pts, used, pref_pid)
                if not pid:
                    self.send_json(409, {"ok": False, "error": "No unique pattern remaining"})
                    return
                pat = PATTERN_MAP[pid]
                stu_id = req_id or f"stu_{int(time.time()*1000)}"
                slot_idx = students[existing_idx]["slotIndex"] if existing_idx >= 0 else find_free_slot(students, data.get("slotIndex"))
                now_iso = datetime.now(timezone.utc).isoformat()

                audio = data.get("audio")
                clean_audio = None
                if isinstance(audio, dict) and isinstance(audio.get("dataUrl"), str) and audio["dataUrl"].startswith("data:audio/"):
                    clean_audio = {
                        "mimeType": audio.get("mimeType") or "audio/webm",
                        "durationSec": float(audio.get("durationSec") or 0),
                        "dataUrl": audio["dataUrl"],
                    }

                rec = {
                    "format": "fanxing-star-story-card",
                    "version": 4,
                    "id": stu_id,
                    "slotIndex": slot_idx,
                    "name": name,
                    "surname": data.get("surname") or name[0],
                    "strokes": data.get("strokes"),
                    "starCount": len(pts) if pts else int(data.get("starCount") or 5),
                    "points": pts[:8],
                    "patternId": pid,
                    "patternNameZh": pat["nameZh"],
                    "patternNameEn": pat["nameEn"],
                    "birthday": str(data.get("birthday") or ""),
                    "residency": str(data.get("residency") or ""),
                    "favoriteFood": str(data.get("favoriteFood") or "").strip(),
                    "hasFriend": str(data.get("hasFriend") or ""),
                    "friendName": str(data.get("friendName") or "").strip(),
                    "association": str(data.get("association") or "").strip(),
                    "audio": clean_audio,
                    "createdAt": students[existing_idx]["createdAt"] if existing_idx >= 0 else now_iso,
                    "updatedAt": now_iso,
                }
                if existing_idx >= 0:
                    students[existing_idx] = rec
                else:
                    students.append(rec)
                save_public_cards(students)

                # Private whisper stored ONLY in gitignored private/whispers.json!
                if whisper_text:
                    save_whisper(stu_id, name, whisper_text)

            trigger_async_github_sync()
            self.send_json(200, {"ok": True, "id": stu_id, "patternId": pid})
            return

        if parsed.path == "/api/sync-github":
            ok, info = sync_to_github()
            self.send_json(200 if ok else 500, {"ok": ok, "time": info if ok else "", "error": "" if ok else info})
            return

        if parsed.path == "/api/reset":
            with LOCK:
                save_public_cards([])
            self.send_json(200, {"ok": True})
            return

        self.send_json(404, {"ok": False})

    def do_DELETE(self):
        parsed = urlparse(self.path)
        if parsed.path.startswith("/api/cards/"):
            stu_id = parsed.path.split("/api/cards/", 1)[1]
            with LOCK:
                students = [s for s in load_public_cards() if s.get("id") != stu_id]
                save_public_cards(students)
            self.send_json(200, {"ok": True})
            return
        self.send_json(404, {"ok": False})


def find_port(preferred=8765):
    for p in range(preferred, preferred + 20):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            try:
                s.bind(("0.0.0.0", p))
                return p
            except OSError:
                continue
    return 0


if __name__ == "__main__":
    port = find_port(8765)
    lan_ip = get_lan_ip()
    httpd = ThreadingHTTPServer(("0.0.0.0", port), ClassroomHandler)
    actual_port = httpd.server_address[1]
    local_url = f"http://127.0.0.1:{actual_port}/index.html"
    lan_card_url = f"http://{lan_ip}:{actual_port}/card.html"
    print("=" * 64)
    print("《繁星》初一 360° 星空 · 现场收集＋GitHub 自动同步服务已启动")
    print(f"讲台大屏（班级星空）: {local_url}")
    print(f"现场扫码（星事卡页）: {lan_card_url}")
    print(f"本机悄悄话解锁密码  : {TEACHER_PASSCODE}  （仅存本机 private/passcode.txt，绝不上传 GitHub）")
    print("提示：点击右上角「现场二维码」即可投放二维码；悄悄话仅存本机 private/。")
    print("=" * 64)
    threading.Timer(0.6, lambda: webbrowser.open(local_url)).start()
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        httpd.server_close()
