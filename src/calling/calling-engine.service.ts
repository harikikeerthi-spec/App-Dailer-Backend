import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { CONFIG } from '../config/env';
import { AiService } from '../ai/ai.service';
import { AuditService } from '../audit/audit.service';
import {
  buildS3CallRecord,
  formatCallDateTime,
} from '../common/call-record';
import { decryptSecret } from '../common/crypto';
import {
  canResumeCampaign,
  canStartCampaign,
  canStopCampaign,
  canTransitionAttempt,
  isWithinCallingHours,
  TERMINAL_ATTEMPT_STATUSES,
} from '../common/state-machine';
import {
  ALLOWED_CALL_OUTCOMES,
  AttemptStatus,
  AuthContext,
  CallCategory,
  CallOutcome,
  CampaignStatus,
  ContactStatus,
  DeviceType,
  StopReason,
} from '../common/types';
import { DatabaseService } from '../database/database.service';
import { RealtimeBusService } from '../realtime/realtime-bus.service';
import { PairStatus, SessionLeaseService } from '../sessions/session-lease.service';
import { S3StorageService } from '../storage/s3.service';
import { WebhooksService } from '../webhooks/webhooks.service';
import { CALLING_PROVIDER, CallingProvider } from './calling-provider.interface';
import { MockProvider } from './mock.provider';

interface CampaignRow {
  id: string;
  company_id: string;
  owner_id: string;
  name: string;
  agent_phone_encrypted: string;
  agent_phone_hash: string;
  agent_phone_masked: string;
  call_category: CallCategory;
  cli_number: string | null;
  provider_name: string;
  status: CampaignStatus;
  stop_reason: string | null;
  calling_start_hour: number;
  calling_end_hour: number;
  wrap_up_seconds: number;
  max_attempts: number;
  retry_delay_minutes: number;
  timezone: string;
}

export interface PreFlightResult {
  canStart: boolean;
  campaignStatus: CampaignStatus;
  sessions: PairStatus;
  callingHours: {
    allowed: boolean;
    startHour: number;
    endHour: number;
    currentHour: number;
    timezone: string;
  };
  agentAvailable: boolean;
  counts: {
    eligiblePending: number;
    delayedRetry: number;
    interrupted: number;
    optedOutSkipped: number;
    totalContacts: number;
  };
  provider: string;
  callCategory: CallCategory;
  blockers: string[];
}

@Injectable()
export class CallingEngineService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(CallingEngineService.name);
  private readonly wrapUpTimers = new Map<string, NodeJS.Timeout>();
  private reconcileTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly db: DatabaseService,
    private readonly sessions: SessionLeaseService,
    private readonly realtime: RealtimeBusService,
    private readonly audit: AuditService,
    private readonly webhooks: WebhooksService,
    private readonly s3: S3StorageService,
    private readonly ai: AiService,
    @Inject(CALLING_PROVIDER) private readonly provider: CallingProvider,
  ) {}

  getProviderName(): string {
    return this.provider.name;
  }

  getProvider(): CallingProvider {
    return this.provider;
  }

  async onModuleInit() {
    this.sessions.setDisconnectExpiredHandler(async (companyId, userId, missing) => {
      await this.handleDisconnectExpired(companyId, userId, missing);
    });

    // Fail-safe on server restart: stop running campaigns and attempt hard hangup on active calls.
    try {
      const running = await this.db.query<{ id: string; company_id: string; owner_id: string }>(
        `update campaigns
         set status = 'stopped', stop_reason = 'server_restart', paused_at = now(), updated_at = now()
         where status = 'running'
         returning id, company_id, owner_id`,
      );
      for (const c of running.rows) {
        await this.hangupActiveAttemptsForCampaign(c.id, c.company_id, c.owner_id, 'server_restart');
        this.logger.warn(`Fail-safe stopped campaign ${c.id} on startup`);
      }
    } catch (err) {
      this.logger.warn(`Startup fail-safe skipped (DB not ready yet?): ${String(err)}`);
    }

    this.reconcileTimer = setInterval(() => {
      this.reconcilePendingHangups().catch(err =>
        this.logger.warn(`Reconciliation error: ${String(err)}`),
      );
    }, 10_000);
    this.reconcileTimer.unref?.();
  }

  onModuleDestroy() {
    if (this.reconcileTimer) clearInterval(this.reconcileTimer);
    for (const timer of this.wrapUpTimers.values()) clearTimeout(timer);
    this.wrapUpTimers.clear();
  }

  private clearWrapUp(campaignId: string) {
    const existing = this.wrapUpTimers.get(campaignId);
    if (existing) {
      clearTimeout(existing);
      this.wrapUpTimers.delete(campaignId);
    }
  }

  private async loadCampaign(campaignId: string, companyId: string): Promise<CampaignRow> {
    const res = await this.db.query<CampaignRow>(
      `select c.*, co.timezone
       from campaigns c
       join companies co on co.id = c.company_id
       where c.id = $1 and c.company_id = $2`,
      [campaignId, companyId],
    );
    if (!res.rows[0]) throw new NotFoundException('Campaign not found');
    return res.rows[0];
  }

  private assertCampaignAccess(campaign: CampaignRow, auth: AuthContext) {
    if (
      auth.kind === 'user' &&
      (auth.role === 'agent' || auth.deviceType === 'mobile') &&
      campaign.owner_id !== auth.userId
    ) {
      throw new NotFoundException('Campaign not found');
    }
  }

  async preFlightCheck(campaignId: string, auth: AuthContext): Promise<PreFlightResult> {
    const campaign = await this.loadCampaign(campaignId, auth.companyId);
    this.assertCampaignAccess(campaign, auth);

    const sessions = this.sessions.getPairStatus(campaign.company_id, campaign.owner_id);
    const hours = isWithinCallingHours(
      campaign.calling_start_hour,
      campaign.calling_end_hour,
      campaign.timezone || 'Asia/Kolkata',
    );

    const conflict = await this.db.query<{ id: string }>(
      `select id from campaigns
       where company_id = $1 and agent_phone_hash = $2 and status = 'running' and id <> $3
       limit 1`,
      [campaign.company_id, campaign.agent_phone_hash, campaign.id],
    );
    const agentAvailable = conflict.rowCount === 0;

    const countsRes = await this.db.query<{
      total: string;
      eligible_pending: string;
      delayed_retry: string;
      interrupted: string;
      opted_out_skipped: string;
    }>(
      `select
         count(*)::text as total,
         count(*) filter (
           where ct.status = 'pending'
             and (ct.next_attempt_at is null or ct.next_attempt_at <= now())
             and not exists (
               select 1 from opt_outs o
               where (o.company_id = ct.company_id or o.company_id is null)
                 and o.phone_hash = ct.phone_hash
             )
         )::text as eligible_pending,
         count(*) filter (
           where ct.status = 'pending' and ct.next_attempt_at > now()
         )::text as delayed_retry,
         count(*) filter (where ct.status = 'interrupted')::text as interrupted,
         count(*) filter (
           where ct.status = 'opted_out'
              or (ct.status = 'pending' and exists (
                select 1 from opt_outs o
                where (o.company_id = ct.company_id or o.company_id is null)
                  and o.phone_hash = ct.phone_hash
              ))
         )::text as opted_out_skipped
       from contacts ct
       where ct.campaign_id = $1`,
      [campaign.id],
    );
    const c = countsRes.rows[0];
    const counts = {
      eligiblePending: Number(c?.eligible_pending ?? 0),
      delayedRetry: Number(c?.delayed_retry ?? 0),
      interrupted: Number(c?.interrupted ?? 0),
      optedOutSkipped: Number(c?.opted_out_skipped ?? 0),
      totalContacts: Number(c?.total ?? 0),
    };

    const blockers: string[] = [];
    if (!sessions.webConnected) blockers.push('Web dashboard session is not connected');
    if (!sessions.mobileConnected) blockers.push('Flutter mobile app session is not connected');
    if (!hours.allowed) {
      blockers.push(
        `Outside permitted calling hours (${campaign.calling_start_hour}:00–${campaign.calling_end_hour}:00 ${campaign.timezone})`,
      );
    }
    if (!agentAvailable) blockers.push('Agent already has another running campaign');
    if (counts.eligiblePending === 0 && counts.delayedRetry === 0) {
      blockers.push('No eligible pending contacts in this campaign');
    }

    return {
      canStart: blockers.length === 0,
      campaignStatus: campaign.status,
      sessions,
      callingHours: {
        allowed: hours.allowed,
        startHour: campaign.calling_start_hour,
        endHour: campaign.calling_end_hour,
        currentHour: hours.currentHour,
        timezone: campaign.timezone || 'Asia/Kolkata',
      },
      agentAvailable,
      counts,
      provider: this.provider.name,
      callCategory: campaign.call_category,
      blockers,
    };
  }

  async startCampaign(campaignId: string, auth: AuthContext) {
    const campaign = await this.loadCampaign(campaignId, auth.companyId);
    this.assertCampaignAccess(campaign, auth);

    if (!canStartCampaign(campaign.status)) {
      throw new ConflictException(
        campaign.status === 'stopped'
          ? 'Campaign is stopped. Use POST /campaigns/:id/resume to manually resume it.'
          : `Campaign cannot be started from status "${campaign.status}"`,
      );
    }

    const pre = await this.preFlightCheck(campaignId, auth);
    if (!pre.canStart) {
      throw new ConflictException({ message: pre.blockers.join('; '), blockers: pre.blockers });
    }

    try {
      await this.db.query(
        `update campaigns
         set status = 'running', stop_reason = null, paused_at = null,
             started_at = coalesce(started_at, now()), updated_at = now()
         where id = $1 and status = 'draft'`,
        [campaignId],
      );
    } catch {
      throw new ConflictException('Agent already has another running campaign');
    }

    await this.emitCampaignState(campaign.company_id, campaign.owner_id, campaignId, 'running', null);
    await this.audit.log({
      companyId: campaign.company_id,
      actorUserId: auth.userId,
      actorType: auth.kind,
      action: 'campaign.started',
      entityType: 'campaign',
      entityId: campaignId,
      metadata: { eligibleContacts: pre.counts.eligiblePending, provider: this.provider.name },
    });
    await this.webhooks.enqueueEvent(campaign.company_id, 'campaign.started', {
      campaignId,
      name: campaign.name,
      provider: this.provider.name,
    });

    await this.callNext(campaignId);
    return { status: 'running', preFlight: pre };
  }

  async resumeCampaign(
    campaignId: string,
    auth: AuthContext,
    options: { retryInterrupted?: boolean } = {},
  ) {
    const campaign = await this.loadCampaign(campaignId, auth.companyId);
    this.assertCampaignAccess(campaign, auth);

    if (!canResumeCampaign(campaign.status)) {
      throw new ConflictException(`Only stopped campaigns can be resumed (current: "${campaign.status}")`);
    }

    // Check if user wants to requeue interrupted contacts BEFORE pre-flight count check.
    if (options.retryInterrupted) {
      await this.db.query(
        `update contacts
         set status = 'pending', next_attempt_at = null, updated_at = now()
         where campaign_id = $1 and status = 'interrupted'`,
        [campaignId],
      );
    }

    const pre = await this.preFlightCheck(campaignId, auth);
    if (!pre.canStart) {
      throw new ConflictException({ message: pre.blockers.join('; '), blockers: pre.blockers });
    }

    try {
      await this.db.query(
        `update campaigns
         set status = 'running', stop_reason = null, paused_at = null, updated_at = now()
         where id = $1 and status = 'stopped'`,
        [campaignId],
      );
    } catch {
      throw new ConflictException('Agent already has another running campaign');
    }

    await this.emitCampaignState(campaign.company_id, campaign.owner_id, campaignId, 'running', null);
    await this.audit.log({
      companyId: campaign.company_id,
      actorUserId: auth.userId,
      actorType: auth.kind,
      action: 'campaign.resumed',
      entityType: 'campaign',
      entityId: campaignId,
      metadata: { retryInterrupted: Boolean(options.retryInterrupted) },
    });
    await this.webhooks.enqueueEvent(campaign.company_id, 'campaign.started', {
      campaignId,
      name: campaign.name,
      resumed: true,
    });

    await this.callNext(campaignId);
    return { status: 'running', preFlight: pre };
  }

  async stopCampaign(
    campaignId: string,
    auth: AuthContext,
    reason: StopReason = 'user_stop',
  ) {
    const campaign = await this.loadCampaign(campaignId, auth.companyId);
    this.assertCampaignAccess(campaign, auth);

    this.clearWrapUp(campaignId);

    if (canStopCampaign(campaign.status)) {
      await this.db.query(
        `update campaigns
         set status = 'stopped', stop_reason = $2, paused_at = now(), updated_at = now()
         where id = $1 and status = 'running'`,
        [campaignId, reason],
      );
    } else if (campaign.status === 'stopped') {
      // Ensure any stray active call attempt is still terminated.
      await this.hangupActiveAttemptsForCampaign(
        campaign.id,
        campaign.company_id,
        campaign.owner_id,
        reason,
      );
      return { status: 'stopped', stopReason: campaign.stop_reason };
    } else {
      throw new ConflictException(`Campaign cannot be stopped from status "${campaign.status}"`);
    }

    const hungUp = await this.hangupActiveAttemptsForCampaign(
      campaign.id,
      campaign.company_id,
      campaign.owner_id,
      reason,
    );

    await this.emitCampaignState(campaign.company_id, campaign.owner_id, campaignId, 'stopped', reason);
    await this.audit.log({
      companyId: campaign.company_id,
      actorUserId: auth.userId,
      actorType: auth.kind,
      action: 'campaign.stopped',
      entityType: 'campaign',
      entityId: campaignId,
      metadata: { reason, hungUpAttempts: hungUp },
    });
    await this.webhooks.enqueueEvent(campaign.company_id, 'campaign.stopped', {
      campaignId,
      reason,
      hungUpAttempts: hungUp,
    });

    return { status: 'stopped', stopReason: reason, hungUpAttempts: hungUp };
  }

  async handleDisconnectExpired(
    companyId: string,
    userId: string,
    missing: DeviceType | 'both',
  ): Promise<void> {
    const reason: StopReason =
      missing === 'both'
        ? 'both_disconnected'
        : missing === 'web'
          ? 'web_disconnected'
          : 'mobile_disconnected';

    const running = await this.db.query<{ id: string }>(
      `update campaigns
       set status = 'stopped', stop_reason = $3, paused_at = now(), updated_at = now()
       where company_id = $1 and owner_id = $2 and status = 'running'
       returning id`,
      [companyId, userId, reason],
    );

    for (const row of running.rows) {
      this.clearWrapUp(row.id);
      const hungUp = await this.hangupActiveAttemptsForCampaign(row.id, companyId, userId, reason);
      await this.emitCampaignState(companyId, userId, row.id, 'stopped', reason);
      await this.audit.log({
        companyId,
        actorUserId: userId,
        actorType: 'system',
        action: 'campaign.auto_stopped_disconnect',
        entityType: 'campaign',
        entityId: row.id,
        metadata: { missing, reason, hungUpAttempts: hungUp },
      });
      await this.webhooks.enqueueEvent(companyId, 'campaign.stopped', {
        campaignId: row.id,
        reason,
        hungUpAttempts: hungUp,
      });
      this.logger.warn(`Auto-stopped campaign ${row.id} (${reason}), hard hangup count=${hungUp}`);
    }
  }

  /**
   * Hard hangup for every active call attempt on a campaign.
   * Marks contacts as `interrupted` (never silently `pending`!) so operators explicitly decide on resume.
   */
  private async hangupActiveAttemptsForCampaign(
    campaignId: string,
    companyId: string,
    ownerId: string,
    reason: string,
  ): Promise<number> {
    const active = await this.db.query<{
      id: string;
      contact_id: string;
      provider_call_sid: string | null;
      status: AttemptStatus;
      started_at: Date;
    }>(
      `select id, contact_id, provider_call_sid, status, started_at
       from call_attempts
       where campaign_id = $1 and status in ('initiating', 'ringing', 'answered', 'hangup_pending')`,
      [campaignId],
    );

    let count = 0;
    for (const attempt of active.rows) {
      count++;
      await this.hangupSingleAttempt(
        attempt.id,
        attempt.contact_id,
        campaignId,
        companyId,
        ownerId,
        attempt.provider_call_sid,
        reason,
        attempt.started_at,
      );
    }

    // Also guard against any orphan contact stuck in 'calling'.
    await this.db.query(
      `update contacts
       set status = 'interrupted', updated_at = now()
       where campaign_id = $1 and status = 'calling'`,
      [campaignId],
    );

    return count;
  }

  private async hangupSingleAttempt(
    attemptId: string,
    contactId: string,
    campaignId: string,
    companyId: string,
    ownerId: string,
    providerCallSid: string | null,
    reason: string,
    startedAt: Date,
  ): Promise<void> {
    // Move attempt to hangup_pending first.
    await this.db.query(
      `update call_attempts
       set status = 'hangup_pending', hangup_reason = $2, ended_by = $3, updated_at = now()
       where id = $1 and status not in ('completed', 'no_answer', 'busy', 'failed', 'interrupted')`,
      [attemptId, reason, reason],
    );

    // Notify surviving clients immediately (also instructs Flutter sandbox UI to end call).
    this.realtime.emitToUser(companyId, ownerId, 'hangup', {
      campaignId,
      contactId,
      attemptId,
      providerCallSid,
      reason,
    });

    if (!providerCallSid) {
      // Provider call has not returned a SID yet; keep hangup_pending until initiateCall resolves.
      // (initiateCall re-checks campaign status immediately after receiving SID and hangs it up!)
      return;
    }

    try {
      const res = await this.provider.hangupCall(providerCallSid);
      if (!res.accepted) throw new Error('Provider rejected hangup');

      const durationSeconds = Math.max(0, Math.round((Date.now() - startedAt.getTime()) / 1000));
      await this.db.query(
        `update call_attempts
         set status = 'interrupted', duration_seconds = greatest(duration_seconds, $2),
             ended_at = coalesce(ended_at, now()), updated_at = now()
         where id = $1 and status not in ('completed', 'no_answer', 'busy', 'failed')`,
        [attemptId, durationSeconds],
      );
      await this.db.query(
        `update contacts set status = 'interrupted', updated_at = now()
         where id = $1 and status = 'calling'`,
        [contactId],
      );
      await this.writeCallLog(companyId, campaignId, contactId, attemptId, 'call.hard_hangup', 'system', {
        providerCallSid,
        reason,
        durationSeconds,
      });
      await this.webhooks.enqueueEvent(companyId, 'call.interrupted', {
        campaignId,
        contactId,
        attemptId,
        providerCallSid,
        reason,
        durationSeconds,
      });
    } catch (err) {
      this.logger.error(`Hard hangup FAILED for attempt ${attemptId} (${providerCallSid}): ${String(err)}`);
      await this.db.query(
        `update call_attempts set status = 'hangup_failed', updated_at = now() where id = $1`,
        [attemptId],
      );
      await this.writeCallLog(companyId, campaignId, contactId, attemptId, 'call.hangup_failed', 'system', {
        providerCallSid,
        reason,
        error: String(err),
      });
    }
  }

  /**
   * Advances sequential calling by exactly one contact.
   * Implements full in-flight race protection against disconnect during provider.initiateCall().
   */
  async callNext(campaignId: string): Promise<void> {
    this.clearWrapUp(campaignId);

    const cRes = await this.db.query<CampaignRow>(
      `select c.*, co.timezone
       from campaigns c
       join companies co on co.id = c.company_id
       where c.id = $1 and c.status = 'running'`,
      [campaignId],
    );
    const campaign = cRes.rows[0];
    if (!campaign) return;

    // 1. Check dual session lease before every dial.
    const pair = this.sessions.getPairStatus(campaign.company_id, campaign.owner_id);
    if (!pair.ready) {
      const reason: StopReason =
        !pair.webConnected && !pair.mobileConnected
          ? 'both_disconnected'
          : !pair.webConnected
            ? 'web_disconnected'
            : 'mobile_disconnected';
      await this.db.query(
        `update campaigns set status = 'stopped', stop_reason = $2, paused_at = now(), updated_at = now()
         where id = $1 and status = 'running'`,
        [campaignId, reason],
      );
      await this.emitCampaignState(campaign.company_id, campaign.owner_id, campaignId, 'stopped', reason);
      return;
    }

    // 2. Enforce India/company calling hours before every dial.
    const hours = isWithinCallingHours(
      campaign.calling_start_hour,
      campaign.calling_end_hour,
      campaign.timezone || 'Asia/Kolkata',
    );
    if (!hours.allowed) {
      await this.db.query(
        `update campaigns set status = 'stopped', stop_reason = 'outside_calling_hours', paused_at = now(), updated_at = now()
         where id = $1 and status = 'running'`,
        [campaignId],
      );
      await this.emitCampaignState(
        campaign.company_id,
        campaign.owner_id,
        campaignId,
        'stopped',
        'outside_calling_hours',
      );
      return;
    }

    // 3. Re-scrub any pending contact that was added to global/company opt_outs since import.
    await this.db.query(
      `update contacts ct
       set status = 'opted_out', updated_at = now()
       where ct.campaign_id = $1 and ct.status = 'pending'
         and exists (
           select 1 from opt_outs o
           where (o.company_id = ct.company_id or o.company_id is null)
             and o.phone_hash = ct.phone_hash
         )`,
      [campaignId],
    );

    // 4. Atomically claim the next single contact (prioritizing scheduled callbacks).
    let contact: {
      id: string;
      name: string | null;
      phone_encrypted: string;
      phone_masked: string;
      attempt_count: number;
    } | null = null;

    try {
      const claim = await this.db.query<{
        id: string;
        name: string | null;
        phone_encrypted: string;
        phone_masked: string;
        attempt_count: number;
      }>(
        `update contacts
         set status = 'calling', attempt_count = attempt_count + 1, updated_at = now()
         where id = (
           select id from contacts
           where campaign_id = $1
             and status = 'pending'
             and (next_attempt_at is null or next_attempt_at <= now())
           order by callback_at asc nulls last, next_attempt_at asc nulls first, created_at asc
           limit 1
           for update skip locked
         )
         returning id, name, phone_encrypted, phone_masked, attempt_count`,
        [campaignId],
      );
      contact = claim.rows[0] ?? null;
    } catch (err: any) {
      if (err?.code === '23505') return; // Another live call already exists for this campaign
      throw err;
    }

    if (!contact) {
      // Check if there are delayed retries still pending or if we are truly done.
      const pendingRes = await this.db.query<{ count: string; next_at: Date | null }>(
        `select count(*)::text as count, min(next_attempt_at) as next_at
         from contacts where campaign_id = $1 and status = 'pending'`,
        [campaignId],
      );
      const remaining = Number(pendingRes.rows[0]?.count ?? 0);
      if (remaining > 0 && pendingRes.rows[0]?.next_at) {
        const delayMs = Math.max(5_000, pendingRes.rows[0].next_at.getTime() - Date.now());
        this.scheduleNextCall(campaignId, Math.min(delayMs, 60_000));
        return;
      }

      const completed = await this.db.query(
        `update campaigns
         set status = 'completed', stop_reason = 'completed', completed_at = now(), updated_at = now()
         where id = $1 and status = 'running'
           and not exists (select 1 from contacts where campaign_id = $1 and status = 'calling')
         returning id`,
        [campaignId],
      );
      if (completed.rowCount) {
        await this.emitCampaignState(
          campaign.company_id,
          campaign.owner_id,
          campaignId,
          'completed',
          'completed',
        );
        await this.audit.log({
          companyId: campaign.company_id,
          actorType: 'system',
          action: 'campaign.completed',
          entityType: 'campaign',
          entityId: campaignId,
        });
        await this.webhooks.enqueueEvent(campaign.company_id, 'campaign.completed', { campaignId });
      }
      return;
    }

    // 5. Write call_attempts BEFORE calling provider (prevents duplicate dials & enables hard hangup).
    const idempotencyKey = `${campaignId}:${contact.id}:${contact.attempt_count}`;
    const attemptRes = await this.db.query<{ id: string; started_at: Date }>(
      `insert into call_attempts
         (company_id, campaign_id, contact_id, attempt_no, idempotency_key, provider_name, status)
       values ($1, $2, $3, $4, $5, $6, 'initiating')
       on conflict (idempotency_key) do update set updated_at = now()
       returning id, started_at`,
      [campaign.company_id, campaignId, contact.id, contact.attempt_count, idempotencyKey, this.provider.name],
    );
    const attempt = attemptRes.rows[0];

    let customerPhone = '';
    let agentPhone = '';
    try {
      customerPhone = decryptSecret(contact.phone_encrypted);
      agentPhone = decryptSecret(campaign.agent_phone_encrypted);
    } catch (err) {
      await this.finalizeAttemptOutcome(
        attempt.id,
        'failed',
        0,
        'decryption_error',
        'system',
        { error: String(err) },
        'system',
      );
      return;
    }

    let initResult;
    try {
      initResult = await this.provider.initiateCall({
        attemptId: attempt.id,
        idempotencyKey,
        campaignId,
        companyId: campaign.company_id,
        agentPhone,
        customerPhone,
        cliNumber: campaign.cli_number,
        callCategory: campaign.call_category,
        webhookUrl: `/webhooks/calls/${this.provider.name}`,
      });
    } catch (err) {
      this.logger.error(`Provider initiateCall failed for campaign ${campaignId}: ${String(err)}`);
      await this.finalizeAttemptOutcome(
        attempt.id,
        'failed',
        0,
        'provider_initiate_error',
        'system',
        { error: String(err) },
        'system',
      );
      return;
    }

    // Store provider_call_sid immediately.
    await this.db.query(
      `update call_attempts
       set provider_call_sid = $2,
           status = case when status = 'initiating' then 'ringing' else status end,
           raw_provider_data = coalesce(raw_provider_data, '{}'::jsonb) || $3::jsonb,
           updated_at = now()
       where id = $1`,
      [attempt.id, initResult.providerCallSid, JSON.stringify(initResult.raw ?? {})],
    );

    await this.writeCallLog(
      campaign.company_id,
      campaignId,
      contact.id,
      attempt.id,
      'call.initiated',
      this.provider.name === 'mock' ? 'mock' : 'system',
      {
        provider: this.provider.name,
        providerCallSid: initResult.providerCallSid,
        attemptNo: contact.attempt_count,
        phoneMasked: contact.phone_masked,
      },
    );

    // 6. CRITICAL RACE CHECK: Did campaign stop or session drop while initiateCall() was in flight?
    const latest = await this.db.query<{ status: CampaignStatus; stop_reason: string | null }>(
      'select status, stop_reason from campaigns where id = $1',
      [campaignId],
    );
    const stillRunning = latest.rows[0]?.status === 'running';
    const stillReady = this.sessions.isPairReady(campaign.company_id, campaign.owner_id);

    if (!stillRunning || !stillReady) {
      const reason = latest.rows[0]?.stop_reason ?? 'dual_session_disconnect';
      this.logger.warn(`In-flight stop race detected on attempt ${attempt.id}; firing immediate hard hangup`);
      await this.hangupSingleAttempt(
        attempt.id,
        contact.id,
        campaignId,
        campaign.company_id,
        campaign.owner_id,
        initResult.providerCallSid,
        reason,
        attempt.started_at,
      );
      return;
    }

    // 7. Broadcast live call update to web + mobile.
    const dialPayload = {
      campaignId,
      contactId: contact.id,
      attemptId: attempt.id,
      providerCallSid: initResult.providerCallSid,
      phone: customerPhone,
      phoneMasked: contact.phone_masked,
      contactName: contact.name,
      callCategory: campaign.call_category,
      attemptNo: contact.attempt_count,
      provider: this.provider.name,
      simulated: this.provider.name === 'mock',
    };
    this.realtime.emitToUser(campaign.company_id, campaign.owner_id, 'call_update', {
      ...dialPayload,
      status: 'ringing',
    });
    if (this.provider.name === 'mock') {
      this.realtime.emitToDevice(campaign.company_id, campaign.owner_id, 'mobile', 'dial', dialPayload);
    }
  }

  /**
   * Sandbox/test-mode completion reported by the Flutter mobile app.
   */
  async handleMockCallEnded(
    auth: AuthContext,
    attemptId: string | undefined,
    contactId: string | undefined,
    outcome: string,
    reportedDurationSeconds?: number,
  ): Promise<{ ok: boolean; status?: string }> {
    if (!ALLOWED_CALL_OUTCOMES.includes(outcome as CallOutcome)) {
      throw new BadRequestException(`outcome must be one of: ${ALLOWED_CALL_OUTCOMES.join(', ')}`);
    }
    if (this.provider.name !== 'mock') {
      throw new BadRequestException('Client-reported call outcomes are only enabled in mock mode');
    }

    const res = attemptId
      ? await this.db.query<{
          id: string;
          company_id: string;
          campaign_id: string;
          contact_id: string;
          provider_call_sid: string | null;
          started_at: Date;
          owner_id: string;
        }>(
          `select a.id, a.company_id, a.campaign_id, a.contact_id, a.provider_call_sid, a.started_at, c.owner_id
           from call_attempts a
           join campaigns c on c.id = a.campaign_id
           where a.id = $1 and a.company_id = $2`,
          [attemptId, auth.companyId],
        )
      : await this.db.query<{
          id: string;
          company_id: string;
          campaign_id: string;
          contact_id: string;
          provider_call_sid: string | null;
          started_at: Date;
          owner_id: string;
        }>(
          `select a.id, a.company_id, a.campaign_id, a.contact_id, a.provider_call_sid, a.started_at, c.owner_id
           from call_attempts a
           join campaigns c on c.id = a.campaign_id
           where a.contact_id = $1 and a.company_id = $2
           order by a.created_at desc limit 1`,
          [contactId, auth.companyId],
        );

    const row = res.rows[0];
    if (
      !row ||
      ((auth.role === 'agent' || auth.deviceType === 'mobile') && row.owner_id !== auth.userId)
    ) {
      throw new NotFoundException('Active call attempt not found');
    }

    const attemptStatus: AttemptStatus = outcome === 'answered' ? 'completed' : (outcome as AttemptStatus);
    let durationSeconds: number;
    const hasReportedDuration =
      typeof reportedDurationSeconds === 'number' &&
      Number.isFinite(reportedDurationSeconds) &&
      reportedDurationSeconds >= 0;

    if (hasReportedDuration) {
      durationSeconds = Math.round(reportedDurationSeconds);
      if (this.provider instanceof MockProvider && row.provider_call_sid) {
        this.provider.recordSimulatedEnd(row.provider_call_sid, attemptStatus);
      }
    } else if (outcome !== 'answered') {
      durationSeconds = 0;
      if (this.provider instanceof MockProvider && row.provider_call_sid) {
        this.provider.recordSimulatedEnd(row.provider_call_sid, attemptStatus);
      }
    } else {
      durationSeconds = Math.max(0, Math.round((Date.now() - row.started_at.getTime()) / 1000));
      if (this.provider instanceof MockProvider && row.provider_call_sid) {
        durationSeconds = this.provider.recordSimulatedEnd(row.provider_call_sid, attemptStatus);
      }
    }

    await this.finalizeAttemptOutcome(
      row.id,
      attemptStatus,
      durationSeconds,
      outcome,
      'agent_mock',
      { outcome, durationSeconds, simulated: true },
      'mock',
    );
    return { ok: true, status: outcome };
  }

  /**
   * Verified incoming provider webhook handler (monotonic + idempotent).
   */
  async handleProviderWebhook(
    providerName: string,
    headers: Record<string, string | string[] | undefined>,
    rawBody: string,
    parsedBody: Record<string, unknown>,
  ): Promise<{ accepted: boolean; ignored?: boolean; reason?: string }> {
    if (providerName !== this.provider.name) {
      throw new BadRequestException(`Unsupported webhook provider: ${providerName}`);
    }
    if (!this.provider.verifyWebhook(headers, rawBody)) {
      throw new BadRequestException('Invalid webhook signature');
    }
    const event = this.provider.parseWebhook(parsedBody);
    if (!event) {
      return { accepted: true, ignored: true, reason: 'Unrecognized event payload' };
    }

    const attemptRes = await this.db.query<{
      id: string;
      company_id: string;
      campaign_id: string;
      contact_id: string;
      status: AttemptStatus;
      owner_id: string;
    }>(
      `select a.id, a.company_id, a.campaign_id, a.contact_id, a.status, c.owner_id
       from call_attempts a
       join campaigns c on c.id = a.campaign_id
       where a.provider_name = $1 and a.provider_call_sid = $2`,
      [providerName, event.providerCallSid],
    );
    const attempt = attemptRes.rows[0];
    if (!attempt) {
      return { accepted: true, ignored: true, reason: 'Attempt not found for providerCallSid' };
    }

    if (!canTransitionAttempt(attempt.status, event.status)) {
      return { accepted: true, ignored: true, reason: `Ignored non-monotonic transition ${attempt.status} -> ${event.status}` };
    }

    if (TERMINAL_ATTEMPT_STATUSES.has(event.status)) {
      await this.finalizeAttemptOutcome(
        attempt.id,
        event.status,
        event.durationSeconds,
        event.hangupCause ?? event.status,
        event.endedBy ?? 'provider',
        event.raw,
        'provider_webhook',
      );
    } else {
      await this.db.query(
        `update call_attempts
         set status = $2,
             answered_at = case when $2 = 'answered' then coalesce(answered_at, now()) else answered_at end,
             raw_provider_data = coalesce(raw_provider_data, '{}'::jsonb) || $3::jsonb,
             updated_at = now()
         where id = $1`,
        [attempt.id, event.status, JSON.stringify(event.raw)],
      );
      await this.writeCallLog(
        attempt.company_id,
        attempt.campaign_id,
        attempt.contact_id,
        attempt.id,
        `call.${event.status}`,
        'provider_webhook',
        event.raw,
      );
      this.realtime.emitToUser(attempt.company_id, attempt.owner_id, 'call_update', {
        campaignId: attempt.campaign_id,
        contactId: attempt.contact_id,
        attemptId: attempt.id,
        providerCallSid: event.providerCallSid,
        status: event.status,
      });
    }

    return { accepted: true };
  }

  private async finalizeAttemptOutcome(
    attemptId: string,
    nextStatus: AttemptStatus,
    durationSeconds: number,
    hangupReason: string,
    endedBy: string,
    raw: Record<string, unknown>,
    source: 'system' | 'provider_webhook' | 'agent' | 'mock',
  ): Promise<void> {
    const updated = await this.db.query<{
      id: string;
      company_id: string;
      campaign_id: string;
      contact_id: string;
      attempt_no: number;
      provider_call_sid: string | null;
      owner_id: string;
      wrap_up_seconds: number;
      max_attempts: number;
      retry_delay_minutes: number;
      campaign_status: CampaignStatus;
    }>(
      `update call_attempts a
       set status = $2,
           duration_seconds = greatest(a.duration_seconds, $3),
           hangup_reason = $4,
           ended_by = $5,
           ended_at = coalesce(a.ended_at, now()),
           answered_at = case when $2 = 'completed' then coalesce(a.answered_at, now()) else a.answered_at end,
           raw_provider_data = coalesce(a.raw_provider_data, '{}'::jsonb) || $6::jsonb,
           updated_at = now()
       from campaigns c
       where a.id = $1
         and c.id = a.campaign_id
         and a.status not in ('completed', 'no_answer', 'busy', 'failed', 'interrupted')
       returning a.id, a.company_id, a.campaign_id, a.contact_id, a.attempt_no, a.provider_call_sid,
                 c.owner_id, c.wrap_up_seconds, c.max_attempts, c.retry_delay_minutes, c.status as campaign_status`,
      [attemptId, nextStatus, durationSeconds, hangupReason, endedBy, JSON.stringify(raw)],
    );

    const row = updated.rows[0];
    if (!row) return;

    const rawContactStatus: ContactStatus =
      nextStatus === 'completed' || nextStatus === 'answered'
        ? 'answered'
        : nextStatus === 'no_answer' ||
            nextStatus === 'busy' ||
            nextStatus === 'failed' ||
            nextStatus === 'interrupted'
          ? nextStatus
          : 'failed';

    // Fetch existing disposition/notes so AI can verify whether the call was truly Answered or Not Answered.
    const ctMeta = await this.db.query<{ disposition: string | null; notes: string | null }>(
      'select disposition, notes from contacts where id = $1',
      [row.contact_id],
    );
    const verification = await this.ai.verifyCallOutcome({
      rawStatus: rawContactStatus,
      durationSeconds,
      hangupReason,
      endedBy,
      disposition: ctMeta.rows[0]?.disposition ?? null,
      notes: ctMeta.rows[0]?.notes ?? null,
    });
    const contactStatus = verification.verifiedStatus;

    await this.writeCallLog(
      row.company_id,
      row.campaign_id,
      row.contact_id,
      row.id,
      'ai.call_verified',
      'system',
      {
        rawStatus: rawContactStatus,
        verifiedStatus: contactStatus,
        isAnswered: verification.isAnswered,
        confidence: verification.confidence,
        reason: verification.reason,
        checkedBy: verification.checkedBy,
      },
    );

    const shouldRetry =
      (contactStatus === 'no_answer' || contactStatus === 'busy') &&
      row.attempt_no < row.max_attempts &&
      row.campaign_status === 'running';

    if (shouldRetry) {
      await this.db.query(
        `update contacts
         set status = 'pending',
             next_attempt_at = now() + ($2::int || ' minutes')::interval,
             updated_at = now()
         where id = $1 and status = 'calling'`,
        [row.contact_id, row.retry_delay_minutes],
      );
    } else {
      await this.db.query(
        `update contacts set status = $2, updated_at = now()
         where id = $1 and status = 'calling'`,
        [row.contact_id, contactStatus],
      );
    }

    await this.writeCallLog(
      row.company_id,
      row.campaign_id,
      row.contact_id,
      row.id,
      nextStatus === 'interrupted' ? 'call.interrupted' : 'call.completed',
      source,
      { status: nextStatus, contactStatus, durationSeconds, hangupReason, endedBy, willRetry: shouldRetry },
    );

    this.realtime.emitToUser(row.company_id, row.owner_id, 'call_update', {
      campaignId: row.campaign_id,
      contactId: row.contact_id,
      attemptId: row.id,
      providerCallSid: row.provider_call_sid,
      status: contactStatus,
      durationSeconds,
      willRetry: shouldRetry,
    });

    await this.webhooks.enqueueEvent(
      row.company_id,
      nextStatus === 'interrupted' ? 'call.interrupted' : 'call.completed',
      {
        campaignId: row.campaign_id,
        contactId: row.contact_id,
        attemptId: row.id,
        providerCallSid: row.provider_call_sid,
        outcome: contactStatus,
        durationSeconds,
        hangupReason,
        willRetry: shouldRetry,
      },
    );

    if (row.campaign_status === 'running' && nextStatus !== 'interrupted') {
      this.scheduleNextCall(row.campaign_id, Math.max(0, row.wrap_up_seconds) * 1000);
    }

    // Best-effort upload of call metadata JSON (and recording .mp3 if provider supplies recordingUrl) to S3.
    const recordingUrl =
      typeof raw?.recordingUrl === 'string' && raw.recordingUrl.trim()
        ? raw.recordingUrl.trim()
        : typeof raw?.recording_url === 'string' && raw.recording_url.trim()
          ? raw.recording_url.trim()
          : null;
    this.syncCallRecordToS3(row.id, durationSeconds, recordingUrl).catch(err =>
      this.logger.warn(`S3 sync failed for attempt ${row.id}: ${String(err)}`),
    );
  }

  private async syncCallRecordToS3(
    attemptId: string,
    durationSeconds: number,
    recordingUrl: string | null,
  ): Promise<void> {
    if (!this.s3.isEnabled()) return;

    const meta = await this.db.query<{
      id: string;
      company_id: string;
      campaign_id: string;
      contact_id: string;
      started_at: Date;
      duration_seconds: number;
      contact_name: string | null;
      customer_phone_encrypted: string;
      agent_phone_encrypted: string;
      timezone: string;
    }>(
      `select a.id, a.company_id, a.campaign_id, a.contact_id, a.started_at, a.duration_seconds,
              ct.name as contact_name, ct.phone_encrypted as customer_phone_encrypted,
              c.agent_phone_encrypted, co.timezone
       from call_attempts a
       join contacts ct on ct.id = a.contact_id
       join campaigns c on c.id = a.campaign_id
       join companies co on co.id = a.company_id
       where a.id = $1`,
      [attemptId],
    );
    const info = meta.rows[0];
    if (!info) return;

    const dialer = decryptSecret(info.agent_phone_encrypted);
    const recipient = decryptSecret(info.customer_phone_encrypted);
    const timezone = info.timezone || 'Asia/Kolkata';

    let filename: string | null = null;
    let recordingKey: string | null = null;
    if (recordingUrl) {
      const { date } = formatCallDateTime(info.started_at, timezone);
      const uploaded = await this.s3.downloadAndUploadRecording(date, recordingUrl);
      filename = uploaded.filename;
      recordingKey = uploaded.key;
    }

    const record = buildS3CallRecord({
      name: info.contact_name || 'Unknown',
      dialer,
      recipient,
      startedAt: info.started_at,
      durationSeconds: Math.max(durationSeconds, info.duration_seconds || 0),
      filename,
      timezone,
    });

    const idKey = filename ? filename.replace(/\.[^.]+$/, '') : info.id;
    const metadataKey = await this.s3.uploadCallMetadata(record, idKey);

    // Verify both the JSON record and recording audio safely landed in S3 with non-zero bytes.
    const metadataCheck = await this.s3.verifyObjectExists(metadataKey);
    const recordingCheck = recordingUrl
      ? await this.s3.verifyObjectExists(recordingKey)
      : null;
    const auditReport = await this.ai.auditS3Transfer({
      record,
      metadataCheck,
      recordingExpected: Boolean(recordingUrl),
      recordingCheck,
    });

    await this.writeCallLog(
      info.company_id,
      info.campaign_id,
      info.contact_id,
      info.id,
      auditReport.status === 'error' ? 'ai.s3_verification_failed' : 'ai.s3_verified',
      'system',
      { metadataKey, recordingKey, record, metadataCheck, recordingCheck, audit: auditReport },
    );

    if (auditReport.status === 'error') {
      this.logger.warn(`S3 audit FAILED for attempt ${info.id}: ${auditReport.summary}`);
    } else {
      this.logger.log(`S3 audit (${auditReport.status}) for attempt ${info.id}: ${auditReport.summary}`);
    }

    if (recordingUrl && auditReport.recordingSafeInS3 && auditReport.metadataSafeInS3) {
      await this.webhooks.enqueueEvent(info.company_id, 'call.recording_ready', {
        campaignId: info.campaign_id,
        contactId: info.contact_id,
        attemptId: info.id,
        s3Bucket: this.s3.getBucketName(),
        s3MetadataKey: metadataKey,
        s3RecordingKey: recordingKey,
        filename,
        record,
        s3Verified: true,
      });
    }
  }

  /**
   * Uploads a raw recording audio buffer (from the Flutter app's auto-uploader or any partner)
   * in ANY audio format, stores matching metadata JSON in S3, verifies both with HeadObject + AI,
   * and emits `call.recording_ready` webhook to the partner website.
   */
  async attachRecordingBufferToAttempt(
    companyId: string,
    campaignId: string,
    attemptId: string,
    buffer: Buffer,
    originalFilename?: string | null,
    contentType?: string | null,
  ): Promise<{
    metadataKey: string | null;
    recordingKey: string | null;
    filename: string;
    verified: boolean;
    auditStatus: string;
    summary: string;
  }> {
    if (!this.s3.isEnabled()) {
      throw new BadRequestException('Amazon S3 storage is not configured on this server');
    }
    if (!buffer || buffer.length === 0) {
      throw new BadRequestException('Recording file body is empty');
    }

    const meta = await this.db.query<{
      id: string;
      company_id: string;
      campaign_id: string;
      contact_id: string;
      started_at: Date;
      duration_seconds: number;
      contact_name: string | null;
      customer_phone_encrypted: string;
      agent_phone_encrypted: string;
      timezone: string;
    }>(
      `select a.id, a.company_id, a.campaign_id, a.contact_id, a.started_at, a.duration_seconds,
              ct.name as contact_name, ct.phone_encrypted as customer_phone_encrypted,
              c.agent_phone_encrypted, co.timezone
       from call_attempts a
       join contacts ct on ct.id = a.contact_id
       join campaigns c on c.id = a.campaign_id
       join companies co on co.id = a.company_id
       where a.id = $1 and a.campaign_id = $2 and a.company_id = $3`,
      [attemptId, campaignId, companyId],
    );
    const info = meta.rows[0];
    if (!info) throw new NotFoundException('Call attempt not found');

    const timezone = info.timezone || 'Asia/Kolkata';
    const { date } = formatCallDateTime(info.started_at, timezone);
    const uploaded = await this.s3.uploadRecordingAnyFormat(
      date,
      originalFilename,
      buffer,
      contentType,
    );
    const filename = uploaded.filename;
    const recordingKey = uploaded.key;

    const record = buildS3CallRecord({
      name: info.contact_name || 'Unknown',
      dialer: decryptSecret(info.agent_phone_encrypted),
      recipient: decryptSecret(info.customer_phone_encrypted),
      startedAt: info.started_at,
      durationSeconds: info.duration_seconds || 0,
      filename,
      timezone,
    });
    const metadataKey = await this.s3.uploadCallMetadata(record, filename.replace(/\.[^.]+$/, ''));

    const metadataCheck = await this.s3.verifyObjectExists(metadataKey);
    const recordingCheck = await this.s3.verifyObjectExists(recordingKey);
    const auditReport = await this.ai.auditS3Transfer({
      record,
      metadataCheck,
      recordingExpected: true,
      recordingCheck,
    });

    await this.writeCallLog(
      info.company_id,
      info.campaign_id,
      info.contact_id,
      info.id,
      auditReport.status === 'error' ? 'ai.s3_verification_failed' : 'ai.s3_verified',
      'system',
      { metadataKey, recordingKey, filename, originalFilename, metadataCheck, recordingCheck, audit: auditReport },
    );

    const verified = auditReport.metadataSafeInS3 && auditReport.recordingSafeInS3 && auditReport.formatValid;
    if (verified) {
      await this.webhooks.enqueueEvent(info.company_id, 'call.recording_ready', {
        campaignId: info.campaign_id,
        contactId: info.contact_id,
        attemptId: info.id,
        s3Bucket: this.s3.getBucketName(),
        s3MetadataKey: metadataKey,
        s3RecordingKey: recordingKey,
        filename,
        record,
        s3Verified: true,
      });
    }

    return {
      metadataKey,
      recordingKey,
      filename,
      verified,
      auditStatus: auditReport.status,
      summary: auditReport.summary,
    };
  }

  /**
   * Attaches a call recording (.mp3 URL) to an existing call attempt, uploads it to S3,
   * and writes the matching metadata JSON record.
   */
  async attachRecordingToAttempt(
    companyId: string,
    campaignId: string,
    attemptId: string,
    recordingUrl: string,
  ): Promise<{ metadataKey: string | null; recordingKey: string | null; filename: string | null }> {
    if (!this.s3.isEnabled()) {
      throw new BadRequestException('Amazon S3 storage is not configured on this server');
    }
    const meta = await this.db.query<{
      id: string;
      company_id: string;
      campaign_id: string;
      contact_id: string;
      started_at: Date;
      duration_seconds: number;
      contact_name: string | null;
      customer_phone_encrypted: string;
      agent_phone_encrypted: string;
      timezone: string;
    }>(
      `select a.id, a.company_id, a.campaign_id, a.contact_id, a.started_at, a.duration_seconds,
              ct.name as contact_name, ct.phone_encrypted as customer_phone_encrypted,
              c.agent_phone_encrypted, co.timezone
       from call_attempts a
       join contacts ct on ct.id = a.contact_id
       join campaigns c on c.id = a.campaign_id
       join companies co on co.id = a.company_id
       where a.id = $1 and a.campaign_id = $2 and a.company_id = $3`,
      [attemptId, campaignId, companyId],
    );
    const info = meta.rows[0];
    if (!info) throw new NotFoundException('Call attempt not found');

    const timezone = info.timezone || 'Asia/Kolkata';
    const { date } = formatCallDateTime(info.started_at, timezone);
    const uploaded = await this.s3.downloadAndUploadRecording(date, recordingUrl);
    const filename = uploaded.filename;
    const recordingKey = uploaded.key;

    const record = buildS3CallRecord({
      name: info.contact_name || 'Unknown',
      dialer: decryptSecret(info.agent_phone_encrypted),
      recipient: decryptSecret(info.customer_phone_encrypted),
      startedAt: info.started_at,
      durationSeconds: info.duration_seconds || 0,
      filename,
      timezone,
    });
    const metadataKey = await this.s3.uploadCallMetadata(record, filename.replace(/\.[^.]+$/, ''));

    const metadataCheck = await this.s3.verifyObjectExists(metadataKey);
    const recordingCheck = await this.s3.verifyObjectExists(recordingKey);
    const auditReport = await this.ai.auditS3Transfer({
      record,
      metadataCheck,
      recordingExpected: true,
      recordingCheck,
    });

    await this.writeCallLog(
      info.company_id,
      info.campaign_id,
      info.contact_id,
      info.id,
      auditReport.status === 'error' ? 'ai.s3_verification_failed' : 'ai.s3_verified',
      'system',
      { metadataKey, recordingKey, filename, metadataCheck, recordingCheck, audit: auditReport },
    );

    if (auditReport.metadataSafeInS3 && auditReport.recordingSafeInS3 && auditReport.formatValid) {
      await this.webhooks.enqueueEvent(info.company_id, 'call.recording_ready', {
        campaignId: info.campaign_id,
        contactId: info.contact_id,
        attemptId: info.id,
        s3Bucket: this.s3.getBucketName(),
        s3MetadataKey: metadataKey,
        s3RecordingKey: recordingKey,
        filename,
        record,
        s3Verified: true,
      });
    }

    return { metadataKey, recordingKey, filename };
  }

  private scheduleNextCall(campaignId: string, delayMs: number) {
    this.clearWrapUp(campaignId);
    const timer = setTimeout(() => {
      this.wrapUpTimers.delete(campaignId);
      this.callNext(campaignId).catch(err =>
        this.logger.error(`callNext failed for campaign ${campaignId}: ${String(err)}`),
      );
    }, delayMs);
    timer.unref?.();
    this.wrapUpTimers.set(campaignId, timer);
  }

  private async reconcilePendingHangups(): Promise<void> {
    const stuck = await this.db.query<{
      id: string;
      contact_id: string;
      campaign_id: string;
      company_id: string;
      owner_id: string;
      provider_call_sid: string | null;
      hangup_reason: string | null;
      started_at: Date;
    }>(
      `select a.id, a.contact_id, a.campaign_id, a.company_id, c.owner_id,
              a.provider_call_sid, a.hangup_reason, a.started_at
       from call_attempts a
       join campaigns c on c.id = a.campaign_id
       where a.status in ('hangup_pending', 'hangup_failed')
         and a.provider_call_sid is not null
       limit 20`,
    );

    for (const row of stuck.rows) {
      await this.hangupSingleAttempt(
        row.id,
        row.contact_id,
        row.campaign_id,
        row.company_id,
        row.owner_id,
        row.provider_call_sid,
        row.hangup_reason ?? 'reconcile_hangup',
        row.started_at,
      );
    }
  }

  private async writeCallLog(
    companyId: string,
    campaignId: string,
    contactId: string | null,
    attemptId: string | null,
    eventType: string,
    source: 'system' | 'provider_webhook' | 'agent' | 'mock',
    payload: Record<string, unknown>,
  ): Promise<void> {
    await this.db.query(
      `insert into call_logs (company_id, campaign_id, contact_id, attempt_id, event_type, source, payload)
       values ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
      [companyId, campaignId, contactId, attemptId, eventType, source, JSON.stringify(payload)],
    );
  }

  private async emitCampaignState(
    companyId: string,
    ownerId: string,
    campaignId: string,
    status: CampaignStatus,
    stopReason: StopReason | null,
  ) {
    this.realtime.emitToUser(companyId, ownerId, 'campaign_state', {
      campaignId,
      status,
      stopReason,
      at: new Date().toISOString(),
    });
  }
}
