import * as crypto from 'crypto';
import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { decryptSecret, signWebhookPayload } from '../common/crypto';
import { DatabaseService } from '../database/database.service';

const RETRY_DELAYS_MS = [15_000, 60_000, 300_000, 900_000, 3_600_000];

@Injectable()
export class WebhooksService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(WebhooksService.name);
  private timer: NodeJS.Timeout | null = null;

  constructor(private readonly db: DatabaseService) {}

  onModuleInit() {
    this.timer = setInterval(() => {
      this.processDueDeliveries().catch(err =>
        this.logger.warn(`Webhook retry sweep error: ${String(err)}`),
      );
    }, 10_000);
    this.timer.unref?.();
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  async enqueueEvent(
    companyId: string,
    eventType: string,
    data: Record<string, unknown>,
  ): Promise<void> {
    const endpoints = await this.db.query<{ id: string; events: string[] }>(
      `select id, events from webhook_endpoints
       where company_id = $1 and status = 'active'`,
      [companyId],
    );
    const matching = endpoints.rows.filter(e => e.events.includes('*') || e.events.includes(eventType));
    if (!matching.length) return;

    const eventId = `evt_${crypto.randomUUID().replace(/-/g, '')}`;
    const payload = {
      id: eventId,
      type: eventType,
      companyId,
      occurredAt: new Date().toISOString(),
      data,
    };

    for (const endpoint of matching) {
      await this.db.query(
        `insert into webhook_deliveries
           (company_id, endpoint_id, event_id, event_type, payload, next_retry_at)
         values ($1, $2, $3, $4, $5::jsonb, now())`,
        [companyId, endpoint.id, eventId, eventType, JSON.stringify(payload)],
      );
    }

    // Attempt immediate delivery asynchronously
    this.processDueDeliveries().catch(() => {});
  }

  async processDueDeliveries(): Promise<void> {
    const due = await this.db.query<{
      id: string;
      url: string;
      secret_encrypted: string;
      event_id: string;
      event_type: string;
      payload: Record<string, unknown>;
      attempt_count: number;
    }>(
      `select d.id, e.url, e.secret_encrypted, d.event_id, d.event_type, d.payload, d.attempt_count
       from webhook_deliveries d
       join webhook_endpoints e on e.id = d.endpoint_id
       where d.status = 'pending' and d.next_retry_at <= now() and e.status = 'active'
       order by d.next_retry_at asc
       limit 20`,
    );

    for (const row of due.rows) {
      const attempt = row.attempt_count + 1;
      const body = JSON.stringify(row.payload);
      const timestamp = String(Math.floor(Date.now() / 1000));
      let statusCode: number | null = null;
      let errorMsg: string | null = null;

      try {
        const secret = decryptSecret(row.secret_encrypted);
        const signature = signWebhookPayload(secret, timestamp, body);
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 8000);
        try {
          const response = await fetch(row.url, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-Dialer-Event-Id': row.event_id,
              'X-Dialer-Event-Type': row.event_type,
              'X-Dialer-Timestamp': timestamp,
              'X-Dialer-Signature': signature,
            },
            body,
            signal: controller.signal,
          });
          statusCode = response.status;
          if (!response.ok) {
            errorMsg = `HTTP ${response.status}`;
          }
        } finally {
          clearTimeout(timeout);
        }
      } catch (err) {
        errorMsg = err instanceof Error ? err.message : String(err);
      }

      if (statusCode && statusCode >= 200 && statusCode < 300) {
        await this.db.query(
          `update webhook_deliveries
           set status = 'delivered', attempt_count = $2, last_status_code = $3,
               last_error = null, delivered_at = now()
           where id = $1`,
          [row.id, attempt, statusCode],
        );
      } else if (attempt >= RETRY_DELAYS_MS.length) {
        await this.db.query(
          `update webhook_deliveries
           set status = 'failed', attempt_count = $2, last_status_code = $3, last_error = $4
           where id = $1`,
          [row.id, attempt, statusCode, errorMsg],
        );
      } else {
        const delayMs = RETRY_DELAYS_MS[attempt - 1];
        await this.db.query(
          `update webhook_deliveries
           set attempt_count = $2, last_status_code = $3, last_error = $4,
               next_retry_at = now() + ($5::int || ' milliseconds')::interval
           where id = $1`,
          [row.id, attempt, statusCode, errorMsg, delayMs],
        );
      }
    }
  }
}
