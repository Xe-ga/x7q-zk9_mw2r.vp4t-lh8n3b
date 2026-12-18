#!/usr/bin/env python3
"""Готовит сырьё для еженедельного дайджеста: посты за последние N дней одним markdown-файлом.

Запуск:  python3 aggregator/digest_input.py --data news-data --days 7 > week.md

Скрипт ничего не решает сам: он группирует посты по источникам, помечает пересылки
и посты, которые уже собраны из первоисточника. Разбор (что за игра, статус, автор)
делается на следующем шаге по правилам из DIGEST.md.
"""
import argparse
import json
import tomllib
from datetime import datetime, timedelta, timezone
from pathlib import Path


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--data", default="news-data")
    ap.add_argument("--config", default=str(Path(__file__).with_name("sources.toml")))
    ap.add_argument("--days", type=int, default=7)
    args = ap.parse_args()

    roles = {s["id"]: s.get("role", "author") for s in tomllib.loads(Path(args.config).read_text("utf-8")).get("source", [])}
    since = datetime.now(timezone.utc) - timedelta(days=args.days)
    posts = []
    for f in sorted((Path(args.data) / "posts").glob("*.jsonl")):
        for line in f.read_text("utf-8").splitlines():
            if line.strip():
                p = json.loads(line)
                if p.get("date") and datetime.fromisoformat(p["date"]) >= since:
                    posts.append(p)
    urls = {p["url"] for p in posts}
    status = json.loads((Path(args.data) / "status.json").read_text("utf-8")) if (Path(args.data) / "status.json").exists() else {}

    print(f"# Сырьё для дайджеста: {since:%d.%m.%Y} – {datetime.now(timezone.utc):%d.%m.%Y}\n")
    broken = {k: v for k, v in status.items() if not v.get("ok")}
    if broken:
        print("## Источники с ошибкой\n")
        for k, v in broken.items():
            print(f"- {k}: {v.get('error')}")
        print()
    by_src = {}
    for p in sorted(posts, key=lambda p: p["date"]):
        by_src.setdefault(p["source"], []).append(p)
    for sid, items in by_src.items():
        print(f"## {items[0]['source_name']} ({sid}, роль: {roles.get(sid, '?')})\n")
        for p in items:
            head = f"### {p['date'][:16].replace('T', ' ')} UTC · {p['url']}"
            print(head)
            if p.get("author"):
                print(f"Автор поста: {p['author']}")
            fwd = p.get("forwarded_from")
            if fwd:
                dup = " (этот первоисточник тоже собран)" if fwd.get("url") in urls else ""
                print(f"Переслано из: {fwd.get('name')} {fwd.get('url') or ''}{dup}")
            if p.get("tags"):
                print("Метки: " + ", ".join(p["tags"]))
            if p.get("text_hidden"):
                print("[текст не виден без входа или поста нет в превью, открыть по ссылке]")
            if p.get("title"):
                print(f"**{p['title']}**")
            if p.get("text"):
                print(p["text"])
            if p.get("links"):
                print("Ссылки: " + " ".join(p["links"]))
            for c in p.get("comments", [])[:20]:
                print(f"> комментарий {c['author']}: {c['text'][:300]}")
            print()


if __name__ == "__main__":
    main()
