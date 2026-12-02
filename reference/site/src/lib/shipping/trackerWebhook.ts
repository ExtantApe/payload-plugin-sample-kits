import { createHmac, timingSafeEqual } from 'node:crypto'

import type { ShipmentEvent } from './notices'

/**
 * EasyPost tracker webhooks. EasyPost signs each delivery with the webhook's secret:
 * header `X-Hmac-Signature: hmac-sha256-hex=<HMAC-SHA256 of the raw body>`, the secret NFKD-normalized
 * (as its client libraries' validateWebhook does). Unsigned or wrongly signed bodies are refused, and so
 * are events older than `MAX_EVENT_AGE_DAYS` (a captured body can't be replayed later); exact repeats are
 * caught by event id where the event is recorded.
 */

export const MAX_EVENT_AGE_DAYS = 7

export function verifyEasyPostSignature(secret: string | undefined, raw: string, header: string | null): boolean {
  if (!secret || !header) return false
  const expected = `hmac-sha256-hex=${createHmac('sha256', secret.normalize('NFKD')).update(raw, 'utf8').digest('hex')}`
  const a = Buffer.from(header.trim())
  const b = Buffer.from(expected)
  return a.length === b.length && timingSafeEqual(a, b)
}

export type TrackerStatus = 'unknown' | 'pre_transit' | 'in_transit' | 'out_for_delivery' | 'delivered' | 'available_for_pickup' | 'return_to_sender' | 'failure' | 'cancelled' | 'error'

export type TrackerEvent = { id: string; createdAt: string; description: string; tracking: string; status: TrackerStatus; carrier: string | null; publicUrl: string | null }

/** The parts of an EasyPost Event we use, or null if it isn't a tracker event. */
export function parseTrackerEvent(raw: string): TrackerEvent | null {
  let body: { id?: string; created_at?: string; description?: string; result?: { object?: string; tracking_code?: string; status?: string; carrier?: string; public_url?: string } }
  try {
    body = JSON.parse(raw)
  } catch {
    return null
  }
  const r = body.result
  if (!body.id || !body.created_at || !/^tracker\./.test(body.description ?? '') || r?.object !== 'Tracker' || !r.tracking_code || !r.status) return null
  return { id: body.id, createdAt: body.created_at, description: body.description!, tracking: r.tracking_code.toUpperCase(), status: r.status as TrackerStatus, carrier: r.carrier ?? null, publicUrl: r.public_url ?? null }
}

/** Which customer notice a tracker status means, if any. "Available for pickup" is delivered to a PO Box or General Delivery. */
export function noticeFor(status: TrackerStatus): ShipmentEvent | null {
  if (status === 'out_for_delivery') return 'out-for-delivery'
  if (status === 'delivered' || status === 'available_for_pickup') return 'delivered'
  if (status === 'return_to_sender' || status === 'failure' || status === 'error') return 'exception'
  return null
}

export const tooOld = (createdAt: string, now = Date.now()) => !(new Date(createdAt).getTime() > now - MAX_EVENT_AGE_DAYS * 864e5)

export type RefundEvent = { id: string; tracking: string; status: 'submitted' | 'refunded' | 'rejected' | 'not_applicable' }

/** EasyPost's later word on a label refund (a `refund.*` event with a Refund), or null for anything else. */
export function parseRefundEvent(raw: string): RefundEvent | null {
  let body: { id?: string; description?: string; result?: { object?: string; tracking_code?: string; status?: string } }
  try {
    body = JSON.parse(raw)
  } catch {
    return null
  }
  const r = body.result
  if (!body.id || !/^refund\./.test(body.description ?? '') || r?.object !== 'Refund' || !r.tracking_code || !['submitted', 'refunded', 'rejected', 'not_applicable'].includes(r.status ?? '')) return null
  return { id: body.id, tracking: r.tracking_code.toUpperCase(), status: r.status as RefundEvent['status'] }
}
