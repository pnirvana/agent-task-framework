-- ATF team storage in PostgreSQL (docs/team-plans.md, Storage): set up once per team by
-- someone allowed to create tables (atf team setup prints this; run it with psql). Safe to
-- run again.
--
-- Events are numbered here, per plan; a push goes through atf_push (one round trip: lock,
-- number, stamp, store, notify). Each person logs in as themselves (at work an Entra user:
-- the role is their email, the token their password); the database stamps every event with
-- the email of whoever pushed it, so the trace cannot claim to be someone else. People whose
-- role is not their email are listed in atf_people. Members of atf_team read the events and
-- push through atf_push only.

do $$ begin
  if not exists (select from pg_roles where rolname = 'atf_team') then create role atf_team nologin; end if;
end $$;

create table if not exists atf_people (
  role name primary key, -- the login role
  email text not null,   -- who they are in ATF
  name text
);

create table if not exists atf_events (
  plan text not null,
  seq bigint not null,
  id text not null,
  ev jsonb not null,
  person text not null,
  at timestamptz not null default now(),
  primary key (plan, seq),
  unique (plan, id)
);

-- document and recorded-file contents, by their sha256 (docs/team-plans.md, Documents)
create table if not exists atf_blobs (
  sha text primary key,
  data bytea not null,
  size integer not null,
  at timestamptz not null default now()
);

-- who the logged-in person is: atf_people, else the role itself when it is an email
create or replace function atf_person() returns text language sql stable security definer set search_path = public as $$
  select coalesce((select email from atf_people where role = session_user),
                  case when session_user::text like '%@%' then lower(session_user::text) end)
$$;

-- push a devpod's pending events (in its order): numbered after the last one (the same
-- numbers when nothing was pushed since `p_based`); an event already here (its id: a push
-- repeated) keeps its number. Returns them as stored.
create or replace function atf_push(p_plan text, p_based bigint, p_events jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  who text := atf_person();
  last bigint;
  e jsonb;
  have jsonb;
  stored jsonb := '[]'::jsonb;
begin
  if who is null then
    raise exception 'ATF does not know who % is: add them to atf_people (role, email, name)', session_user;
  end if;
  perform pg_advisory_xact_lock(hashtextextended('atf:' || p_plan, 0));
  select coalesce(max(seq), 0) into last from atf_events where plan = p_plan;
  for e in select value from jsonb_array_elements(p_events) loop
    select ev into have from atf_events where plan = p_plan and id = e->>'id';
    if have is not null then
      stored := stored || jsonb_build_array(have);
      continue;
    end if;
    last := last + 1;
    e := jsonb_set(jsonb_set(e, '{seq}', to_jsonb(last)), '{actor}', coalesce(e->'actor', '{}'::jsonb) || jsonb_build_object('person', who));
    insert into atf_events (plan, seq, id, ev, person) values (p_plan, last, e->>'id', e, who);
    stored := stored || jsonb_build_array(e);
  end loop;
  perform pg_notify('atf_events', p_plan || ':' || last);
  return stored;
end $$;

-- the same, only when nothing was pushed since `p_based` (or all of them are here already:
-- a push repeated); else null, nothing stored: the devpod fetches what is new, renumbers
-- what it created meanwhile (two devpods' T5: src/sync.mjs) and pushes again
create or replace function atf_push_strict(p_plan text, p_based bigint, p_events jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  last bigint;
  missing int;
begin
  perform pg_advisory_xact_lock(hashtextextended('atf:' || p_plan, 0));
  select coalesce(max(seq), 0) into last from atf_events where plan = p_plan;
  select count(*) into missing from jsonb_array_elements(p_events) x
   where not exists (select 1 from atf_events where plan = p_plan and id = x.value->>'id');
  if last <> p_based and missing > 0 then
    return null;
  end if;
  return atf_push(p_plan, p_based, p_events);
end $$;

-- Backing up a private plan (docs/team-plans.md): each person's own, encrypted on their
-- devpod before it comes here. No grant on these tables to anyone: reached only through the
-- atf_own_* functions, which take who you are from your login (atf_person()), never from an
-- argument. Admins can read the tables; what is in them they cannot (the passphrase is the
-- person's).
create table if not exists atf_own_keys (
  person text primary key,
  salt bytea not null,   -- for scrypt over the passphrase
  locked bytea not null, -- the data key, locked by the passphrase (AES-256-GCM)
  kdf jsonb not null,    -- scrypt's parameters
  fingerprint text not null, -- an HMAC by the data key: a devpod's key checked without the passphrase
  at timestamptz not null default now()
);
-- your locked data key: {salt, locked, kdf, at}, or null (backup never set up)
create or replace function atf_own_key() returns jsonb
language sql stable security definer set search_path = public as $$
  select jsonb_build_object('salt', encode(salt, 'base64'), 'locked', encode(locked, 'base64'), 'kdf', kdf, 'fingerprint', fingerprint, 'at', at)
    from atf_own_keys where person = atf_person()
$$;
-- set it: the first time (p_prev null), or a new passphrase over the one you have (p_prev:
-- the locked key as it is now). False when it changed meanwhile (another devpod set it up).
create or replace function atf_own_set_key(p_salt bytea, p_locked bytea, p_kdf jsonb, p_fingerprint text, p_prev bytea) returns boolean
language plpgsql security definer set search_path = public as $$
declare
  who text := atf_person();
  n int;
begin
  if who is null then
    raise exception 'ATF does not know who % is: add them to atf_people (role, email, name)', session_user;
  end if;
  if p_prev is null then
    insert into atf_own_keys (person, salt, locked, kdf, fingerprint) values (who, p_salt, p_locked, p_kdf, p_fingerprint) on conflict (person) do nothing;
  else
    -- the same data key under a new passphrase: its fingerprint does not change
    update atf_own_keys set salt = p_salt, locked = p_locked, kdf = p_kdf, at = now() where person = who and locked = p_prev and fingerprint = p_fingerprint;
  end if;
  get diagnostics n = row_count;
  return n = 1;
end $$;
-- a backed-up plan's events: the plan and each event named by an HMAC under the person's
-- key, the event encrypted (only seq, the sizes and the times say anything)
create table if not exists atf_own_events (
  person text not null,
  plan text not null,
  seq bigint not null,
  id text not null,
  data bytea not null,
  at timestamptz not null default now(),
  primary key (person, plan, seq),
  unique (person, plan, id)
);
-- push a devpod's pending events [{id, data (base64)}] (in its order), numbered after the
-- last; one already here (its id: a push repeated) keeps its number. p_strict: only when
-- nothing was pushed since p_based (else null: the devpod fetches first, as for a shared
-- plan: the same plan on two devpods). Returns [{seq, id}].
create or replace function atf_own_push(p_plan text, p_based bigint, p_events jsonb, p_strict boolean) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  who text := atf_person();
  last bigint;
  e jsonb;
  have bigint;
  missing int;
  stored jsonb := '[]'::jsonb;
begin
  if who is null then
    raise exception 'ATF does not know who % is: add them to atf_people (role, email, name)', session_user;
  end if;
  perform pg_advisory_xact_lock(hashtextextended('atf-own:' || who || ':' || p_plan, 0));
  select coalesce(max(seq), 0) into last from atf_own_events where person = who and plan = p_plan;
  if p_strict then
    select count(*) into missing from jsonb_array_elements(p_events) x
     where not exists (select 1 from atf_own_events where person = who and plan = p_plan and id = x.value->>'id');
    if last <> p_based and missing > 0 then
      return null;
    end if;
  end if;
  for e in select value from jsonb_array_elements(p_events) loop
    select seq into have from atf_own_events where person = who and plan = p_plan and id = e->>'id';
    if have is null then
      last := last + 1;
      have := last;
      insert into atf_own_events (person, plan, seq, id, data) values (who, p_plan, last, e->>'id', decode(e->>'data', 'base64'));
    end if;
    stored := stored || jsonb_build_array(jsonb_build_object('seq', have, 'id', e->>'id'));
  end loop;
  return stored;
end $$;
-- a backed-up plan's events after p_after, in order
create or replace function atf_own_pull(p_plan text, p_after bigint) returns table (seq bigint, data bytea)
language sql stable security definer set search_path = public as $$
  select e.seq, e.data from atf_own_events e where e.person = atf_person() and e.plan = p_plan and e.seq > p_after order by e.seq
$$;
-- a backed-up plan's documents and recorded files: named by an HMAC of their content under
-- the person's key (no content hash anyone could test), encrypted; added, never changed
create table if not exists atf_own_blobs (
  person text not null,
  id text not null,
  data bytea not null,
  size integer not null,
  at timestamptz not null default now(),
  primary key (person, id)
);
create or replace function atf_own_put_blob(p_id text, p_data bytea) returns void
language plpgsql security definer set search_path = public as $$
declare
  who text := atf_person();
begin
  if who is null then
    raise exception 'ATF does not know who % is: add them to atf_people (role, email, name)', session_user;
  end if;
  insert into atf_own_blobs (person, id, data, size) values (who, p_id, p_data, length(p_data)) on conflict (person, id) do nothing;
end $$;
create or replace function atf_own_get_blob(p_id text) returns bytea
language sql stable security definer set search_path = public as $$
  select data from atf_own_blobs where person = atf_person() and id = p_id
$$;
revoke all on atf_own_blobs from public;
revoke all on function atf_own_put_blob(text, bytea) from public;
revoke all on function atf_own_get_blob(text) from public;
grant execute on function atf_own_put_blob(text, bytea), atf_own_get_blob(text) to atf_team;
-- your backed-up plans (by their HMAC names): how many events, the last one when
create or replace function atf_own_plans() returns table (plan text, events bigint, at timestamptz)
language sql stable security definer set search_path = public as $$
  select e.plan, max(e.seq), max(e.at) from atf_own_events e where e.person = atf_person() group by e.plan order by max(e.at) desc
$$;
revoke all on function atf_own_plans() from public;
grant execute on function atf_own_plans() to atf_team;
revoke all on atf_own_events from public;
revoke all on function atf_own_push(text, bigint, jsonb, boolean) from public;
revoke all on function atf_own_pull(text, bigint) from public;
grant execute on function atf_own_push(text, bigint, jsonb, boolean), atf_own_pull(text, bigint) to atf_team;
revoke all on atf_own_keys from public;
revoke all on function atf_own_key() from public;
revoke all on function atf_own_set_key(bytea, bytea, jsonb, text, bytea) from public;
grant execute on function atf_own_key(), atf_own_set_key(bytea, bytea, jsonb, text, bytea) to atf_team;
-- A shared plan's copy here removed, to be shared again in full (atf plan share --again: a
-- copy left incomplete). Only its person's, and only while nobody else wrote to it: pushed
-- again, every event is stamped with who pushes it. Its contents (atf_blobs) stay.
create or replace function atf_unshare(p_plan text) returns integer
language plpgsql security definer set search_path = public as $$
declare
  who text := atf_person();
  others text;
  n integer;
begin
  if who is null then
    raise exception 'ATF does not know who % is: add them to atf_people (role, email, name)', session_user;
  end if;
  perform pg_advisory_xact_lock(hashtextextended('atf:' || p_plan, 0));
  select string_agg(distinct person, ', ') into others from atf_events where plan = p_plan and person is distinct from who;
  if others is not null then
    raise exception 'others wrote to % here (%): it is not removed, their events would become yours', p_plan, others;
  end if;
  delete from atf_events where plan = p_plan;
  get diagnostics n = row_count;
  return n;
end $$;

-- nobody but the owner makes objects in public (the default from PostgreSQL 15 on): a
-- function of someone's own there cannot stand in for one these functions use
revoke create on schema public from public;
revoke all on atf_events, atf_people, atf_blobs from public;
grant select on atf_events, atf_people to atf_team;
grant select, insert on atf_blobs to atf_team; -- content is addressed by its hash: added, never changed
revoke all on function atf_push(text, bigint, jsonb) from public;
revoke all on function atf_push_strict(text, bigint, jsonb) from public;
grant execute on function atf_push(text, bigint, jsonb), atf_push_strict(text, bigint, jsonb), atf_person() to atf_team;
revoke all on function atf_unshare(text) from public;
grant execute on function atf_unshare(text) to atf_team;

-- A person (once each; at work with Azure's Entra functions instead of create role):
--   select * from pgaadauth_create_principal('greg@example.com', false, false);  -- Azure
--   create role "greg@example.com" login password '…';                         -- elsewhere
--   grant atf_team to "greg@example.com";
