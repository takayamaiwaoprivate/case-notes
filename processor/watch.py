#!/usr/bin/env python3
"""「今すぐ整理」の見張り役（GitHub Actions から数分おきに動く）。

アプリが Dropbox に /臨時整理/依頼.json を置いたら、定時整理と同じタスクを1回動かす。
このリポジトリは公開なので、ログには案件の中身を出さない（依頼の有無と時刻だけ）。

環境変数:
  DROPBOX_APP_KEY / DROPBOX_REFRESH_TOKEN  dbx.py と同じ
  ROUTINE_ID     定時整理のタスクID（trig_...）
  ROUTINE_TOKEN  そのタスクを動かすための合図用の鍵
"""
import datetime
import json
import os
import sys
import tempfile
import urllib.error
import urllib.request

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import dbx  # noqa: E402

REQ = "/臨時整理/依頼.json"
STATE = "/臨時整理/状況.json"
JST = datetime.timezone(datetime.timedelta(hours=9))
# 定時整理の時刻（日本時間）。PROCESSING.md・タスクの設定と合わせる
SCHEDULE = [(6, 52), (9, 52), (11, 52), (13, 52), (15, 52), (17, 52), (21, 52)]
NEAR_MIN = 20  # 定時整理がこの分数以内に始まるなら、臨時には動かさない
BUSY_MIN = 20  # 整理は1回10〜20分かかる。始まってこの分数の間は、次を動かさずに待つ（同時に書き込むと後のほうが勝つため）


def read_json(tok, path):
    fd, tmp = tempfile.mkstemp()
    os.close(fd)
    try:
        dbx.get(tok, path, tmp)
    except SystemExit:
        return None
    try:
        with open(tmp, encoding="utf-8") as f:
            return json.load(f)
    except ValueError:
        return {}
    finally:
        os.unlink(tmp)


def write_json(tok, path, obj):
    fd, tmp = tempfile.mkstemp()
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        json.dump(obj, f, ensure_ascii=False)
    try:
        dbx.put(tok, tmp, path)
    finally:
        os.unlink(tmp)


def scheduled_times(now):
    for d in (-1, 0, 1):
        day = (now + datetime.timedelta(days=d)).date()
        for h, m in SCHEDULE:
            yield datetime.datetime(day.year, day.month, day.day, h, m, tzinfo=JST)


def fire(text):
    req = urllib.request.Request(
        "https://api.anthropic.com/v1/claude_code/routines/%s/fire" % os.environ["ROUTINE_ID"],
        data=json.dumps({"text": text}).encode(),
        headers={
            "Authorization": "Bearer " + os.environ["ROUTINE_TOKEN"],
            "anthropic-version": "2023-06-01",
            "anthropic-beta": "experimental-cc-routine-2026-04-01",
            "Content-Type": "application/json",
        },
    )
    with dbx._open(req) as r:
        r.read()


def main():
    # 鍵がまだ設定されていないあいだは、何もせず静かに終わる（失敗の通知を出さないため）
    if not all(os.environ.get(k) for k in ("DROPBOX_APP_KEY", "DROPBOX_REFRESH_TOKEN", "ROUTINE_TOKEN")):
        print("鍵が未設定のため何もしません")
        return
    tok = dbx.token()
    req = read_json(tok, REQ)
    if req is None:
        print("依頼なし")
        return
    now = datetime.datetime.now(JST)
    stamp = now.isoformat(timespec="seconds")
    state = read_json(tok, STATE) or {}
    times = list(scheduled_times(now))
    nxt = min(t for t in times if t > now)
    prev = max(t for t in times if t <= now)
    busy_since = None
    if (now - prev).total_seconds() < BUSY_MIN * 60:
        busy_since = prev
    if state.get("state") == "整理中" and state.get("accepted_at"):
        started = datetime.datetime.fromisoformat(state["accepted_at"])
        if 0 <= (now - started).total_seconds() < BUSY_MIN * 60:
            busy_since = started
    if busy_since:
        # 依頼は残したまま待つ（次の見張りで、終わったころに動かす）
        if state.get("state") != "整理中":
            state.update({"state": "待ち", "message": "いま整理の途中なので、終わってから始めます"})
            write_json(tok, STATE, state)
        print("依頼あり: 整理中なので待つ")
        return
    state.update({"requested_at": req.get("requested_at"), "accepted_at": stamp, "done_at": None})
    if (nxt - now).total_seconds() <= NEAR_MIN * 60:
        state.update({"state": "定時に任せる", "message": "まもなく定時整理（%s）が始まるので、それで整理します" % nxt.strftime("%H:%M")})
        print("依頼あり: 定時整理が近いので任せる")
    else:
        try:
            fire("臨時整理: 先生がアプリの「今すぐ整理」を押しました。いつもの定時整理と同じ手順で1回整理してください。")
            state.update({"state": "整理中", "message": "整理を始めました（終わるまで10〜20分ほどかかります）"})
            print("依頼あり: 整理を始めた")
        except urllib.error.HTTPError as e:
            state.update({"state": "失敗", "message": "整理を始められませんでした（%s）。チャットでお知らせください" % e.code})
            print("依頼あり: 開始失敗", e.code)
    write_json(tok, STATE, state)
    dbx.rpc(tok, "files/delete_v2", {"path": REQ})


if __name__ == "__main__":
    main()
