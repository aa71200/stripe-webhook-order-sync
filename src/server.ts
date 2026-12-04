import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import {
  OrderFulfillmentLedger,
  type PaymentWebhookEvent,
  type WebhookEventType,
} from './orderLedger.js';
import { verifyWebhookSignature } from './signature.js';

export interface ServerConfig {
  webhookSecret: string;
  ledger: OrderFulfillmentLedger;
  maxBodyBytes?: number;
  toleranceSec?: number;
}

const VALID_EVENT_TYPES = new Set<WebhookEventType>([
  'payment_intent.created',
  'payment_intent.amount_capturable_updated',
  'checkout.session.completed',
  'payment_intent.succeeded',
  'payment_intent.payment_failed',
  'charge.refunded',
]);

class PayloadTooLargeError extends Error {}

async function readRawBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;

  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : (chunk as Buffer);
    total += buf.length;
    if (total > maxBytes) {
      throw new PayloadTooLargeError('Request body exceeded limit');
    }
    chunks.push(buf);
  }

  return Buffer.concat(chunks);
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function parsePaymentEvent(raw: Buffer): PaymentWebhookEvent | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString('utf8'));
  } catch {
    return null;
  }

  if (!parsed || typeof parsed !== 'object') {
    return null;
  }

  const obj = parsed as Record<string, unknown>;
  const data = obj.data as Record<string, unknown> | undefined;
  if (
    typeof obj.id !== 'string' ||
    obj.id.length === 0 ||
    typeof obj.type !== 'string' ||
    !VALID_EVENT_TYPES.has(obj.type as WebhookEventType) ||
    typeof obj.created !== 'number' ||
    !data ||
    typeof data.orderId !== 'string' ||
    data.orderId.length === 0 ||
    typeof data.amountMinor !== 'number' ||
    !Number.isSafeInteger(data.amountMinor) ||
    typeof data.currency !== 'string' ||
    data.currency.trim().length === 0
  ) {
    return null;
  }

  return {
    id: obj.id,
    type: obj.type as WebhookEventType,
    created: obj.created,
    data: {
      orderId: data.orderId,
      amountMinor: data.amountMinor,
      currency: data.currency,
    },
  };
}

export function createWebhookServer(config: ServerConfig): Server {
  const maxBodyBytes = config.maxBodyBytes ?? 1024 * 1024;

  return createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');

    if (req.method === 'GET' && url.pathname === '/health') {
      sendJson(res, 200, { ok: true });
      return;
    }

    if (req.method === 'GET' && url.pathname.startsWith('/orders/')) {
      const orderId = decodeURIComponent(url.pathname.slice('/orders/'.length));
      if (!orderId) {
        sendJson(res, 400, { error: 'missing_order_id' });
        return;
      }
      const order = await config.ledger.getOrder(orderId);
      if (!order) {
        sendJson(res, 404, { error: 'order_not_found' });
        return;
      }
      sendJson(res, 200, { order });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/webhooks/stripe') {
      let rawBody: Buffer;
      try {
        rawBody = await readRawBody(req, maxBodyBytes);
      } catch (err) {
        if (err instanceof PayloadTooLargeError) {
          sendJson(res, 413, { error: 'payload_too_large' });
          return;
        }
        sendJson(res, 400, { error: 'read_error' });
        return;
      }

      const header = req.headers['stripe-signature'];
      const headerStr = Array.isArray(header) ? header[0] : header;
      const sigOptions =
        config.toleranceSec !== undefined ? { toleranceSec: config.toleranceSec } : {};
      const sigCheck = verifyWebhookSignature(rawBody, headerStr, config.webhookSecret, sigOptions);
      if (!sigCheck.ok) {
        sendJson(res, 400, { error: sigCheck.reason });
        return;
      }

      const event = parsePaymentEvent(rawBody);
      if (!event) {
        sendJson(res, 422, { error: 'invalid_event_payload' });
        return;
      }

      const result = await config.ledger.processWebhook(event);
      if (result.outcome === 'unknown_order') {
        sendJson(res, 404, result);
        return;
      }
      if (result.outcome === 'amount_mismatch' || result.outcome === 'currency_mismatch') {
        sendJson(res, 422, result);
        return;
      }

      sendJson(res, 200, result);
      return;
    }

    sendJson(res, 404, { error: 'not_found' });
  });
}
