import { Injectable, Logger } from '@nestjs/common';
import { S3CallRecord, validateS3CallRecord } from '../common/call-record';
import { ContactStatus } from '../common/types';
import { CONFIG } from '../config/env';
import { S3ObjectVerification } from '../storage/s3.service';

export interface CallOutcomeVerification {
  isAnswered: boolean;
  verifiedStatus: ContactStatus;
  confidence: number;
  reason: string;
  checkedBy: 'ai' | 'rules';
}

export interface S3AuditReport {
  formatValid: boolean;
  metadataSafeInS3: boolean;
  recordingExpected: boolean;
  recordingSafeInS3: boolean;
  status: 'ok' | 'warning' | 'error';
  issues: string[];
  summary: string;
  checkedBy: 'ai' | 'rules';
}

/** Safely extracts a JSON object from an LLM response (even if wrapped in markdown fences). */
export function parseJsonObjectSafe(raw: string): Record<string, unknown> | null {
  const cleaned = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim();
  try {
    const parsed = JSON.parse(cleaned);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    const match = cleaned.match(/\{[\s\S]*\}/);
    if (!match) return null;
    try {
      const parsed = JSON.parse(match[0]);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  }
}

const NOT_ANSWERED_HINT =
  /\b(not\s*answered|no\s*answer|didn'?t\s*(?:pick|answer)|did\s*not\s*(?:pick|answer)|busy|switched?\s*off|unreachable|voicemail|declined|cut\s+the\s+call|rejected|wrong\s+number|rang\s+out)\b/i;

/**
 * Silent backend AI quality & integrity verifier powered by OpenRouter:
 * 1. Verifies whether a call was truly `answered` or `not answered` (so the Flutter History tab stays accurate).
 * 2. Verifies the exact S3 JSON format (`name`, `dialer`, `recipient`, 24h `time`, `duration`, `date`, `filename`).
 * 3. Verifies both the S3 JSON record and call recording audio safely exist in S3 with non-zero bytes.
 */
@Injectable()
export class AiService {
  private readonly logger = new Logger(AiService.name);
  private readonly endpoint = 'https://openrouter.ai/api/v1/chat/completions';

  isEnabled(): boolean {
    return Boolean(CONFIG.openrouterApiKey);
  }

  getStatus() {
    return {
      enabled: this.isEnabled(),
      model: CONFIG.openrouterModel,
      mode: 'call_and_s3_verifier',
    };
  }

  private async askJson(
    systemPrompt: string,
    userPrompt: string,
  ): Promise<Record<string, unknown> | null> {
    if (!this.isEnabled()) return null;

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15_000);
    try {
      const res = await fetch(this.endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${CONFIG.openrouterApiKey}`,
          'HTTP-Referer': CONFIG.openrouterSiteUrl,
          'X-Title': 'Universal Dialer Verifier',
        },
        body: JSON.stringify({
          model: CONFIG.openrouterModel,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt },
          ],
          temperature: 0.1,
          max_tokens: 220,
        }),
        signal: controller.signal,
      });

      const data = (await res.json().catch(() => ({}))) as {
        choices?: Array<{ message?: { content?: string } }>;
        error?: { message?: string };
      };

      if (!res.ok) {
        this.logger.warn(`OpenRouter verifier error (${res.status}): ${data?.error?.message || 'failed'}`);
        return null;
      }
      const content = data?.choices?.[0]?.message?.content;
      return typeof content === 'string' ? parseJsonObjectSafe(content) : null;
    } catch (err) {
      this.logger.warn(`OpenRouter verifier unreachable: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    } finally {
      clearTimeout(timeout);
    }
  }

  /**
   * Verifies whether a finished call should appear as `Answered` or `Not Answered` in History.
   * Always falls back cleanly to deterministic rules if AI is disabled or unreachable.
   */
  async verifyCallOutcome(input: {
    rawStatus: ContactStatus;
    durationSeconds: number;
    hangupReason?: string | null;
    endedBy?: string | null;
    notes?: string | null;
    disposition?: string | null;
  }): Promise<CallOutcomeVerification> {
    const duration = Math.max(0, Math.round(input.durationSeconds || 0));
    const textHint = `${input.hangupReason ?? ''} ${input.notes ?? ''} ${input.disposition ?? ''}`;

    // Fast deterministic baseline (never turns a hard no_answer/busy/failed/interrupted into answered).
    let baselineAnswered = input.rawStatus === 'answered';
    let baselineStatus: ContactStatus = input.rawStatus;
    let baselineReason = 'Matches reported call status';

    if (baselineAnswered && duration <= 0 && !input.notes?.trim()) {
      baselineAnswered = false;
      baselineStatus = 'no_answer';
      baselineReason = 'Reported answered with 0s duration';
    } else if (baselineAnswered && NOT_ANSWERED_HINT.test(textHint)) {
      baselineAnswered = false;
      baselineStatus = 'no_answer';
      baselineReason = 'Notes/hangup reason indicate call was not answered';
    }

    // Use OpenRouter AI only when enabled AND there is ambiguous context (notes/hangup reason/short duration).
    const needsAiCheck =
      this.isEnabled() &&
      (Boolean(input.notes?.trim()) ||
        Boolean(input.disposition?.trim()) ||
        (input.rawStatus === 'answered' && duration < 5) ||
        Boolean(input.hangupReason && !['completed', 'answered'].includes(input.hangupReason)));

    if (!needsAiCheck) {
      return {
        isAnswered: baselineAnswered,
        verifiedStatus: baselineStatus,
        confidence: baselineAnswered === (input.rawStatus === 'answered') ? 0.9 : 0.85,
        reason: baselineReason,
        checkedBy: 'rules',
      };
    }

    const aiObj = await this.askJson(
      'You verify outbound call outcomes for a dialer History tab. Never guess without evidence. Return strictly valid JSON only.',
      [
        `Reported status: ${input.rawStatus}`,
        `Duration seconds: ${duration}`,
        `Hangup reason: ${input.hangupReason ?? 'none'}`,
        `Ended by: ${input.endedBy ?? 'unknown'}`,
        `Disposition: ${input.disposition ?? 'none'}`,
        `Notes: ${input.notes ?? 'none'}`,
        '',
        'Decide if a human customer actually answered the call.',
        'Return ONLY JSON: {"isAnswered":true|false,"confidence":0.0-1.0,"reason":"short reason under 15 words"}',
      ].join('\n'),
    );

    if (aiObj && typeof aiObj.isAnswered === 'boolean') {
      const isAnswered = aiObj.isAnswered;
      const confidence =
        typeof aiObj.confidence === 'number' && Number.isFinite(aiObj.confidence)
          ? Math.max(0, Math.min(1, aiObj.confidence))
          : 0.8;
      const verifiedStatus: ContactStatus = isAnswered
        ? 'answered'
        : input.rawStatus === 'answered'
          ? 'no_answer'
          : input.rawStatus;
      return {
        isAnswered,
        verifiedStatus,
        confidence,
        reason:
          typeof aiObj.reason === 'string' && aiObj.reason.trim()
            ? aiObj.reason.trim()
            : baselineReason,
        checkedBy: 'ai',
      };
    }

    return {
      isAnswered: baselineAnswered,
      verifiedStatus: baselineStatus,
      confidence: 0.8,
      reason: baselineReason,
      checkedBy: 'rules',
    };
  }

  /**
   * Audits both the S3 JSON format and HeadObject verification for metadata + recording audio.
   */
  async auditS3Transfer(input: {
    record: Partial<S3CallRecord>;
    metadataCheck: S3ObjectVerification;
    recordingExpected: boolean;
    recordingCheck?: S3ObjectVerification | null;
  }): Promise<S3AuditReport> {
    const validation = validateS3CallRecord(input.record);
    const issues: string[] = [...validation.issues];

    const metadataSafeInS3 = input.metadataCheck.exists;
    if (!metadataSafeInS3) {
      issues.push(
        `S3 JSON metadata missing or empty (${input.metadataCheck.error || input.metadataCheck.key || 'no key'})`,
      );
    }

    const recordingSafeInS3 = input.recordingExpected
      ? Boolean(input.recordingCheck?.exists)
      : false;

    if (input.recordingExpected && !recordingSafeInS3) {
      issues.push(
        `Call recording missing or empty in S3 (${input.recordingCheck?.error || input.recordingCheck?.key || 'no key'})`,
      );
    } else if (!input.recordingExpected) {
      issues.push('No audio recording source supplied for this call (filename is null)');
    }

    let status: S3AuditReport['status'] = 'ok';
    if (!validation.valid || !metadataSafeInS3 || (input.recordingExpected && !recordingSafeInS3)) {
      status = 'error';
    } else if (!input.recordingExpected) {
      status = 'warning';
    }

    let summary =
      status === 'ok'
        ? `Verified: S3 format valid, metadata (${input.metadataCheck.contentLength}B) and recording (${input.recordingCheck?.contentLength ?? 0}B) safely stored.`
        : status === 'warning'
          ? `Format valid & metadata (${input.metadataCheck.contentLength}B) safely stored in S3; no audio recording was provided.`
          : `S3 verification issues detected: ${issues.join('; ')}`;

    let checkedBy: 'ai' | 'rules' = 'rules';
    if (this.isEnabled() && (issues.length > 0 || !input.recordingExpected)) {
      const aiObj = await this.askJson(
        'You audit S3 call-record & recording transfers. Return strictly valid JSON only.',
        [
          `Record format valid: ${validation.valid}`,
          `Metadata in S3: ${metadataSafeInS3} (${input.metadataCheck.contentLength} bytes, ${input.metadataCheck.contentType ?? 'unknown'})`,
          `Recording expected: ${input.recordingExpected}`,
          `Recording in S3: ${recordingSafeInS3} (${input.recordingCheck?.contentLength ?? 0} bytes, ${input.recordingCheck?.contentType ?? 'none'})`,
          `Detected issues: ${issues.join('; ') || 'none'}`,
          '',
          'Return ONLY JSON: {"summary":"one crisp sentence describing whether format, metadata, and recording are safely stored"}',
        ].join('\n'),
      );
      if (aiObj && typeof aiObj.summary === 'string' && aiObj.summary.trim()) {
        summary = aiObj.summary.trim();
        checkedBy = 'ai';
      }
    }

    return {
      formatValid: validation.valid,
      metadataSafeInS3,
      recordingExpected: input.recordingExpected,
      recordingSafeInS3,
      status,
      issues,
      summary,
      checkedBy,
    };
  }
}
