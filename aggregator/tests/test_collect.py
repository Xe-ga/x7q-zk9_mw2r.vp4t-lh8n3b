import json, sys, unittest
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import collect  # noqa: E402

HERE = Path(__file__).resolve().parent


class TelegramParser(unittest.TestCase):
    def setUp(self):
        self.msgs, self.prev = collect.parse_telegram_page((HERE / "tg_channel_sample.html").read_text("utf-8"))

    def test_messages_found(self):
        self.assertEqual([m["post"] for m in self.msgs], ["testchan/10", "testchan/11"])
        self.assertEqual(self.prev, "/s/testchan?before=10")

    def test_hidden_post(self):
        m = self.msgs[0]
        self.assertTrue(m["hidden"])
        self.assertEqual(m["text"], "")
        self.assertEqual(m["date"], "2026-12-10T17:47:12+00:00")

    def test_full_post(self):
        m = self.msgs[1]
        self.assertIn("Animal Crossing на 3DS!\nВерсия 1.1", m["text"])
        self.assertNotIn("ответ на старый пост", m["text"])
        self.assertIn("https://github.com/someone/patch/releases", m["links"])
        self.assertEqual(m["fwd"], {"name": "Автор Перевода", "url": "https://t.me/author_chan/55"})
        self.assertEqual(m["author"], "Тестовый канал")
        self.assertEqual(m["signer"], "Иван")
        self.assertEqual(m["doc"], "patch_v1.1.xdelta")
        self.assertTrue(m["media"])


class Tags(unittest.TestCase):
    def test_tags(self):
        t = collect.tag_platforms("Порт TMNT на 3DS, перевод нейросетью")
        self.assertIn("3ds", t)
        self.assertIn("kind:port", t)
        self.assertIn("kind:ai", t)
        self.assertNotIn("nds", t)
        self.assertIn("nds", collect.tag_platforms("Перевод для Nintendo DS"))


class Links(unittest.TestCase):
    def test_clean(self):
        got = collect.clean_links([
            "?q=%23перевод_3ds",
            "https://vk.ru/away.php?to=https%3A%2F%2Fdisk.yandex.ru%2Fd%2FFqfX&amp;utf=1",
            "https://github.com/a/b",
            "https://github.com/a/b",
        ])
        self.assertEqual(got, ["https://disk.yandex.ru/d/FqfX", "https://github.com/a/b"])

    def test_hashtag_tag(self):
        self.assertIn("3ds", collect.tag_platforms("Обновление #перевод_3ds"))


class Feed(unittest.TestCase):
    def test_atom(self):
        raw = b"""<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><entry><id>tag:github.com,2008:Repository/1/v1.0.2</id>
        <updated>2026-12-01T10:00:00Z</updated><link rel="alternate" type="text/html" href="https://github.com/a/b/releases/tag/v1.0.2"/>
        <title>v1.0.2</title><content type="html">&lt;p&gt;Fixes &lt;a href="https://x.org/f"&gt;link&lt;/a&gt;&lt;/p&gt;</content><author><name>a</name></author></entry></feed>"""
        it = collect.parse_feed(raw)[0]
        self.assertEqual(it["url"], "https://github.com/a/b/releases/tag/v1.0.2")
        self.assertEqual(collect._strip_html(it["html"]), "Fixes link")
        self.assertEqual(collect._links_in_html(it["html"]), ["https://x.org/f"])


class Boosty(unittest.TestCase):
    def test_blocks(self):
        blocks = [{"type": "text", "content": json.dumps(["Перевод готов", "unstyled", []]), "modificator": ""},
                  {"type": "text", "content": "", "modificator": "BLOCK_END"},
                  {"type": "link", "url": "https://disk.yandex.ru/d/x", "content": json.dumps(["тут", "unstyled", []])}]
        text, links = collect._boosty_text(blocks)
        self.assertTrue(text.startswith("Перевод готов"))
        self.assertEqual(links, ["https://disk.yandex.ru/d/x"])


if __name__ == "__main__":
    unittest.main()
