import type { Payload } from 'payload'

import { sendSiteEmail, siteFor } from '@/lib/email'
import type { DropOffChoice } from '@/lib/events/dropOff'
import { notify } from '@/lib/notifications'

import { idOf, KitError, sys } from './kits'

/**
 * "Return it in person at {event}". At checkout, a buyer whose
 * address is near a date where the site will be there, with drop-off on, may choose to hand the kits in
 * there instead of mailing them back: no return label is made, and the return part of the shipping isn't charged.
 * The Events side (Platform) says which dates qualify (`dropOffChoices`); Kits owns everything after:
 * - the choice is checked again on the server, never trusted from the browser, and saved on the order
 *   (`kitFulfillment.returnAt`, the date's id, and `returnAtEvent`, what was chosen);
 * - packing marks each kit with where it's handed in (`returnInPerson`), so no return label is made for it;
 * - a reminder a week before; if the date is canceled, the buyer is told at once; the day after a missed date,
 *   told too; either way a prepaid return label is one click away, so a kit is never stranded;
 * - staff see which kits each date expects.
 */

export type DropOffSource = (args: { tenantId: string; country: string; postalCode: string; now?: Date }) => Promise<DropOffChoice[]>

const defaultSource: DropOffSource = async (args) => (await import('@/lib/events/dropOff')).dropOffChoices(args)

/** The dates this address may hand kits in at (US only, like kit shipping). Never throws: no offer instead. */
export async function dropOffOffer(tenant: string, postalCode: string | null | undefined, source: DropOffSource = defaultSource, now?: Date): Promise<DropOffChoice[]> {
  const zip = String(postalCode ?? '')
    .trim()
    .slice(0, 5)
  if (!/^\d{5}$/.test(zip)) return []
  return source({ tenantId: tenant, country: 'US', postalCode: zip, now }).catch(() => [])
}

/** The buyer's choice, checked against what this address is offered now. */
export async function checkDropOff(tenant: string, postalCode: string | null | undefined, dateId: string, source?: DropOffSource, now?: Date): Promise<DropOffChoice> {
  const choice = (await dropOffOffer(tenant, postalCode, source, now)).find((c) => c.dateId === dateId)
  if (!choice) throw new KitError('dropOffGone', 'That event date can’t take kits from this address any more. Choose another, or send them back by mail.')
  return choice
}

export type ReturnAtEvent = {
  name: string
  slug: string
  starts: string
  timezone: string | null
  place: string
  remindedAt?: string | null
  canceledToldAt?: string | null
  missedToldAt?: string | null
}

export const snapshotOf = (c: DropOffChoice): ReturnAtEvent => ({
  name: c.eventName,
  slug: c.eventSlug,
  starts: c.starts,
  timezone: c.timezone,
  place: c.place,
})

/** The event's date in its own time zone, in plain English for emails and labels. */
export function eventDay(e: Pick<ReturnAtEvent, 'starts' | 'timezone'>, locale = 'en-US'): string {
  return new Date(e.starts).toLocaleDateString(locale, {
    weekday: 'long',
    month: 'long',
    day: 'numeric',
    year: 'numeric',
    timeZone: e.timezone ?? 'America/Phoenix',
  })
}

/** What goes on each kit (`returnInPerson`): the event and its date. */
export const inPersonText = (e: ReturnAtEvent) => `${e.name}, ${eventDay(e)}`.slice(0, 200)

export type ReturnAtState = 'upcoming' | 'missed' | 'canceled'

/**
 * Where an order's event return stands: the date as the Events plugin has it now. A deleted or canceled date is
 * "canceled"; once the day after the date has begun in the event's time zone, "missed".
 */
export async function returnAtState(payload: Payload, f: { returnAt?: string | null; returnAtEvent?: Partial<ReturnAtEvent> | null } | null | undefined, now = new Date()): Promise<ReturnAtState | null> {
  if (!f?.returnAt) return null
  const date = (await payload.findByID({
    collection: 'event-dates' as never,
    id: f.returnAt,
    depth: 0,
    overrideAccess: true,
    disableErrors: true,
  })) as { status?: string | null; starts?: string | null; timezone?: string | null } | null
  if (!date || date.status === 'canceled') return 'canceled'
  const starts = date.starts ?? f.returnAtEvent?.starts
  if (!starts) return 'upcoming'
  const tz = date.timezone ?? f.returnAtEvent?.timezone ?? 'America/Phoenix'
  const day = (d: Date) => d.toLocaleDateString('en-CA', { timeZone: tz })
  return day(now) > day(new Date(starts)) ? 'missed' : 'upcoming'
}

/** Kits that still have to come back (not yet checked in at a hub or event). */
const OUT = ['packed', 'shipped', 'delivered', 'activated', 'sampled']

type EventOrder = {
  id: string
  tenant?: unknown
  customer?: unknown
  customerEmail?: string | null
  kitFulfillment?: {
    status?: string | null
    returnAt?: string | null
    returnAtEvent?: ReturnAtEvent | null
  } | null
}

async function tell(payload: Payload, o: EventOrder, subject: string, words: string) {
  const tenant = idOf(o.tenant)!
  const user = idOf(o.customer)
  if (!user) return false
  await notify(payload, {
    tenant,
    recipient: user,
    kind: 'kit-dropoff',
    params: { subject, words },
    link: `/settings/tests/orders/${o.id}`,
  })
  // About their own order: the email goes even with notification emails off (the environment's switch still applies).
  const doc = (await payload.findByID({
    collection: 'users',
    id: user,
    depth: 0,
    overrideAccess: true,
    disableErrors: true,
  })) as { email?: string } | null
  const to = doc?.email ?? o.customerEmail
  if (to) {
    const site = await siteFor(payload, tenant)
    await sendSiteEmail(payload, site, {
      to,
      subject,
      heading: subject,
      paragraphs: [words],
      cta: { label: 'See your order', href: `${site.origin}/settings/tests/orders/${o.id}` },
    }).catch((err) => payload.logger.warn({ err }, 'Kit drop-off notice email not sent'))
  }
  return true
}

/**
 * Daily (the kits cron): a reminder a week before the date, once the kits have shipped; at once when the date is
 * canceled; the day after a missed date if kits are still out. Each once per order.
 */
export async function noticeEventReturns(payload: Payload, at = new Date(), onlyDate?: string): Promise<{ reminded: number; canceled: number; missed: number; moved: number }> {
  const out = { reminded: 0, canceled: 0, missed: 0, moved: 0 }
  const { docs } = await payload.find({
    collection: 'orders',
    where: {
      and: [onlyDate ? { 'kitFulfillment.returnAt': { equals: onlyDate } } : { 'kitFulfillment.returnAt': { exists: true } }, { 'kitFulfillment.status': { in: ['to-pack', 'packed', 'shipped'] } }],
    },
    pagination: false,
    ...sys,
  })
  for (const o of docs as unknown as EventOrder[]) {
    const f = o.kitFulfillment!
    const e = f.returnAtEvent
    if (!e?.starts) continue
    const state = await returnAtState(payload, f, at)
    const save = (data: Partial<ReturnAtEvent>) =>
      payload.update({
        collection: 'orders',
        id: o.id,
        data: { kitFulfillment: { ...f, returnAtEvent: { ...e, ...data } } } as never,
        ...sys,
        context: { audit: { origin: 'job', system: 'kits', reason: 'event drop-off notice' } },
      })
    const still = (
      await payload.count({
        collection: 'kits',
        where: { and: [{ order: { equals: o.id } }, { status: { in: OUT } }] },
        overrideAccess: true,
      })
    ).totalDocs
    const when = `${e.name}, ${eventDay(e)}${e.place ? `, ${e.place}` : ''}`
    // Rescheduled: the buyer is told the new day, and the week-before reminder follows the new day.
    const current =
      state === 'upcoming'
        ? ((await payload.findByID({
            collection: 'event-dates' as never,
            id: f.returnAt!,
            depth: 0,
            overrideAccess: true,
            disableErrors: true,
          })) as { starts?: string | null } | null)
        : null
    if (current?.starts && Math.abs(Date.parse(current.starts) - Date.parse(e.starts)) > 60_000) {
      const moved = { ...e, starts: current.starts }
      if (await tell(payload, o, `Your kit drop-off date changed`, `${e.name} moved from ${eventDay(e)} to ${eventDay(moved)}${e.place ? `, ${e.place}` : ''}. Can’t make the new day? Get a prepaid return label from your order page instead.`))
        out.moved++
      // The kits carry the day too ("handed in at"), so they follow it.
      await payload.update({
        collection: 'kits',
        where: { and: [{ order: { equals: o.id } }, { returnInPerson: { exists: true } }] },
        data: { returnInPerson: inPersonText(moved) } as never,
        ...sys,
        context: {
          audit: { origin: 'job', system: 'kits', reason: 'event drop-off rescheduled' },
          skipLabelCancel: true,
        },
      })
      await save({ starts: current.starts, remindedAt: null })
      continue
    }
    if (state === 'canceled') {
      if (e.canceledToldAt) continue
      if (await tell(payload, o, 'Your kit drop-off date was canceled', `${when} was canceled, so you can’t hand your kits in there. Get a prepaid return label from your order page in one click, and mail them back instead.`)) out.canceled++
      await save({ canceledToldAt: at.toISOString() })
    } else if (state === 'missed') {
      if (e.missedToldAt || !still || f.status !== 'shipped') continue
      if (await tell(payload, o, 'Your kits still need to come back', `We didn’t get your kits at ${when}. Get a prepaid return label from your order page in one click, and mail them back.`)) out.missed++
      await save({ missedToldAt: at.toISOString() })
    } else if (f.status === 'shipped' && !e.remindedAt && Date.parse(e.starts) - at.getTime() <= 7 * 864e5 && still) {
      if (await tell(payload, o, `Bring your kits to ${e.name}`, `You chose to hand your kits in at ${when}. Look for our table. Can’t make it? Get a prepaid return label from your order page instead.`)) out.reminded++
      await save({ remindedAt: at.toISOString() })
    }
  }
  return out
}

/**
 * At once when a booked date changes (Platform's events hook calls this after a date is saved or canceled), rather
 * than waiting for the daily run: a canceled or rescheduled date is told now.
 */
export const noticeDateChanged = (payload: Payload, dateId: string) => noticeEventReturns(payload, new Date(), dateId)

/** For staff: each upcoming (or just missed) drop-off date with the orders and kits still expected there. */
export async function expectedAtEvents(payload: Payload, tenant: string, now = new Date()) {
  const { docs } = await payload.find({
    collection: 'orders',
    where: {
      and: [{ tenant: { equals: tenant } }, { 'kitFulfillment.returnAt': { exists: true } }, { 'kitFulfillment.status': { in: ['to-pack', 'packed', 'shipped'] } }],
    },
    pagination: false,
    ...sys,
    select: { kitFulfillment: true, coId: true },
  })
  const by = new Map<
    string,
    {
      dateId: string
      event: ReturnAtEvent
      orders: number
      kits: number
      state: ReturnAtState | null
    }
  >()
  for (const o of docs as unknown as (EventOrder & { coId?: string })[]) {
    const f = o.kitFulfillment!
    const kits = (
      await payload.count({
        collection: 'kits',
        where: { and: [{ order: { equals: o.id } }, { status: { in: OUT } }] },
        overrideAccess: true,
      })
    ).totalDocs
    const row = by.get(f.returnAt!) ?? {
      dateId: f.returnAt!,
      event: f.returnAtEvent!,
      orders: 0,
      kits: 0,
      state: await returnAtState(payload, f, now),
    }
    row.orders++
    row.kits += kits
    by.set(f.returnAt!, row)
  }
  return [...by.values()].sort((a, b) => Date.parse(a.event.starts) - Date.parse(b.event.starts))
}

/**
 * The keeper asks for a return label for a kit marked for an event: allowed once the date was missed or canceled
 * (one click, never stranded). The order's kits still out go back to mail returns together. Before the date,
 * refused with why.
 */
export async function releaseForMail(payload: Payload, kit: { id: string; order?: unknown; returnInPerson?: string | null; code: string }, now = new Date()): Promise<boolean> {
  const orderId = idOf(kit.order)
  if (!orderId || !kit.returnInPerson?.trim()) return false
  const o = (await payload.findByID({
    collection: 'orders',
    id: orderId,
    ...sys,
    select: { kitFulfillment: true },
  })) as unknown as EventOrder
  const state = await returnAtState(payload, o.kitFulfillment, now)
  if (state !== 'missed' && state !== 'canceled') return false
  // Every kit of the order still out: they go back together, in the box with its one label.
  await payload.update({
    collection: 'kits',
    where: {
      and: [{ order: { equals: orderId } }, { returnInPerson: { exists: true } }, { status: { in: OUT } }],
    },
    data: { returnInPerson: null } as never,
    ...sys,
    context: {
      audit: { origin: 'web', system: 'kits', reason: 'event drop-off missed: mail return' },
      skipLabelCancel: true,
    },
  })
  return true
}
