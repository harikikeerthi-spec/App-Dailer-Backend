import * as crypto from 'crypto';
import { Injectable } from '@nestjs/common';
import { CONFIG } from '../config/env';
import { signWebhookPayload, timingSafeEqualHex } from '../common/crypto';
import { AttemptStatus } from '../common/types';
import {
  CallingProvider,
  HangupCallResult,
  InitiateCallInput,
  InitiateCallResult,
  NormalizedWebhookEvent,
  ProviderCallStatusResult,
} from './calling-provider.interface';

interface SimulatedCall {
  providerCallSid: string;
  attemptId: string;
  status: AttemptStatus;
  startedAt: number;
  endedAt?: number;
  hangupCause?: string;
}

const VALID_WEBHOOK_STATUSES = new Set<AttemptStatus>([
  'ringing',
  'answered',
  'completed',
  'no_answer',
  'busy',
  'failed',
  'interrupted',
]);

/**
 * Sandbox / Test-mode provider.
 * Places zero real calls; supports full lifecycle simulation, instant hard hangup,
 * and HMAC-signed webhook verification so the entire platform works end-to-end
 * before selecting a live Indian cloud telephony provider.
 */
@Injectable()
export class MockProvider implements CallingProvider {
  readonly name = 'mock';
  private readonly calls = new Map<string, SimulatedCall>();

  async initiateCall(input: InitiateCallInput): Promise<InitiateCallResult> {
    const providerCallSid = `mock_${crypto.randomUUID().replace(/-/g, '').slice(0, 18)}`;
    this.calls.set(providerCallSid, {
      providerCallSid,
      attemptId: input.attemptId,
      status: 'ringing',
      startedAt: Date.now(),
    });
    return {
      providerCallSid,
      accepted: true,
      raw: {
        provider: this.name,
        idempotencyKey: input.idempotencyKey,
        callCategory: input.callCategory,
        simulated: true,
      },
    };
  }

  async hangupCall(providerCallSid: string): Promise<HangupCallResult> {
    const call = this.calls.get(providerCallSid);
    if (call && !call.endedAt) {
      call.status = 'interrupted';
      call.endedAt = Date.now();
      call.hangupCause = 'api_hangup';
    }
    return {
      accepted: true,
      raw: { provider: this.name, providerCallSid, action: 'hangup', simulated: true },
    };
  }

  async getCallStatus(providerCallSid: string): Promise<ProviderCallStatusResult> {
    const call = this.calls.get(providerCallSid);
    if (!call) {
      return { status: 'failed', durationSeconds: 0, hangupCause: 'not_found' };
    }
    const end = call.endedAt ?? Date.now();
    return {
      status: call.status,
      durationSeconds: Math.max(0, Math.round((end - call.startedAt) / 1000)),
      hangupCause: call.hangupCause,
      raw: { simulated: true, providerCallSid },
    };
  }

  verifyWebhook(headers: Record<string, string | string[] | undefined>, rawBody: string): boolean {
    const sigHeader = headers['x-mock-signature'];
    const tsHeader = headers['x-mock-timestamp'];
    const sig = Array.isArray(sigHeader) ? sigHeader[0] : sigHeader;
    const ts = Array.isArray(tsHeader) ? tsHeader[0] : tsHeader;
    if (!sig || !ts) return false;
    const expected = signWebhookPayload(CONFIG.providerWebhookSecret, ts, rawBody);
    return timingSafeEqualHex(sig, expected);
  }

  parseWebhook(body: Record<string, unknown>): NormalizedWebhookEvent | null {
    const sid = typeof body.providerCallSid === 'string' ? body.providerCallSid : '';
    const status = typeof body.status === 'string' ? (body.status as AttemptStatus) : null;
    if (!sid || !status || !VALID_WEBHOOK_STATUSES.has(status)) return null;
    const durationSeconds =
      typeof body.durationSeconds === 'number' && Number.isFinite(body.durationSeconds)
        ? Math.max(0, Math.round(body.durationSeconds))
        : 0;
    const hangupCause = typeof body.hangupCause === 'string' ? body.hangupCause : undefined;
    const endedBy = typeof body.endedBy === 'string' ? body.endedBy : undefined;

    const call = this.calls.get(sid);
    if (call) {
      call.status = status;
      if (['completed', 'no_answer', 'busy', 'failed', 'interrupted'].includes(status)) {
        call.endedAt = Date.now();
        call.hangupCause = hangupCause;
      }
    }

    return { providerCallSid: sid, status, durationSeconds, hangupCause, endedBy, raw: body };
  }

  /** Helper for sandbox testing: mark a simulated call ended in memory. */
  recordSimulatedEnd(providerCallSid: string, status: AttemptStatus): number {
    const call = this.calls.get(providerCallSid);
    if (!call) return 0;
    call.status = status;
    call.endedAt = Date.now();
    return Math.max(0, Math.round((call.endedAt - call.startedAt) / 1000));
  }
}
