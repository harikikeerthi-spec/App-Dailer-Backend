import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { AuditService } from '../audit/audit.service';
import { protectPhone } from '../common/crypto';
import { ApiKeyOrJwtGuard, JwtAuthGuard, Roles, RolesGuard, Scopes } from '../common/guards';
import { AuthContext } from '../common/types';
import { DatabaseService } from '../database/database.service';

@Controller()
export class IntegrationsController {
  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
  ) {}

  /**
   * Partner API endpoint: submit authorised customer contacts into an existing campaign
   * (supports X-API-Key with `contacts:write` scope or Bearer JWT).
   */
  @Post('integrations/contacts')
  @UseGuards(ApiKeyOrJwtGuard)
  @Scopes('contacts:write')
  async submitContacts(
    @Req() req: { auth: AuthContext },
    @Body()
    body: {
      campaignId: string;
      contacts: Array<{
        phone: string;
        name?: string;
        externalRef?: string;
        consentSource: string;
        consentRef?: string;
        consentTimestamp?: string;
        idempotencyKey?: string;
        metadata?: Record<string, unknown>;
      }>;
    },
  ) {
    if (!body.campaignId || !Array.isArray(body.contacts) || !body.contacts.length) {
      throw new BadRequestException('campaignId and non-empty contacts array are required');
    }

    const camp = await this.db.query(
      'select id from campaigns where id = $1 and company_id = $2',
      [body.campaignId, req.auth.companyId],
    );
    if (!camp.rowCount) throw new NotFoundException('Campaign not found');

    let inserted = 0;
    let duplicates = 0;
    let invalid = 0;
    let optedOut = 0;

    for (const item of body.contacts) {
      const protectedPhone = protectPhone(item.phone || '');
      if (!protectedPhone) {
        invalid++;
        continue;
      }
      const dnd = await this.db.query(
        `select 1 from opt_outs
         where (company_id = $1 or company_id is null) and phone_hash = $2 limit 1`,
        [req.auth.companyId, protectedPhone.hash],
      );
      const isOptedOut = (dnd.rowCount ?? 0) > 0;
      const consentTs =
        item.consentTimestamp && !Number.isNaN(Date.parse(item.consentTimestamp))
          ? new Date(item.consentTimestamp)
          : new Date();

      const res = await this.db.query(
        `insert into contacts
           (company_id, campaign_id, external_ref, name, phone_encrypted, phone_hash, phone_masked,
            metadata, consent_source, consent_timestamp, consent_ref, idempotency_key, status)
         values ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11, $12, $13)
         on conflict do nothing
         returning id`,
        [
          req.auth.companyId,
          body.campaignId,
          item.externalRef?.trim() || null,
          item.name?.trim() || null,
          protectedPhone.encrypted,
          protectedPhone.hash,
          protectedPhone.masked,
          JSON.stringify(item.metadata ?? {}),
          item.consentSource?.trim() || 'api',
          consentTs,
          item.consentRef?.trim() || null,
          item.idempotencyKey?.trim() || null,
          isOptedOut ? 'opted_out' : 'pending',
        ],
      );
      if (res.rowCount) {
        inserted++;
        if (isOptedOut) optedOut++;
      } else {
        duplicates++;
      }
    }

    await this.audit.log({
      companyId: req.auth.companyId,
      actorUserId: req.auth.userId,
      actorType: req.auth.kind,
      action: 'integrations.contacts_submitted',
      entityType: 'campaign',
      entityId: body.campaignId,
      metadata: { inserted, duplicates, invalid, optedOut },
    });

    return { inserted, duplicates, invalid, optedOut };
  }

  @Get('opt-outs')
  @UseGuards(JwtAuthGuard)
  async listOptOuts(@Req() req: { auth: AuthContext }) {
    const res = await this.db.query(
      `select id, company_id is null as is_global, phone_masked, reason, source, created_at
       from opt_outs
       where company_id = $1 or company_id is null
       order by created_at desc
       limit 200`,
      [req.auth.companyId],
    );
    return { optOuts: res.rows };
  }

  @Post('opt-outs')
  @UseGuards(JwtAuthGuard)
  async addOptOut(
    @Req() req: { auth: AuthContext },
    @Body() body: { phone: string; reason?: string; source?: string },
  ) {
    const phone = protectPhone(body.phone || '');
    if (!phone) throw new BadRequestException('Invalid phone number');

    const res = await this.db.query(
      `insert into opt_outs (company_id, phone_hash, phone_masked, reason, source, created_by)
       values ($1, $2, $3, $4, $5, $6)
       on conflict do nothing
       returning id, phone_masked, reason, source, created_at`,
      [
        req.auth.companyId,
        phone.hash,
        phone.masked,
        body.reason?.trim() || null,
        body.source?.trim() || 'manual',
        req.auth.userId,
      ],
    );

    // Immediately suppress pending contacts matching this number across the company.
    await this.db.query(
      `update contacts set status = 'opted_out', updated_at = now()
       where company_id = $1 and phone_hash = $2 and status = 'pending'`,
      [req.auth.companyId, phone.hash],
    );

    await this.audit.log({
      companyId: req.auth.companyId,
      actorUserId: req.auth.userId,
      actorType: 'user',
      action: 'opt_out.added',
      entityType: 'opt_out',
      entityId: res.rows[0]?.id ?? null,
      metadata: { phoneMasked: phone.masked },
    });

    return { ok: true, optOut: res.rows[0] ?? { phone_masked: phone.masked, alreadyExists: true } };
  }

  @Delete('opt-outs/:id')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('admin', 'manager')
  async removeOptOut(
    @Req() req: { auth: AuthContext },
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    const res = await this.db.query(
      'delete from opt_outs where id = $1 and company_id = $2 returning id',
      [id, req.auth.companyId],
    );
    if (!res.rowCount) throw new NotFoundException('Opt-out entry not found');
    return { deleted: true };
  }

  @Get('audit-logs')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('admin', 'manager')
  async listAuditLogs(@Req() req: { auth: AuthContext }) {
    const res = await this.db.query(
      `select id, actor_user_id, actor_type, action, entity_type, entity_id, metadata, created_at
       from audit_logs
       where company_id = $1
       order by created_at desc
       limit 100`,
      [req.auth.companyId],
    );
    return { logs: res.rows };
  }
}
