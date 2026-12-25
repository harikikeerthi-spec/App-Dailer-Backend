export interface AppConfig {
  port: number;
  nodeEnv: string;
  corsOrigin: string;
  databaseUrl: string;
  databaseSsl: boolean;
  autoApplySchema: boolean;
  jwtSecret: string;
  jwtAccessTtl: string;
  jwtRefreshTtlDays: number;
  encryptionKey: string;
  phoneHmacKey: string;
  callingProvider: string;
  providerWebhookSecret: string;
  defaultCallStartHour: number;
  defaultCallEndHour: number;
  heartbeatTtlSeconds: number;
  disconnectGraceSeconds: number;
}

function num(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export function loadConfig(): AppConfig {
  const nodeEnv = process.env.NODE_ENV || 'development';
  const isProd = nodeEnv === 'production';

  const jwtSecret = process.env.JWT_SECRET || (isProd ? '' : 'dev-jwt-secret-change-in-production-32chars');
  const encryptionKey = process.env.ENCRYPTION_KEY || (isProd ? '' : 'dev-encryption-key-change-in-production');
  const phoneHmacKey = process.env.PHONE_HMAC_KEY || (isProd ? '' : 'dev-hmac-key-change-in-production');
  const providerWebhookSecret = process.env.PROVIDER_WEBHOOK_SECRET || (isProd ? '' : 'dev-webhook-secret');

  if (isProd) {
    if (jwtSecret.length < 32) throw new Error('JWT_SECRET must be at least 32 characters in production');
    if (!process.env.ENCRYPTION_KEY) throw new Error('ENCRYPTION_KEY is required in production');
    if (!process.env.PHONE_HMAC_KEY) throw new Error('PHONE_HMAC_KEY is required in production');
    if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required in production');
  }

  const databaseUrl =
    process.env.DATABASE_URL || 'postgres://user:password@localhost:5432/dialer';
  const databaseSsl =
    process.env.DATABASE_SSL === 'true' ||
    (process.env.DATABASE_SSL !== 'false' && /supabase\.(co|com)/i.test(databaseUrl));

  return {
    port: num(process.env.PORT, 3000),
    nodeEnv,
    corsOrigin: process.env.CORS_ORIGIN || '*',
    databaseUrl,
    databaseSsl,
    autoApplySchema: process.env.AUTO_APPLY_SCHEMA === 'true',
    jwtSecret,
    jwtAccessTtl: process.env.JWT_ACCESS_TTL || '8h',
    jwtRefreshTtlDays: num(process.env.JWT_REFRESH_TTL_DAYS, 14),
    encryptionKey,
    phoneHmacKey,
    callingProvider: (process.env.CALLING_PROVIDER || 'mock').toLowerCase(),
    providerWebhookSecret,
    defaultCallStartHour: num(process.env.CALL_START_HOUR, 10),
    defaultCallEndHour: num(process.env.CALL_END_HOUR, 21),
    heartbeatTtlSeconds: Math.max(5, num(process.env.HEARTBEAT_TTL_SECONDS, 15)),
    disconnectGraceSeconds: Math.max(3, num(process.env.DISCONNECT_GRACE_SECONDS, 10)),
  };
}

export const CONFIG = loadConfig();
