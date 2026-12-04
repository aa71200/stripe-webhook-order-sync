import { afterEach, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import {
  InMemoryLedgerStore,
  OrderFulfillmentLedger,
  createWebhookServer,
  formatStripeSignatureHeader,
} from '../src/index.js';

describe('createWebhookServer HTTP integration', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  async function startTestServer() {
    let fulfilled = 0;
    const ledger = new OrderFulfillmentLedger(new InMemoryLedgerStore(), () => {
      fulfilled += 1;
    });
    await ledger.seedOrder('ord_http_1', 9900, 'USD');

    const server = createWebhookServer({
      webhookSecret: 'whsec_live_test',
      ledger,
      maxBodyBytes: 4096,
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    cleanups.push(
      () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())))
    );

    return { baseUrl, getFulfilled: () => fulfilled };
  }

  it('verifies raw signature, fulfills order once, and exposes updated status', async () => {
    const { baseUrl, getFulfilled } = await startTestServer();
    const payload = JSON.stringify({
      id: 'evt_http_1',
      type: 'checkout.session.completed',
      created: Math.floor(Date.now() / 1000),
      data: { orderId: 'ord_http_1', amountMinor: 9900, currency: 'USD' },
    });
    const sig = formatStripeSignatureHeader(payload, 'whsec_live_test', Math.floor(Date.now() / 1000));

    const first = await fetch(`${baseUrl}/webhooks/stripe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Stripe-Signature': sig },
      body: payload,
    });
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ outcome: 'applied', order: { status: 'fulfilled' } });

    const duplicate = await fetch(`${baseUrl}/webhooks/stripe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Stripe-Signature': sig },
      body: payload,
    });
    expect(duplicate.status).toBe(200);
    expect(await duplicate.json()).toMatchObject({ outcome: 'duplicate_event' });
    expect(getFulfilled()).toBe(1);

    const statusRes = await fetch(`${baseUrl}/orders/ord_http_1`);
    expect(statusRes.status).toBe(200);
    expect(await statusRes.json()).toMatchObject({ order: { status: 'fulfilled', paidAmountMinor: 9900 } });
  });

  it('rejects bad signatures with HTTP 400 and oversized bodies with HTTP 413', async () => {
    const { baseUrl } = await startTestServer();
    const badRes = await fetch(`${baseUrl}/webhooks/stripe`, {
      method: 'POST',
      headers: { 'Stripe-Signature': 't=1700000000,v1=0000' },
      body: '{}',
    });
    expect(badRes.status).toBe(400);

    const hugeBody = 'x'.repeat(5000);
    const bigRes = await fetch(`${baseUrl}/webhooks/stripe`, {
      method: 'POST',
      body: hugeBody,
    });
    expect(bigRes.status).toBe(413);
  });
});
