#!/usr/bin/env python3
"""Generate the morning news theme digest with the Gemini API.

Reads unread articles from the app's SQLite DB, asks Gemini to aggregate
them into 5 themes, runs a second Gemini pass that drops any point not
supported by its cited articles (hallucination check), and inserts one
row into theme_digests in the format the app renders.

Setup: set GEMINI_API_KEY in the environment (a free-tier key from
Google AI Studio is enough; this script never enables billing and stops
immediately on HTTP 429, the free-tier limit).

Usage:
  GEMINI_API_KEY=... python3 scripts/generate_digest.py --force
  # or from cron every 10 minutes in the early morning; without --force
  # it only runs 05:05-05:58 local time and once per day.

Environment:
  GEMINI_API_KEY   required
  DB_PATH          SQLite file (default: <repo>/data/app.db)
  DIGEST_EXCLUDE   optional comma-separated topics to keep out of the
                   front themes (e.g. "賞与,ボーナス")
"""
import argparse
import json
import os
import sqlite3
import time
import urllib.error
import urllib.request
from datetime import datetime, timedelta
from pathlib import Path

JST = datetime.now().astimezone().tzinfo  # local timezone
DB_PATH = Path(os.environ.get("DB_PATH", Path(__file__).resolve().parent.parent / "data" / "app.db"))
LOG_PATH = Path(__file__).resolve().parent.parent / "logs" / "generate.log"
# Lite models answer reliably on the free tier; full flash models returned
# persistent 503s for digest-sized prompts on 2026-12-10.
MODELS = ["gemini-3.5-flash-lite", "gemini-flash-lite-latest",
          "gemini-3.5-flash"]


def generate(prompt: str, model: str, temperature: float = 0.4) -> str:
    api_key = os.environ.get("GEMINI_API_KEY")
    if not api_key:
        raise RuntimeError("GEMINI_API_KEY is not set")
    url = ("https://generativelanguage.googleapis.com/v1beta/models/"
           f"{model}:generateContent")
    body = json.dumps({
        "contents": [{"parts": [{"text": prompt}]}],
        "generationConfig": {
            "temperature": temperature,
            "responseMimeType": "application/json",
            "maxOutputTokens": 16384,
        },
    }).encode("utf-8")
    request = urllib.request.Request(
        url, data=body, method="POST",
        headers={"Content-Type": "application/json",
                 "x-goog-api-key": api_key},
    )
    with urllib.request.urlopen(request, timeout=300) as resp:
        data = json.loads(resp.read().decode("utf-8"))
    candidates = data.get("candidates") or []
    if not candidates:
        raise RuntimeError(f"no candidates in response: {json.dumps(data)[:500]}")
    parts = candidates[0].get("content", {}).get("parts", [])
    text = "".join(p.get("text", "") for p in parts)
    if not text:
        raise RuntimeError(f"empty text in response: {json.dumps(data)[:500]}")
    return text


def log(msg: str) -> None:
    line = f"{datetime.now(JST).isoformat(timespec='seconds')} {msg}"
    print(line)
    LOG_PATH.parent.mkdir(parents=True, exist_ok=True)
    with LOG_PATH.open("a", encoding="utf-8") as f:
        f.write(line + "\n")


def already_done_today(conn: sqlite3.Connection) -> bool:
    now = datetime.now(JST)
    start = now.replace(hour=4, minute=0, second=0, microsecond=0)
    if now < start:
        start -= timedelta(days=1)
    row = conn.execute(
        "SELECT max(generated_at) FROM theme_digests"
    ).fetchone()
    return bool(row and row[0] and row[0] >= int(start.timestamp() * 1000))


def load_unread(conn: sqlite3.Connection, limit: int = 700):
    rows = conn.execute(
        """
        SELECT a.id, a.title, a.summary, a.published_at, f.name
        FROM articles a JOIN feeds f ON f.id = a.feed_id
        WHERE a.is_read = 0 AND f.enabled = 1
        ORDER BY a.published_at DESC
        """
    ).fetchall()
    # Cap the prompt so one call stays inside the Gemini free tier.
    rows = rows[:limit]
    now_ms = int(time.time() * 1000)
    week_ago = now_ms - 7 * 24 * 3600 * 1000
    lines = []
    for aid, title, summary, published_at, feed in rows:
        title = " ".join((title or "").split())[:120]
        if published_at and published_at >= week_ago and summary:
            summary = " ".join(summary.split())[:80]
            lines.append(f"[{aid}] ({feed}) {title} / {summary}")
        else:
            lines.append(f"[{aid}] ({feed}) {title}")
    return rows, lines


def build_prompt(lines) -> str:
    today = datetime.now(JST).strftime("%Y年%m月%d日")
    exclude = os.environ.get("DIGEST_EXCLUDE", "").strip()
    exclude_line = (f"- {exclude}関係の話題は、前面のテーマとして立てないこと。\n"
                    if exclude else "")
    return f"""あなたはニュース編集者です。以下は{today}朝時点の未読記事一覧です（[数字]は記事ID、括弧内は配信元、新しい順）。
これらを主な5つのテーマに集約してください。

条件:
- テーマは固定カテゴリではなく、記事の内容から動的に作ること。直近48時間の記事を重く見ること。
- 各テーマに絵文字1つとテーマ名、小見出し（2〜3個）、要点の箇条書き（小見出しごとに2〜4個）を付けること。
- 要点は記事タイトルの羅列ではなく、固有名詞と数字を含む具体的な文章にすること。
- 各要点には根拠となる記事IDを1〜3個、articleIds に入れること。IDは一覧に実在するものだけを使うこと。
{exclude_line}- 出力は次のJSONだけ。前置き・説明・コードフェンスは付けないこと。

{{"themes":[{{"emoji":"🤖","name":"テーマ名","groups":[{{"heading":"小見出し","points":[{{"text":"要点の文章","articleIds":[123,456]}}]}}]}}]}}

未読記事一覧:
""" + "\n".join(lines)


def sanitize(themes, valid_ids):
    out = []
    for theme in themes[:5]:
        if not isinstance(theme, dict):
            continue
        name = str(theme.get("name", "")).strip()[:100]
        if not name:
            continue
        emoji = str(theme.get("emoji", "")).strip()[:16] or "📰"
        groups = []
        for group in (theme.get("groups") or [])[:10]:
            if not isinstance(group, dict):
                continue
            heading = str(group.get("heading", "")).strip()[:100]
            if not heading:
                continue
            points = []
            for point in (group.get("points") or [])[:30]:
                if not isinstance(point, dict):
                    continue
                text = str(point.get("text", "")).strip()[:1000]
                ids = []
                for raw in point.get("articleIds") or []:
                    try:
                        aid = int(raw)
                    except (TypeError, ValueError):
                        continue
                    if aid in valid_ids and aid not in ids:
                        ids.append(aid)
                if text and ids:
                    points.append({"text": text, "articleIds": ids[:3]})
            if points:
                groups.append({"heading": heading, "points": points})
        if groups:
            out.append({"emoji": emoji, "name": name, "groups": groups})
    return out


def verify_points(themes, rows_by_id):
    """Second Gemini pass: drop points not supported by their cited
    articles (hallucination check). On any failure, keep the digest
    as-is rather than losing the morning digest entirely."""
    flat = []
    for theme in themes:
        for group in theme["groups"]:
            for point in group["points"]:
                flat.append(point)
    if not flat:
        return themes
    blocks = []
    for i, point in enumerate(flat):
        sources = []
        for aid in point["articleIds"]:
            row = rows_by_id.get(aid)
            if row:
                title = " ".join((row[1] or "").split())[:150]
                summary = " ".join((row[2] or "").split())[:300]
                sources.append(f"  出典[{aid}] {title} / {summary}")
        blocks.append(f"要点{i}: {point['text']}\n" + "\n".join(sources))
    prompt = """あなたは事実確認の担当者です。以下の各要点が、その出典記事の内容だけで裏付けられるか判定してください。

判定基準:
- 要点中の固有名詞・数字・出来事が、出典のタイトルや概要に書かれていない場合は「裏付けなし」。
- 言い換えや要約は問題なし。出典にない推測・因果・評価が混ざっていたら「裏付けなし」。
- 迷ったら「裏付けなし」に倒すこと。

出力は次のJSONだけ。前置き・説明は付けないこと。
{"unsupported":[裏付けなしの要点番号の配列。無ければ空配列]}

""" + "\n\n".join(blocks)
    try:
        text = call_gemini(prompt)
        cleaned = text.strip().strip("`")
        if cleaned.startswith("json"):
            cleaned = cleaned[4:]
        unsupported = set(json.loads(cleaned).get("unsupported") or [])
    except urllib.error.HTTPError as e:
        if e.code == 429:
            raise
        log(f"verification failed ({e!r}), keeping digest unverified")
        return themes
    except Exception as e:
        log(f"verification failed ({e!r}), keeping digest unverified")
        return themes
    unsupported = {i for i in unsupported
                   if isinstance(i, int) and 0 <= i < len(flat)}
    if not unsupported:
        log(f"verification: all {len(flat)} points supported")
        return themes
    for i in sorted(unsupported):
        log(f"verification dropped point {i}: {flat[i]['text'][:80]}")
    drop_ids = {id(flat[i]) for i in unsupported}
    out = []
    for theme in themes:
        groups = []
        for group in theme["groups"]:
            points = [p for p in group["points"] if id(p) not in drop_ids]
            if points:
                groups.append({"heading": group["heading"],
                               "points": points})
        if groups:
            out.append({"emoji": theme["emoji"], "name": theme["name"],
                        "groups": groups})
    log(f"verification: dropped {len(unsupported)} of {len(flat)} points")
    return out


def call_gemini(prompt: str) -> str:
    # 503 is transient overload: retry the same model with pauses.
    # 404 means the model is not served for this key: move to the next.
    # 429 is the free tier limit: stop immediately, never touch billing.
    last_error = None
    for model in MODELS:
        for attempt in range(4):
            try:
                return generate(prompt, model, temperature=0.4)
            except urllib.error.HTTPError as e:
                if e.code == 429:
                    raise
                last_error = e
                if e.code == 404:
                    log(f"model {model} HTTP 404, trying next model")
                    break
                log(f"model {model} HTTP {e.code} attempt {attempt + 1}, waiting 60s")
                time.sleep(60)
            except Exception as e:
                last_error = e
                log(f"model {model} error {e!r} attempt {attempt + 1}, waiting 60s")
                time.sleep(60)
    raise RuntimeError(f"all models failed: {last_error!r}")


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--force", action="store_true",
                        help="ignore the morning window and same-day skip")
    parser.add_argument("--limit", type=int, default=400,
                        help="max unread articles to send")
    args = parser.parse_args()

    if not os.environ.get("GEMINI_API_KEY"):
        log("GEMINI_API_KEY is not set; see README for how to get a free key.")
        return 2

    now = datetime.now(JST)
    if not args.force:
        minutes = now.hour * 60 + now.minute
        if not (5 * 60 + 5 <= minutes <= 5 * 60 + 58):
            return 0

    conn = sqlite3.connect(f"file:{DB_PATH}?mode=ro", uri=True, timeout=10)
    try:
        if not args.force and already_done_today(conn):
            return 0
        rows, lines = load_unread(conn, args.limit)
    finally:
        conn.close()

    if not rows:
        log("no unread articles, skipping")
        return 0

    prompt = build_prompt(lines)
    log(f"generating digest from {len(rows)} unread articles, prompt {len(prompt)} chars")
    data = None
    for attempt in range(2):
        try:
            text = call_gemini(prompt)
        except urllib.error.HTTPError as e:
            if e.code == 429:
                log("Gemini free tier limit (429). Stopping without billing changes.")
                return 3
            raise
        cleaned = text.strip()
        if cleaned.startswith("```"):
            cleaned = cleaned.strip("`")
            if cleaned.startswith("json"):
                cleaned = cleaned[4:]
        try:
            data = json.loads(cleaned)
            break
        except json.JSONDecodeError as exc:
            log(f"JSON parse failed (attempt {attempt + 1}): {exc}")
    if data is None:
        log("giving up: Gemini returned malformed JSON twice")
        return 1
    themes = sanitize(data.get("themes") or [], {r[0] for r in rows})
    if themes:
        try:
            themes = verify_points(themes, {r[0]: r for r in rows})
        except urllib.error.HTTPError as e:
            if e.code == 429:
                # Free tier limit: no more calls, but the digest already
                # generated is saved unverified rather than discarded.
                log("Gemini free tier limit (429) during verification; "
                    "saving digest unverified, no billing changes.")
            else:
                raise
    if not themes:
        log("no valid themes after sanitize, keeping previous digest")
        return 1

    conn = sqlite3.connect(DB_PATH, timeout=10)
    try:
        conn.execute("PRAGMA busy_timeout=10000")
        conn.execute(
            "INSERT INTO theme_digests (themes, article_count, generated_at)"
            " VALUES (?, ?, ?)",
            (json.dumps(themes, ensure_ascii=False), len(rows),
             int(time.time() * 1000)),
        )
        conn.execute(
            "DELETE FROM theme_digests WHERE id NOT IN"
            " (SELECT id FROM theme_digests ORDER BY id DESC LIMIT 5)"
        )
        conn.commit()
    finally:
        conn.close()
    log(f"digest saved: {len(themes)} themes, article_count={len(rows)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
