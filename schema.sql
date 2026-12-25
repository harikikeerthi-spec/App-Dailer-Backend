-- Universal Bulk Auto Dialer Platform — Multi-Tenant India-Compliant Schema
-- Safe to re-run (uses IF NOT EXISTS where applicable).

create extension if not exists pgcrypto;

-- 1. Companies (tenants)
create table if not exists companies (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  slug text not null unique,
  status text not null default 'active' check (status in ('active', 'suspended')),
  call_category_default text not null default 'service'
    check (call_category_default in ('promotional', 'service', 'transactional')),
  dlt_entity_id text,
  default_cli text,
  timezone text not null default 'Asia/Kolkata',
  calling_start_hour int not null default 10 check (calling_start_hour between 0 and 23),
  calling_end_hour int not null default 21 check (calling_end_hour between 1 and 24),
  disconnect_grace_seconds int not null default 10 check (disconnect_grace_seconds between 3 and 120),
  wrap_up_seconds int not null default 3 check (wrap_up_seconds between 0 and 120),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (calling_start_hour < calling_end_hour)
);

-- 2. Users (company-linked accounts with RBAC)
create table if not exists users (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references companies(id) on delete cascade,
  email text not null,
  name text not null,
  phone_encrypted text not null,
  phone_hash text not null,
  phone_masked text not null,
  password_hash text not null,
  role text not null default 'agent' check (role in ('admin', 'manager', 'agent')),
  status text not null default 'active' check (status in ('active', 'disabled')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (company_id, email)
);

create index if not exists idx_users_email on users(lower(email));
create index if not exists idx_users_company on users(company_id);

-- 3. Sessions (server-assigned web/mobile device sessions for dual-session enforcement)
create table if not exists sessions (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references companies(id) on delete cascade,
  user_id uuid not null references users(id) on delete cascade,
  device_type text not null check (device_type in ('web', 'mobile')),
  device_label text,
  refresh_token_hash text not null,
  is_connected boolean not null default false,
  last_heartbeat_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_sessions_user_active
  on sessions(company_id, user_id, device_type)
  where revoked_at is null;

-- 4. Integration credentials (scoped, rotatable, hashed API keys)
create table if not exists integration_credentials (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references companies(id) on delete cascade,
  name text not null,
  key_prefix text not null,
  key_hash text not null unique,
  scopes text[] not null default array['contacts:write', 'campaigns:read']::text[],
  status text not null default 'active' check (status in ('active', 'revoked')),
  expires_at timestamptz,
  last_used_at timestamptz,
  created_by uuid references users(id) on delete set null,
  created_at timestamptz not null default now()
);

create index if not exists idx_integration_creds_company on integration_credentials(company_id);

-- 5. Campaigns
create table if not exists campaigns (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references companies(id) on delete cascade,
  owner_id uuid not null references users(id) on delete restrict,
  name text not null,
  agent_phone_encrypted text not null,
  agent_phone_hash text not null,
  agent_phone_masked text not null,
  call_category text not null default 'service'
    check (call_category in ('promotional', 'service', 'transactional')),
  cli_number text,
  provider_name text not null default 'mock',
  status text not null default 'draft'
    check (status in ('draft', 'running', 'stopped', 'completed')),
  stop_reason text,
  paused_at timestamptz,
  calling_start_hour int not null default 10 check (calling_start_hour between 0 and 23),
  calling_end_hour int not null default 21 check (calling_end_hour between 1 and 24),
  wrap_up_seconds int not null default 3 check (wrap_up_seconds between 0 and 120),
  max_attempts int not null default 2 check (max_attempts between 1 and 10),
  retry_delay_minutes int not null default 120 check (retry_delay_minutes between 1 and 10080),
  started_at timestamptz,
  completed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (calling_start_hour < calling_end_hour)
);

-- At most one running campaign per agent phone within a company
create unique index if not exists one_running_per_agent
  on campaigns(company_id, agent_phone_hash)
  where status = 'running';

create index if not exists idx_campaigns_company_owner on campaigns(company_id, owner_id, created_at desc);
create index if not exists idx_campaigns_running on campaigns(status) where status = 'running';

-- 6. Contacts (encrypted phone + deterministic HMAC hash for dedup/DND)
create table if not exists contacts (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references companies(id) on delete cascade,
  campaign_id uuid not null references campaigns(id) on delete cascade,
  external_ref text,
  name text,
  phone_encrypted text not null,
  phone_hash text not null,
  phone_masked text not null,
  metadata jsonb not null default '{}'::jsonb,
  consent_source text,
  consent_timestamp timestamptz,
  consent_ref text,
  idempotency_key text,
  status text not null default 'pending'
    check (status in (
      'pending', 'calling', 'answered', 'no_answer',
      'busy', 'failed', 'interrupted', 'opted_out', 'skipped'
    )),
  disposition text,
  notes text,
  callback_at timestamptz,
  attempt_count int not null default 0,
  next_attempt_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (campaign_id, phone_hash)
);

create unique index if not exists idx_contacts_idempotency
  on contacts(campaign_id, idempotency_key)
  where idempotency_key is not null;

-- Sequential calling invariant: at most one live call per campaign
create unique index if not exists one_live_call_per_campaign
  on contacts(campaign_id)
  where status = 'calling';

create index if not exists idx_contacts_next_queue
  on contacts(campaign_id, callback_at nulls last, next_attempt_at nulls first, created_at)
  where status = 'pending';

create index if not exists idx_contacts_company_phone on contacts(company_id, phone_hash);

-- 7. Call attempts (call_jobs: idempotent provider call tracking & hard hangup)
create table if not exists call_attempts (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references companies(id) on delete cascade,
  campaign_id uuid not null references campaigns(id) on delete cascade,
  contact_id uuid not null references contacts(id) on delete cascade,
  attempt_no int not null default 1,
  idempotency_key text not null unique,
  provider_name text not null,
  provider_call_sid text,
  status text not null default 'initiating'
    check (status in (
      'initiating', 'ringing', 'answered', 'completed',
      'no_answer', 'busy', 'failed', 'interrupted',
      'hangup_pending', 'hangup_failed'
    )),
  hangup_reason text,
  ended_by text,
  duration_seconds int not null default 0,
  started_at timestamptz not null default now(),
  answered_at timestamptz,
  ended_at timestamptz,
  raw_provider_data jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create unique index if not exists idx_call_attempts_provider_sid
  on call_attempts(provider_name, provider_call_sid)
  where provider_call_sid is not null;

create index if not exists idx_call_attempts_campaign
  on call_attempts(campaign_id, created_at desc);

create index if not exists idx_call_attempts_active
  on call_attempts(campaign_id, status)
  where status in ('initiating', 'ringing', 'answered', 'hangup_pending');

-- 8. Call logs (immutable event stream per call)
create table if not exists call_logs (
  id bigserial primary key,
  company_id uuid not null references companies(id) on delete cascade,
  campaign_id uuid not null references campaigns(id) on delete cascade,
  contact_id uuid references contacts(id) on delete set null,
  attempt_id uuid references call_attempts(id) on delete set null,
  event_type text not null,
  source text not null check (source in ('system', 'provider_webhook', 'agent', 'mock')),
  payload jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists idx_call_logs_campaign on call_logs(campaign_id, created_at desc);

-- 9. Opt-outs / DND (company-specific when company_id is set, global when null)
create table if not exists opt_outs (
  id uuid primary key default gen_random_uuid(),
  company_id uuid references companies(id) on delete cascade,
  phone_hash text not null,
  phone_masked text not null,
  reason text,
  source text not null default 'manual',
  created_by uuid references users(id) on delete set null,
  created_at timestamptz not null default now()
);

create unique index if not exists idx_opt_outs_unique
  on opt_outs(coalesce(company_id, '00000000-0000-0000-0000-000000000000'::uuid), phone_hash);

-- 10. Outbound partner webhook endpoints
create table if not exists webhook_endpoints (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references companies(id) on delete cascade,
  url text not null,
  secret_encrypted text not null,
  events text[] not null default array[
    'campaign.started', 'campaign.stopped', 'campaign.completed',
    'call.completed', 'call.interrupted', 'contact.opted_out'
  ]::text[],
  status text not null default 'active' check (status in ('active', 'disabled')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_webhook_endpoints_company on webhook_endpoints(company_id);

-- 11. Outbound webhook delivery queue & history
create table if not exists webhook_deliveries (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references companies(id) on delete cascade,
  endpoint_id uuid not null references webhook_endpoints(id) on delete cascade,
  event_id text not null,
  event_type text not null,
  payload jsonb not null,
  attempt_count int not null default 0,
  next_retry_at timestamptz not null default now(),
  last_status_code int,
  last_error text,
  status text not null default 'pending' check (status in ('pending', 'delivered', 'failed')),
  created_at timestamptz not null default now(),
  delivered_at timestamptz
);

create index if not exists idx_webhook_deliveries_due
  on webhook_deliveries(next_retry_at)
  where status = 'pending';

create index if not exists idx_webhook_deliveries_company
  on webhook_deliveries(company_id, created_at desc);

-- 12. Audit logs
create table if not exists audit_logs (
  id bigserial primary key,
  company_id uuid references companies(id) on delete cascade,
  actor_user_id uuid references users(id) on delete set null,
  actor_type text not null check (actor_type in ('user', 'api_key', 'system')),
  action text not null,
  entity_type text not null,
  entity_id text,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists idx_audit_logs_company on audit_logs(company_id, created_at desc);

-- 13. Pairing codes (link our Flutter mobile app to ANY partner website session)
create table if not exists pairing_codes (
  id uuid primary key default gen_random_uuid(),
  code text not null unique,
  company_id uuid not null references companies(id) on delete cascade,
  user_id uuid not null references users(id) on delete cascade,
  web_session_id uuid references sessions(id) on delete cascade,
  partner_site text,
  expires_at timestamptz not null,
  claimed_at timestamptz,
  claimed_session_id uuid references sessions(id) on delete set null,
  created_at timestamptz not null default now()
);

create index if not exists idx_pairing_codes_active
  on pairing_codes(code)
  where claimed_at is null;
