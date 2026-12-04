import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

export type OrderStatus =
  | 'pending'
  | 'authorized'
  | 'paid'
  | 'fulfilled'
  | 'failed'
  | 'refunded';

export type WebhookEventType =
  | 'payment_intent.created'
  | 'payment_intent.amount_capturable_updated'
  | 'checkout.session.completed'
  | 'payment_intent.succeeded'
  | 'payment_intent.payment_failed'
  | 'charge.refunded';

export interface OrderRecord {
  orderId: string;
  expectedAmountMinor: number;
  currency: string;
  status: OrderStatus;
  paidAmountMinor: number;
  lastEventId: string | null;
  updatedAt: string;
}

export interface PaymentWebhookEvent {
  id: string;
  type: WebhookEventType;
  created: number;
  data: {
    orderId: string;
    amountMinor: number;
    currency: string;
  };
}

export interface ProcessOutcome {
  outcome:
    | 'applied'
    | 'duplicate_event'
    | 'ignored_stale_transition'
    | 'unknown_order'
    | 'amount_mismatch'
    | 'currency_mismatch';
  order?: OrderRecord;
}

export interface LedgerStore {
  getOrder(orderId: string): Promise<OrderRecord | undefined>;
  saveOrder(order: OrderRecord): Promise<void>;
  hasProcessedEvent(eventId: string): Promise<boolean>;
  markEventProcessed(eventId: string): Promise<void>;
  listOrders(): Promise<OrderRecord[]>;
}

const STATUS_RANK: Record<OrderStatus, number> = {
  pending: 0,
  failed: 1,
  authorized: 2,
  paid: 3,
  fulfilled: 4,
  refunded: 5,
};

export class InMemoryLedgerStore implements LedgerStore {
  private readonly orders = new Map<string, OrderRecord>();
  private readonly processedEvents = new Set<string>();

  async getOrder(orderId: string): Promise<OrderRecord | undefined> {
    const found = this.orders.get(orderId);
    return found ? { ...found } : undefined;
  }

  async saveOrder(order: OrderRecord): Promise<void> {
    this.orders.set(order.orderId, { ...order });
  }

  async hasProcessedEvent(eventId: string): Promise<boolean> {
    return this.processedEvents.has(eventId);
  }

  async markEventProcessed(eventId: string): Promise<void> {
    this.processedEvents.add(eventId);
  }

  async listOrders(): Promise<OrderRecord[]> {
    return Array.from(this.orders.values()).map((o) => ({ ...o }));
  }
}

interface DiskSnapshot {
  orders: Record<string, OrderRecord>;
  processedEvents: string[];
}

export class JsonFileLedgerStore implements LedgerStore {
  private readonly filePath: string;

  constructor(filePath: string) {
    this.filePath = filePath;
  }

  private async readSnapshot(): Promise<DiskSnapshot> {
    try {
      const raw = await readFile(this.filePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<DiskSnapshot>;
      return {
        orders: parsed.orders ?? {},
        processedEvents: Array.isArray(parsed.processedEvents) ? parsed.processedEvents : [],
      };
    } catch {
      return { orders: {}, processedEvents: [] };
    }
  }

  private async writeSnapshot(snapshot: DiskSnapshot): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true });
    const tmpPath = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(tmpPath, JSON.stringify(snapshot, null, 2), 'utf8');
    await rename(tmpPath, this.filePath);
  }

  async getOrder(orderId: string): Promise<OrderRecord | undefined> {
    const snap = await this.readSnapshot();
    const record = snap.orders[orderId];
    return record ? { ...record } : undefined;
  }

  async saveOrder(order: OrderRecord): Promise<void> {
    const snap = await this.readSnapshot();
    snap.orders[order.orderId] = { ...order };
    await this.writeSnapshot(snap);
  }

  async hasProcessedEvent(eventId: string): Promise<boolean> {
    const snap = await this.readSnapshot();
    return snap.processedEvents.includes(eventId);
  }

  async markEventProcessed(eventId: string): Promise<void> {
    const snap = await this.readSnapshot();
    if (!snap.processedEvents.includes(eventId)) {
      snap.processedEvents.push(eventId);
      await this.writeSnapshot(snap);
    }
  }

  async listOrders(): Promise<OrderRecord[]> {
    const snap = await this.readSnapshot();
    return Object.values(snap.orders);
  }
}

export type FulfillCallback = (order: OrderRecord, event: PaymentWebhookEvent) => Promise<void> | void;

export class OrderFulfillmentLedger {
  private readonly store: LedgerStore;
  private readonly onFulfill: FulfillCallback | undefined;
  // Serialize in-process transitions per order ID to prevent concurrent webhook races.
  private readonly queue = new Map<string, Promise<unknown>>();

  constructor(store: LedgerStore, onFulfill?: FulfillCallback) {
    this.store = store;
    this.onFulfill = onFulfill;
  }

  async seedOrder(orderId: string, expectedAmountMinor: number, currency: string): Promise<OrderRecord> {
    if (!Number.isSafeInteger(expectedAmountMinor) || expectedAmountMinor <= 0) {
      throw new Error('expectedAmountMinor must be a positive integer in minor units');
    }
    const record: OrderRecord = {
      orderId,
      expectedAmountMinor,
      currency: currency.trim().toUpperCase(),
      status: 'pending',
      paidAmountMinor: 0,
      lastEventId: null,
      updatedAt: new Date().toISOString(),
    };
    await this.store.saveOrder(record);
    return record;
  }

  async getOrder(orderId: string): Promise<OrderRecord | undefined> {
    return this.store.getOrder(orderId);
  }

  async processWebhook(event: PaymentWebhookEvent): Promise<ProcessOutcome> {
    const key = event.data.orderId;
    const prev = this.queue.get(key) ?? Promise.resolve();
    const next = prev.then(() => this.applyWebhook(event));
    const settled = next.catch(() => undefined);
    this.queue.set(key, settled);
    try {
      return await next;
    } finally {
      if (this.queue.get(key) === settled) {
        this.queue.delete(key);
      }
    }
  }

  private mapTargetStatus(type: WebhookEventType): OrderStatus {
    switch (type) {
      case 'payment_intent.created':
        return 'pending';
      case 'payment_intent.amount_capturable_updated':
        return 'authorized';
      case 'checkout.session.completed':
      case 'payment_intent.succeeded':
        return 'paid';
      case 'payment_intent.payment_failed':
        return 'failed';
      case 'charge.refunded':
        return 'refunded';
    }
  }

  private async applyWebhook(event: PaymentWebhookEvent): Promise<ProcessOutcome> {
    if (await this.store.hasProcessedEvent(event.id)) {
      const existing = await this.store.getOrder(event.data.orderId);
      return existing
        ? { outcome: 'duplicate_event', order: existing }
        : { outcome: 'duplicate_event' };
    }

    const existing = await this.store.getOrder(event.data.orderId);
    if (!existing) {
      return { outcome: 'unknown_order' };
    }

    const eventCurrency = event.data.currency.trim().toUpperCase();
    if (eventCurrency !== existing.currency) {
      return { outcome: 'currency_mismatch', order: existing };
    }

    const targetStatus = this.mapTargetStatus(event.type);

    if (
      (targetStatus === 'paid' || targetStatus === 'authorized') &&
      event.data.amountMinor < existing.expectedAmountMinor
    ) {
      return { outcome: 'amount_mismatch', order: existing };
    }

    if (STATUS_RANK[targetStatus] <= STATUS_RANK[existing.status]) {
      await this.store.markEventProcessed(event.id);
      return { outcome: 'ignored_stale_transition', order: existing };
    }

    let nextStatus = targetStatus;
    const updated: OrderRecord = {
      ...existing,
      status: nextStatus,
      paidAmountMinor:
        targetStatus === 'paid' ? event.data.amountMinor : existing.paidAmountMinor,
      lastEventId: event.id,
      updatedAt: new Date().toISOString(),
    };

    if (targetStatus === 'paid' && this.onFulfill) {
      await this.onFulfill(updated, event);
      nextStatus = 'fulfilled';
      updated.status = nextStatus;
    }

    await this.store.saveOrder(updated);
    await this.store.markEventProcessed(event.id);

    return { outcome: 'applied', order: updated };
  }
}
