import { getCollection, type CollectionEntry } from 'astro:content';

const BASE = import.meta.env.BASE_URL.replace(/\/$/, '');

/** Ссылка с учётом подпапки GitHub Pages: u('/games/x/') → '/repo/games/x/' */
export function u(path: string): string {
  if (/^https?:\/\//.test(path)) return path;
  return BASE + (path.startsWith('/') ? path : '/' + path);
}

const dateFmt = new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'long', year: 'numeric' });
const shortFmt = new Intl.DateTimeFormat('ru-RU', { day: '2-digit', month: '2-digit', year: 'numeric' });
export const fmtDate = (d: Date) => dateFmt.format(d);
export const fmtShort = (d: Date) => shortFmt.format(d);

export type Game = CollectionEntry<'games'>;

export async function getGames(): Promise<Game[]> {
  const all = await getCollection('games', (g) => !g.data.draft);
  return all.sort((a, b) => b.data.date.valueOf() - a.data.date.valueOf());
}

/** Комментарий модератора или переводчика: экранируем, ссылки делаем кликабельными.
 *  Переносы строк сохраняет CSS (white-space: pre-line у .note__text). */
export function noteHtml(text: string): string {
  const esc = text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
  return esc.replace(/((?:https?:\/\/|www\.)[^\s<]+|(?:[a-z0-9-]+\.)+(?:ru|com|net|org|io|me|to|xyz|su|рф)\/[^\s<]*)/gi, (m) => {
    const tail = m.match(/[.,;:!?)»]+$/)?.[0] ?? '';
    const url = m.slice(0, m.length - tail.length);
    const href = /^https?:\/\//i.test(url) ? url : `https://${url}`;
    return `<a href="${href}" rel="noopener nofollow" target="_blank">${url}</a>${tail}`;
  });
}

/** Все издатели игры (id): главный первым. */
export const gamePublisherIds = (g: Game) =>
  [...new Set([g.data.publisher?.id, ...(g.data.publishers ?? []).map((p) => p.id)].filter(Boolean) as string[])];
/** Все разработчики игры: главный первым. */
export const gameDevelopers = (g: Game) =>
  [...new Set([g.data.developer, ...(g.data.developers ?? [])].map((d) => d?.trim()).filter(Boolean) as string[])];

/** Все платформы игры: главная первой, потом дополнительные. */
export const gamePlatforms = (g: Game) => [g.data.platform, ...(g.data.platforms ?? []).filter((p) => p !== g.data.platform)];

/** Метка происхождения игры: хоумбрю или неофициальный порт. */
export const ORIGINS = {
  homebrew: { label: 'Хоумбрю', hint: 'Любительская игра, сделанная энтузиастами для старой приставки' },
  port: { label: 'Порт игры', hint: 'Неофициальный перенос игры на другую платформу' },
} as const;

/** Подборки по сериям: опубликованные, по порядку. */
export async function getSeries() {
  const all = await getCollection('series', (s) => !s.data.draft);
  return all.sort((a, b) => a.data.order - b.data.order || a.data.title.localeCompare(b.data.title, 'ru'));
}

export async function getPosts() {
  const all = await getCollection('blog', (p) => !p.data.draft);
  return all.sort((a, b) => b.data.date.valueOf() - a.data.date.valueOf());
}

export async function getLookups() {
  const translators = Object.fromEntries((await getCollection('translators')).map((t) => [t.id, t.data]));
  const publishers = Object.fromEntries((await getCollection('publishers')).map((p) => [p.id, p.data]));
  const moderators = Object.fromEntries((await getCollection('moderators')).map((m) => [m.id, m.data]));
  return { translators, publishers, moderators };
}

export type Translation = Game['data']['translations'][number];

/**
 * Постоянный ключ перевода — к нему привязаны оценки в базе.
 * Складывается из переводчиков (в алфавитном порядке): «puchevachi», «puchevachi+test-translator».
 * Если у игры два перевода от одних и тех же людей — второй получает «#2» (по порядку в админке).
 * Если поменять переводчиков у опубликованного перевода — его оценки начнутся с нуля.
 */
export function translationKeys(list: Translation[]): string[] {
  const seen = new Map<string, number>();
  return list.map((t) => {
    // id сортируем, чтобы порядок переводчиков в анкете не влиял на ключ
    const ids = (list: { id: string }[]) => list.map((x) => x.id).sort().join('+');
    let k = ids(t.translators) || 'perevod';
    if (t.port) k += '>port' + (t.porters.length ? ':' + ids(t.porters) : '');
    const n = (seen.get(k) ?? 0) + 1;
    seen.set(k, n);
    return n > 1 ? `${k}#${n}` : k;
  });
}

/** Читаемое название хоста: https://www.romhacking.net/x → romhacking.net */
export function host(url?: string | null) {
  try {
    return new URL(url!).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
}

/** Склонение: plural(5, ['перевод','перевода','переводов']) */
export function plural(n: number, forms: [string, string, string]) {
  const m10 = n % 10, m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return forms[0];
  if (m10 >= 2 && m10 <= 4 && (m100 < 10 || m100 >= 20)) return forms[1];
  return forms[2];
}

/** Первый абзац markdown без разметки — для превью. */
export function excerpt(md: string | undefined, max = 180) {
  const first = (md ?? '').trim().split(/\n\s*\n/)[0] ?? '';
  const plain = first.replace(/[*_`#>\[\]]/g, '').replace(/\(([^)]*)\)/g, '').trim();
  return plain.length > max ? plain.slice(0, max).replace(/\s+\S*$/, '') + '…' : plain;
}

import { VERDICTS } from '../data/taxonomy';
/** Рекомендация перевода; не выбрана — «Не проверено». */
export const verdictOf = (t: Translation) => t.verdict ?? 'untested';
/** Место при сортировке: «Не проверено» — между «Неплохо» и «Играбельно», «Потрачено» — в самом конце. */
export const verdictLevel = (t: Translation) => VERDICTS[verdictOf(t)].rank;

/** Переводы с постоянными ключами, отсортированные от лучшей рекомендации к худшей. */
export function rankedTranslations(list: Translation[]) {
  const keys = translationKeys(list);
  return list
    .map((t, i) => ({ ...t, key: keys[i] }))
    .sort((a, b) => verdictLevel(b) - verdictLevel(a));
}
