// Связь с базой оценок и комментариев.
// Если в src/config.ts не заполнен Supabase — работает демо-режим в localStorage.
import { BACKEND } from '../config';

export const isDemo = !BACKEND.supabaseUrl || !BACKEND.supabaseAnonKey;

export type Vote = -1 | 0 | 1;
export interface Counts { up: number; mid: number; down: number }
export interface CommentT {
  id: number;
  author: string;
  body: string;
  created_at: string;
  score: number;
  my_vote: -1 | 0 | 1;
  translation: string | null; // ключ перевода, о котором комментарий
  mod_name: string | null; // если написал модератор
}
export interface GameData {
  ratings: Record<string, Counts>; // по ключу перевода
  mine: Record<string, Vote | null>;
  comments: CommentT[];
}

// Ссылки и «рекламные» адреса в комментариях не принимаем
export const LINK_RE =
  /(https?:\/\/|www\.|t\.me\/|\b[a-z0-9-]+\.(ru|com|net|org|io|me|su|xyz|top|info|gg|ly|cc|рф|shop|site|online)\b)/i;

export const ERRORS: Record<string, string> = {
  LINKS: 'Ссылки в комментариях не публикуются — так мы защищаемся от рекламы.',
  RATE: 'Слишком часто. Подождите минуту и попробуйте снова.',
  EMPTY: 'Комментарий слишком короткий.',
  LONG: 'Комментарий слишком длинный — максимум 3000 знаков.',
  DENIED: 'Неверный ключ модератора. Войдите заново на странице /moderator/.',
  LINK: 'Нужна ссылка на перевод, начинающаяся с https://',
  FIELDS: 'Заполните все поля со звёздочкой.',
  COVER: 'Добавьте обложку — картинку игры.',
  NETWORK: 'Не удалось связаться с сервером. Проверьте интернет и попробуйте ещё раз.',
};
export const errorText = (e: unknown) => ERRORS[(e as Error)?.message] ?? ERRORS.NETWORK;

function store<T>(key: string, fallback: T): T {
  try {
    const v = localStorage.getItem(key);
    return v ? (JSON.parse(v) as T) : fallback;
  } catch {
    return fallback;
  }
}
function save(key: string, v: unknown) {
  try {
    if (v === null) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(v));
  } catch {}
}

/** Анонимный id браузера: один голос с одного браузера. */
export function voterId(): string {
  let id = store<string | null>('rp_voter', null);
  if (!id) {
    id = crypto.randomUUID?.() ?? Math.random().toString(36).slice(2) + Date.now().toString(36);
    save('rp_voter', id);
  }
  return id;
}

/** Вход модератора: ключ и имя хранятся в этом браузере. */
export const modAuth = {
  get: () => store<{ key: string; name: string } | null>('rp_mod', null),
  set: (v: { key: string; name: string } | null) => save('rp_mod', v),
};

// ---------- Supabase ----------
async function rpc<T>(fn: string, args: Record<string, unknown>): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${BACKEND.supabaseUrl}/rest/v1/rpc/${fn}`, {
      method: 'POST',
      headers: {
        apikey: BACKEND.supabaseAnonKey,
        // старые anon-ключи (eyJ…) передаются ещё и как токен; новым sb_publishable_ это не нужно
        ...(BACKEND.supabaseAnonKey.startsWith('eyJ') ? { Authorization: `Bearer ${BACKEND.supabaseAnonKey}` } : {}),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(args),
    });
  } catch {
    throw new Error('NETWORK');
  }
  if (!res.ok) {
    const j = await res.json().catch(() => ({}));
    throw new Error(String(j.message || 'NETWORK').replace(/^.*?(LINKS|RATE|EMPTY|LONG|DENIED|LINK|FIELDS|COVER).*$/s, '$1'));
  }
  // действия вроде «принять заявку» или «удалить комментарий» успешны, но ничего не возвращают (пустой ответ)
  const text = await res.text();
  return (text ? JSON.parse(text) : null) as T;
}

// ---------- Демо (только этот браузер) ----------
interface Demo extends GameData { seq: number }
const demoKey = (g: string) => `rp_demo_${g}`;
const zero = (): Counts => ({ up: 0, mid: 0, down: 0 });
function demoGet(g: string, keys: string[] = []): Demo {
  const d = store<Demo>(demoKey(g), { ratings: {}, mine: {}, comments: [], seq: 1 });
  for (const k of keys) {
    d.ratings[k] ??= zero();
    d.mine[k] ??= null;
  }
  return d;
}
const lastPost: number[] = [];

const cache = new Map<string, Promise<GameData>>();

export function loadGame(game: string, keys: string[]): Promise<GameData> {
  if (!cache.has(game)) {
    cache.set(
      game,
      isDemo
        ? Promise.resolve(demoGet(game, keys))
        : rpc<GameData>('get_game', { p_game: game, p_keys: keys, p_voter: voterId() }).then((d) => {
            for (const k of keys) {
              d.ratings[k] ??= zero();
              d.mine[k] ??= null;
            }
            return d;
          }),
    );
  }
  return cache.get(game)!;
}

const slot = (v: Vote): keyof Counts => (v === 1 ? 'up' : v === 0 ? 'mid' : 'down');

export async function rateTranslation(game: string, key: string, value: Vote | null): Promise<{ ratings: Counts; my_rating: Vote | null }> {
  if (!isDemo) return rpc('rate_translation', { p_game: game, p_key: key, p_voter: voterId(), p_value: value });
  const d = demoGet(game, [key]);
  const mine = d.mine[key];
  if (mine !== null && mine !== undefined) d.ratings[key][slot(mine)]--;
  if (value !== null) d.ratings[key][slot(value)]++;
  d.mine[key] = value;
  save(demoKey(game), d);
  return { ratings: d.ratings[key], my_rating: value };
}

export async function addComment(game: string, author: string, body: string, honeypot: string, translation: string | null): Promise<CommentT> {
  body = body.trim();
  author = author.trim().slice(0, 40) || 'Аноним';
  if (body.length < 2) throw new Error('EMPTY');
  if (body.length > 3000) throw new Error('LONG');
  if (LINK_RE.test(body) || LINK_RE.test(author)) throw new Error('LINKS');
  const mod = modAuth.get();
  if (!isDemo)
    return rpc('add_comment', {
      p_game: game, p_voter: voterId(), p_author: author, p_body: body, p_hp: honeypot,
      p_translation: translation, p_mod_key: mod?.key ?? null,
    });
  const now = Date.now();
  while (lastPost.length && now - lastPost[0] > 60_000) lastPost.shift();
  if (lastPost.length >= 3) throw new Error('RATE');
  lastPost.push(now);
  const d = demoGet(game);
  const c: CommentT = {
    id: d.seq++, author: mod ? mod.name : author, body, created_at: new Date().toISOString(),
    score: 0, my_vote: 0, translation, mod_name: mod?.name ?? null,
  };
  d.comments.unshift(c);
  save(demoKey(game), d);
  return c;
}

export async function voteComment(game: string, id: number, value: Vote): Promise<{ score: number; my_vote: Vote }> {
  if (!isDemo) return rpc('vote_comment', { p_comment: id, p_voter: voterId(), p_value: value });
  const d = demoGet(game);
  const c = d.comments.find((x) => x.id === id);
  if (!c) throw new Error('NETWORK');
  c.score += value - c.my_vote;
  c.my_vote = value as -1 | 0 | 1;
  save(demoKey(game), d);
  return { score: c.score, my_vote: c.my_vote };
}

export async function deleteComment(game: string, id: number): Promise<void> {
  if (!isDemo) {
    await rpc('mod_delete_comment', { p_comment: id, p_key: modAuth.get()?.key ?? '' });
    return;
  }
  const d = demoGet(game);
  d.comments = d.comments.filter((x) => x.id !== id);
  save(demoKey(game), d);
}

/** Проверяет ключ, возвращает имя модератора или null. */
export async function checkModKey(key: string): Promise<string | null> {
  if (isDemo) return key ? 'Модератор (демо)' : null;
  return rpc<string | null>('mod_check', { p_key: key });
}

// ---------- Присланные переводы ----------
export interface Submission {
  game: string;
  platform: string;
  translators: string;
  link: string;
  kind: string;
  contact: string;
  comment: string;
  publisher: string;
  developer: string;
  year: number | null;
  alt_titles: string;
  description: string;
  genres: string;
  cover: string; // data:image/jpeg;base64,…
  original_translators?: string; // для порта: чей перевод
  original_url?: string; // для порта: ссылка на оригинальный перевод
}
export interface SubmissionRow extends Omit<Submission, 'cover'> {
  original_translators?: string;
  original_url?: string;
  has_cover?: boolean;
  id: number;
  created_at: string;
  state: 'new' | 'accepted' | 'rejected';
  handled_by: string | null;
}

export async function submitTranslation(s: Submission, honeypot: string): Promise<void> {
  if (s.game.trim().length < 2 || !s.platform || !s.translators.trim() || !s.publisher.trim() || !s.developer.trim() || !s.year) throw new Error('FIELDS');
  if (!/^https?:\/\//i.test(s.link.trim())) throw new Error('LINK');
  if (!s.cover) throw new Error('COVER');
  if (s.kind === 'port' && !s.original_translators?.trim()) throw new Error('FIELDS');
  if (!isDemo) {
    await rpc('submit_translation', {
      p_game: s.game, p_platform: s.platform, p_translators: s.translators, p_link: s.link,
      p_publisher: s.publisher, p_developer: s.developer, p_year: s.year, p_cover: s.cover,
      p_kind: s.kind, p_contact: s.contact, p_comment: s.comment,
      p_alt_titles: s.alt_titles, p_description: s.description, p_genres: s.genres, p_hp: honeypot,
      // поля порта отправляем только для порта — так обычные заявки работают и до update-3.sql
      ...(s.kind === 'port' ? { p_original_translators: s.original_translators ?? '', p_original_url: s.original_url ?? '' } : {}),
    });
    return;
  }
  const list = store<(SubmissionRow & { cover?: string })[]>('rp_demo_submissions', []);
  list.unshift({ ...s, has_cover: true, id: Date.now(), created_at: new Date().toISOString(), state: 'new', handled_by: null });
  save('rp_demo_submissions', list);
}

export async function listSubmissions(): Promise<SubmissionRow[]> {
  if (isDemo) return store<SubmissionRow[]>('rp_demo_submissions', []);
  return rpc('mod_list_submissions', { p_key: modAuth.get()?.key ?? '' });
}

export async function setSubmissionState(id: number, state: SubmissionRow['state']): Promise<void> {
  if (!isDemo) {
    await rpc('mod_set_submission', { p_id: id, p_state: state, p_key: modAuth.get()?.key ?? '' });
    return;
  }
  const list = store<SubmissionRow[]>('rp_demo_submissions', []);
  const row = list.find((x) => x.id === id);
  if (row) {
    row.state = state;
    row.handled_by = modAuth.get()?.name ?? null;
  }
  save('rp_demo_submissions', list);
}

/** Обложка из заявки (в списке её нет — картинки тяжёлые). */
export async function getSubmissionCover(id: number): Promise<string | null> {
  if (isDemo) return store<(SubmissionRow & { cover?: string })[]>('rp_demo_submissions', []).find((x) => x.id === id)?.cover ?? null;
  return rpc('mod_submission_cover', { p_id: id, p_key: modAuth.get()?.key ?? '' });
}

// ---------- Лента активности ----------
export interface ActivityItem {
  kind: 'rate' | 'comment';
  game: string; // id игры или 'translator--<id>'
  value: -1 | 0 | 1 | null;
  author: string | null;
  body: string | null;
  at: string;
}
export async function recentActivity(limit = 14): Promise<ActivityItem[]> {
  if (isDemo) return [];
  return rpc('recent_activity', { p_limit: limit });
}

// ---------- Переводчики ----------
/** Вход переводчика: ключ и его id на сайте хранятся в этом браузере. */
export const trAuth = {
  get: () => store<{ key: string; id: string } | null>('rp_tr', null),
  set: (v: { key: string; id: string } | null) => save('rp_tr', v),
};
export async function checkTranslatorKey(key: string): Promise<string | null> {
  if (isDemo) return null;
  return rpc<string | null>('tr_check', { p_key: key });
}
export type TrEditKind = 'profile' | 'translation';
export async function submitTranslatorEdit(kind: TrEditKind, game: string | null, payload: Record<string, unknown>): Promise<void> {
  await rpc('tr_submit_edit', { p_key: trAuth.get()?.key ?? '', p_kind: kind, p_game: game, p_payload: payload });
}
export interface TrEditRow {
  id: number;
  translator: string;
  kind: TrEditKind;
  game: string | null;
  payload: Record<string, any>;
  has_avatar: boolean;
  state: 'new' | 'accepted' | 'rejected';
  handled_by: string | null;
  created_at: string;
}
export async function listTranslatorEdits(): Promise<TrEditRow[]> {
  if (isDemo) return [];
  return rpc('mod_list_tr_edits', { p_key: modAuth.get()?.key ?? '' });
}
export async function getTranslatorEditAvatar(id: number): Promise<string | null> {
  return rpc('mod_tr_edit_avatar', { p_id: id, p_key: modAuth.get()?.key ?? '' });
}
export async function setTranslatorEditState(id: number, state: TrEditRow['state']): Promise<void> {
  await rpc('mod_set_tr_edit', { p_id: id, p_state: state, p_key: modAuth.get()?.key ?? '' });
}
export async function setTranslatorKey(translator: string, key: string): Promise<void> {
  await rpc('mod_set_translator_key', { p_translator: translator, p_tr_key: key, p_key: modAuth.get()?.key ?? '' });
}

// ---------- Картинки: уменьшить и превратить в строку для отправки ----------
export async function imageToDataUrl(file: Blob, max = 700, quality = 0.85): Promise<string> {
  const img = await createImageBitmap(file);
  const k = Math.min(1, max / Math.max(img.width, img.height));
  const c = document.createElement('canvas');
  c.width = Math.round(img.width * k);
  c.height = Math.round(img.height * k);
  const ctx = c.getContext('2d')!;
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, c.width, c.height);
  ctx.drawImage(img, 0, 0, c.width, c.height);
  return c.toDataURL('image/jpeg', quality);
}
