export type UserRole = 'admin' | 'manager' | 'agent';
export type DeviceType = 'web' | 'mobile';
export type CallCategory = 'promotional' | 'service' | 'transactional';
export type CampaignStatus = 'draft' | 'running' | 'stopped' | 'completed';

export type StopReason =
  | 'user_stop'
  | 'web_disconnected'
  | 'mobile_disconnected'
  | 'both_disconnected'
  | 'outside_calling_hours'
  | 'server_restart'
  | 'provider_error'
  | 'completed';

export type ContactStatus =
  | 'pending'
  | 'calling'
  | 'answered'
  | 'no_answer'
  | 'busy'
  | 'failed'
  | 'interrupted'
  | 'opted_out'
  | 'skipped';

export type AttemptStatus =
  | 'initiating'
  | 'ringing'
  | 'answered'
  | 'completed'
  | 'no_answer'
  | 'busy'
  | 'failed'
  | 'interrupted'
  | 'hangup_pending'
  | 'hangup_failed';

export type CallOutcome = 'answered' | 'no_answer' | 'busy' | 'failed';

export const ALLOWED_CALL_OUTCOMES: readonly CallOutcome[] = [
  'answered',
  'no_answer',
  'busy',
  'failed',
];

export const ALLOWED_DISPOSITIONS = [
  'interested',
  'callback_requested',
  'follow_up',
  'not_interested',
  'not_reachable',
  'wrong_number',
  'opted_out',
  'completed',
] as const;

export type Disposition = (typeof ALLOWED_DISPOSITIONS)[number];

export interface AuthContext {
  kind: 'user' | 'api_key';
  companyId: string;
  userId?: string;
  sessionId?: string;
  deviceType?: DeviceType;
  role?: UserRole;
  email?: string;
  phoneMasked?: string;
  scopes: string[];
  apiKeyId?: string;
}

export interface JwtPayload {
  sub: string;
  companyId: string;
  sid: string;
  dev: DeviceType;
  role: UserRole;
  email: string;
  typ: 'access';
}
