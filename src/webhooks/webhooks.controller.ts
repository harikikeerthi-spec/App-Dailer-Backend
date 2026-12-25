import * as crypto from 'crypto';
import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { CallingEngineService } from '../calling/calling-engine.service';
import { encryptSecret } from '../common/crypto';
import { ApiKeyOrJwtGuard, JwtAuthGuard, Roles, RolesGuard, Scopes } from '../common/guards';
import { AuthContext } from '../common/types';
import { DatabaseService } from '../database/database.service';

@Controller('webhooks')
export class WebhooksController {
  constructor(
    private readonly db: DatabaseService,
    private readonly engine: CallingEngineService,
  ) {}

  /** Incoming cloud telephony provider webhook (signature-verified + idempotent). */
  @Post('calls')
  async providerWebhookDefault(
    @Headers() headers: Record<string, string | string[] | undefined>,
    @Body() body: Record<string, unknown>,
    @Req() req: { rawBody?: Buffer | string },
  ) {
    const rawBody = Buffer.isBuffer(req.rawBody)
      ? req.rawBody.toString('utf8')
      : (req.rawBody ?? JSON.stringify(body ?? {}));
    return this.engine.handleProviderWebhook(this.engine.getProviderName(), headers, rawBody, body ?? {});
  }

  @Post('calls/:provider')
  async providerWebhookByName(
    @Param('provider') provider: string,
    @Headers() headers: Record<string, string | string[] | undefined>,
    @Body() body: Record<string, unknown>,
    @Req() req: { rawBody?: Buffer | string },
  ) {
    const rawBody = Buffer.isBuffer(req.rawBody)
      ? req.rawBody.toString('utf8')
      : (req.rawBody ?? JSON.stringify(body ?? {}));
    return this.engine.handleProviderWebhook(provider.toLowerCase(), headers, rawBody, body ?? {});
  }

  @Get('endpoints')
  @UseGuards(ApiKeyOrJwtGuard)
  @Scopes('webhooks:manage')
  async listEndpoints(@Req() req: { auth: AuthContext }) {
    const res = await this.db.query(
      `select id, url, events, status, created_at
       from webhook_endpoints where company_id = $1 order by created_at desc`,
      [req.auth.companyId],
    );
    return { endpoints: res.rows };
  }

  @Post('endpoints')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('admin', 'manager')
  async createEndpoint(
    @Req() req: { auth: AuthContext },
    @Body() body: { url: string; events?: string[] },
  ) {
    if (!body.url || !/^https?:\/\//i.test(body.url.trim())) {
      throw new BadRequestException('url must start with http:// or https://');
    }
    const secret = `whsec_${crypto.randomBytes(20).toString('base64url')}`;
    const events =
      Array.isArray(body.events) && body.events.length
        ? body.events
        : [
            'campaign.started',
            'campaign.stopped',
            'campaign.completed',
            'call.completed',
            'call.interrupted',
            'contact.opted_out',
          ];

    const res = await this.db.query(
      `insert into webhook_endpoints (company_id, url, secret_encrypted, events)
       values ($1, $2, $3, $4)
       returning id, url, events, status, created_at`,
      [req.auth.companyId, body.url.trim(), encryptSecret(secret), events],
    );
    return {
      ...res.rows[0],
      signingSecret: secret,
      note: 'Save this signing secret to verify X-Dialer-Signature (HMAC-SHA256).',
    };
  }

  @Delete('endpoints/:id')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('admin', 'manager')
  async deleteEndpoint(
    @Req() req: { auth: AuthContext },
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    const res = await this.db.query(
      'delete from webhook_endpoints where id = $1 and company_id = $2 returning id',
      [id, req.auth.companyId],
    );
    if (!res.rowCount) throw new NotFoundException('Webhook endpoint not found');
    return { deleted: true };
  }

  @Get('deliveries')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('admin', 'manager')
  async listDeliveries(@Req() req: { auth: AuthContext }) {
    const res = await this.db.query(
      `select d.id, d.event_id, d.event_type, d.status, d.attempt_count,
              d.last_status_code, d.last_error, d.next_retry_at, d.delivered_at, d.created_at,
              e.url
       from webhook_deliveries d
       join webhook_endpoints e on e.id = d.endpoint_id
       where d.company_id = $1
       order by d.created_at desc
       limit 100`,
      [req.auth.companyId],
    );
    return { deliveries: res.rows };
  }
}
