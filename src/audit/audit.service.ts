import { Injectable, Logger } from '@nestjs/common';
import { DatabaseService } from '../database/database.service';

export interface AuditEntry {
  companyId: string | null;
  actorUserId?: string | null;
  actorType: 'user' | 'api_key' | 'system';
  action: string;
  entityType: string;
  entityId?: string | null;
  metadata?: Record<string, unknown>;
}

@Injectable()
export class AuditService {
  private readonly logger = new Logger(AuditService.name);

  constructor(private readonly db: DatabaseService) {}

  async log(entry: AuditEntry): Promise<void> {
    try {
      await this.db.query(
        `insert into audit_logs
           (company_id, actor_user_id, actor_type, action, entity_type, entity_id, metadata)
         values ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
        [
          entry.companyId,
          entry.actorUserId ?? null,
          entry.actorType,
          entry.action,
          entry.entityType,
          entry.entityId ?? null,
          JSON.stringify(entry.metadata ?? {}),
        ],
      );
    } catch (err) {
      this.logger.warn(`Failed to write audit log (${entry.action}): ${String(err)}`);
    }
  }
}
