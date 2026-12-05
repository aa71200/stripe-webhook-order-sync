# stripe-webhook-order-sync

[![CI](https://github.com/aa71200/stripe-webhook-order-sync/actions/workflows/ci.yml/badge.svg)](https://github.com/aa71200/stripe-webhook-order-sync/actions/workflows/ci.yml)

A focused TypeScript/Node.js service for verifying Stripe-style payment webhooks against raw request bytes and keeping order state idempotent when webhooks arrive twice, concurrently, or out of order.

## The problem this solves

1. **Broken HMAC checks behind JSON middleware:** Putting `JSON.parse` in front of a webhook route alters key order and whitespace, breaking `Stripe-Signature` verification. This server reads the bounded raw `Buffer` first (`1 MiB` default, `413` above limit) before parsing JSON.
2. **Duplicate or out-of-order events:** Gateways retry on timeouts, and a delayed `payment_intent.payment_failed` can land after `checkout.session.completed`. `OrderFulfillmentLedger` deduplicates by event ID, locks per order ID, checks minor-unit amounts and currencies, and blocks backward state transitions.

## Request & state flow

```mermaid
flowchart LR
  A["POST /webhooks/stripe"] --> B["Read raw Buffer (<= 1 MiB)"]
  B --> C["Verify t=...,v1=... HMAC & replay window"]
  C -- invalid --> D["HTTP 400"]
  C -- valid --> E["OrderFulfillmentLedger (per-order lock)"]
  E --> F{"Seen eventId?"}
  F -- yes --> G["200 duplicate_event"]
  F -- no --> H["Monotonic rank check: pending -> failed -> authorized -> paid -> fulfilled -> refunded"]
  H --> I["Save to InMemoryLedgerStore or JsonFileLedgerStore"]
```

## Quick example

```ts
import {
  InMemoryLedgerStore,
  OrderFulfillmentLedger,
  createWebhookServer,
} from 'stripe-webhook-order-sync';

const store = new InMemoryLedgerStore();
await store.saveOrder({
  orderId: 'ord_1042',
  expectedAmountMinor: 4900,
  currency: 'usd',
  status: 'pending',
  paidAmountMinor: 0,
  lastEventId: null,
  updatedAt: new Date().toISOString(),
});

const ledger = new OrderFulfillmentLedger(store, async (order) => {
  // Trigger fulfillment once when transitioning to paid
  console.log(`Fulfilling ${order.orderId}`);
});

const server = createWebhookServer({
  webhookSecret: process.env.STRIPE_WEBHOOK_SECRET!,
  ledger,
});

server.listen(3000);
```

### Endpoints

- `POST /webhooks/stripe` — Validates `Stripe-Signature`, verifies amount/currency, and applies the event (`200`, `400`, `404`, `413`, `422`).
- `GET /orders/:id` — Returns the current `OrderRecord` snapshot.
- `GET /health` — Health probe (`{ "ok": true }`).

## Structure

- `src/signature.ts` — `t=...,v1=...` parser (supports rotated secrets), 300s replay window, and `timingSafeEqual` over raw bytes.
- `src/orderLedger.ts` — Monotonic state machine, per-order concurrency serialization, and atomic `JsonFileLedgerStore` (`write + rename`).
- `src/server.ts` — Zero-dependency `node:http` server with bounded payload reads.

## Run locally

```bash
npm ci
npm run typecheck
npm test
npm run build
```
