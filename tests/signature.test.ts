import { describe, expect, it } from 'vitest';
import {
  formatStripeSignatureHeader,
  parseStripeSignatureHeader,
  signWebhookPayload,
  verifyWebhookSignature,
} from '../src/signature.js';

describe('Stripe-style signature verification', () => {
  const secret = 'whsec_test_secret_123';
  const body = Buffer.from('{"id":"evt_1","type":"payment_intent.succeeded"}', 'utf8');

  it('accepts valid signature within replay tolerance', () => {
    const ts = 1_730_000_000;
    const header = formatStripeSignatureHeader(body, secret, ts);
    const res = verifyWebhookSignature(body, header, secret, { nowSec: ts + 60, toleranceSec: 300 });
    expect(res).toEqual({ ok: true, timestamp: ts });
  });

  it('supports key rotation with multiple v1 signatures', () => {
    const ts = 1_730_000_000;
    const oldSig = signWebhookPayload(body, 'whsec_old', ts);
    const curSig = signWebhookPayload(body, secret, ts);
    const header = `t=${ts},v1=${oldSig},v1=${curSig}`;
    const res = verifyWebhookSignature(body, header, secret, { nowSec: ts + 10 });
    expect(res).toEqual({ ok: true, timestamp: ts });
  });

  it('rejects re-formatted JSON body even when parsed content matches', () => {
    const ts = 1_730_000_000;
    const header = formatStripeSignatureHeader(body, secret, ts);
    const reformatted = Buffer.from('{\n  "id": "evt_1",\n  "type": "payment_intent.succeeded"\n}', 'utf8');
    const res = verifyWebhookSignature(reformatted, header, secret, { nowSec: ts + 5 });
    expect(res).toEqual({ ok: false, reason: 'signature_mismatch' });
  });

  it('rejects expired timestamps outside tolerance window', () => {
    const ts = 1_730_000_000;
    const header = formatStripeSignatureHeader(body, secret, ts);
    const res = verifyWebhookSignature(body, header, secret, { nowSec: ts + 301, toleranceSec: 300 });
    expect(res).toEqual({ ok: false, reason: 'expired_timestamp' });
  });

  it('returns null on malformed headers', () => {
    expect(parseStripeSignatureHeader('')).toBeNull();
    expect(parseStripeSignatureHeader('t=abc,v1=deadbeef')).toBeNull();
    expect(parseStripeSignatureHeader('t=1730000000,v0=deadbeef')).toBeNull();
  });
});
