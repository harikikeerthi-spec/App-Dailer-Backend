import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Headers,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { AuditService } from '../audit/audit.service';
import { CallingEngineService } from '../calling/calling-engine.service';
import { escapeCsvCell, parseContactsCsv } from '../common/csv';
import { protectPhone } from '../common/crypto';
import { ApiKeyOrJwtGuard, JwtAuthGuard, Scopes } from '../common/guards';
import { ALLOWED_DISPOSITIONS, AuthContext, CallCategory } from '../common/types';
import { DatabaseService } from '../database/database.service';
import { WebhooksService } from '../webhooks/webhooks.service';

export interface ContactInput {
  phone: string;
  name?: string;
  externalRef?: string;
  consentSource?: string;
  consentRef?: string;
  consentTimestamp?: string;
  idempotencyKey?: string;
  metadata?: Record<string, unknown>;
}

@Controller('campaigns')
export class CampaignsController {
  constructor(
    private readonly db: DatabaseService,
    private readonly engine: CallingEngineService,
    private readonly audit: AuditService,
    private readonly webhooks: WebhooksService,
  ) {}

  private async importContactsInternal(
    companyId: string,
    campaignId: string,
    items: ContactInput[],
  ) {
    let inserted = 0;
    let duplicates = 0;
    let invalid = 0;
    let optedOut = 0;
    const errors: Array<{ phone: string; error: string }> = [];

    for (const item of items) {
      const protectedPhone = protectPhone(item.phone || '');
      if (!protectedPhone) {
        invalid++;
        if (errors.length < 20) errors.push({ phone: item.phone, error: 'Invalid phone number' });
        continue;
      }

      const dnd = await this.db.query(
        `select 1 from opt_outs
         where (company_id = $1 or company_id is null) and phone_hash = $2
         limit 1`,
        [companyId, protectedPhone.hash],
      );
      const isOptedOut = (dnd.rowCount ?? 0) > 0;
      const status = isOptedOut ? 'opted_out' : 'pending';

      const consentTs =
        item.consentTimestamp && !Number.isNaN(Date.parse(item.consentTimestamp))
          ? new Date(item.consentTimestamp)
          : item.consentSource
            ? new Date()
            : null;

      try {
        const res = await this.db.query(
          `insert into contacts
             (company_id, campaign_id, external_ref, name, phone_encrypted, phone_hash, phone_masked,
              metadata, consent_source, consent_timestamp, consent_ref, idempotency_key, status)
           values ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11, $12, $13)
           on conflict do nothing
           returning id`,
          [
            companyId,
            campaignId,
            item.externalRef?.trim() || null,
            item.name?.trim() || null,
            protectedPhone.encrypted,
            protectedPhone.hash,
            protectedPhone.masked,
            JSON.stringify(item.metadata ?? {}),
            item.consentSource?.trim() || null,
            consentTs,
            item.consentRef?.trim() || null,
            item.idempotencyKey?.trim() || null,
            status,
          ],
        );
        if (res.rowCount) {
          inserted++;
          if (isOptedOut) optedOut++;
        } else {
          duplicates++;
        }
      } catch {
        duplicates++;
      }
    }

    return { inserted, duplicates, invalid, optedOut, errors };
  }

  @Post()
  @UseGuards(JwtAuthGuard)
  async create(
    @Req() req: { auth: AuthContext },
    @Body()
    body: {
      name?: string;
      callCategory?: CallCategory;
      cliNumber?: string;
      callingStartHour?: number;
      callingEndHour?: number;
      wrapUpSeconds?: number;
      maxAttempts?: number;
      retryDelayMinutes?: number;
      phones?: string[];
      contacts?: ContactInput[];
      csv?: string;
      consentSource?: string;
    },
  ) {
    const auth = req.auth;
    const companyRes = await this.db.query<{
      call_category_default: CallCategory;
      default_cli: string | null;
      calling_start_hour: number;
      calling_end_hour: number;
      wrap_up_seconds: number;
    }>(
      `select call_category_default, default_cli, calling_start_hour, calling_end_hour, wrap_up_seconds
       from companies where id = $1`,
      [auth.companyId],
    );
    const company = companyRes.rows[0];

    const userRes = await this.db.query<{
      phone_encrypted: string;
      phone_hash: string;
      phone_masked: string;
    }>('select phone_encrypted, phone_hash, phone_masked from users where id = $1', [auth.userId]);
    const user = userRes.rows[0];

    const callCategory: CallCategory =
      body.callCategory && ['promotional', 'service', 'transactional'].includes(body.callCategory)
        ? body.callCategory
        : company.call_category_default;

    const startHour = body.callingStartHour ?? company.calling_start_hour;
    const endHour = body.callingEndHour ?? company.calling_end_hour;
    if (startHour < 0 || startHour > 23 || endHour < 1 || endHour > 24 || startHour >= endHour) {
      throw new BadRequestException('Invalid callingStartHour / callingEndHour');
    }

    const name = body.name?.trim() || `Campaign ${new Date().toISOString().slice(0, 16).replace('T', ' ')}`;

    const created = await this.db.query<{ id: string }>(
      `insert into campaigns
         (company_id, owner_id, name, agent_phone_encrypted, agent_phone_hash, agent_phone_masked,
          call_category, cli_number, provider_name, status, calling_start_hour, calling_end_hour,
          wrap_up_seconds, max_attempts, retry_delay_minutes)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'draft', $10, $11, $12, $13, $14)
       returning id`,
      [
        auth.companyId,
        auth.userId,
        name,
        user.phone_encrypted,
        user.phone_hash,
        user.phone_masked,
        callCategory,
        body.cliNumber?.trim() || company.default_cli || null,
        this.engine.getProviderName(),
        startHour,
        endHour,
        body.wrapUpSeconds ?? company.wrap_up_seconds,
        body.maxAttempts ?? 2,
        body.retryDelayMinutes ?? 120,
      ],
    );
    const campaignId = created.rows[0].id;

    let importItems: ContactInput[] = [];
    if (Array.isArray(body.contacts) && body.contacts.length) {
      importItems = body.contacts;
    } else if (Array.isArray(body.phones) && body.phones.length) {
      importItems = body.phones.map(phone => ({ phone, consentSource: body.consentSource }));
    } else if (typeof body.csv === 'string' && body.csv.trim()) {
      importItems = parseContactsCsv(body.csv).map(r => ({
        ...r,
        consentSource: r.consentSource || body.consentSource,
      }));
    }

    const importSummary = importItems.length
      ? await this.importContactsInternal(auth.companyId, campaignId, importItems)
      : { inserted: 0, duplicates: 0, invalid: 0, optedOut: 0, errors: [] };

    await this.audit.log({
      companyId: auth.companyId,
      actorUserId: auth.userId,
      actorType: 'user',
      action: 'campaign.created',
      entityType: 'campaign',
      entityId: campaignId,
      metadata: { name, callCategory, importSummary },
    });

    return { id: campaignId, name, status: 'draft', callCategory, importSummary };
  }

  @Get()
  @UseGuards(ApiKeyOrJwtGuard)
  @Scopes('campaigns:read')
  async list(@Req() req: { auth: AuthContext }, @Query('scope') scope?: string) {
    const auth = req.auth;
    const params: unknown[] = [auth.companyId];
    let ownerClause = '';
    const allowCompanyScope =
      scope === 'all' &&
      auth.kind === 'user' &&
      auth.role !== 'agent' &&
      auth.deviceType !== 'mobile';

    // Every logged-in user (especially mobile devices) sees ONLY their own call history by default.
    if (auth.kind === 'user' && !allowCompanyScope) {
      params.push(auth.userId);
      ownerClause = 'and c.owner_id = $2';
    }
    const res = await this.db.query(
      `select c.id, c.name, c.owner_id, u.name as owner_name, c.agent_phone_masked,
              c.call_category, c.cli_number, c.provider_name, c.status, c.stop_reason,
              c.calling_start_hour, c.calling_end_hour, c.wrap_up_seconds,
              c.max_attempts, c.retry_delay_minutes, c.paused_at, c.started_at, c.completed_at, c.created_at,
              count(ct.id)::int as total_contacts,
              count(ct.id) filter (where ct.status = 'pending')::int as pending_count,
              count(ct.id) filter (where ct.status = 'calling')::int as calling_count,
              count(ct.id) filter (where ct.status = 'answered')::int as answered_count,
              count(ct.id) filter (where ct.status = 'no_answer')::int as no_answer_count,
              count(ct.id) filter (where ct.status = 'busy')::int as busy_count,
              count(ct.id) filter (where ct.status = 'failed')::int as failed_count,
              count(ct.id) filter (where ct.status = 'interrupted')::int as interrupted_count,
              count(ct.id) filter (where ct.status = 'opted_out')::int as opted_out_count
       from campaigns c
       join users u on u.id = c.owner_id
       left join contacts ct on ct.campaign_id = c.id
       where c.company_id = $1 ${ownerClause}
       group by c.id, u.name
       order by c.created_at desc
       limit 100`,
      params,
    );
    return { campaigns: res.rows };
  }

  @Get(':id')
  @UseGuards(ApiKeyOrJwtGuard)
  @Scopes('campaigns:read')
  async getOne(@Req() req: { auth: AuthContext }, @Param('id', ParseUUIDPipe) id: string) {
    const auth = req.auth;
    const cRes = await this.db.query(
      `select id, name, owner_id, agent_phone_masked, call_category, cli_number, provider_name,
              status, stop_reason, calling_start_hour, calling_end_hour, wrap_up_seconds,
              max_attempts, retry_delay_minutes, paused_at, started_at, completed_at, created_at
       from campaigns where id = $1 and company_id = $2`,
      [id, auth.companyId],
    );
    const campaign = cRes.rows[0];
    if (
      !campaign ||
      (auth.kind === 'user' &&
        (auth.role === 'agent' || auth.deviceType === 'mobile') &&
        campaign.owner_id !== auth.userId)
    ) {
      throw new NotFoundException('Campaign not found');
    }

    const contacts = await this.db.query(
      `select id, external_ref, name, phone_masked, status, disposition, notes,
              callback_at, attempt_count, next_attempt_at, consent_source, updated_at
       from contacts
       where campaign_id = $1
       order by created_at asc`,
      [id],
    );

    const activeAttempt = await this.db.query(
      `select id, contact_id, attempt_no, provider_call_sid, status, started_at
       from call_attempts
       where campaign_id = $1 and status in ('initiating', 'ringing', 'answered', 'hangup_pending')
       order by created_at desc limit 1`,
      [id],
    );

    return {
      ...campaign,
      activeAttempt: activeAttempt.rows[0] ?? null,
      contacts: contacts.rows,
    };
  }

  @Post(':id/contacts')
  @UseGuards(ApiKeyOrJwtGuard)
  @Scopes('contacts:write')
  async addContacts(
    @Req() req: { auth: AuthContext },
    @Param('id', ParseUUIDPipe) id: string,
    @Body()
    body: {
      phones?: string[];
      contacts?: ContactInput[];
      csv?: string;
      consentSource?: string;
    },
  ) {
    const check = await this.db.query(
      'select id from campaigns where id = $1 and company_id = $2',
      [id, req.auth.companyId],
    );
    if (!check.rowCount) throw new NotFoundException('Campaign not found');

    let items: ContactInput[] = [];
    if (Array.isArray(body.contacts) && body.contacts.length) {
      items = body.contacts;
    } else if (Array.isArray(body.phones) && body.phones.length) {
      items = body.phones.map(phone => ({ phone, consentSource: body.consentSource }));
    } else if (typeof body.csv === 'string' && body.csv.trim()) {
      items = parseContactsCsv(body.csv).map(r => ({
        ...r,
        consentSource: r.consentSource || body.consentSource,
      }));
    } else {
      throw new BadRequestException('Provide contacts array, phones array, or csv string');
    }

    return this.importContactsInternal(req.auth.companyId, id, items);
  }

  @Get(':id/pre-flight')
  @UseGuards(JwtAuthGuard)
  async preFlight(@Req() req: { auth: AuthContext }, @Param('id', ParseUUIDPipe) id: string) {
    return this.engine.preFlightCheck(id, req.auth);
  }

  @Post(':id/start')
  @UseGuards(JwtAuthGuard)
  async start(@Req() req: { auth: AuthContext }, @Param('id', ParseUUIDPipe) id: string) {
    return this.engine.startCampaign(id, req.auth);
  }

  @Post(':id/resume')
  @UseGuards(JwtAuthGuard)
  async resume(
    @Req() req: { auth: AuthContext },
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: { retryInterrupted?: boolean } = {},
  ) {
    return this.engine.resumeCampaign(id, req.auth, {
      retryInterrupted: Boolean(body?.retryInterrupted),
    });
  }

  @Post(':id/stop')
  @UseGuards(JwtAuthGuard)
  async stop(@Req() req: { auth: AuthContext }, @Param('id', ParseUUIDPipe) id: string) {
    return this.engine.stopCampaign(id, req.auth, 'user_stop');
  }

  @Post(':id/contacts/:contactId/disposition')
  @UseGuards(JwtAuthGuard)
  async setDisposition(
    @Req() req: { auth: AuthContext },
    @Param('id', ParseUUIDPipe) id: string,
    @Param('contactId', ParseUUIDPipe) contactId: string,
    @Body()
    body: {
      disposition: string;
      notes?: string;
      callbackAt?: string;
      addToOptOut?: boolean;
    },
  ) {
    if (!ALLOWED_DISPOSITIONS.includes(body.disposition as (typeof ALLOWED_DISPOSITIONS)[number])) {
      throw new BadRequestException(`disposition must be one of: ${ALLOWED_DISPOSITIONS.join(', ')}`);
    }

    const contactRes = await this.db.query<{
      id: string;
      phone_hash: string;
      phone_masked: string;
    }>(
      `select id, phone_hash, phone_masked from contacts
       where id = $1 and campaign_id = $2 and company_id = $3`,
      [contactId, id, req.auth.companyId],
    );
    const contact = contactRes.rows[0];
    if (!contact) throw new NotFoundException('Contact not found');

    const callbackAt =
      body.callbackAt && !Number.isNaN(Date.parse(body.callbackAt))
        ? new Date(body.callbackAt)
        : null;

    await this.db.query(
      `update contacts
       set disposition = $2,
           notes = coalesce($3, notes),
           callback_at = coalesce($4, callback_at),
           updated_at = now()
       where id = $1`,
      [contactId, body.disposition, body.notes ?? null, callbackAt],
    );

    if (body.addToOptOut || body.disposition === 'opted_out') {
      await this.db.query(
        `insert into opt_outs (company_id, phone_hash, phone_masked, reason, source, created_by)
         values ($1, $2, $3, $4, 'disposition', $5)
         on conflict do nothing`,
        [
          req.auth.companyId,
          contact.phone_hash,
          contact.phone_masked,
          body.notes || 'Customer requested opt-out during call',
          req.auth.userId,
        ],
      );
      await this.webhooks.enqueueEvent(req.auth.companyId, 'contact.opted_out', {
        campaignId: id,
        contactId,
        phoneMasked: contact.phone_masked,
      });
    }

    return { ok: true, disposition: body.disposition, optedOut: Boolean(body.addToOptOut || body.disposition === 'opted_out') };
  }

  @Get(':id/attempts')
  @UseGuards(ApiKeyOrJwtGuard)
  @Scopes('campaigns:read')
  async attempts(@Req() req: { auth: AuthContext }, @Param('id', ParseUUIDPipe) id: string) {
    const res = await this.db.query(
      `select a.id, a.contact_id, ct.name as contact_name, ct.phone_masked,
              a.attempt_no, a.provider_name, a.provider_call_sid, a.status,
              a.hangup_reason, a.ended_by, a.duration_seconds,
              a.started_at, a.answered_at, a.ended_at
       from call_attempts a
       join contacts ct on ct.id = a.contact_id
       where a.campaign_id = $1 and a.company_id = $2
       order by a.created_at desc
       limit 500`,
      [id, req.auth.companyId],
    );
    return { attempts: res.rows };
  }

  @Post(':id/attempts/:attemptId/recording')
  @UseGuards(ApiKeyOrJwtGuard)
  @Scopes('contacts:write')
  async attachRecording(
    @Req() req: { auth: AuthContext },
    @Param('id', ParseUUIDPipe) id: string,
    @Param('attemptId', ParseUUIDPipe) attemptId: string,
    @Body() body: { recordingUrl: string },
  ) {
    if (!body?.recordingUrl || !/^https?:\/\//i.test(body.recordingUrl.trim())) {
      throw new BadRequestException('recordingUrl must start with http:// or https://');
    }
    return this.engine.attachRecordingToAttempt(
      req.auth.companyId,
      id,
      attemptId,
      body.recordingUrl.trim(),
    );
  }

  /**
   * Raw binary upload for call recordings in ANY format (used by our Flutter app's
   * auto-uploader for Samsung/built-in Call Recorder files, or any external uploader).
   * Max 30 MB per call recording.
   */
  @Post(':id/attempts/:attemptId/recording-upload')
  @UseGuards(ApiKeyOrJwtGuard)
  @Scopes('contacts:write')
  async uploadRecordingFile(
    @Req() req: Request & { auth: AuthContext; rawBody?: Buffer },
    @Param('id', ParseUUIDPipe) id: string,
    @Param('attemptId', ParseUUIDPipe) attemptId: string,
    @Headers('content-type') contentType?: string,
    @Headers('x-recording-filename') originalFilename?: string,
  ) {
    const maxBytes = 30 * 1024 * 1024;
    let buffer: Buffer;

    if (Buffer.isBuffer(req.rawBody) && req.rawBody.length > 0) {
      buffer = req.rawBody;
    } else if (Buffer.isBuffer(req.body) && req.body.length > 0) {
      buffer = req.body;
    } else {
      buffer = await new Promise<Buffer>((resolve, reject) => {
        const chunks: Buffer[] = [];
        let total = 0;
        req.on('data', (chunk: Buffer) => {
          total += chunk.length;
          if (total > maxBytes) {
            req.destroy();
            reject(new BadRequestException('Recording file exceeds 30 MB limit'));
            return;
          }
          chunks.push(chunk);
        });
        req.on('end', () => resolve(Buffer.concat(chunks)));
        req.on('error', reject);
      });
    }

    if (buffer.length > maxBytes) {
      throw new BadRequestException('Recording file exceeds 30 MB limit');
    }

    let decodedFilename = originalFilename;
    if (originalFilename) {
      try {
        decodedFilename = decodeURIComponent(originalFilename);
      } catch {
        decodedFilename = originalFilename;
      }
    }

    return this.engine.attachRecordingBufferToAttempt(
      req.auth.companyId,
      id,
      attemptId,
      buffer,
      decodedFilename,
      contentType,
    );
  }

  @Get(':id/reports')
  @UseGuards(ApiKeyOrJwtGuard)
  @Scopes('campaigns:read')
  async reports(
    @Req() req: { auth: AuthContext },
    @Param('id', ParseUUIDPipe) id: string,
    @Query('format') format: string | undefined,
    @Res({ passthrough: true }) response: Response,
  ) {
    const campaignRes = await this.db.query(
      `select id, name, call_category, status, stop_reason, provider_name,
              started_at, paused_at, completed_at, created_at
       from campaigns where id = $1 and company_id = $2`,
      [id, req.auth.companyId],
    );
    const campaign = campaignRes.rows[0];
    if (!campaign) throw new NotFoundException('Campaign not found');

    const summaryRes = await this.db.query(
      `select
         count(*)::int as total_contacts,
         count(*) filter (where status = 'pending')::int as pending,
         count(*) filter (where status = 'calling')::int as calling,
         count(*) filter (where status = 'answered')::int as answered,
         count(*) filter (where status = 'no_answer')::int as no_answer,
         count(*) filter (where status = 'busy')::int as busy,
         count(*) filter (where status = 'failed')::int as failed,
         count(*) filter (where status = 'interrupted')::int as interrupted,
         count(*) filter (where status = 'opted_out')::int as opted_out
       from contacts where campaign_id = $1`,
      [id],
    );

    const durRes = await this.db.query<{
      total_attempts: string;
      total_duration_seconds: string;
      avg_duration_seconds: string;
    }>(
      `select
         count(*)::text as total_attempts,
         coalesce(sum(duration_seconds), 0)::text as total_duration_seconds,
         coalesce(round(avg(duration_seconds) filter (where status = 'completed')), 0)::text as avg_duration_seconds
       from call_attempts where campaign_id = $1`,
      [id],
    );

    const dispRes = await this.db.query(
      `select coalesce(disposition, 'untagged') as disposition, count(*)::int as count
       from contacts where campaign_id = $1
       group by 1 order by count desc`,
      [id],
    );

    const rowsRes = await this.db.query(
      `select ct.external_ref, ct.name, ct.phone_masked, ct.status, ct.disposition,
              ct.notes, ct.attempt_count, ct.consent_source, ct.updated_at,
              coalesce((select sum(duration_seconds) from call_attempts a where a.contact_id = ct.id), 0)::int as duration_seconds
       from contacts ct
       where ct.campaign_id = $1
       order by ct.created_at asc`,
      [id],
    );

    if (format === 'csv') {
      const headers = [
        'external_ref',
        'name',
        'phone_masked',
        'status',
        'disposition',
        'attempt_count',
        'duration_seconds',
        'consent_source',
        'notes',
        'updated_at',
      ];
      const lines = [
        headers.join(','),
        ...rowsRes.rows.map(r => headers.map(h => escapeCsvCell(r[h])).join(',')),
      ];
      response.setHeader('Content-Type', 'text/csv; charset=utf-8');
      response.setHeader('Content-Disposition', `attachment; filename="campaign-${id}-report.csv"`);
      return lines.join('\r\n');
    }

    return {
      campaign,
      summary: {
        ...summaryRes.rows[0],
        total_attempts: Number(durRes.rows[0]?.total_attempts ?? 0),
        total_duration_seconds: Number(durRes.rows[0]?.total_duration_seconds ?? 0),
        avg_duration_seconds: Number(durRes.rows[0]?.avg_duration_seconds ?? 0),
      },
      dispositions: dispRes.rows,
      contacts: rowsRes.rows,
    };
  }
}
