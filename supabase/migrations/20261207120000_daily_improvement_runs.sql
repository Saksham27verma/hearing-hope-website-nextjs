-- Daily SEO improvement pipeline: one row per task the pipeline acted on (or
-- deliberately skipped). It is the dedupe ledger (URL + topic cooldowns), the
-- weekly publish cap counter, the rollback snapshot, and the 28-day tracking
-- anchor. Work items themselves stay in content_tickets / content_pages.
-- Additive only: no existing table or row is changed.

create table if not exists public.improvement_runs (
  id uuid primary key default gen_random_uuid(),
  run_date date not null default current_date,
  dry_run boolean not null default false,
  status text not null,
  change_type text not null,
  target_kind text not null,
  target_id text,
  ticket_id uuid references public.content_tickets (id) on delete set null,
  url text not null default '',
  path_key text not null default '',
  topic_key text not null default '',
  evidence jsonb not null default '{}'::jsonb,
  findings jsonb not null default '{}'::jsonb,
  decision jsonb not null default '{}'::jsonb,
  change jsonb not null default '{}'::jsonb,
  verification jsonb not null default '{}'::jsonb,
  pr_url text not null default '',
  published_at timestamptz,
  created_at timestamptz not null default now(),
  constraint improvement_runs_status_check check (
    status in ('skipped', 'published', 'in_review', 'pr_opened', 'pr_failed', 'rolled_back', 'failed', 'code_pending')
  ),
  constraint improvement_runs_target_kind_check check (target_kind in ('content_page', 'site_page', 'code'))
);

create index if not exists improvement_runs_created_idx on public.improvement_runs (created_at desc);
create index if not exists improvement_runs_path_idx on public.improvement_runs (path_key, created_at desc);
create index if not exists improvement_runs_published_idx on public.improvement_runs (published_at desc) where status = 'published';

alter table public.improvement_runs enable row level security;

drop policy if exists "Authenticated read improvement runs" on public.improvement_runs;
create policy "Authenticated read improvement runs"
  on public.improvement_runs for select to authenticated
  using (true);
