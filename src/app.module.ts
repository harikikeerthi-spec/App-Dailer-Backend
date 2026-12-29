import { Module } from '@nestjs/common';
import { AiController } from './ai/ai.controller';
import { AiService } from './ai/ai.service';
import { AuditService } from './audit/audit.service';
import { AuthController } from './auth/auth.controller';
import { CallingEngineService } from './calling/calling-engine.service';
import { CALLING_PROVIDER } from './calling/calling-provider.interface';
import { MockProvider } from './calling/mock.provider';
import { CampaignsController } from './campaigns/campaigns.controller';
import { ApiKeyOrJwtGuard, JwtAuthGuard, RolesGuard } from './common/guards';
import { DatabaseService } from './database/database.service';
import { HealthController } from './health/health.controller';
import { IntegrationsController } from './integrations/integrations.controller';
import { PairingController } from './pairing/pairing.controller';
import { RealtimeBusService } from './realtime/realtime-bus.service';
import { SessionsGateway } from './realtime/sessions.gateway';
import { SessionLeaseService } from './sessions/session-lease.service';
import { S3StorageService } from './storage/s3.service';
import { WebhooksController } from './webhooks/webhooks.controller';
import { WebhooksService } from './webhooks/webhooks.service';

@Module({
  controllers: [
    HealthController,
    AuthController,
    PairingController,
    CampaignsController,
    IntegrationsController,
    WebhooksController,
    AiController,
  ],
  providers: [
    DatabaseService,
    AuditService,
    AiService,
    RealtimeBusService,
    SessionLeaseService,
    S3StorageService,
    WebhooksService,
    MockProvider,
    {
      // Swap this single factory when your Indian cloud telephony provider is selected
      // (e.g., ExotelProvider, SmartfloProvider, PlivoProvider).
      provide: CALLING_PROVIDER,
      useExisting: MockProvider,
    },
    CallingEngineService,
    SessionsGateway,
    JwtAuthGuard,
    RolesGuard,
    ApiKeyOrJwtGuard,
  ],
})
export class AppModule {}
