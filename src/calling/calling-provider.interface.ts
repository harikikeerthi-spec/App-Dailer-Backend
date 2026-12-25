import { AttemptStatus, CallCategory } from '../common/types';

export interface InitiateCallInput {
  attemptId: string;
  idempotencyKey: string;
  campaignId: string;
  companyId: string;
  agentPhone: string;
  customerPhone: string;
  cliNumber?: string | null;
  callCategory: CallCategory;
  webhookUrl: string;
}

export interface InitiateCallResult {
  providerCallSid: string;
  accepted: boolean;
  raw?: Record<string, unknown>;
}

export interface HangupCallResult {
  accepted: boolean;
  raw?: Record<string, unknown>;
}

export interface ProviderCallStatusResult {
  status: AttemptStatus;
  durationSeconds: number;
  hangupCause?: string;
  raw?: Record<string, unknown>;
}

export interface NormalizedWebhookEvent {
  providerCallSid: string;
  status: AttemptStatus;
  durationSeconds: number;
  hangupCause?: string;
  endedBy?: string;
  raw: Record<string, unknown>;
}

/**
 * Pluggable cloud telephony contract.
 * Implement this interface for Exotel, Tata Tele Smartflo, Plivo, etc.
 * without touching campaign orchestration or dual-session enforcement.
 */
export interface CallingProvider {
  readonly name: string;

  initiateCall(input: InitiateCallInput): Promise<InitiateCallResult>;

  hangupCall(providerCallSid: string): Promise<HangupCallResult>;

  getCallStatus(providerCallSid: string): Promise<ProviderCallStatusResult>;

  verifyWebhook(headers: Record<string, string | string[] | undefined>, rawBody: string): boolean;

  parseWebhook(body: Record<string, unknown>): NormalizedWebhookEvent | null;
}

export const CALLING_PROVIDER = Symbol('CALLING_PROVIDER');
