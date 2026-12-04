import { createHmac, timingSafeEqual } from 'node:crypto';

export interface ParsedSignatureHeader {
  timestamp: number;
  signatures: string[];
}

export type SignatureVerificationResult =
  | { ok: true; timestamp: number }
  | {
      ok: false;
      reason:
        | 'missing_header'
        | 'malformed_header'
        | 'invalid_timestamp'
        | 'expired_timestamp'
        | 'signature_mismatch';
    };

export interface VerifyOptions {
  toleranceSec?: number;
  nowSec?: number;
}

const DEFAULT_TOLERANCE_SEC = 300;
const HEX_PATTERN = /^[a-f0-9]+$/i;

/**
 * Parse a Stripe-style `t=...,v1=...` signature header, keeping all v1 entries
 * so rotated signing secrets remain valid during rollover windows.
 */
export function parseStripeSignatureHeader(header: string): ParsedSignatureHeader | null {
  if (!header.trim()) {
    return null;
  }

  let timestamp: number | null = null;
  const signatures: string[] = [];

  for (const part of header.split(',')) {
    const eqIndex = part.indexOf('=');
    if (eqIndex <= 0) {
      continue;
    }

    const key = part.slice(0, eqIndex).trim();
    const value = part.slice(eqIndex + 1).trim();

    if (key === 't') {
      if (!/^\d+$/.test(value)) {
        return null;
      }
      timestamp = Number(value);
    } else if (key === 'v1' && value.length > 0 && HEX_PATTERN.test(value)) {
      signatures.push(value.toLowerCase());
    }
  }

  if (timestamp === null || !Number.isSafeInteger(timestamp) || signatures.length === 0) {
    return null;
  }

  return { timestamp, signatures };
}

export function signWebhookPayload(
  rawBody: Buffer | string,
  secret: string,
  timestampSec: number
): string {
  const prefix = Buffer.from(`${timestampSec}.`, 'utf8');
  const payload = typeof rawBody === 'string' ? Buffer.from(rawBody, 'utf8') : rawBody;
  return createHmac('sha256', secret).update(prefix).update(payload).digest('hex');
}

export function formatStripeSignatureHeader(
  rawBody: Buffer | string,
  secret: string,
  timestampSec: number
): string {
  return `t=${timestampSec},v1=${signWebhookPayload(rawBody, secret, timestampSec)}`;
}

/**
 * Verify against the exact raw request bytes before JSON.parse so whitespace
 * normalization or key reordering cannot break signature checks.
 */
export function verifyWebhookSignature(
  rawBody: Buffer,
  header: string | undefined,
  secret: string,
  options: VerifyOptions = {}
): SignatureVerificationResult {
  if (!header) {
    return { ok: false, reason: 'missing_header' };
  }

  const parsed = parseStripeSignatureHeader(header);
  if (!parsed) {
    return { ok: false, reason: 'malformed_header' };
  }

  const nowSec = options.nowSec ?? Math.floor(Date.now() / 1000);
  const toleranceSec = options.toleranceSec ?? DEFAULT_TOLERANCE_SEC;

  if (parsed.timestamp <= 0) {
    return { ok: false, reason: 'invalid_timestamp' };
  }

  if (Math.abs(nowSec - parsed.timestamp) > toleranceSec) {
    return { ok: false, reason: 'expired_timestamp' };
  }

  const expectedHex = signWebhookPayload(rawBody, secret, parsed.timestamp);
  const expectedBuf = Buffer.from(expectedHex, 'hex');

  for (const candidateHex of parsed.signatures) {
    const candidateBuf = Buffer.from(candidateHex, 'hex');
    if (
      candidateBuf.length === expectedBuf.length &&
      timingSafeEqual(candidateBuf, expectedBuf)
    ) {
      return { ok: true, timestamp: parsed.timestamp };
    }
  }

  return { ok: false, reason: 'signature_mismatch' };
}
