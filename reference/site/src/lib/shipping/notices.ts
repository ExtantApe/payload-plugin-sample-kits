import type { Payload } from 'payload'

import { renderEmail, siteFor } from '@/lib/email'
import { externalSideEffectsEnabled } from '@/lib/sideEffects'

/**
 * Shipment notices to customers, not tied to kits (tracking emails are our own,
 * branded, through the site's email settings and the side-effects switch; EasyPost's own tracking
 * emails stay off). The shipping plugin is meant to take
 * these over: the event names follow carrier tracking statuses, for the outbound and the return leg.
 * Kits use `shipped` today; the rest arrive with tracker webhooks.
 */

export const SHIPMENT_EVENTS = ['shipped', 'out-for-delivery', 'delivered', 'exception'] as const
export type ShipmentEvent = (typeof SHIPMENT_EVENTS)[number]
export type ShipmentLeg = 'outbound' | 'return'

/** What happened to a notice; stored where the caller keeps it (kit orders: `kitFulfillment.shippedEmail`). */
export type NoticeDelivery = 'sent' | 'not-sent-side-effects-off' | 'not-sent-test-addresses' | 'no-address' | 'failed'

/**
 * The carrier's public tracking page for a number. UPS numbers start with 1Z; everything else is
 * taken as USPS, the default service, until labels carry their carrier (EasyPost).
 */
export function trackingLink(number: string, carrier?: string | null): string {
  const n = number.replace(/\s/g, '').toUpperCase()
  if (carrier?.toUpperCase() === 'UPS' || (!carrier && /^1Z[0-9A-Z]{16}$/.test(n))) return `https://example.org/ups?tracknum=${encodeURIComponent(n)}`
  return `https://example.org/usps?tLabels=${encodeURIComponent(n)}`
}

export type ShipmentNotice = {
  event: ShipmentEvent
  leg?: ShipmentLeg
  /** What's in the parcel, as a phrase that takes "is"/"are": "Your sample kit", "Your 3 sample kits". */
  what: string
  plural: boolean
  tracking: string[]
  /** A closing paragraph for this kind of item (e.g. how to activate a kit). */
  next?: string
  /** Where to see it on the site, used when there isn't exactly one tracking number. */
  page: { label: string; path: string }
}

const VERB: Record<ShipmentEvent, [string, string]> = {
  shipped: ['has shipped', 'have shipped'],
  'out-for-delivery': ['is out for delivery', 'are out for delivery'],
  delivered: ['was delivered', 'were delivered'],
  exception: ['is delayed', 'are delayed'],
}

/** Subject and body for a shipment notice. */
export function shipmentEmail(n: ShipmentNotice) {
  const verb = VERB[n.event][n.plural ? 1 : 0]
  // The return leg (kits coming back to the hub) says so up front: "Your return: sample kit was delivered".
  const subject = n.leg === 'return' ? `Your return: ${n.what.replace(/^Your /, '')} ${verb}` : `${n.what} ${verb}`
  const first =
    n.event === 'shipped'
      ? `${n.what} ${n.plural ? 'are' : 'is'} on the way.`
      : n.event === 'exception'
        ? `The carrier reports a problem with the delivery of ${n.what.replace(/^Your /, 'your ')}. Check the tracking page for what to do.`
        : `${n.what} ${verb}.`
  const paragraphs = [first]
  if (n.tracking.length) paragraphs.push(`Tracking: ${n.tracking.map((t) => `${t} (${trackingLink(t)})`).join(', ')}`)
  if (n.next) paragraphs.push(n.next)
  return { subject, paragraphs, cta: n.tracking.length === 1 ? { label: 'Track the package', href: trackingLink(n.tracking[0]!) } : null }
}

/**
 * Send one shipment notice. Never throws. Nothing goes out where external side effects are off,
 * and the email guard holds back test addresses (`.invalid`); the result says which.
 */
export async function sendShipmentNotice(payload: Payload, tenant: string, to: string | null, notice: ShipmentNotice, opts: { enabled?: boolean } = {}): Promise<NoticeDelivery> {
  if (!to) return 'no-address'
  if (!(opts.enabled ?? externalSideEffectsEnabled())) return 'not-sent-side-effects-off'
  try {
    const site = await siteFor(payload, tenant)
    const m = shipmentEmail(notice)
    const { html, text } = renderEmail(site, { to, subject: m.subject, heading: m.subject, paragraphs: m.paragraphs, cta: m.cta ?? { label: notice.page.label, href: `${site.origin}${notice.page.path}` } })
    const sent = (await payload.sendEmail({ to, subject: m.subject, html, text })) as { suppressed?: boolean } | undefined
    return sent && typeof sent === 'object' && sent.suppressed ? 'not-sent-test-addresses' : 'sent'
  } catch (err) {
    payload.logger.warn({ err, event: notice.event }, 'Shipment notice not sent')
    return 'failed'
  }
}
