# stripe-webhook-order-sync

[![CI](https://github.com/aa71200/stripe-webhook-order-sync/actions/workflows/ci.yml/badge.svg)](https://github.com/aa71200/stripe-webhook-order-sync/actions/workflows/ci.yml)

Small TypeScript service for verifying payment webhooks against raw request bytes and keeping order fulfillment idempotent when events arrive twice or out of order.

## Why raw bytes and monotonic states matter

Putting a standard `JSON.parse` middleware in front of a payment webhook handler rewrites whitespace and key order, which breaks HMAC verification against `Stripe-Signature`. Reading the raw `Buffer` first avoids silent 400 rejections on valid events.

On the fulfillment side, payment webhooks frequently retry on timeouts or arrive out of sequence (`payment_intent.payment_failed` landing after `checkout.session.completed`). `OrderFulfillmentLedger` tracks processed event IDs, enforces positive minor-unit amount and currency checks, serializes concurrent deliveries per order ID, and blocks backward state transitions.

## Files

- `src/signature.ts`: `t=...,v1=...` header parsing (supporting rotated secrets), replay-window checks, and `timingSafeEqual` verification over raw request bytes.
- `src/orderLedger.ts`: monotonic order state machine (`pending -> authorized -> paid -> fulfilled`), event deduplication, in-memory store, and atomic JSON snapshot store.
- `src/server.ts`: Node HTTP handler reading bounded raw payloads (`1 MiB` default, HTTP `413` above limit) for `POST /webhooks/stripe`, `GET /orders/:id`, and `GET /health`.

## Run locally

```bash
npm ci
npm run typecheck
npm test
npm run build
```
