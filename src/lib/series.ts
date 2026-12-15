// Общие данные для оформления подборки: игры, главные жанры, эмблема и веер обложек
// (главная игра серии — в центре, две другие — по бокам).
import { getImage } from 'astro:assets';
import { getEntry, type CollectionEntry } from 'astro:content';
import { u } from './util';

export async function seriesLook(s: CollectionEntry<'series'>, width = 320) {
  const games = (await Promise.all(s.data.games.map((g) => getEntry(g)))).filter((g): g is CollectionEntry<'games'> => !!g && !g.data.draft);
  const withCovers = games.filter((g) => g.data.cover);
  const main = (s.data.featured && withCovers.find((g) => g.id === s.data.featured!.id)) || withCovers[Math.floor(withCovers.length / 2)];
  // по бокам — игры, чьи обложки ближе всего по формату к главной, чтобы веер не был разношёрстным
  const ratio = (g: CollectionEntry<'games'>) => g.data.cover!.width / g.data.cover!.height;
  const mr = main ? ratio(main) : 0.75;
  const rest = withCovers.filter((g) => g !== main).sort((a, b) => Math.abs(ratio(a) - mr) - Math.abs(ratio(b) - mr));
  const sides = rest.slice(0, 2);
  const src = async (g: CollectionEntry<'games'>) => (await getImage({ src: g.data.cover!, width, format: 'webp' })).src;
  // порядок в веере: левая, главная, правая
  const fan = await Promise.all(
    (main ? [sides[0], main, sides[1]] : sides).filter(Boolean).map(async (g) => ({ src: await src(g!), main: g === main, title: g!.data.title, id: g!.id })),
  );
  const freq = new Map<string, number>();
  for (const g of games) for (const x of g.data.genres) freq.set(x, (freq.get(x) ?? 0) + 1);
  const genres = s.data.genres?.length ? s.data.genres.slice(0, 4) : [...freq].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([x]) => x);
  const icon = s.data.icon;
  const emblem = icon ? u(`/icons/series/${/\.(svg|png|webp)$/i.test(icon) ? icon : icon + '.svg'}`) : null;
  return { games, fan, genres, emblem, mainTitle: main?.data.title ?? null };
}
