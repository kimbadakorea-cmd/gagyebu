-- 가계부 데이터는 API로 직접 노출되지 않는 별도 스키마에 둔다. 접근은 api 함수로만.
create schema if not exists gb;
revoke all on schema gb from public;
create table gb.fam (id uuid primary key default gen_random_uuid(), name text not null, rec text unique, v bigint not null default 1, at timestamptz not null default now());
create table gb.mem (id text primary key, fam uuid not null references gb.fam on delete cascade, name text not null, active boolean not null default true, joined boolean not null default false, owner boolean not null default false, prefs jsonb not null default '{}', at timestamptz not null default clock_timestamp());
create index mem_fam on gb.mem(fam);
create table gb.ses (h text primary key, mem text not null references gb.mem on delete cascade, at timestamptz not null default now());
create index ses_mem on gb.ses(mem);
create table gb.sub (ep text primary key, mem text not null references gb.mem on delete cascade, k jsonb not null, at timestamptz not null default now());
create index sub_mem on gb.sub(mem);
create table gb.code (c text primary key, fam uuid not null references gb.fam on delete cascade, exp timestamptz not null);
create index code_fam on gb.code(fam);
create table gb.doc (fam uuid not null references gb.fam on delete cascade, col text not null, id text not null, data jsonb not null, primary key (fam, col, id));
create table gb.tries (id bigint generated always as identity primary key, ip text not null, kind text not null, at timestamptz not null default now());
create index tries_at on gb.tries(kind, at);
create table gb.kv (k text primary key, v jsonb not null);
create table gb.sent (mem text not null references gb.mem on delete cascade, day date not null, primary key (mem, day));
do $$ declare t text; begin for t in select tablename from pg_tables where schemaname='gb' loop execute format('alter table gb.%I enable row level security', t); end loop; end $$;
insert into gb.kv values ('cron', to_jsonb(replace(gen_random_uuid()::text||gen_random_uuid()::text,'-','')));
