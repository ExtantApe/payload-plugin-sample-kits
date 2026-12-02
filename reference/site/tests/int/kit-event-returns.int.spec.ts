import { getPayload, type Payload } from 'payload'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import config from '@/payload.config'
import type { User } from '@/payload-types'
import { BOX_LADDER } from '@/lib/kits/boxLadder'
import { kitOrderExtras, startKitCheckout } from '@/lib/kits/checkout'
import { checkDropOff, dropOffOffer, type DropOffSource, expectedAtEvents, noticeDateChanged, noticeEventReturns, returnAtState } from '@/lib/kits/eventReturns'
import { createLot, packKit } from '@/lib/kits/kits'
import { makeOrderLabels } from '@/lib/kits/orderLabels'
import { customerReturnLabel } from '@/lib/kits/returns'
import { fakeEasyPost } from '@/lib/shipping/fakeEasyPost'

/**
 * "Return it in person at {event}" on Kits' side: the checkout choice, no return
 * label, the kits marked, notices, the one-click label after a missed or canceled date, and staff's list. Made-up
 * site, people, events and orders; EasyPost and the Events side's distance search are stood in for.
 */
let payload: Payload
const run = `er${Date.now().toString(36)}`
const ctx = { disableRevalidate: true }
const KEY = 'test_madeupkey'
const DAY = 864e5
let site: string
let keeper: User
let staff: User
let eventId: string
let soonDate: string
let otherDate: string
const soonStarts = new Date(Date.now() + 30 * DAY)
const shipTo = { email: '', firstName: 'Made', lastName: 'Up', phone: '5555550100', addressLine1: '2 Test Rd', city: 'Sampletown', state: 'AZ', postalCode: '85998' }
type Order = { id: string; amount?: number; kitFulfillment?: { status?: string; returnAt?: string; returnAtEvent?: { name?: string; starts?: string; remindedAt?: string; canceledToldAt?: string; missedToldAt?: string }; returnShippingCents?: number; plan?: { boxes?: unknown[] }; outboundLabels?: unknown[] } ; totals?: { shipping?: number } }
const read = async (id: string) => (await payload.findByID({ collection: 'orders', id, depth: 0, overrideAccess: true })) as unknown as Order
const asUser = async (u: User) => ({ ...(await payload.findByID({ collection: 'users', id: u.id, depth: 0 })), collection: 'users' }) as unknown as User
const choices = () => [
  { dateId: soonDate, eventName: `Expo ${run}`, eventSlug: `expo-${run}`, starts: soonStarts.toISOString(), timezone: 'America/Phoenix', place: 'Sampletown, AZ', miles: 12 },
]
/** The Events side, stood in for: this ZIP is near the expo; any other gets nothing. */
const source: DropOffSource = async ({ postalCode }) => (postalCode === '85998' ? choices() : [])
/** A paid, packable order of one kit, as the store's checkout would make. */
const order1 = async () => String((await payload.create({ collection: 'orders', data: { tenant: site, customer: keeper.id, customerEmail: keeper.email, status: 'processing', currency: 'USD', amount: 0, shippingAddress: { ...shipTo, country: 'US', addressLine2: undefined }, kitLines: [{ kind: 'count', quantity: 1, test: 'cyt-b' }], kitFulfillment: { status: 'to-pack' } } as never, overrideAccess: true, context: ctx })).id)
const tenantOid = () => payload.db.collections.tenants!.base.Types.ObjectId.createFromHexString(site)

beforeAll(async () => {
  payload = await getPayload({ config })
  site = String((await payload.create({ collection: 'tenants', data: { name: `er-${run}`, slug: `er-${run}`, generateSlug: false, status: 'active', domains: [{ domain: `er-${run}.localhost`, canonical: true }] }, context: ctx })).id)
  const user = (name: string, roles: string[]) => payload.create({ collection: 'users', data: { email: `${name}-${run}@example.org`, name: `${name} ${run}`, password: `pw-${run}-${name}-long`, status: 'active', tenants: [{ tenant: site, roles }] } as never, context: ctx }) as Promise<User>
  keeper = await user('keeper', ['member'])
  staff = await user('staff', ['tenant-admin'])
  shipTo.email = keeper.email
  await payload.create({ collection: 'products', data: { tenant: site, title: `Kit ${run}`, slug: `kit-${run}`, _status: 'published', kit: { isKit: true, tiers: [{ minQuantity: 1, priceInUSD: 19_000 }], shippingTiers: [{ minQuantity: 1, shippingCents: 900, returnCents: 900 }] } } as never, overrideAccess: true, context: ctx })
  await payload.create({ collection: 'contributions', data: { tenant: site, amount: 90_000, email: keeper.email, benefit: 'test-credits', receivedAt: new Date().toISOString(), source: 'manual' } as never, overrideAccess: true, context: ctx })
  const hub = (data: Record<string, unknown>) => payload.create({ collection: 'hubs', data: { tenant: site, active: true, ...data } as never, overrideAccess: true, context: ctx })
  await hub({ name: `Sender ${run}`, shipsOrders: true, address: { kind: 'street', name: 'Made-up Sender', line1: '1 Example Way', city: 'Sampletown', state: 'AZ', postalCode: '85999' } })
  await hub({ name: `Returns ${run}`, defaultReturn: true, address: { kind: 'general-delivery', name: 'MADE-UP PERSON', city: 'Wrenfield', state: 'KS', postalCode: '66999-9999' } })
  for (const b of BOX_LADDER.filter((x) => x.kits <= 4))
    await payload.create({ collection: 'box-types', data: { tenant: site, name: b.name, kitsPerBox: b.kits, emptyWeightOz: b.emptyWeightOz, outsideLength: b.outside[0], outsideWidth: b.outside[1], outsideHeight: b.outside[2], active: true } as never, overrideAccess: true, context: ctx })
  const e = await payload.create({ collection: 'events', data: { tenant: site, name: `Expo ${run}`, slug: `expo-${run}`, type: 'show', reusable: true, _status: 'published' } as never, overrideAccess: true, context: ctx })
  eventId = String(e.id)
  const date = async (starts: Date) => String((await payload.create({ collection: 'event-dates', data: { tenant: site, event: e.id, starts: starts.toISOString(), timezone: 'America/Phoenix', status: 'scheduled', appearance: true, dropOff: true } as never, overrideAccess: true, context: ctx })).id)
  soonDate = await date(soonStarts)
  otherDate = await date(new Date(Date.now() + 60 * DAY))
})

afterAll(async () => {
  for (const c of ['return-labels', 'kit-events', 'kits', 'kit-lots', 'notifications', 'orders', 'contributions', 'products', 'box-types', 'hubs', 'event-dates', 'events'] as const) await payload.db.collections[c]?.deleteMany({ tenant: tenantOid() } as never)
  for (const u of [keeper, staff]) await payload.delete({ collection: 'users', id: u.id, context: ctx })
  await payload.delete({ collection: 'tenants', id: site, context: ctx })
})

describe('handing kits in at an event', () => {
  it('offers only what the Events side offers this ZIP, and checks the choice again', async () => {
    expect(await dropOffOffer(site, '85998', source)).toHaveLength(1)
    expect(await dropOffOffer(site, '10001', source)).toEqual([])
    expect(await dropOffOffer(site, 'not a zip', source)).toEqual([])
    // A source that fails gives no offer, never an error at checkout.
    expect(await dropOffOffer(site, '85998', async () => Promise.reject(new Error('made-up outage')))).toEqual([])
    expect((await checkDropOff(site, '85998', soonDate, source)).dateId).toBe(soonDate)
    // A date this address wasn't offered (too far, too soon, another site's) is refused.
    await expect(checkDropOff(site, '85998', otherDate, source)).rejects.toMatchObject({ code: 'dropOffGone' })
    await expect(checkDropOff(site, '10001', soonDate, source)).rejects.toMatchObject({ code: 'dropOffGone' })
  })

  it('saves the choice on the order and doesn’t charge the return part of the shipping', async () => {
    const buyer = await asUser(keeper)
    // By mail: $9 shipping, so a card is needed (refused here: payments are off in tests).
    await expect(startKitCheckout(payload, buyer, site, { animals: [], groups: [], count: 1, credits: 1 }, shipTo, false, { research: true })).rejects.toThrow(/can’t be bought by card/)
    // Handed in: the $9 is all return postage, so nothing is due and the order is placed at once.
    const r = await startKitCheckout(payload, buyer, site, { animals: [], groups: [], count: 1, credits: 1 }, shipTo, false, { research: true, returnAt: soonDate, dropOffSource: source })
    expect(r.kind).toBe('paid')
    const o = await read((r as { orderID: string }).orderID)
    expect(o.kitFulfillment).toMatchObject({ returnAt: soonDate, returnAtEvent: { name: `Expo ${run}`, starts: soonStarts.toISOString() } })
    expect(o.totals?.shipping).toBe(0)
    expect(o.kitFulfillment?.returnShippingCents ?? 0).toBe(0)
    // A date the address wasn't offered is refused before anything is made.
    await expect(startKitCheckout(payload, buyer, site, { animals: [], groups: [], count: 1, credits: 1 }, shipTo, false, { research: true, returnAt: otherDate, dropOffSource: source })).rejects.toMatchObject({ code: 'dropOffGone' })
  })

  it('buys outbound labels only, marks each packed kit, and refuses a mail label until the date is missed', async () => {
    const buyer = await asUser(keeper)
    const r = await startKitCheckout(payload, buyer, site, { animals: [], groups: [], count: 2, credits: 2 }, shipTo, false, { research: true, returnAt: soonDate, dropOffSource: source })
    const id = (r as { orderID: string }).orderID
    const { fetchImpl, calls } = fakeEasyPost()
    expect(await makeOrderLabels(payload, null, site, id, { key: KEY, fetchImpl })).toMatchObject({ state: 'made' })
    const o = await read(id)
    expect(o.kitFulfillment!.outboundLabels!.length).toBe(o.kitFulfillment!.plan!.boxes!.length)
    expect((await payload.count({ collection: 'return-labels', where: { order: { equals: id } }, overrideAccess: true })).totalDocs).toBe(0)
    // Nothing was quoted to the return hub either.
    expect(calls.some((c) => (c.body.shipment as { to_address?: { street1?: string } } | undefined)?.to_address?.street1 === 'GENERAL DELIVERY')).toBe(false)
    // Packing marks each kit with the event, so it gets no return label.
    const s = await asUser(staff)
    const lotNumber = String(600000 + (Date.now() % 90000))
    await createLot(payload, s, site, { lotNumber, expiresOn: '2099-01-01', firstSerial: 1, lastSerial: 2 })
    const code = (n: number) => `${lotNumber}${String(n).padStart(6, '0')}`
    await packKit(payload, s, site, id, code(1))
    await packKit(payload, s, site, id, code(2))
    const kits = (await payload.find({ collection: 'kits', where: { order: { equals: id } }, overrideAccess: true, depth: 0 })).docs as unknown as { id: string; returnInPerson?: string }[]
    expect(kits.every((k) => k.returnInPerson?.startsWith(`Expo ${run}, `))).toBe(true)
    // As if shipped and used: before the date, the keeper is told why there's no label.
    const raw = payload.db.collections.kits as unknown as { collection: { updateMany: (f: object, u: object) => Promise<unknown> } }
    await raw.collection.updateMany({ order: payload.db.collections.tenants!.base.Types.ObjectId.createFromHexString(id) }, { $set: { status: 'activated', activatedBy: payload.db.collections.tenants!.base.Types.ObjectId.createFromHexString(keeper.id) } })
    await payload.update({ collection: 'orders', id, data: { kitFulfillment: { ...o.kitFulfillment, status: 'shipped' } } as never, overrideAccess: true, context: ctx })
    await expect(customerReturnLabel(payload, buyer, site, code(1), {}, { key: KEY, fetchImpl })).rejects.toMatchObject({ code: 'returnInPerson' })
    // The date is canceled: one click gives a prepaid label, and the kit goes back to mail returns.
    await payload.update({ collection: 'event-dates', id: soonDate, data: { status: 'canceled' } as never, overrideAccess: true, context: ctx })
    try {
      expect(await returnAtState(payload, (await read(id)).kitFulfillment as never)).toBe('canceled')
      const label = await customerReturnLabel(payload, buyer, site, code(1), {}, { key: KEY, fetchImpl })
      expect(label.labelUrl).toMatch(/^https:\/\/example\.invalid\//)
      const after = (await payload.find({ collection: 'kits', where: { order: { equals: id } }, overrideAccess: true, depth: 0 })).docs as unknown as { code: string; returnInPerson?: string | null }[]
      // Both kits of the order go back to mail returns together, in the box with its one label.
      expect(after.map((k) => k.returnInPerson ?? null)).toEqual([null, null])
    } finally {
      await payload.update({ collection: 'event-dates', id: soonDate, data: { status: 'scheduled' } as never, overrideAccess: true, context: ctx })
    }
  })

  it('tells the buyer a week before, at once if the date is canceled, and the day after a missed date: each once', async () => {
    const buyer = await asUser(keeper)
    const r = await startKitCheckout(payload, buyer, site, { animals: [], groups: [], count: 1, credits: 1 }, shipTo, false, { research: true, returnAt: soonDate, dropOffSource: source })
    const id = (r as { orderID: string }).orderID
    const s = await asUser(staff)
    const lotNumber = String(500000 + (Date.now() % 90000))
    await createLot(payload, s, site, { lotNumber, expiresOn: '2099-01-01', firstSerial: 1, lastSerial: 1 })
    await packKit(payload, s, site, id, `${lotNumber}000001`)
    const o = await read(id)
    await payload.update({ collection: 'orders', id, data: { kitFulfillment: { ...o.kitFulfillment, status: 'shipped' } } as never, overrideAccess: true, context: ctx })
    const notices = async () => (await payload.count({ collection: 'notifications', where: { and: [{ recipient: { equals: keeper.id } }, { kind: { equals: 'kit-dropoff' } }, { link: { equals: `/settings/tests/orders/${id}` } }] }, overrideAccess: true })).totalDocs
    const at = (days: number) => new Date(soonStarts.getTime() + days * DAY)
    // Two weeks before: nothing. Six days before: reminded, once.
    await noticeEventReturns(payload, at(-14))
    expect(await notices()).toBe(0)
    await noticeEventReturns(payload, at(-6))
    await noticeEventReturns(payload, at(-5))
    expect(await notices()).toBe(1)
    expect((await read(id)).kitFulfillment!.returnAtEvent!.remindedAt).toBeTruthy()
    // The day itself: not missed yet. Two days after, with the kit still out: told, once.
    await noticeEventReturns(payload, at(0))
    expect(await notices()).toBe(1)
    await noticeEventReturns(payload, at(2))
    await noticeEventReturns(payload, at(3))
    expect(await notices()).toBe(2)
    // Staff see the date with this order's kit; a canceled date is told at once, once.
    const row = (await expectedAtEvents(payload, site, at(2))).find((e) => e.dateId === soonDate)!
    expect(row).toMatchObject({ state: 'missed' })
    expect(row.kits).toBeGreaterThanOrEqual(1)
    await payload.update({ collection: 'event-dates', id: soonDate, data: { status: 'canceled' } as never, overrideAccess: true, context: ctx })
    try {
      await noticeEventReturns(payload, at(-20))
      await noticeEventReturns(payload, at(-19))
      expect(await notices()).toBe(3)
    } finally {
      await payload.update({ collection: 'event-dates', id: soonDate, data: { status: 'scheduled' } as never, overrideAccess: true, context: ctx })
    }
    expect(eventId).toBeTruthy()
  })
})

describe('a date with kits booked (Platform’s protectDate reads returnAt)', () => {
  it('can’t be deleted, moved to another event, or lose its event while an order is booked on it; can once canceled', async () => {
    const buyer = await asUser(keeper)
    const offerOther: DropOffSource = async () => [{ ...choices()[0]!, dateId: otherDate }]
    const r = await startKitCheckout(payload, buyer, site, { animals: [], groups: [], count: 1, credits: 1 }, shipTo, false, { research: true, returnAt: otherDate, dropOffSource: offerOther })
    const id = (r as { orderID: string }).orderID
    await expect(payload.delete({ collection: 'event-dates', id: otherDate, overrideAccess: true, context: ctx })).rejects.toThrow(/Kits are booked to be handed in on this date \(1 order\)/)
    // Moved to another event (the merge and split tool) is refused too, and so is deleting the whole event.
    const e2 = await payload.create({ collection: 'events', data: { tenant: site, name: `Other ${run}`, slug: `other-${run}`, type: 'show', reusable: true, _status: 'published' } as never, overrideAccess: true, context: ctx })
    await expect(payload.update({ collection: 'event-dates', id: otherDate, data: { event: e2.id } as never, overrideAccess: true, context: ctx })).rejects.toThrow(/Kits are booked/)
    await expect(payload.delete({ collection: 'events', id: eventId, overrideAccess: true, context: ctx })).rejects.toThrow(/Kits are booked/)
    // Canceled orders don't hold the date.
    const o = await read(id)
    await payload.update({ collection: 'orders', id, data: { kitFulfillment: { ...o.kitFulfillment, status: 'cancelled' } } as never, overrideAccess: true, context: ctx })
    await payload.delete({ collection: 'event-dates', id: otherDate, overrideAccess: true, context: ctx })
    expect(await payload.findByID({ collection: 'event-dates', id: otherDate, overrideAccess: true, disableErrors: true })).toBeNull()
  })
})

describe('a booked date that changes', () => {
  it('tells its buyers at once when it’s rescheduled, once, and the reminder follows the new day', async () => {
    const buyer = await asUser(keeper)
    const r = await startKitCheckout(payload, buyer, site, { animals: [], groups: [], count: 1, credits: 1 }, shipTo, false, { research: true, returnAt: soonDate, dropOffSource: source })
    const id = (r as { orderID: string }).orderID
    const later = new Date(soonStarts.getTime() + 2 * DAY).toISOString()
    await payload.update({ collection: 'event-dates', id: soonDate, data: { starts: later } as never, overrideAccess: true, context: ctx })
    try {
      const first = await noticeDateChanged(payload, soonDate)
      expect(first.moved).toBeGreaterThanOrEqual(1)
      expect((await read(id)).kitFulfillment!.returnAtEvent).toMatchObject({ starts: later, remindedAt: null })
      expect((await noticeDateChanged(payload, soonDate)).moved).toBe(0)
      const words = (await payload.find({ collection: 'notifications', where: { and: [{ link: { equals: `/settings/tests/orders/${id}` } }, { kind: { equals: 'kit-dropoff' } }] }, depth: 0, overrideAccess: true })).docs.map((n) => String((n.params as { subject?: string }).subject))
      expect(words).toEqual(['Your kit drop-off date changed'])
    } finally {
      await payload.update({ collection: 'event-dates', id: soonDate, data: { starts: soonStarts.toISOString() } as never, overrideAccess: true, context: ctx })
    }
  })
})

describe('orders that never get labels (the tour seed’s made-up past orders)', () => {
  it('schedules no label purchase for noLabels orders, even with an EasyPost key set', async () => {
    await payload.create({ collection: 'contributions', data: { tenant: site, amount: 30_000, email: keeper.email, benefit: 'test-credits', receivedAt: new Date().toISOString(), source: 'manual' } as never, overrideAccess: true, context: ctx })
    const buyer = await asUser(keeper)
    // Shipping included for this test, so all-credit orders cost nothing and are placed at once.
    const product = (await payload.find({ collection: 'products', where: { tenant: { equals: site } }, limit: 1, depth: 0, overrideAccess: true })).docs[0]!
    const kit = (product as { kit: Record<string, unknown> }).kit
    await payload.update({ collection: 'products', id: product.id, data: { kit: { ...kit, shippingTiers: [] } } as never, overrideAccess: true, context: ctx })
    const { fetchImpl, calls } = fakeEasyPost()
    const before = process.env.EASYPOST_API_KEY
    process.env.EASYPOST_API_KEY = 'test_madeupkey'
    // EasyPost stood in for at the network edge: a label purchase would show up in `calls`.
    vi.stubGlobal('fetch', ((url: string, init?: RequestInit) => (String(url).startsWith('https://example.org') ? fetchImpl(url, init) : Promise.reject(new Error('no network in tests')))) as typeof fetch)
    try {
      const skip = await startKitCheckout(payload, buyer, site, { animals: [], groups: [], count: 1, credits: 1 }, { ...shipTo, postalCode: '10001' }, false, { research: true, noLabels: true })
      expect(calls).toHaveLength(0)
      expect((await read((skip as { orderID: string }).orderID)).kitFulfillment as Record<string, unknown>).not.toHaveProperty('labels.state')
      // The card path: the snapshot's flag is honored when the paid order is made.
      const extras = await kitOrderExtras(payload, { tenant: site, kitOrder: { user: keeper.id, product: 'p', lines: [{ kind: 'count', quantity: 1, test: 'cyt-b' }], credits: 0, noLabels: true } })
      const made = await order1()
      await extras!.afterCreate(made)
      expect(calls).toHaveLength(0)
      // Without the flag the same checkout does buy them (so the test above can fail).
      const normal = await startKitCheckout(payload, buyer, site, { animals: [], groups: [], count: 1, credits: 1 }, { ...shipTo, postalCode: '10001' }, false, { research: true })
      expect(calls.filter((c) => c.path.endsWith('/buy')).length).toBeGreaterThan(0)
      expect(((await read((normal as { orderID: string }).orderID)).kitFulfillment as { labels?: { state?: string } }).labels?.state).toBe('made')
    } finally {
      await payload.update({ collection: 'products', id: product.id, data: { kit } as never, overrideAccess: true, context: ctx })
      vi.unstubAllGlobals()
      if (before === undefined) delete process.env.EASYPOST_API_KEY
      else process.env.EASYPOST_API_KEY = before
    }
  })
})
