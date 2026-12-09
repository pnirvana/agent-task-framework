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

revoke all on atf_events, atf_people, atf_blobs from public;
grant select on atf_events, atf_people to atf_team;
grant select, insert on atf_blobs to atf_team; -- content is addressed by its hash: added, never changed
revoke all on function atf_push(text, bigint, jsonb) from public;
revoke all on function atf_push_strict(text, bigint, jsonb) from public;
grant execute on function atf_push(text, bigint, jsonb), atf_push_strict(text, bigint, jsonb), atf_person() to atf_team;

-- A person (once each; at work with Azure's Entra functions instead of create role):
--   select * from pgaadauth_create_principal('greg@example.com', false, false);  -- Azure
--   create role "greg@example.com" login password '…';                         -- elsewhere
--   grant atf_team to "greg@example.com";
