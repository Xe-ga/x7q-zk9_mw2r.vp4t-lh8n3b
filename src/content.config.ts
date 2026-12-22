import { defineCollection, reference } from 'astro:content';
import { z } from 'astro/zod';
import { glob } from 'astro/loaders';
import { PLATFORM_SLUGS } from './data/platforms';
import { TRANSLATION_TYPE_KEYS, VERDICT_KEYS, STATUS_KEYS, GAP_KEYS } from './data/taxonomy';

const optUrl = z.url().optional().nullable().or(z.literal(''));
const optText = z.string().optional().nullable();

// Один перевод игры. У игры их может быть несколько; на сайте они идут от лучшей рекомендации к худшей.
const translation = z
  .object({
    type: z.enum(TRANSLATION_TYPE_KEYS),
    status: z.enum(STATUS_KEYS).default('full'), // полный / частичный / в процессе
    updating: z.boolean().default(false), // автор продолжает выпускать правки (можно вместе с «Полный»)
    gaps: z.array(z.enum(GAP_KEYS)).default([]), // что не переведено
    gapsCustom: z.array(z.string()).default([]), // свои отметки: «часть интерфейса», «надписи на картах»
    statusNote: optText, // сноска: «не переведены главы 5–7»
    verdict: z.enum(VERDICT_KEYS).optional().nullable(), // рекомендация модератора; пусто = «Не проверено»
    verdictLabel: optText, // своё название метки: «Через боль», «На любителя»
    verdictNote: optText, // почему такая рекомендация — заменяет стандартное пояснение
    translators: z.array(reference('translators')).default([]), // авторы перевода (у порта — оригинала)
    port: z.boolean().default(false), // это порт чужого перевода на другую платформу/версию
    porters: z.array(reference('translators')).default([]), // кто портировал
    portFrom: optText, // откуда: «с версии для SNES», «с английского фан-патча 1.1»
    originalUrl: optUrl, // ссылка на оригинальный перевод
    sourceUrl: optUrl, // страница переводчика (сайт, форум, его канал)
    download: optUrl, // пост в нашем Telegram-канале
    archiveUrl: optUrl, // ещё одна кнопка скачивания — например, с архива
    archiveLabel: optText, // надпись на ней; пусто — «Скачать с архива»
    authorArchiveUrl: optUrl, // файл на диске самого переводчика — кнопка «Скачать с архива автора»
    moderator: reference('moderators').optional().nullable(),
    moderatorNote: optText,
    translatorNote: optText,
    date: z.coerce.date().optional().nullable(),
  })
  .refine((t) => t.sourceUrl || t.download || t.archiveUrl || t.authorArchiveUrl, {
    message: 'У перевода должна быть хотя бы одна ссылка на скачивание',
  });

// Каждая игра — папка src/content/games/<slug>/ с index.md и обложкой рядом.
const games = defineCollection({
  loader: glob({ pattern: '*/index.md', base: './src/content/games', generateId: ({ entry }) => entry.split('/')[0] }),
  schema: ({ image }) =>
    z.object({
      title: z.string(),
      altTitles: z.array(z.string()).default([]),
      platform: z.enum(PLATFORM_SLUGS), // главная платформа: по ней обложка-заглушка и метка на карточке
      platforms: z.array(z.enum(PLATFORM_SLUGS)).default([]), // где ещё выходила игра с этим переводом
      origin: z.enum(['homebrew', 'port']).optional().nullable(), // хоумбрю или неофициальный порт игры
      publisher: reference('publishers').optional().nullable(), // главный издатель
      publishers: z.array(reference('publishers')).default([]), // остальные издатели
      developer: optText, // главный разработчик
      developers: z.array(z.string()).default([]), // остальные разработчики
      year: z.number().int().min(1970).max(2100).optional().nullable(),
      genres: z.array(z.string()).default([]), // стандартные из GENRES + свои, добавленные модераторами
      cover: image().optional().nullable(),
      translations: z.array(translation).min(1),
      date: z.coerce.date(),
      ours: z.boolean().default(false), // наш проект: первая полоса на главной
      oursTitle: optText, // заголовок на первой полосе; пусто — название игры
      oursText: optText, // пара фраз под ним; пусто — начало описания
      draft: z.boolean().default(false),
    }),
});

const blog = defineCollection({
  loader: glob({ pattern: '*/index.md', base: './src/content/blog', generateId: ({ entry }) => entry.split('/')[0] }),
  schema: ({ image }) =>
    z.object({
      title: z.string(),
      date: z.coerce.date(),
      cover: image().optional().nullable(),
      excerpt: optText,
      draft: z.boolean().default(false),
    }),
});

const translators = defineCollection({
  loader: glob({ pattern: '*.json', base: './src/content/translators' }),
  schema: ({ image }) => z.object({ name: z.string(), url: optUrl, avatar: image().optional().nullable(), bio: optText }), // bio — пара слов о себе
});

const publishers = defineCollection({
  loader: glob({ pattern: '*.json', base: './src/content/publishers' }),
  schema: z.object({ name: z.string() }),
});

// Модератор — markdown-файл: в шапке имя и аватар, ниже — рассказ о себе и о том, как проверяет переводы.
const moderators = defineCollection({
  loader: glob({ pattern: '*.md', base: './src/content/moderators' }),
  schema: ({ image }) =>
    z.object({
      name: z.string(),
      url: optUrl,
      avatar: image().optional().nullable(),
      tagline: optText, // одна строка под именем: «Проверяю JRPG и всё на PC-98»
    }),
});

// Подборка — серия или тема: «The Legend of Zelda», «Покемоны». Файл src/content/collections/<id>.md,
// в шапке название, цвет и список игр по порядку, ниже — пара абзацев о серии.
const series = defineCollection({
  loader: glob({ pattern: '*.md', base: './src/content/collections' }),
  schema: z.object({
    title: z.string(),
    tagline: optText, // одна строка под названием
    color: z.enum(['teal', 'yellow', 'magenta', 'orange', 'sky', 'green', 'red']).default('yellow'),
    icon: optText, // эмблема серии: файл public/icons/series/<icon>.svg (без .svg) или полное имя файла, например <icon>.png
    genres: z.array(z.string()).default([]), // жанры на карточке; пусто — возьмём самые частые у игр подборки
    pattern: z.enum(['dots', 'stripes', 'checker', 'zigzag', 'grid', 'waves', 'stars']).default('dots'), // узор фона
    games: z.array(reference('games')).min(1),
    featured: reference('games').optional().nullable(), // главная игра серии — её обложка на переднем плане
    order: z.number().default(100), // меньше — раньше в списке и на главной
    draft: z.boolean().default(false),
  }),
});

// Выпуск журнала: папка src/content/issues/<номер>/index.md (+ картинки рядом).
// Текст делится на страницы строкой из трёх дефисов (---). Обложку журнал рисует сам.
const issues = defineCollection({
  loader: glob({ pattern: '*/index.md', base: './src/content/issues', generateId: ({ entry }) => entry.split('/')[0] }),
  schema: ({ image }) =>
    z.object({
      number: z.number().int().min(1),
      title: z.string(), // главная тема номера — крупно на обложке
      date: z.coerce.date(),
      cover: image().optional().nullable(), // картинка на обложку; нет — возьмём обложку первой игры из ::game
      color: z.enum(['teal', 'yellow', 'magenta', 'orange', 'sky', 'green']).default('magenta'),
      headlines: z.array(z.string()).default([]), // анонсы на обложке
      draft: z.boolean().default(false),
    }),
});

export const collections = { games, blog, translators, publishers, moderators, series, issues };
