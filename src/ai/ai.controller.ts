import { Body, Controller, Get, Post, Req, UseGuards } from '@nestjs/common';
import { S3CallRecord, validateS3CallRecord } from '../common/call-record';
import { JwtAuthGuard } from '../common/guards';
import { AuthContext } from '../common/types';
import { DatabaseService } from '../database/database.service';
import { AiService } from './ai.service';

@Controller('ai')
export class AiController {
  constructor(
    private readonly ai: AiService,
    private readonly db: DatabaseService,
  ) {}

  @Get('status')
  @UseGuards(JwtAuthGuard)
  status() {
    return this.ai.getStatus();
  }

  /**
   * Returns recent silent AI call-outcome verifications (`Answered` vs `Not Answered`)
   * and S3 JSON/recording integrity checks for the company.
   */
  @Get('audit-status')
  @UseGuards(JwtAuthGuard)
  async auditStatus(@Req() req: { auth: AuthContext }) {
    const res = await this.db.query(
      `select id, campaign_id, contact_id, attempt_id, event_type, source, payload, created_at
       from call_logs
       where company_id = $1
         and event_type in ('ai.call_verified', 'ai.s3_verified', 'ai.s3_verification_failed')
       order by created_at desc
       limit 100`,
      [req.auth.companyId],
    );
    return {
      ai: this.ai.getStatus(),
      checks: res.rows,
    };
  }

  /**
   * Validates any sample JSON payload against the exact required S3 call-record format.
   */
  @Post('verify-record')
  @UseGuards(JwtAuthGuard)
  verifyRecord(@Body() body: Partial<S3CallRecord>) {
    return validateS3CallRecord(body || {});
  }
}
