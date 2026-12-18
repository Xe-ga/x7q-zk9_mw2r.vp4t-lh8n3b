#!/usr/bin/env python3
"""Сборщик новостей для дайджеста Руспача.

Обходит источники из sources.toml и дописывает новые посты в папку данных:

    <data>/posts/YYYY-MM.jsonl   одна строка = один пост (формат описан в README.md)
    <data>/seen.json             какие посты уже собраны (чтобы не дублировать)
    <data>/status.json           результат последней проверки каждого источника

Только стандартная библиотека Python 3.11+, без внешних пакетов.

Запуск:  python3 aggregator/collect.py --config aggregator/sources.toml --data news-data
"""
from __future__ import annotations

import argparse
import html
import json
import os
import re
import sys
import time
import tomllib
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from datetime import datetime, timedelta, timezone
from html.parser import HTMLParser
from pathlib import Path

USER_AGENT = "Mozilla/5.0 (compatible; RuspatchNewsCollector/1.0; +https://github.com)"
TIMEOUT = 30
SEEN_LIMIT = 3000  # сколько последних id помнить на каждый источник


# ---------------------------------------------------------------- сеть

def http_get(url: str, *, accept: str = "*/*") -> bytes:
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, "Accept": accept,
                                               "Accept-Language": "ru,en;q=0.8"})
    last_err: Exception | None = None
    for attempt in range(3):
        try:
            with urllib.request.urlopen(req, timeout=TIMEOUT) as resp:
                return resp.read()
        except urllib.error.HTTPError as e:
            last_err = e
            if e.code in (429, 500, 502, 503, 504):
                time.sleep(3 * (attempt + 1))
                continue
            raise
        except (urllib.error.URLError, TimeoutError) as e:
            last_err = e
            time.sleep(3 * (attempt + 1))
    assert last_err is not None
    raise last_err


def http_json(url: str) -> dict:
    return json.loads(http_get(url, accept="application/json").decode("utf-8"))


def now_iso() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat()


def to_iso(ts: float | int | str | None) -> str | None:
    if ts is None or ts == "":
        return None
    if isinstance(ts, (int, float)):
        return datetime.fromtimestamp(ts, timezone.utc).replace(microsecond=0).isoformat()
    try:
        return datetime.fromisoformat(ts.replace("Z", "+00:00")).astimezone(timezone.utc).replace(
            microsecond=0).isoformat()
    except ValueError:
        try:
            from email.utils import parsedate_to_datetime
            return parsedate_to_datetime(ts).astimezone(timezone.utc).replace(microsecond=0).isoformat()
        except (TypeError, ValueError):
            return None


def make_post(src: dict, *, pid: str, url: str, date: str | None, text: str,
              title: str = "", author: str = "", links: list[str] | None = None,
              forwarded_from: dict | None = None, has_media: bool = False,
              text_hidden: bool = False, extra: dict | None = None) -> dict:
    post = {
        "id": f"{src['type']}:{pid}",
        "source": src["id"],
        "source_name": src.get("name", src["id"]),
        "source_type": src["type"],
        "url": url,
        "date": date,
        "author": author or src.get("author", ""),
        "title": title.strip(),
        "text": text.strip(),
        "links": clean_links(links or []),
        "forwarded_from": forwarded_from,
        "has_media": has_media,
        "text_hidden": text_hidden,
        "tags": tag_platforms(f"{title}\n{text}"),
        "collected_at": now_iso(),
    }
    if extra:
        post.update(extra)
    return post


def clean_links(links: list[str]) -> list[str]:
    """Только полные http(s)-ссылки; редиректы ВК (away.php) разворачиваются в настоящий адрес."""
    out = []
    for l in links:
        l = html.unescape(html.unescape(l.strip())).rstrip(".,);»")
        if not l.startswith(("http://", "https://")):
            continue  # ссылки на хэштеги и прочие относительные
        u = urllib.parse.urlparse(l)
        if u.netloc.endswith(("vk.com", "vk.ru")) and u.path == "/away.php":
            to = urllib.parse.parse_qs(u.query).get("to")
            if to:
                l = to[0]
        if l not in out:
            out.append(l)
    return out


# ---------------------------------------------------------------- метки платформ

PLATFORM_PATTERNS = {
    "3ds": r"\b(n?3ds|3дс|new 3ds)\b",
    "nds": r"\b(nds|nintendo ds|dsi|ндс)\b|(?<![\w3])ds(?!\w)",
    "gba": r"\b(gba|game boy advance)\b",
    "gb": r"\b(gbc|game boy color|game ?boy)\b",
    "psp": r"\bpsp\b",
    "vita": r"\b(ps ?vita|vita)\b",
    "switch": r"\b(switch|свитч)\b",
    "wii": r"\bwii\b(?! ?u)",
    "wiiu": r"\bwii ?u\b",
    "nes": r"\b(nes|famicom|денди|dendy)\b",
    "snes": r"\b(snes|super nintendo|super famicom)\b",
    "n64": r"\b(n64|nintendo 64)\b",
    "ps1": r"\b(ps1|psx|playstation 1)\b",
    "ps2": r"\bps2\b",
}
KIND_PATTERNS = {
    "translation": r"перев[оеё]д|локализац|русификац|translation",
    "port": r"\bпорт\b|\bпорта\b|\bпорты\b|портирова|\bport\b",
    "romhack": r"ромхак|romhack|rom hack",
    "homebrew": r"хоумбр|homebrew",
    "ai": r"нейро|нейросет|chatgpt|gpt|deepseek|машинн\w* перев|\bии\b|\bai\b",
}


def tag_platforms(text: str) -> list[str]:
    t = re.sub(r"[_#]", " ", text.lower())  # «#перевод_3ds» → «перевод 3ds»
    tags = [k for k, p in PLATFORM_PATTERNS.items() if re.search(p, t)]
    tags += [f"kind:{k}" for k, p in KIND_PATTERNS.items() if re.search(p, t)]
    return tags


# ---------------------------------------------------------------- Telegram (публичный канал)

class _TgParser(HTMLParser):
    """Разбирает страницу https://t.me/s/<канал> (веб-превью публичного канала)."""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.messages: list[dict] = []
        self.cur: dict | None = None
        self.depth = 0          # глубина вложенности внутри текущего сообщения
        self.msg_depth = 0
        self.capture: str | None = None   # какое поле сейчас пишем
        self.capture_depth = 0
        self.buf: list[str] = []
        self.before_link: str | None = None

    @staticmethod
    def _cls(attrs: dict) -> str:
        return f" {attrs.get('class') or ''} "

    def handle_starttag(self, tag, attrs_list):
        attrs = dict(attrs_list)
        cls = self._cls(attrs)
        if tag == "link" and attrs.get("rel") == "prev" and attrs.get("href"):
            self.before_link = attrs["href"]
        if self.cur is None:
            if tag == "div" and " tgme_widget_message " in cls and attrs.get("data-post"):
                self.cur = {"post": attrs["data-post"], "text": "", "links": [], "fwd": None,
                            "date": None, "author": "", "media": False, "hidden": False,
                            "doc": "", "signer": ""}
                self.depth = 1
            return
        if tag not in ("br", "img", "meta", "link", "input", "hr", "wbr", "source"):
            self.depth += 1
        cur = self.cur
        if self.capture:
            if tag == "br":
                self.buf.append("\n")
            if tag == "a" and attrs.get("href"):
                cur["links"].append(attrs["href"])
            if tag not in ("br", "img", "wbr"):
                self.capture_depth += 1
            return
        if " js-message_text " in cls and " tgme_widget_message_text " in cls:
            self._start("text")
        elif tag == "a" and " tgme_widget_message_forwarded_from_name " in cls:
            cur["fwd"] = {"name": "", "url": attrs.get("href")}
            self._start("fwd")
        elif tag == "span" and " tgme_widget_message_forwarded_from_name " in cls:
            cur["fwd"] = {"name": "", "url": None}
            self._start("fwd")
        elif " tgme_widget_message_owner_name " in cls:
            self._start("author")
        elif " tgme_widget_message_from_author " in cls:
            self._start("signer")
        elif " tgme_widget_message_document_title " in cls:
            self._start("doc")
        elif tag == "a" and " tgme_widget_message_link_preview " in cls and attrs.get("href"):
            cur["links"].append(attrs["href"])
        elif tag == "a" and " tgme_widget_message_document_wrap " in cls and attrs.get("href"):
            cur["links"].append(attrs["href"])
        elif tag == "time" and attrs.get("datetime") and cur["date"] is None:
            cur["date"] = attrs["datetime"]
        elif ("tgme_widget_message_photo" in cls or "tgme_widget_message_video" in cls
              or "tgme_widget_message_document" in cls or "tgme_widget_message_roundvideo" in cls):
            cur["media"] = True
        if " message_media_not_supported " in cls or "media_not_supported" in cls:
            cur["hidden"] = True
            cur["media"] = True

    def handle_startendtag(self, tag, attrs_list):
        # <br/> и подобные: только открывающий тег, без закрывающего
        self.handle_starttag(tag, attrs_list)
        if tag not in ("br", "img", "meta", "link", "input", "hr", "wbr", "source"):
            self.handle_endtag(tag)

    def _start(self, field: str) -> None:
        self.capture = field
        self.capture_depth = 1
        self.buf = []

    def handle_endtag(self, tag):
        if self.cur is None:
            return
        if self.capture:
            self.capture_depth -= 1
            if self.capture_depth == 0:
                value = "".join(self.buf)
                if self.capture == "text":
                    self.cur["text"] = value
                elif self.capture == "fwd":
                    self.cur["fwd"]["name"] = value.strip()
                elif self.capture == "author":
                    self.cur["author"] = self.cur["author"] or value.strip()
                elif self.capture == "signer":
                    self.cur["signer"] = value.strip()
                elif self.capture == "doc":
                    self.cur["doc"] = value.strip()
                self.capture = None
        self.depth -= 1
        if self.depth <= 0:
            self.messages.append(self.cur)
            self.cur = None

    def handle_data(self, data):
        if self.cur is not None and self.capture:
            self.buf.append(data)


def parse_telegram_page(page: str) -> tuple[list[dict], str | None]:
    p = _TgParser()
    p.feed(page)
    return p.messages, p.before_link


def fetch_telegram(src: dict, since: datetime, seen: set[str]) -> list[dict]:
    channel = src["channel"].lstrip("@")
    max_pages = int(src.get("max_pages", 5))
    url = f"https://t.me/s/{channel}"
    out: list[dict] = []
    pages = 0
    while url and pages < max_pages:
        page = http_get(url, accept="text/html").decode("utf-8", "replace")
        pages += 1
        msgs, _ = parse_telegram_page(page)
        if not msgs:
            if pages == 1:
                raise RuntimeError("на странице нет сообщений: возможно, это группа без публичного превью")
            break
        oldest_id = None
        stop = False
        for m in msgs:
            post_path = m["post"]  # "channel/123"
            num = post_path.rsplit("/", 1)[-1]
            oldest_id = num if oldest_id is None or int(num) < int(oldest_id) else oldest_id
            date = to_iso(m["date"])
            if date and datetime.fromisoformat(date) < since:
                stop = True
                continue
            pid = post_path
            if f"telegram:{pid}" in seen:
                continue
            text = html.unescape(m["text"])
            if m["doc"]:
                text = (text + f"\n[файл: {m['doc']}]").strip()
            fwd = None
            if m["fwd"]:
                fwd = {"name": m["fwd"]["name"], "url": m["fwd"]["url"]}
            links = [l for l in m["links"] if not l.startswith("tg://")]
            out.append(make_post(src, pid=pid, url=f"https://t.me/{post_path}", date=date,
                                 text=text, author=m["signer"] or m["author"] or src.get("name", channel),
                                 links=links, forwarded_from=fwd, has_media=m["media"],
                                 text_hidden=m["hidden"] and not text))
        if stop or oldest_id is None or int(oldest_id) <= 1:
            break
        url = f"https://t.me/s/{channel}?before={oldest_id}"
        time.sleep(1.5)
    return out


# ---------------------------------------------------------------- Telegram-группы через бота

def fetch_telegram_bot(src: dict, since: datetime, seen: set[str], state: dict) -> list[dict]:
    """Сообщения из групп, куда добавлен бот (токен в секрете TG_BOT_TOKEN).

    Бот видит только то, что пришло после его добавления, и Telegram хранит
    необработанные обновления около суток, поэтому сборщик должен запускаться
    хотя бы раз в 12 часов. У бота нужно выключить Privacy mode в @BotFather,
    иначе он видит только команды.
    """
    token = os.environ.get("TG_BOT_TOKEN")
    if not token:
        raise RuntimeError("нет секрета TG_BOT_TOKEN, источник пропущен")
    chats = {str(c).lstrip("@").lower() for c in src.get("chats", [])}
    offset = state.get("tg_bot_offset", 0)
    data = http_json(f"https://api.telegram.org/bot{token}/getUpdates?offset={offset}&timeout=0"
                     f"&allowed_updates=%5B%22message%22%2C%22channel_post%22%5D")
    out = []
    for upd in data.get("result", []):
        state["tg_bot_offset"] = upd["update_id"] + 1
        msg = upd.get("message") or upd.get("channel_post")
        if not msg:
            continue
        chat = msg.get("chat", {})
        uname = (chat.get("username") or str(chat.get("id"))).lower()
        if chats and uname not in chats and str(chat.get("id")) not in chats:
            continue
        text = msg.get("text") or msg.get("caption") or ""
        pid = f"{uname}/{msg['message_id']}"
        if f"telegram_bot:{pid}" in seen:
            continue
        frm = msg.get("from", {})
        author = " ".join(x for x in (frm.get("first_name"), frm.get("last_name")) if x)
        if frm.get("username"):
            author = f"{author} (@{frm['username']})".strip()
        links = [e.get("url") for e in (msg.get("entities") or []) + (msg.get("caption_entities") or [])
                 if e.get("type") == "text_link" and e.get("url")]
        links += re.findall(r"https?://\S+", text)
        url = f"https://t.me/{chat['username']}/{msg['message_id']}" if chat.get("username") else ""
        fwd = None
        if msg.get("forward_origin"):
            fo = msg["forward_origin"]
            ch = fo.get("chat") or {}
            name = ch.get("title") or (fo.get("sender_user") or {}).get("first_name") or fo.get("sender_user_name", "")
            furl = f"https://t.me/{ch['username']}/{fo.get('message_id')}" if ch.get("username") else None
            fwd = {"name": name, "url": furl}
        if msg.get("document"):
            text = (text + f"\n[файл: {msg['document'].get('file_name', '')}]").strip()
        out.append(make_post(src, pid=pid, url=url, date=to_iso(msg.get("date")), text=text,
                             author=author, links=links, forwarded_from=fwd,
                             has_media=any(k in msg for k in ("photo", "video", "document")),
                             extra={"chat_title": chat.get("title", "")}))
    return out


# ---------------------------------------------------------------- RSS / Atom / GitHub

ATOM = "{http://www.w3.org/2005/Atom}"


def _strip_html(s: str) -> str:
    s = re.sub(r"<br\s*/?>|</p>|</li>|</h\d>", "\n", s, flags=re.I)
    s = re.sub(r"<[^>]+>", "", s)
    return re.sub(r"\n{3,}", "\n\n", html.unescape(s)).strip()


def _links_in_html(s: str) -> list[str]:
    return re.findall(r'href="(https?://[^"]+)"', s)


def parse_feed(raw: bytes) -> list[dict]:
    root = ET.fromstring(raw)
    items = []
    if root.tag == f"{ATOM}feed":
        for e in root.findall(f"{ATOM}entry"):
            link = ""
            for l in e.findall(f"{ATOM}link"):
                if l.get("rel", "alternate") == "alternate":
                    link = l.get("href", "")
            content = (e.findtext(f"{ATOM}content") or e.findtext(f"{ATOM}summary") or "")
            author = e.findtext(f"{ATOM}author/{ATOM}name") or ""
            items.append({"id": e.findtext(f"{ATOM}id") or link, "url": link,
                          "title": e.findtext(f"{ATOM}title") or "",
                          "date": e.findtext(f"{ATOM}updated") or e.findtext(f"{ATOM}published"),
                          "html": content, "author": author})
    else:
        for e in root.iter("item"):
            content = e.findtext("{http://purl.org/rss/1.0/modules/content/}encoded") or e.findtext("description") or ""
            items.append({"id": e.findtext("guid") or e.findtext("link") or "", "url": e.findtext("link") or "",
                          "title": e.findtext("title") or "", "date": e.findtext("pubDate"),
                          "html": content, "author": e.findtext("author")
                          or e.findtext("{http://purl.org/dc/elements/1.1/}creator") or ""})
    return items


def fetch_feed(src: dict, since: datetime, seen: set[str]) -> list[dict]:
    if src["type"] == "github_releases":
        url = f"https://github.com/{src['repo']}/releases.atom"
    elif src["type"] == "github_commits":
        url = f"https://github.com/{src['repo']}/commits/{src.get('branch', 'main')}.atom"
    else:
        url = src["url"]
    out = []
    for it in parse_feed(http_get(url, accept="application/atom+xml, application/rss+xml, */*")):
        date = to_iso(it["date"])
        if date and datetime.fromisoformat(date) < since:
            continue
        pid = f"{src['id']}/{it['id']}"
        if f"{src['type']}:{pid}" in seen:
            continue
        out.append(make_post(src, pid=pid, url=it["url"], date=date, title=it["title"],
                             text=_strip_html(it["html"]), author=it["author"],
                             links=_links_in_html(it["html"])))
    return out


# ---------------------------------------------------------------- ВКонтакте (официальный API)

VK_API = "https://api.vk.com/method/"
VK_VERSION = "5.199"


def _vk(method: str, **params) -> dict:
    token = os.environ.get("VK_TOKEN")
    if not token:
        raise RuntimeError("нет секрета VK_TOKEN, источник пропущен")
    params.update(access_token=token, v=VK_VERSION)
    data = http_json(VK_API + method + "?" + urllib.parse.urlencode(params))
    if "error" in data:
        raise RuntimeError(f"VK {method}: {data['error'].get('error_msg')}")
    time.sleep(0.4)  # лимит ВК: не больше 3 запросов в секунду
    return data["response"]


def _vk_attachments(atts: list[dict]) -> tuple[list[str], bool, str]:
    links, media, extra = [], False, []
    for a in atts or []:
        t = a.get("type")
        obj = a.get(t, {})
        if t == "link":
            links.append(obj.get("url", ""))
        elif t == "doc":
            extra.append(f"[файл: {obj.get('title', '')}]")
            if obj.get("url"):
                links.append(obj["url"])
        elif t in ("photo", "video", "audio"):
            media = True
    return [l for l in links if l], media, "\n".join(extra)


def fetch_vk_wall(src: dict, since: datetime, seen: set[str]) -> list[dict]:
    params = {"count": int(src.get("count", 30)), "extended": 1}
    if "owner_id" in src:
        params["owner_id"] = src["owner_id"]
    else:
        params["domain"] = src["domain"]
    resp = _vk("wall.get", **params)
    names = {}
    for g in resp.get("groups", []):
        names[-g["id"]] = (g.get("name", ""), g.get("screen_name", ""))
    for u in resp.get("profiles", []):
        names[u["id"]] = (f"{u.get('first_name', '')} {u.get('last_name', '')}".strip(), u.get("screen_name", ""))
    out = []
    for it in resp.get("items", []):
        date = to_iso(it.get("date"))
        if date and datetime.fromisoformat(date) < since:
            continue  # закреплённый пост может быть старым, поэтому не прерываем цикл
        pid = f"{it['owner_id']}_{it['id']}"
        if f"vk:{pid}" in seen:
            continue
        text = it.get("text", "")
        links, media, extra = _vk_attachments(it.get("attachments"))
        fwd = None
        if it.get("copy_history"):
            orig = it["copy_history"][0]
            o_links, o_media, o_extra = _vk_attachments(orig.get("attachments"))
            links += o_links
            media = media or o_media
            text = (text + "\n\n[репост]\n" + orig.get("text", "") + "\n" + o_extra).strip()
            oname = names.get(orig["owner_id"], ("", ""))[0]
            fwd = {"name": oname, "url": f"https://vk.ru/wall{orig['owner_id']}_{orig['id']}"}
        text = (text + "\n" + extra).strip()
        links += re.findall(r"https?://\S+", text)
        signer = names.get(it.get("signer_id"), ("", ""))[0] if it.get("signer_id") else ""
        post = make_post(src, pid=pid, url=f"https://vk.ru/wall{pid}", date=date, text=text,
                         author=signer or names.get(it["owner_id"], (src.get("name", ""), ""))[0],
                         links=links, forwarded_from=fwd, has_media=media)
        if src.get("comments") and it.get("comments", {}).get("count"):
            try:
                c = _vk("wall.getComments", owner_id=it["owner_id"], post_id=it["id"], count=50,
                        sort="asc", extended=1)
                cnames = {u["id"]: f"{u.get('first_name', '')} {u.get('last_name', '')}".strip()
                          for u in c.get("profiles", [])}
                cnames.update({-g["id"]: g.get("name", "") for g in c.get("groups", [])})
                post["comments"] = [{"author": cnames.get(x.get("from_id"), ""), "date": to_iso(x.get("date")),
                                     "text": x.get("text", "")} for x in c.get("items", []) if x.get("text")]
            except Exception as e:  # комментарии необязательны
                post["comments_error"] = str(e)
        out.append(post)
    return out


def fetch_vk_topic(src: dict, since: datetime, seen: set[str]) -> list[dict]:
    """Обсуждение в группе ВК (vk.ru/topic-<group>_<topic>): новые сообщения темы."""
    resp = _vk("board.getComments", group_id=abs(int(src["group_id"])), topic_id=int(src["topic_id"]),
               count=int(src.get("count", 50)), sort="desc", extended=1)
    names = {u["id"]: f"{u.get('first_name', '')} {u.get('last_name', '')}".strip() for u in resp.get("profiles", [])}
    names.update({-g["id"]: g.get("name", "") for g in resp.get("groups", [])})
    out = []
    for it in resp.get("items", []):
        date = to_iso(it.get("date"))
        if date and datetime.fromisoformat(date) < since:
            continue
        pid = f"{src['group_id']}_{src['topic_id']}/{it['id']}"
        if f"vk_topic:{pid}" in seen:
            continue
        links, media, extra = _vk_attachments(it.get("attachments"))
        text = (it.get("text", "") + "\n" + extra).strip()
        out.append(make_post(src, pid=pid,
                             url=f"https://vk.ru/topic-{abs(int(src['group_id']))}_{src['topic_id']}?post={it['id']}",
                             date=date, text=text, author=names.get(it.get("from_id"), ""),
                             links=links + re.findall(r"https?://\S+", text), has_media=media))
    return out


# ---------------------------------------------------------------- Boosty (публичные посты, без входа)

def _boosty_text(blocks: list[dict]) -> tuple[str, list[str]]:
    parts, links = [], []
    for b in blocks or []:
        t = b.get("type")
        if t == "text" and b.get("content"):
            try:
                parts.append(json.loads(b["content"])[0])
            except (ValueError, IndexError, TypeError):
                pass
        elif t == "link":
            if b.get("url"):
                links.append(b["url"])
            try:
                parts.append(json.loads(b.get("content") or "[]")[0])
            except (ValueError, IndexError, TypeError):
                pass
        if b.get("modificator") == "BLOCK_END":
            parts.append("\n")
    return "".join(parts).strip(), links


def fetch_boosty(src: dict, since: datetime, seen: set[str]) -> list[dict]:
    blog = src["blog"]
    resp = http_json(f"https://api.boosty.to/v1/blog/{urllib.parse.quote(blog)}/post/?limit={int(src.get('count', 20))}")
    out = []
    for it in resp.get("data", []):
        date = to_iso(it.get("publishTime") or it.get("createdAt"))
        if date and datetime.fromisoformat(date) < since:
            continue
        pid = f"{blog}/{it['id']}"
        if f"boosty:{pid}" in seen:
            continue
        text, links = _boosty_text(it.get("data") or [])
        paid = not it.get("hasAccess", True)
        if not text:
            text, links2 = _boosty_text(it.get("teaser") or [])
            links += links2
        out.append(make_post(src, pid=pid, url=f"https://boosty.to/{blog}/posts/{it['id']}", date=date,
                             title=it.get("title", ""), text=text, author=src.get("name", blog),
                             links=links, text_hidden=paid and not text,
                             extra={"paid_only": paid}))
    return out


# ---------------------------------------------------------------- основная часть

FETCHERS = {
    "telegram": fetch_telegram,
    "rss": fetch_feed,
    "github_releases": fetch_feed,
    "github_commits": fetch_feed,
    "vk": fetch_vk_wall,
    "vk_topic": fetch_vk_topic,
    "boosty": fetch_boosty,
}


def load_json(path: Path, default):
    if path.exists():
        return json.loads(path.read_text("utf-8"))
    return default


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--config", default=str(Path(__file__).with_name("sources.toml")))
    ap.add_argument("--data", default="news-data")
    ap.add_argument("--only", help="собрать только источник с этим id")
    args = ap.parse_args()

    cfg = tomllib.loads(Path(args.config).read_text("utf-8"))
    settings = cfg.get("settings", {})
    first_days = int(settings.get("first_run_days", 30))
    overlap_days = int(settings.get("recheck_days", 3))

    data = Path(args.data)
    (data / "posts").mkdir(parents=True, exist_ok=True)
    seen_all: dict[str, list[str]] = load_json(data / "seen.json", {})
    status: dict = load_json(data / "status.json", {})
    state: dict = load_json(data / "state.json", {})

    new_posts: list[dict] = []
    for src in cfg.get("source", []):
        if src.get("enabled", True) is False:
            continue
        if args.only and src["id"] != args.only:
            continue
        sid = src["id"]
        prev = status.get(sid, {})
        last_ok = prev.get("last_ok")
        since = (datetime.fromisoformat(last_ok) - timedelta(days=overlap_days)) if last_ok else \
            datetime.now(timezone.utc) - timedelta(days=first_days)
        seen = set(seen_all.get(sid, []))
        try:
            if src["type"] == "telegram_bot":
                posts = fetch_telegram_bot(src, since, seen, state)
            else:
                posts = FETCHERS[src["type"]](src, since, seen)
            status[sid] = {"type": src["type"], "last_check": now_iso(), "last_ok": now_iso(),
                           "ok": True, "new": len(posts), "error": None}
            ids = seen_all.get(sid, []) + [p["id"] for p in posts]
            seen_all[sid] = ids[-SEEN_LIMIT:]
            new_posts += posts
            print(f"[ok]    {sid}: новых постов {len(posts)}")
        except Exception as e:  # один сломанный источник не останавливает остальные
            status[sid] = {**prev, "type": src["type"], "last_check": now_iso(), "ok": False,
                           "new": 0, "error": f"{type(e).__name__}: {e}"}
            print(f"[error] {sid}: {type(e).__name__}: {e}", file=sys.stderr)

    by_month: dict[str, list[dict]] = {}
    for p in sorted(new_posts, key=lambda p: p["date"] or ""):
        month = (p["date"] or p["collected_at"])[:7]
        by_month.setdefault(month, []).append(p)
    for month, posts in by_month.items():
        with (data / "posts" / f"{month}.jsonl").open("a", encoding="utf-8") as f:
            for p in posts:
                f.write(json.dumps(p, ensure_ascii=False) + "\n")

    (data / "seen.json").write_text(json.dumps(seen_all, ensure_ascii=False, indent=1), "utf-8")
    (data / "status.json").write_text(json.dumps(status, ensure_ascii=False, indent=2), "utf-8")
    (data / "state.json").write_text(json.dumps(state, ensure_ascii=False, indent=2), "utf-8")
    print(f"Итого новых постов: {len(new_posts)}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
