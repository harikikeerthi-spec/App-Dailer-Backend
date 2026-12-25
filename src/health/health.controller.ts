import { Controller, Get } from '@nestjs/common';
import { CallingEngineService } from '../calling/calling-engine.service';
import { DatabaseService } from '../database/database.service';

@Controller('health')
export class HealthController {
  constructor(
    private readonly db: DatabaseService,
    private readonly engine: CallingEngineService,
  ) {}

  @Get()
  async check() {
    const dbOk = await this.db.healthCheck();
    return {
      status: dbOk ? 'ok' : 'degraded',
      database: dbOk ? 'up' : 'down',
      callingProvider: this.engine.getProviderName(),
      sandboxMode: this.engine.getProviderName() === 'mock',
      uptimeSeconds: Math.round(process.uptime()),
      timestamp: new Date().toISOString(),
    };
  }
}
