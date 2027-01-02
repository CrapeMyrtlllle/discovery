"""
直前オッズの速報（2026-12-01 追加）。Discovery の Pages リポジトリの .github/scripts/live_odds.py に置き、live_loop.sh から1分おきに呼ぶ。
元は AI作業場\\自動化スクリプト\\live\\live_odds.py。パソコンも muse も切れていても動く（2026-12-01 ユーザー指定）。

取り先は2つ。レースごとに、取った時刻が新しいほうを使う。
 1) 公式の速報サイト（live_results.py と同じ。名前はページに出さない）の txt/場/bc_smt_od3_日付_場_R.txt
    … 締切前のレースの3連単オッズ120通り（締切を過ぎると消える）。
    txt/場/bc_kakutei_od3_日付_場_R.txt … 締切後の確定オッズ。レースごとに1回だけ取る（取ったら "fin":1）。
    R は2桁（01〜12。1桁だと 403）。
    締切前の分は、live_results.py が置く results_今日.json の deadlines（締切 HH:MM）で、締切の WINDOW 分前〜締切のレースだけ。
    締切 NEAR 分前までは EVERY_FAR 秒に1回、そこからは毎回（1分おき）。確定は deadlines が「確定」か締切を1分過ぎたレース。
    1回に MAX_PER_RUN 件まで（締切前を先に）、1件ずつ WAIT 秒あける（止められないように少なく）。
    ファイルの形：1行目「data=」、2行目 状態（1＝発売中。それ以外は飛ばす）、3〜8行目 1着が1〜6号艇の行。
    各行は「選手名<TAB>オッズ×20<TAB>0×5」。20個は2着の小さい順→3着の小さい順（1着の艇は除く）。
 2) muse が Google ドライブ（マイドライブ\\odds_csv）に上げる odds3t_YYYYMMDD.csv（muse が動いているときの控え）
    … サービスアカウント（読み取りだけ）で読む。鍵は Actions の Secrets の GDRIVE_SA。無ければ飛ばす。
    ファイルの更新時刻（modifiedTime）が前回と同じなら中身は取らない。

書き出し：live/odds_YYYYMMDD.json と目印 live/odds_latest.json（live-data に載るのは live_loop.sh の push_data）。
  形：{"date","updated","src"(ドライブの更新時刻),"n":{場コード:場名},
       "v":{場コード:{R:{"k":時点の名前,"t":"HH:MM","ts":"YYYY-MM-DD HH:MM:SS","p":締切,"o":[120]}}}}
  o は 1-2-3, 1-2-4, … 6-5-4 の順（1着→2着→3着の小さい順）の120個。無い組は null（欠場など）。
  k は速報サイトの分が「締切N分前」（取った時刻と締切から）、muse の分は muse の取得種別。
- Boat Board の「オッズ」の窓（site_nav.py の DLive.odds）が読む。

使い方：
  python live_odds.py --out .                 … Actions
  python live_odds.py --out DIR --csv FILE    … 手元の muse の CSV で試す（ドライブにも速報サイトにも行かない）
  python live_odds.py --out DIR --only-bc     … 速報サイトだけ（手元で試す）
"""
import argparse
import csv
import datetime as dt
import io
import itertools
import json
import os
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

JST = dt.timezone(dt.timedelta(hours=9))
ORDER = ["-".join(map(str, p)) for p in itertools.permutations(range(1, 7), 3)]   # 120通り（1-2-3 から 6-5-4 まで）
POS = {k: i for i, k in enumerate(ORDER)}
BC = "https://race." + "".join(["boat", "cast"]) + ".jp"
UA = {"User-Agent": "Mozilla/5.0 (Discovery live odds)", "Referer": BC + "/"}
WAIT = 0.7          # 1件ごとの間（秒）
WINDOW = 25         # 締切の何分前から取るか
NEAR = 6            # 締切のこの分数前からは毎回取る
EVERY_FAR = 290     # それより前は何秒に1回（約5分）
MAX_PER_RUN = 40    # 1回に取る上限（取りすぎない）


def now_jst():
    return dt.datetime.now(JST)


# ---------- 1) 速報サイト ----------
def parse_bc(text):
    """bc_smt_od3 の中身 → 120個のリスト（発売中でなければ None）"""
    lines = text.replace("\r", "").split("\n")
    if len(lines) < 8 or not lines[0].startswith("data=") or lines[1].strip() != "1":
        return None
    o = [None] * 120
    got = 0
    for i in range(1, 7):
        cols = lines[1 + i].split("\t")[1:21]
        pairs = [(j, k) for j in range(1, 7) for k in range(1, 7) if len({i, j, k}) == 3]
        for (j, k), val in zip(pairs, cols):
            try:
                x = float(val)
            except ValueError:
                continue
            if x > 0:
                o[POS[f"{i}-{j}-{k}"]] = x
                got += 1
    return o if got else None


def fetch_bc(date, jo, rno, kind="smt"):
    """kind: smt＝締切前のオッズ / kakutei＝締切後の確定オッズ。レース番号は2桁（01〜12。1桁だと 403 になる）"""
    url = f"{BC}/txt/{jo}/bc_{kind}_od3_{date}_{jo}_{int(rno):02d}.txt"
    try:
        with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=20) as r:
            return r.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as e:
        if e.code in (403, 404):   # 締切後・まだ無い
            return None
        raise


def from_bc(live, date, cur):
    """締切が近いレースのオッズを取って cur（odds の v）に入れる。変わったら True"""
    lp = live / "latest.json"
    try:
        lt = json.loads(lp.read_text(encoding="utf-8"))
        res = json.loads((live / lt["file"]).read_text(encoding="utf-8"))
    except (OSError, ValueError, KeyError):
        print("速報の results が無いので、速報サイトのオッズは取らない")
        return False, {}
    if str(res.get("date")) != date:
        return False, {}
    now = now_jst()
    jobs, fin = [], []
    names = {}
    for jo, v in (res.get("venues") or {}).items():
        names[jo] = v.get("name", "")
        for i, p in enumerate(v.get("deadlines") or []):
            rno = str(i + 1)
            last = (cur.get(jo, {}).get(rno) or {})
            if last.get("fin"):
                continue   # 確定オッズを取ったレースはもう取らない
            if p == "確定":   # 結果が出たレース → 確定オッズを1回
                fin.append((jo, rno, last.get("p", "")))
                continue
            if not (isinstance(p, str) and len(p) == 5 and p[2] == ":"):
                continue   # 中止など
            dl = now.replace(hour=int(p[:2]), minute=int(p[3:]), second=0, microsecond=0)
            left = (dl - now).total_seconds() / 60
            if left < -1:   # 締切を過ぎた → 確定オッズ（結果の前でも出ていれば取る）
                fin.append((jo, rno, p))
                continue
            if left > WINDOW:
                continue
            last_bc = last.get("bc_at")
            if left > NEAR and last_bc and (now.timestamp() - last_bc) < EVERY_FAR:
                continue
            jobs.append((left, jo, rno, p))
    jobs.sort()
    todo = [("smt", jo, rno, p) for _, jo, rno, p in jobs] + [("kakutei", jo, rno, p) for jo, rno, p in fin]
    changed = False
    for n, (kind, jo, rno, p) in enumerate(todo[:MAX_PER_RUN]):
        if n:
            time.sleep(WAIT)
        try:
            text = fetch_bc(date, jo, rno, kind)
        except Exception as e:  # 1件の失敗で止めない
            print(f"{jo} {rno}R: 取れなかった {e}")
            continue
        o = parse_bc(text) if text else None
        if not o:
            continue
        t = now_jst()
        rec = {"t": t.strftime("%H:%M"), "ts": t.strftime("%Y-%m-%d %H:%M:%S"), "p": p, "o": o, "bc_at": int(t.timestamp())}
        if kind == "kakutei":
            rec.update(k="確定オッズ", fin=1)
        else:
            mins = max(0, round(((dt.datetime.strptime(f"{date} {p}", "%Y%m%d %H:%M").replace(tzinfo=JST)) - t).total_seconds() / 60))
            rec["k"] = f"締切{mins}分前" if mins else "締切直前"
        cur.setdefault(jo, {})[rno] = rec
        changed = True
    if todo:
        print(f"速報サイトのオッズ: 締切前 {len(jobs)}件・確定 {len(fin)}件（1回に取るのは {MAX_PER_RUN} 件まで）")
    return changed, names


# ---------- 2) muse（ドライブ） ----------
def convert(text, date):
    """muse の CSV（文字列）を、レースごとの最新時点の120通りにする"""
    best = {}   # (場コード, レース) -> (取得時刻, 取得種別, 締切予定, {組番: オッズ})
    names = {}
    for r in csv.DictReader(io.StringIO(text)):
        day = (r.get("日付") or "").strip().replace("-", "").replace("/", "")
        if day != date:
            continue
        jo = (r.get("場コード") or "").strip().zfill(2)
        rno = str(int((r.get("レース") or "0").upper().replace("R", "").strip() or 0))
        if rno == "0":
            continue
        names[jo] = (r.get("場名") or "").strip()
        t = (r.get("取得時刻") or "").strip()
        key = (jo, rno)
        cur = best.get(key)
        if cur is None or t > cur[0]:
            cur = best[key] = (t, (r.get("取得種別") or "").strip(), (r.get("締切予定") or "").strip(), {})
        if t == cur[0]:
            cur[3][(r.get("組番") or "").strip()] = (r.get("オッズ") or "").strip()
    v = {}
    for (jo, rno), (t, kind, post, odds) in best.items():
        o = [None] * 120
        for kumi, val in odds.items():
            if kumi in POS:
                try:
                    o[POS[kumi]] = float(val)
                except ValueError:
                    pass
        v.setdefault(jo, {})[rno] = {"k": kind, "t": t[11:16], "ts": t, "p": post, "o": o}
    return {"n": names, "v": v}


def drive_token(sa):
    from google.oauth2 import service_account
    import google.auth.transport.requests
    cred = service_account.Credentials.from_service_account_info(
        sa, scopes=["https://www.googleapis.com/auth/drive.readonly"])
    cred.refresh(google.auth.transport.requests.Request())
    return cred.token


def from_drive(date, prev_src):
    """ドライブの muse の CSV。変わっていなければ (None, prev_src)"""
    conf = os.environ.get("GDRIVE_SA", "").strip()
    if not conf:
        return None, prev_src
    import requests
    tok = drive_token(json.loads(conf))
    h = {"Authorization": f"Bearer {tok}"}
    name = f"odds3t_{date}.csv"
    r = requests.get("https://www.googleapis.com/drive/v3/files", headers=h, timeout=30,
                     params={"q": f"name = '{name}' and trashed = false", "fields": "files(id,modifiedTime,size)",
                             "orderBy": "modifiedTime desc", "pageSize": 5})
    r.raise_for_status()
    files = r.json().get("files", [])
    if not files:
        return None, prev_src
    f = files[0]
    if f["modifiedTime"] == prev_src:
        return None, prev_src
    r = requests.get(f"https://www.googleapis.com/drive/v3/files/{f['id']}", headers=h, params={"alt": "media"}, timeout=60)
    r.raise_for_status()
    return r.content, f["modifiedTime"]


def decode(raw):
    for enc in ("utf-8-sig", "cp932"):
        try:
            return raw.decode(enc)
        except UnicodeDecodeError:
            continue
    return None


def merge(cur, new):
    """new の各レースを、取った時刻（ts）が cur より新しければ入れる。変わったら True"""
    ch = False
    for jo, races in new.items():
        for rno, rec in races.items():
            old = cur.get(jo, {}).get(rno)
            if old is None or rec.get("ts", "") > old.get("ts", ""):
                cur.setdefault(jo, {})[rno] = rec
                ch = True
    return ch


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default=".")
    ap.add_argument("--csv")
    ap.add_argument("--date", help="YYYYMMDD（省略で今日）")
    ap.add_argument("--only-bc", action="store_true")
    a = ap.parse_args()
    live = Path(a.out) / "live"
    live.mkdir(parents=True, exist_ok=True)
    date = a.date or now_jst().strftime("%Y%m%d")
    fname = f"odds_{date}.json"
    prev = {}
    try:
        prev = json.loads((live / fname).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        prev = {}
    if prev.get("date") != date:
        prev = {}
    cur = prev.get("v") or {}
    names = prev.get("n") or {}
    src = prev.get("src", "")
    changed = False

    if a.csv:
        d = convert(decode(Path(a.csv).read_bytes()) or "", date)
        names.update(d["n"])
        changed |= merge(cur, d["v"])
    else:
        ch, nm = from_bc(live, date, cur)
        changed |= ch
        names.update({k: v for k, v in nm.items() if v})
        if not a.only_bc:
            try:
                raw, src2 = from_drive(date, src)
            except Exception as e:  # ドライブが読めなくても速報サイトの分は書く
                print(f"ドライブのオッズが読めなかった {e}")
                raw, src2 = None, src
            if raw is not None:
                text = decode(raw)
                if text:
                    d = convert(text, date)
                    names.update(d["n"])
                    changed |= merge(cur, d["v"])
                src = src2
                changed = True

    if not changed:
        print("オッズは変わっていない")
        return 0
    stamp = now_jst().strftime("%Y-%m-%d %H:%M:%S")
    out = {"date": date, "updated": stamp, "src": src, "n": names, "v": cur}
    tmp = live / (fname + ".tmp")
    tmp.write_text(json.dumps(out, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    os.replace(tmp, live / fname)
    (live / "odds_latest.json").write_text(json.dumps({"date": date, "updated": stamp, "file": fname}, ensure_ascii=False), encoding="utf-8")
    for p in live.glob("odds_2*.json"):   # 前の日の分は消す（live-data を軽く保つ）
        if p.name != fname:
            p.unlink()
    n = sum(len(x) for x in cur.values())
    print(f"オッズ {fname}: {len(cur)}場・{n}レース")
    return 0


if __name__ == "__main__":
    sys.exit(main())
