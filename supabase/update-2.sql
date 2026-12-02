-- ============================================================
-- РУСПАТЧ — обновление базы №2 (декабрь 2026)
-- Запустить ОДИН раз: Supabase → SQL Editor → New query → вставить весь файл → Run.
-- Можно запускать повторно — ничего не сломается.
--
-- Что добавляет:
--   1) полная заявка: издатель, разработчик, год, обложка, описание, жанры;
--   2) ленту «Последняя активность» на главной;
--   3) аккаунты переводчиков: свой ключ, правки своей страницы и своих переводов
--      (правки уходят модераторам, те применяют их одной кнопкой).
-- ============================================================

-- ---------- 1. Полная заявка ----------
alter table public.submissions
  add column if not exists publisher   text,
  add column if not exists developer   text,
  add column if not exists year        int,
  add column if not exists alt_titles  text,
  add column if not exists description text,
  add column if not exists genres      text,
  add column if not exists cover       text; -- картинка обложки, уже уменьшенная сайтом (data:image/jpeg;base64,…)

drop function if exists public.submit_translation(text, text, text, text, text, text, text, text);
create or replace function public.submit_translation(
  p_game text, p_platform text, p_translators text, p_link text,
  p_publisher text, p_developer text, p_year int, p_cover text,
  p_kind text default null, p_contact text default null, p_comment text default null,
  p_alt_titles text default null, p_description text default null, p_genres text default null,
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
  if coalesce(p_link, '') !~* '^https?://' then raise exception 'LINK'; end if;
  if coalesce(p_cover, '') !~ '^data:image/(jpeg|png|webp);base64,' or char_length(p_cover) > 700000 then
    raise exception 'COVER';
  end if;
  if (select count(*) from public.submissions where ip_hash = h and created_at > now() - interval '1 hour') >= 5 then
    raise exception 'RATE';
  end if;
  if coalesce(p_hp, '') <> '' then return; end if; -- бот
  insert into public.submissions (game, platform, translators, link, kind, contact, comment,
                                  publisher, developer, year, alt_titles, description, genres, cover, ip_hash)
  values (left(btrim(p_game), 120), left(p_platform, 40), left(btrim(p_translators), 200), left(btrim(p_link), 500),
          left(p_kind, 20), left(p_contact, 120), left(p_comment, 2000),
          left(btrim(p_publisher), 120), left(btrim(p_developer), 120), p_year,
          left(p_alt_titles, 300), left(p_description, 4000), left(p_genres, 300), p_cover, h);
end $$;

-- список заявок без самих картинок (они тяжёлые) — только отметка, есть ли обложка
create or replace function public.mod_list_submissions(p_key text) returns json
language plpgsql stable security definer set search_path = public as $$
begin
  if public._mod_name(p_key) is null then raise exception 'DENIED'; end if;
  return coalesce((select json_agg(json_build_object(
      'id', id, 'game', game, 'platform', platform, 'translators', translators, 'link', link, 'kind', kind,
      'contact', contact, 'comment', comment, 'state', state, 'handled_by', handled_by, 'created_at', created_at,
      'publisher', publisher, 'developer', developer, 'year', year, 'alt_titles', alt_titles,
      'description', description, 'genres', genres, 'has_cover', cover is not null
    ) order by created_at desc) from public.submissions), '[]'::json);
end $$;

create or replace function public.mod_submission_cover(p_id bigint, p_key text) returns text
language plpgsql stable security definer set search_path = public as $$
begin
  if public._mod_name(p_key) is null then raise exception 'DENIED'; end if;
  return (select cover from public.submissions where id = p_id);
end $$;

-- ---------- 2. Лента «Последняя активность» ----------
-- Оценки и комментарии к играм и переводчикам (у переводчиков game = 'translator--<id>').
-- Наружу уходят только игра, оценка, имя автора и начало комментария.
create or replace function public.recent_activity(p_limit int default 20) returns json
language sql stable security definer set search_path = public as $$
  select coalesce(json_agg(y), '[]'::json) from (
    select * from (
      (select 'rate'::text as kind, game, value::int as value, null::text as author, null::text as body, created_at as at
         from public.ratings order by created_at desc limit 40)
      union all
      (select 'comment'::text, game, null::int, coalesce(mod_name, author), left(body, 160), created_at
         from public.comments order by created_at desc limit 40)
    ) x order by at desc limit least(greatest(coalesce(p_limit, 20), 1), 40)
  ) y;
$$;

-- ---------- 3. Аккаунты переводчиков ----------
create table if not exists public.translator_accounts (
  translator text primary key,   -- id переводчика на сайте: имя файла в src/content/translators без .json
  key_hash   text not null,
  created_by text,
  created_at timestamptz not null default now()
);
create table if not exists public.translator_edits (
  id         bigint generated always as identity primary key,
  translator text not null,
  kind       text not null check (kind in ('profile', 'translation')),
  game       text,               -- для правки перевода: id игры
  payload    jsonb not null,     -- что поменять
  state      text not null default 'new' check (state in ('new', 'accepted', 'rejected')),
  handled_by text,
  created_at timestamptz not null default now()
);
alter table public.translator_accounts enable row level security;
alter table public.translator_edits    enable row level security;
revoke all on public.translator_accounts, public.translator_edits from anon, authenticated;

create or replace function public._tr_id(p_key text) returns text
language sql stable security definer set search_path = public as $$
  select translator from public.translator_accounts
  where coalesce(p_key, '') <> '' and key_hash = extensions.crypt(p_key, key_hash)
  limit 1;
$$;

-- вход переводчика: возвращает его id или null
create or replace function public.tr_check(p_key text) returns text
language sql stable security definer set search_path = public as $$
  select public._tr_id(p_key);
$$;

create or replace function public.tr_submit_edit(p_key text, p_kind text, p_game text, p_payload jsonb) returns void
language plpgsql security definer set search_path = public as $$
declare t text := public._tr_id(p_key);
begin
  if t is null then raise exception 'DENIED'; end if;
  if p_kind not in ('profile', 'translation') then raise exception 'FIELDS'; end if;
  if p_kind = 'translation' and coalesce(p_game, '') = '' then raise exception 'FIELDS'; end if;
  if char_length(p_payload::text) > 400000 then raise exception 'LONG'; end if;
  if (select count(*) from public.translator_edits where translator = t and created_at > now() - interval '1 hour') >= 20 then
    raise exception 'RATE';
  end if;
  insert into public.translator_edits (translator, kind, game, payload) values (t, p_kind, left(p_game, 120), p_payload);
end $$;

-- для модераторов: список правок (без картинок аватаров), картинка отдельно, принять/отклонить
create or replace function public.mod_list_tr_edits(p_key text) returns json
language plpgsql stable security definer set search_path = public as $$
begin
  if public._mod_name(p_key) is null then raise exception 'DENIED'; end if;
  return coalesce((select json_agg(json_build_object(
      'id', id, 'translator', translator, 'kind', kind, 'game', game, 'payload', payload - 'avatar',
      'has_avatar', payload ? 'avatar', 'state', state, 'handled_by', handled_by, 'created_at', created_at
    ) order by created_at desc) from public.translator_edits), '[]'::json);
end $$;

create or replace function public.mod_tr_edit_avatar(p_id bigint, p_key text) returns text
language plpgsql stable security definer set search_path = public as $$
begin
  if public._mod_name(p_key) is null then raise exception 'DENIED'; end if;
  return (select payload->>'avatar' from public.translator_edits where id = p_id);
end $$;

create or replace function public.mod_set_tr_edit(p_id bigint, p_state text, p_key text) returns void
language plpgsql security definer set search_path = public as $$
declare m text := public._mod_name(p_key);
begin
  if m is null then raise exception 'DENIED'; end if;
  if p_state not in ('new', 'accepted', 'rejected') then raise exception 'FIELDS'; end if;
  update public.translator_edits set state = p_state, handled_by = case when p_state = 'new' then null else m end where id = p_id;
  insert into public.mod_log (moderator, action, details) values (m, 'tr_edit_' || p_state, json_build_object('id', p_id)::jsonb);
end $$;

-- модератор выдаёт переводчику ключ (или меняет его) прямо со страницы /moderator/
create or replace function public.mod_set_translator_key(p_translator text, p_tr_key text, p_key text) returns void
language plpgsql security definer set search_path = public as $$
declare m text := public._mod_name(p_key);
begin
  if m is null then raise exception 'DENIED'; end if;
  if coalesce(p_translator, '') !~ '^[a-z0-9-]{1,80}$' or char_length(coalesce(p_tr_key, '')) < 8 then raise exception 'FIELDS'; end if;
  insert into public.translator_accounts (translator, key_hash, created_by)
  values (p_translator, extensions.crypt(p_tr_key, extensions.gen_salt('bf')), m)
  on conflict (translator) do update set key_hash = excluded.key_hash, created_by = excluded.created_by;
  insert into public.mod_log (moderator, action, details) values (m, 'translator_key', json_build_object('translator', p_translator)::jsonb);
end $$;

-- ---------- Права ----------
grant execute on function public.submit_translation(text, text, text, text, text, text, int, text, text, text, text, text, text, text, text) to anon;
grant execute on function public.mod_list_submissions(text)                 to anon;
grant execute on function public.mod_submission_cover(bigint, text)         to anon;
grant execute on function public.recent_activity(int)                       to anon;
grant execute on function public.tr_check(text)                             to anon;
grant execute on function public.tr_submit_edit(text, text, text, jsonb)    to anon;
grant execute on function public.mod_list_tr_edits(text)                    to anon;
grant execute on function public.mod_tr_edit_avatar(bigint, text)           to anon;
grant execute on function public.mod_set_tr_edit(bigint, text, text)        to anon;
grant execute on function public.mod_set_translator_key(text, text, text)   to anon;
revoke execute on function public._tr_id(text) from anon, authenticated, public;
