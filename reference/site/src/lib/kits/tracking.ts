import type { Payload } from 'payload'

import { sendShipmentNotice, type ShipmentLeg } from '@/lib/shipping/notices'
import { noticeFor, tooOld, type TrackerEvent } from '@/lib/shipping/trackerWebhook'

import { buyerEmail, getKitOrder, idOf, type KitDoc, orderKits, recordKitEvent, sys } from './kits'

/**
 * Carrier tracking for kits, from EasyPost tracker webhooks:
 * - outbound: the order's tracking numbers. "Delivered" moves shipped kits to Delivered;
 * - return: a box's (or an extra) prepaid return label (`return-labels`). It never moves a kit's
 *   status: the hub's check-in does that, by scan;
 * - each event is a kit event on every kit it covers, and out-for-delivery, delivered and exception
 *   also send the buyer the shared shipment notice (side-effects switch and test-address guard apply).
 * Old events are refused, and the same event (or the same status for the same parcel) is applied once.
 */

export type TrackResult = 'applied' | 'recorded' | 'duplicate' | 'stale' | 'unknown-tracker'

type Found = { leg: ShipmentLeg; tenant: string; order: string; kits: KitDoc[] }

async function findParcel(payload: Payload, tracking: string): Promise<Found | null> {
  const label = (await payload.find({ collection: 'return-labels', where: { tracking: { equals: tracking } }, limit: 1, ...sys, pagination: false })).docs[0] as { tenant?: unknown; order?: unknown; kits?: unknown[] | null } | undefined
  if (label) {
    const tenant = idOf(label.tenant)!
    const order = idOf(label.order)!
    const own = (label.kits ?? []).map((k) => idOf(k)!)
    const all = (await orderKits(payload, tenant, await getKitOrder(payload, tenant, order))).kits
    return { leg: 'return', tenant, order, kits: own.length ? all.filter((k) => own.includes(k.id)) : all }
  }
  const order = (await payload.find({ collection: 'orders', where: { 'kitFulfillment.trackingNumbers': { equals: tracking } }, limit: 1, ...sys, pagination: false })).docs[0] as { id: string; tenant?: unknown } | undefined
  if (!order) return null
  const tenant = idOf(order.tenant)!
  return { leg: 'outbound', tenant, order: order.id, kits: (await orderKits(payload, tenant, await getKitOrder(payload, tenant, order.id))).kits }
}

export async function applyTrackerEvent(payload: Payload, ev: TrackerEvent, opts: { enabled?: boolean; now?: number } = {}): Promise<TrackResult> {
  if (tooOld(ev.createdAt, opts.now)) return 'stale'
  const found = await findParcel(payload, ev.tracking)
  if (!found) return 'unknown-tracker'
  // Once per event, and once per status of a parcel (EasyPost repeats updates).
  const seen = await payload.count({
    collection: 'kit-events',
    where: { and: [{ tenant: { equals: found.tenant } }, { or: [{ 'details.trackerEvent': { equals: ev.id } }, { and: [{ 'details.tracking': { equals: ev.tracking } }, { 'details.trackerStatus': { equals: ev.status } }] }] }] },
    overrideAccess: true,
  })
  if (seen.totalDocs) return 'duplicate'
  const notice = noticeFor(ev.status)
  let delivery: string | null = null
  if (notice) {
    const order = await getKitOrder(payload, found.tenant, found.order)
    const n = found.kits.length || 1
    delivery = await sendShipmentNotice(
      payload,
      found.tenant,
      await buyerEmail(payload, order),
      { event: notice, leg: found.leg, what: n === 1 ? 'Your kit' : `Your ${n} kits`, plural: n !== 1, tracking: [ev.tracking], page: { label: 'See your kits', path: '/settings/tests' } },
      { enabled: opts.enabled },
    )
  }
  const details = { trackerEvent: ev.id, tracking: ev.tracking, trackerStatus: ev.status, leg: found.leg, notice: notice ?? null, delivery }
  for (const kit of found.kits) {
    const delivered = found.leg === 'outbound' && notice === 'delivered' && kit.status === 'shipped'
    await recordKitEvent(payload, {}, kit, { type: delivered ? 'delivered' : 'note', source: 'carrier', order: found.order, note: delivered ? undefined : `${found.leg === 'return' ? 'Return' : 'Outbound'} parcel ${ev.tracking}: ${ev.status.replace(/_/g, ' ')}`, details })
  }
  return notice ? 'applied' : 'recorded'
}
