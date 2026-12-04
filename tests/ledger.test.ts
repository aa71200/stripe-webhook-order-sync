import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  InMemoryLedgerStore,
  JsonFileLedgerStore,
  OrderFulfillmentLedger,
  type PaymentWebhookEvent,
} from '../src/orderLedger.js';

function makeEvent(overrides: Partial<PaymentWebhookEvent> = {}): PaymentWebhookEvent {
  return {
    id: overrides.id ?? 'evt_100',
    type: overrides.type ?? 'checkout.session.completed',
    created: overrides.created ?? 1_730_000_000,
    data: {
      orderId: overrides.data?.orderId ?? 'ord_42',
      amountMinor: overrides.data?.amountMinor ?? 14900,
      currency: overrides.data?.currency ?? 'USD',
    },
  };
}

describe('OrderFulfillmentLedger', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fulfills a seeded order once and skips duplicate webhook retries', async () => {
    let fulfillCount = 0;
    const ledger = new OrderFulfillmentLedger(new InMemoryLedgerStore(), () => {
      fulfillCount += 1;
    });
    await ledger.seedOrder('ord_42', 14900, 'USD');

    const first = await ledger.processWebhook(makeEvent({ id: 'evt_1' }));
    const retry = await ledger.processWebhook(makeEvent({ id: 'evt_1' }));
    const secondEventSamePaid = await ledger.processWebhook(
      makeEvent({ id: 'evt_2', type: 'payment_intent.succeeded' })
    );

    expect(first.outcome).toBe('applied');
    expect(first.order?.status).toBe('fulfilled');
    expect(retry.outcome).toBe('duplicate_event');
    expect(secondEventSamePaid.outcome).toBe('ignored_stale_transition');
    expect(fulfillCount).toBe(1);
  });

  it('prevents out-of-order failure events from downgrading a paid order', async () => {
    const ledger = new OrderFulfillmentLedger(new InMemoryLedgerStore());
    await ledger.seedOrder('ord_42', 14900, 'USD');

    await ledger.processWebhook(makeEvent({ id: 'evt_paid', type: 'payment_intent.succeeded' }));
    const staleFail = await ledger.processWebhook(
      makeEvent({ id: 'evt_late_fail', type: 'payment_intent.payment_failed' })
    );

    expect(staleFail.outcome).toBe('ignored_stale_transition');
    expect((await ledger.getOrder('ord_42'))?.status).toBe('paid');
  });

  it('rejects partial amount or currency mismatches without altering order state', async () => {
    const ledger = new OrderFulfillmentLedger(new InMemoryLedgerStore());
    await ledger.seedOrder('ord_42', 14900, 'USD');

    const shortPaid = await ledger.processWebhook(
      makeEvent({ id: 'evt_short', data: { orderId: 'ord_42', amountMinor: 12000, currency: 'USD' } })
    );
    const wrongCurrency = await ledger.processWebhook(
      makeEvent({ id: 'evt_eur', data: { orderId: 'ord_42', amountMinor: 14900, currency: 'EUR' } })
    );

    expect(shortPaid.outcome).toBe('amount_mismatch');
    expect(wrongCurrency.outcome).toBe('currency_mismatch');
    expect((await ledger.getOrder('ord_42'))?.status).toBe('pending');
  });

  it('persists orders and processed events atomically via JsonFileLedgerStore', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ledger-test-'));
    tempDirs.push(dir);
    const file = join(dir, 'ledger.json');

    const ledgerA = new OrderFulfillmentLedger(new JsonFileLedgerStore(file));
    await ledgerA.seedOrder('ord_99', 5000, 'usd');
    await ledgerA.processWebhook(
      makeEvent({ id: 'evt_disk_1', data: { orderId: 'ord_99', amountMinor: 5000, currency: 'USD' } })
    );

    const ledgerB = new OrderFulfillmentLedger(new JsonFileLedgerStore(file));
    const retry = await ledgerB.processWebhook(
      makeEvent({ id: 'evt_disk_1', data: { orderId: 'ord_99', amountMinor: 5000, currency: 'USD' } })
    );
    expect(retry.outcome).toBe('duplicate_event');
    expect((await ledgerB.getOrder('ord_99'))?.status).toBe('paid');
  });
});
