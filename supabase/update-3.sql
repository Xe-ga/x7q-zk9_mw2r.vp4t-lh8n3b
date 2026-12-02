-- ============================================================
-- РУСПАТЧ — обновление базы №3: порт в заявке
-- Запустить ОДИН раз после update-2.sql: Supabase → SQL Editor → New query → вставить весь файл → Run.
-- Можно запускать повторно.
--
-- Добавляет в заявку поля для порта: кто сделал оригинальный перевод и ссылку на него.
-- ============================================================

alter table public.submissions
  add column if not exists original_translators text,
  add column if not exists original_url         text;

drop function if exists public.submit_translation(text, text, text, text, text, text, int, text, text, text, text, text, text, text, text);
create or replace function public.submit_translation(
  p_game text, p_platform text, p_translators text, p_link text,
  p_publisher text, p_developer text, p_year int, p_cover text,
  p_kind text default null, p_contact text default null, p_comment text default null,
  p_alt_titles text default null, p_description text default null, p_genres text default null,
  p_original_translators text default null, p_original_url text default null,
  p_hp text default '')
returns void language plpgsql security definer set search_path = public as $$
declare h text := public._ip_hash();
begin
  if char_length(btrim(coalesce(p_game, ''))) < 2
     or coalesce(p_platform, '') = ''
     or char_length(btrim(coalesce(p_translators, ''))) < 1
     or char_length(btrim(coalesce(p_publisher, ''))) < 1
     or char_length(btrim(coalesce(p_developer, ''))) < 1
     or p_year is null or p_year not between 1970 and 2100 then
    raise exception 'FIELDS';
  end if;
  -- для порта обязательно указать, чей это перевод
  if p_kind = 'port' and char_length(btrim(coalesce(p_original_translators, ''))) < 1 then raise exception 'FIELDS'; end if;
  if coalesce(p_link, '') !~* '^https?://' then raise exception 'LINK'; end if;
  if coalesce(p_original_url, '') <> '' and p_original_url !~* '^https?://' then raise exception 'LINK'; end if;
  if coalesce(p_cover, '') !~ '^data:image/(jpeg|png|webp);base64,' or char_length(p_cover) > 700000 then
    raise exception 'COVER';
  end if;
  if (select count(*) from public.submissions where ip_hash = h and created_at > now() - interval '1 hour') >= 5 then
    raise exception 'RATE';
  end if;
  if coalesce(p_hp, '') <> '' then return; end if; -- бот
  insert into public.submissions (game, platform, translators, link, kind, contact, comment,
                                  publisher, developer, year, alt_titles, description, genres, cover,
                                  original_translators, original_url, ip_hash)
  values (left(btrim(p_game), 120), left(p_platform, 40), left(btrim(p_translators), 200), left(btrim(p_link), 500),
          left(p_kind, 20), left(p_contact, 120), left(p_comment, 2000),
          left(btrim(p_publisher), 300), left(btrim(p_developer), 300), p_year,
          left(p_alt_titles, 300), left(p_description, 4000), left(p_genres, 300), p_cover,
          left(btrim(p_original_translators), 200), left(btrim(p_original_url), 500), h);
end $$;

create or replace function public.mod_list_submissions(p_key text) returns json
language plpgsql stable security definer set search_path = public as $$
begin
  if public._mod_name(p_key) is null then raise exception 'DENIED'; end if;
  return coalesce((select json_agg(json_build_object(
      'id', id, 'game', game, 'platform', platform, 'translators', translators, 'link', link, 'kind', kind,
      'contact', contact, 'comment', comment, 'state', state, 'handled_by', handled_by, 'created_at', created_at,
      'publisher', publisher, 'developer', developer, 'year', year, 'alt_titles', alt_titles,
      'description', description, 'genres', genres, 'has_cover', cover is not null,
      'original_translators', original_translators, 'original_url', original_url
    ) order by created_at desc) from public.submissions), '[]'::json);
end $$;

grant execute on function public.submit_translation(text, text, text, text, text, text, int, text, text, text, text, text, text, text, text, text, text) to anon;
grant execute on function public.mod_list_submissions(text) to anon;
