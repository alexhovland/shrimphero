-- ShrimpHero database, step 8: clear store names (street, neighbourhood) and hand corrections.
-- Paste into Supabase > SQL Editor and press Run, BEFORE importing a stores.csv that has a "district" column.
-- Safe to run more than once. Keeps every store id and every entry.

-- 1. New columns: the neighbourhood, and whether the store is still open.
alter table public.stores        add column if not exists district text;
alter table public.stores        add column if not exists active boolean not null default true;
alter table public.stores_import add column if not exists district text;

-- 2. Hand corrections. A refresh never touches this table, and its values win over OpenStreetMap.
--    Fill only what is wrong; leave the rest empty. closed = true hides the store from search.
create table if not exists public.store_fixes (
  store_id   text primary key references public.stores (id) on delete cascade,
  name       text,
  street     text,
  city       text,
  postcode   text,
  district   text,
  closed     boolean not null default false,
  note       text,
  updated_at timestamptz not null default now()
);
alter table public.store_fixes enable row level security;
revoke all on public.store_fixes from public, anon, authenticated;

-- Copies every correction onto its store. Run by the trigger below and by merge_store_import().
create or replace function public.apply_store_fixes()
returns integer
language plpgsql
set search_path = ''
as $$
declare
  n integer;
begin
  update public.stores s
     set name     = coalesce(nullif(btrim(f.name), ''), s.name),
         street   = coalesce(nullif(btrim(f.street), ''), s.street),
         city     = coalesce(nullif(btrim(f.city), ''), s.city),
         postcode = coalesce(nullif(btrim(f.postcode), ''), s.postcode),
         district = coalesce(nullif(btrim(f.district), ''), s.district),
         active   = s.active and not f.closed
    from public.store_fixes f
   where f.store_id = s.id;
  get diagnostics n = row_count;
  return n;
end
$$;
revoke execute on function public.apply_store_fixes() from public, anon, authenticated;

-- A correction shows on the site as soon as it is saved in the Table Editor.
create or replace function public.store_fixes_saved()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at := now();
  update public.stores s
     set name     = coalesce(nullif(btrim(new.name), ''), s.name),
         street   = coalesce(nullif(btrim(new.street), ''), s.street),
         city     = coalesce(nullif(btrim(new.city), ''), s.city),
         postcode = coalesce(nullif(btrim(new.postcode), ''), s.postcode),
         district = coalesce(nullif(btrim(new.district), ''), s.district),
         active   = s.active and not new.closed
   where s.id = new.store_id;
  return new;
end
$$;
revoke execute on function public.store_fixes_saved() from public, anon, authenticated;
drop trigger if exists store_fixes_saved on public.store_fixes;
create trigger store_fixes_saved before insert or update on public.store_fixes
  for each row execute function public.store_fixes_saved();

-- 3. Search also finds the neighbourhood ("Gràcia", "Poble-sec").
drop index if exists public.stores_search_trgm;
alter table public.stores drop column if exists search_text;
alter table public.stores add column search_text text generated always as (
  public.search_norm(
    coalesce(city, '') || ' ' || coalesce(postcode, '') || ' ' || coalesce(street, '') || ' ' ||
    coalesce(district, '') || ' ' || coalesce(name, '') || ' ' || coalesce(area, '')
  )
) stored;
create index if not exists stores_search_trgm on public.stores using gin (search_text extensions.gin_trgm_ops);

-- 4. Search and "near me" now also return the neighbourhood, and skip closed stores.
drop function if exists public.search_stores(text);
create function public.search_stores(q text)
returns table (id text, name text, street text, city text, postcode text, country text, district text)
language sql
stable
security definer
set search_path = ''
as $$
  with t as (select btrim(regexp_replace(public.search_norm(coalesce(q, '')), '\s+', ' ', 'g')) as term),
       e as (select term, replace(replace(replace(term, '\', '\\'), '%', '\%'), '_', '\_') as pat from t)
  select s.id, s.name, s.street, s.city, s.postcode, s.country, s.district
    from public.stores s, e
   where char_length(e.term) >= 2
     and s.active
     and s.search_text like '%' || e.pat || '%'
   order by (public.search_norm(coalesce(s.city, '')) like e.pat || '%') desc,
            (' ' || regexp_replace(s.search_text, '\s+', ' ', 'g') || ' ' like '% ' || e.pat || ' %') desc,
            s.city, s.district, s.street
   limit 20
$$;
revoke execute on function public.search_stores(text) from public;
grant execute on function public.search_stores(text) to anon, authenticated;

drop function if exists public.nearby_stores(double precision, double precision);
create function public.nearby_stores(p_lat double precision, p_lng double precision)
returns table (id text, name text, street text, city text, postcode text, country text, district text, km numeric)
language sql
stable
security definer
set search_path = ''
as $$
  select s.id, s.name, s.street, s.city, s.postcode, s.country, s.district,
         round((111.2 * sqrt(power(s.lat - p_lat, 2) + power((s.lng - p_lng) * cos(radians(p_lat)), 2)))::numeric, 1)
    from public.stores s
   where p_lat between -90 and 90 and p_lng between -180 and 180
     and s.active
     and s.lat between p_lat - 0.5 and p_lat + 0.5
     and s.lng between p_lng - 0.8 and p_lng + 0.8
   order by power(s.lat - p_lat, 2) + power((s.lng - p_lng) * cos(radians(p_lat)), 2)
   limit 10
$$;
revoke execute on function public.nearby_stores(double precision, double precision) from public;
grant execute on function public.nearby_stores(double precision, double precision) to anon, authenticated;

-- 5. Admin only (run in the SQL Editor after importing stores.csv into stores_import):
--    select public.merge_store_import();
--    - Store ids never change: a store that OpenStreetMap redrew under a new id, less than 100 m
--      from where it was, keeps its old id, so its stickers stay with it.
--    - An empty street, town or postcode in the file never erases one we already have.
--    - A store missing from the file is hidden from search (stickers kept), but only for
--      countries where the file has at least 80% of the stores we have, and never manual/ stores.
--    - Hand corrections in store_fixes are applied last, so they always win.
create or replace function public.merge_store_import()
returns text
language plpgsql
set search_path = ''
as $$
declare
  n_total integer;
  n_new integer;
  n_moved integer;
  n_closed integer;
  n_fixed integer;
  skipped text;
begin
  create temp table imp on commit drop as
  select distinct on (btrim(id))
         btrim(id) as id, coalesce(nullif(btrim(name), ''), 'Lidl') as name, nullif(btrim(street), '') as street,
         nullif(btrim(city), '') as city, nullif(btrim(postcode), '') as postcode, upper(btrim(country)) as country,
         lat, lng, nullif(btrim(area), '') as area, nullif(btrim(district), '') as district
    from public.stores_import
   where nullif(btrim(id), '') is not null and lat is not null and lng is not null and btrim(country) ~* '^[a-z]{2}$'
   order by btrim(id);
  select count(*) into n_total from pg_temp.imp;
  if n_total = 0 then
    return 'stores_import is empty: nothing changed';
  end if;

  -- Countries the file covers well enough to close stores and reuse ids.
  create temp table full_cc on commit drop as
  select i.country
    from (select country, count(*) as n from pg_temp.imp group by country) i
    left join (select country, count(*) as n from public.stores where active and id not like 'manual/%' group by country) s
      using (country)
   where i.n >= 0.8 * coalesce(s.n, 0);
  select string_agg(distinct s.country, ', ') into skipped
    from public.stores s
   where s.active and s.country not in (select country from pg_temp.full_cc);

  -- Same store, new id: pair each new id with the nearest store (within 100 m) that left the file.
  create temp table moved on commit drop as
  with gone as (
    select s.id, s.lat, s.lng, s.country
      from public.stores s
     where s.country in (select country from pg_temp.full_cc)
       and not exists (select 1 from pg_temp.imp i where i.id = s.id)
  ), fresh as (
    select i.id, i.lat, i.lng, i.country
      from pg_temp.imp i
     where not exists (select 1 from public.stores s where s.id = i.id)
  ), pairs as (
    select f.id as new_id, g.id as old_id,
           111200 * sqrt(power(g.lat - f.lat, 2) + power((g.lng - f.lng) * cos(radians(f.lat)), 2)) as m
      from fresh f
      join gone g on g.country = f.country
                 and g.lat between f.lat - 0.001 and f.lat + 0.001
                 and g.lng between f.lng - 0.003 and f.lng + 0.003
  ), best as (
    select distinct on (new_id) new_id, old_id, m from pairs where m <= 100 order by new_id, m
  )
  select distinct on (old_id) new_id, old_id from best order by old_id, m;
  update pg_temp.imp i set id = mv.old_id from pg_temp.moved mv where i.id = mv.new_id;
  get diagnostics n_moved = row_count;

  select count(*) into n_new from pg_temp.imp i where not exists (select 1 from public.stores s where s.id = i.id);

  insert into public.stores (id, name, street, city, postcode, country, lat, lng, area, district, active)
  select id, name, street, city, postcode, country, lat, lng, area, district, true from pg_temp.imp
  on conflict (id) do update
     set name     = excluded.name,
         street   = coalesce(excluded.street, public.stores.street),
         city     = coalesce(excluded.city, public.stores.city),
         postcode = coalesce(excluded.postcode, public.stores.postcode),
         country  = excluded.country,
         lat      = excluded.lat,
         lng      = excluded.lng,
         area     = coalesce(excluded.area, public.stores.area),
         district = excluded.district,
         active   = true;

  update public.stores s
     set active = false
   where s.active
     and s.id not like 'manual/%'
     and s.country in (select country from pg_temp.full_cc)
     and not exists (select 1 from pg_temp.imp i where i.id = s.id);
  get diagnostics n_closed = row_count;

  n_fixed := public.apply_store_fixes();

  truncate public.stores_import;
  drop table if exists pg_temp.imp, pg_temp.full_cc, pg_temp.moved;
  return format('%s stores in the file: %s new, %s kept their old id, %s no longer on the map (hidden, stickers kept), %s hand corrections applied%s',
                n_total, n_new, n_moved, n_closed, n_fixed,
                case when skipped is null then '' else '. Not closed because the file looks incomplete for: ' || skipped end);
end
$$;
revoke execute on function public.merge_store_import() from public, anon, authenticated;
