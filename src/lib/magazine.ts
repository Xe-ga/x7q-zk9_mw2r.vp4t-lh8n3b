// Сборка выпуска журнала: markdown → страницы HTML.
// Страницы разделяются строкой «---». Особые строки (каждая — отдельным абзацем):
//   ::game <id>            — «досье» игры: обложка на кнопке, название, платформа, переводчики, оценка
//   ::games <id> <id> ...  — полоска маленьких обложек со ссылками
//   ::stamp Текст          — штамп-наклейка поверх страницы
//   ::band Текст           — шахматная лента-заголовок рубрики
import { marked } from 'marked';
import { getImage } from 'astro:assets';
import { getEntry, type CollectionEntry } from 'astro:content';
import type { ImageMetadata } from 'astro';
import { getLookups, rankedTranslations, verdictOf, u } from './util';
import { PLATFORM_BY_SLUG } from '../data/platforms';
import { TRANSLATION_TYPES, VERDICTS } from '../data/taxonomy';

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

// картинки, лежащие рядом с выпусками: ./photo.jpg в тексте
const localImages = import.meta.glob<{ default: ImageMetadata }>('/src/content/issues/*/*.{jpg,jpeg,png,webp,gif}', { eager: true });

async function coverOf(game: CollectionEntry<'games'>, width = 360) {
  return game.data.cover ? (await getImage({ src: game.data.cover, width, format: 'webp' })).src : null;
}

async function dossier(id: string, n: number) {
  const g = await getEntry('games', id);
  if (!g) return `<p class="mz-miss">Игра «${esc(id)}» не найдена</p>`;
  const { translators } = await getLookups();
  const best = rankedTranslations(g.data.translations)[0];
  const who = [...new Set(g.data.translations.flatMap((t) => t.translators.map((x) => translators[x.id]?.name ?? x.id)))];
  const v = VERDICTS[verdictOf(best)];
  const src = await coverOf(g);
  const p = PLATFORM_BY_SLUG[g.data.platform];
  return `<a class="mz-dossier" href="${u(`/games/${g.id}/`)}">
    <span class="mz-dossier__photo">${src ? `<img src="${src}" alt="">` : ''}<i class="mz-pin"></i></span>
    <span class="mz-dossier__no">№${String(n).padStart(3, '0')}</span>
    <span class="mz-dossier__name">${esc(g.data.title)}</span>
    <span class="mz-dossier__rows">
      <span><b>Платформа</b>${esc(p?.name ?? g.data.platform)}${g.data.year ? `, ${g.data.year}` : ''}</span>
      <span><b>Перевод</b>${esc(who.join(', ') || 'автор неизвестен')}</span>
      <span><b>Тип</b>${esc(TRANSLATION_TYPES[best.type].label)}</span>
      <span><b>Оценка</b>${esc((best.verdict && best.verdict !== 'untested' && best.verdictLabel) || v.label)}</span>
    </span>
  </a>`;
}

async function strip(ids: string[]) {
  const items = await Promise.all(
    ids.map(async (id) => {
      const g = await getEntry('games', id);
      if (!g) return '';
      const src = await coverOf(g, 200);
      return `<a class="mz-strip__item" href="${u(`/games/${g.id}/`)}">${src ? `<img src="${src}" alt="">` : ''}<span>${esc(g.data.title)}</span></a>`;
    }),
  );
  return `<div class="mz-strip">${items.join('')}</div>`;
}

export interface BuiltIssue {
  pages: string[];
  coverSrc: string | null;
}

export async function buildIssue(issue: CollectionEntry<'issues'>): Promise<BuiltIssue> {
  const body = (issue.body ?? '').replace(/\r\n/g, '\n');
  const chunks = body.split(/^\s*---\s*$/m).map((c) => c.trim()).filter(Boolean);
  let dossiers = 0;
  let firstGame: string | null = null;
  const pages: string[] = [];
  for (const chunk of chunks) {
    // особые строки заменяем метками, а после разметки подставляем готовый HTML
    const blocks: string[] = [];
    const md = chunk.replace(/^::(\w+)\s*(.*)$/gm, (_, cmd: string, arg: string) => {
      blocks.push(`${cmd}\u0000${arg.trim()}`);
      return `\n\nMZBLOCK${blocks.length - 1}\n\n`;
    });
    // картинки рядом с выпуском
    const withImages = await replaceAsync(md, /!\[([^\]]*)\]\(\.\/([^)\s]+)\)/g, async (_, alt: string, file: string) => {
      const mod = localImages[`/src/content/issues/${issue.id}/${file}`];
      if (!mod) return `*(нет картинки ${file})*`;
      const img = await getImage({ src: mod.default, width: 900, format: 'webp' });
      return `![${alt}](${img.src})`;
    });
    let html = await marked.parse(withImages, { gfm: true });
    html = await replaceAsync(html, /<p>MZBLOCK(\d+)<\/p>/g, async (_, i: string) => {
      const [cmd, arg] = blocks[Number(i)].split('\u0000');
      if (cmd === 'game') {
        firstGame ??= arg;
        return dossier(arg, ++dossiers);
      }
      if (cmd === 'games') return strip(arg.split(/\s+/).filter(Boolean));
      if (cmd === 'stamp') return `<span class="mz-stamp">${esc(arg)}</span>`;
      if (cmd === 'band') return `<div class="mz-band"><span>${esc(arg)}</span></div>`;
      return '';
    });
    // ссылки на внешние сайты — в новой вкладке, чтобы журнал не закрывался
    html = html.replace(/<a href="(https?:\/\/[^"]+)"/g, '<a href="$1" target="_blank" rel="noopener"');
    pages.push(html);
  }
  let coverSrc: string | null = null;
  if (issue.data.cover) coverSrc = (await getImage({ src: issue.data.cover, width: 900, format: 'webp' })).src;
  else if (firstGame) {
    const g = await getEntry('games', firstGame);
    if (g) coverSrc = await coverOf(g, 900);
  }
  return { pages, coverSrc };
}

async function replaceAsync(str: string, re: RegExp, fn: (...m: any[]) => Promise<string>) {
  const jobs: Promise<string>[] = [];
  str.replace(re, (...m) => {
    jobs.push(fn(...m));
    return '';
  });
  const done = await Promise.all(jobs);
  let i = 0;
  return str.replace(re, () => done[i++]);
}
