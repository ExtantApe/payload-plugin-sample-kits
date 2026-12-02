import { getPayload, type Payload } from 'payload'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import config from '@/payload.config'
import type { User } from '@/payload-types'
import { BOX_LADDER } from '@/lib/kits/boxLadder'
import { createLot, KitError, makeSlip, markShipped, packKit } from '@/lib/kits/kits'
import { helpOptions, requestHelp } from '@/lib/kits/orderHelp'
import { boxUsage, makeOrderLabels, ordersWithLabelProblems, refundOutboundLabels } from '@/lib/kits/orderLabels'
import { applyRefundEvent } from '@/lib/kits/returns'
import { kitsShippingProvider } from '@/lib/kits/shippingProvider'
import { fakeEasyPost } from '@/lib/shipping/fakeEasyPost'

/**
 * Labels at order time, against the fake EasyPost: a made-up site, hubs,
 * people and orders. Nothing leaves the process.
 */
let payload: Payload
const run = `ol${Date.now().toString(36)}`
const ctx = { disableRevalidate: true }
const KEY = 'test_madeupkey'
let site: string
let otherSite: string
let admin: User
let keeper: User
let outsider: User

type Order = { id: string; kitFulfillment?: { status?: string; plan?: { boxes?: { box: number; kits: number; boxType: string }[] }; outboundLabels?: { box: number; tracking: string; refund?: string | null; costCents?: number; weightOz?: number; mode?: string; at?: string }[]; trackingNumbers?: string[]; labels?: { state?: string; error?: string } } }
const read = async (id: string) => (await payload.findByID({ collection: 'orders', id, depth: 0, overrideAccess: true })) as unknown as Order
const returnLabels = async (id: string) => (await payload.find({ collection: 'return-labels', where: { order: { equals: id } }, sort: 'box', pagination: false, depth: 0, overrideAccess: true })).docs as unknown as { box: number; status: string; tracking: string; costCents: number }[]
const order = async (kits: number, status = 'to-pack') =>
  String(
    (
      await payload.create({
        collection: 'orders',
        data: {
          tenant: site,
          customer: keeper.id,
          customerEmail: keeper.email,
          status: 'processing',
          currency: 'USD',
          amount: 0,
          shippingAddress: { firstName: 'Made-up', lastName: 'Keeper', phone: '5555550100', addressLine1: '2 Test Rd', city: 'Sampletown', state: 'AZ', postalCode: '85998', country: 'US' },
          kitLines: [{ kind: 'count', quantity: kits, test: 'cyt-b' }],
          kitFulfillment: { status },
        } as never,
        overrideAccess: true,
        context: ctx,
      })
    ).id,
  )
const buys = (calls: { path: string }[]) => calls.filter((c) => c.path.endsWith('/buy')).length

beforeAll(async () => {
  payload = await getPayload({ config })
  const tenant = async (n: string) => String((await payload.create({ collection: 'tenants', data: { name: `${n}-${run}`, slug: `${n}-${run}`, generateSlug: false, status: 'active', domains: [{ domain: `${n}-${run}.localhost`, canonical: true }] }, context: ctx })).id)
  site = await tenant('ol')
  otherSite = await tenant('ol-other')
  const user = (name: string, tenants: { tenant: string; roles: string[] }[]) =>
    payload.create({ collection: 'users', data: { email: `${name}-${run}@example.org`, name: `${name} ${run}`, password: `pw-${run}-${name}-long`, status: 'active', tenants } as never, context: ctx }) as Promise<User>
  admin = await user('admin', [{ tenant: site, roles: ['tenant-admin'] }])
  keeper = await user('keeper', [{ tenant: site, roles: ['member'] }])
  outsider = await user('outsider', [{ tenant: otherSite, roles: ['tenant-admin'] }])
  const hub = (data: Record<string, unknown>) => payload.create({ collection: 'hubs', data: { tenant: site, active: true, ...data } as never, overrideAccess: true, context: ctx })
  await hub({ name: `Sender ${run}`, shipsOrders: true, address: { kind: 'street', name: 'Made-up Sender', line1: '1 Example Way', city: 'Sampletown', state: 'AZ', postalCode: '85999' } })
  await hub({ name: `Returns ${run}`, defaultReturn: true, address: { kind: 'general-delivery', name: 'MADE-UP PERSON', city: 'Wrenfield', state: 'KS', postalCode: '66999-9999' } })
  for (const b of BOX_LADDER.filter((x) => x.kits <= 12))
    await payload.create({ collection: 'box-types', data: { tenant: site, name: b.name, kitsPerBox: b.kits, emptyWeightOz: b.emptyWeightOz, outsideLength: b.outside[0], outsideWidth: b.outside[1], outsideHeight: b.outside[2], active: true } as never, overrideAccess: true, context: ctx })
})

afterAll(async () => {
  for (const c of ['return-labels', 'kit-events', 'kits', 'kit-lots', 'notifications', 'orders', 'box-types', 'hubs'] as const) await payload.db.collections[c]!.deleteMany({ tenant: { $in: [site, otherSite].map((t) => payload.db.collections.tenants!.base.Types.ObjectId.createFromHexString(t)) } } as never)
  for (const u of [admin, keeper, outsider]) await payload.delete({ collection: 'users', id: u.id, context: ctx })
  for (const t of [site, otherSite]) await payload.delete({ collection: 'tenants', id: t, context: ctx })
})

describe('labels at order time', () => {
  it('plans the boxes by cost, then buys an outbound and a return label per box, once', async () => {
    const id = await order(3)
    const { fetchImpl, calls } = fakeEasyPost()
    const r = await makeOrderLabels(payload, null, site, id, { key: KEY, fetchImpl })
    const o = await read(id)
    const boxes = o.kitFulfillment!.plan!.boxes!
    expect(r).toMatchObject({ state: 'made', boxes: boxes.length, bought: boxes.length * 2 })
    expect(boxes.reduce((s, b) => s + b.kits, 0)).toBe(3)
    expect(o.kitFulfillment!.outboundLabels!.map((l) => l.box)).toEqual(boxes.map((b) => b.box))
    expect(o.kitFulfillment!.outboundLabels!.every((l) => l.mode === 'test' && l.weightOz! > 0 && l.costCents! > 0)).toBe(true)
    // The buyer sees the tracking numbers at once.
    expect(o.kitFulfillment!.trackingNumbers).toEqual(o.kitFulfillment!.outboundLabels!.map((l) => l.tracking))
    expect((await returnLabels(id)).map((l) => [l.box, l.status])).toEqual(boxes.map((b) => [b.box, 'active']))
    // Sent from the sender hub to the buyer, and back to the return hub.
    const sent = calls.filter((c) => c.path === '/shipments').map((c) => c.body.shipment as { to_address: { street1: string } })
    expect(sent.some((s) => s.to_address.street1 === '2 Test Rd')).toBe(true)
    expect(sent.some((s) => s.to_address.street1 === 'GENERAL DELIVERY')).toBe(true)
    // Again: nothing more is bought.
    const before = buys(calls)
    expect(await makeOrderLabels(payload, null, site, id, { key: KEY, fetchImpl })).toMatchObject({ state: 'made', bought: 0 })
    expect(buys(calls)).toBe(before)
  })

  it('buys once when two runs start together', async () => {
    const id = await order(2)
    const { fetchImpl, calls } = fakeEasyPost()
    const results = await Promise.all([makeOrderLabels(payload, null, site, id, { key: KEY, fetchImpl }), makeOrderLabels(payload, null, site, id, { key: KEY, fetchImpl })])
    expect(results.map((r) => r.state).sort()).toEqual(['busy', 'made'])
    const o = await read(id)
    expect(buys(calls)).toBe(o.kitFulfillment!.plan!.boxes!.length * 2)
  })

  it('keeps what it bought when EasyPost fails half way, says why, and buys only what’s missing on retry', async () => {
    const id = await order(2)
    let n = 0
    const failing = fakeEasyPost({ fail: (path) => (path.endsWith('/buy') && ++n === 2 ? { status: 500, error: { code: 'INTERNAL', message: 'Made-up outage' } } : null) })
    const r = await makeOrderLabels(payload, null, site, id, { key: KEY, fetchImpl: failing.fetchImpl })
    expect(r).toMatchObject({ state: 'failed', error: 'EasyPost: Made-up outage' })
    const o = await read(id)
    expect(o.kitFulfillment!.labels).toMatchObject({ state: 'failed', error: 'EasyPost: Made-up outage' })
    expect(o.kitFulfillment!.outboundLabels).toHaveLength(1)
    expect((await ordersWithLabelProblems(payload, site)).map((p) => p.id)).toContain(id)
    // Staff retry from the packing page: only the missing labels are bought.
    const ok = fakeEasyPost()
    const again = await makeOrderLabels(payload, admin, site, id, { key: KEY, fetchImpl: ok.fetchImpl })
    const boxes = (await read(id)).kitFulfillment!.plan!.boxes!.length
    expect(again).toMatchObject({ state: 'made', bought: boxes * 2 - 1 })
    expect(new Set((await read(id)).kitFulfillment!.outboundLabels!.map((l) => l.box)).size).toBe(boxes)
    expect((await ordersWithLabelProblems(payload, site)).map((p) => p.id)).not.toContain(id)
  })

  it('never blocks the order: without a key the system skips, and staff are told', async () => {
    const id = await order(1)
    const before = process.env.EASYPOST_API_KEY
    delete process.env.EASYPOST_API_KEY
    try {
      expect(await makeOrderLabels(payload, null, site, id)).toMatchObject({ state: 'skipped' })
      await expect(makeOrderLabels(payload, admin, site, id)).rejects.toMatchObject({ code: 'easypost' })
    } finally {
      if (before !== undefined) process.env.EASYPOST_API_KEY = before
    }
    expect((await read(id)).kitFulfillment!.labels?.state ?? null).toBeNull()
  })

  it('won’t buy real postage while external side effects are off', async () => {
    const id = await order(1)
    const { fetchImpl, calls } = fakeEasyPost()
    const r = await makeOrderLabels(payload, null, site, id, { key: 'live_madeuplive', fetchImpl })
    expect(r).toMatchObject({ state: 'failed', error: 'Real postage is off here (external side effects), so nothing was bought.' })
    expect(buys(calls)).toBe(0)
    expect((await read(id)).kitFulfillment!.outboundLabels ?? []).toHaveLength(0)
  })

  it('leaves pre-orders and shipped orders alone, and only kit staff of the site may ask', async () => {
    const pre = await order(1, 'pre-order')
    const { fetchImpl, calls } = fakeEasyPost()
    await expect(makeOrderLabels(payload, null, site, pre, { key: KEY, fetchImpl })).rejects.toMatchObject({ code: 'orderClosed' })
    const shipped = await order(1, 'shipped')
    await expect(makeOrderLabels(payload, admin, site, shipped, { key: KEY, fetchImpl })).rejects.toMatchObject({ code: 'orderClosed' })
    const id = await order(1)
    await expect(makeOrderLabels(payload, keeper, site, id, { key: KEY, fetchImpl })).rejects.toBeInstanceOf(KitError)
    await expect(makeOrderLabels(payload, outsider, site, id, { key: KEY, fetchImpl })).rejects.toMatchObject({ code: 'notStaff' })
    await expect(makeOrderLabels(payload, outsider, otherSite, id, { key: KEY, fetchImpl })).rejects.toMatchObject({ code: 'noOrder' })
    expect(calls).toHaveLength(0)
  })

  it('refuses a box without an outside size rather than guessing', async () => {
    const t = await payload.create({ collection: 'box-types', data: { tenant: site, name: `Bare ${run}`, kitsPerBox: 50, active: true } as never, overrideAccess: true, context: ctx })
    try {
      const id = await order(40)
      const { fetchImpl } = fakeEasyPost()
      // 40 kits: the 12s combine (rated); the bare 50 can't be rated, so it's never chosen.
      const r = await makeOrderLabels(payload, null, site, id, { key: KEY, fetchImpl })
      expect(r.state).toBe('made')
      expect((await read(id)).kitFulfillment!.plan!.boxes!.every((b) => b.boxType !== String(t.id))).toBe(true)
    } finally {
      await payload.delete({ collection: 'box-types', id: t.id, overrideAccess: true, context: ctx })
    }
  })

  it('asks for outbound refunds when an order is cancelled, and records EasyPost’s later answer', async () => {
    const id = await order(1)
    const { fetchImpl, calls } = fakeEasyPost()
    await makeOrderLabels(payload, null, site, id, { key: KEY, fetchImpl })
    const [label] = (await read(id)).kitFulfillment!.outboundLabels!
    expect(await refundOutboundLabels(payload, id, { key: KEY, fetchImpl })).toEqual([{ box: label!.box, refund: 'submitted' }])
    expect(calls.filter((c) => c.path.endsWith('/refund'))).toHaveLength(1)
    // Asking again doesn't ask EasyPost twice.
    expect(await refundOutboundLabels(payload, id, { key: KEY, fetchImpl })).toEqual([])
    expect(await applyRefundEvent(payload, { tracking: label!.tracking, status: 'refunded' })).toBe('updated')
    expect((await read(id)).kitFulfillment!.outboundLabels![0]!.refund).toBe('refunded')
    expect(await applyRefundEvent(payload, { tracking: 'NOSUCHTRACKING123', status: 'refunded' })).toBe('unknown-label')
  })

  it('records "too old" past USPS’s 30 days instead of asking', async () => {
    const id = await order(1)
    const { fetchImpl, calls } = fakeEasyPost()
    await makeOrderLabels(payload, null, site, id, { key: KEY, fetchImpl })
    const o = await read(id)
    const old = o.kitFulfillment!.outboundLabels!.map((l) => ({ ...l, at: new Date(Date.now() - 31 * 864e5).toISOString() }))
    await payload.update({ collection: 'orders', id, data: { kitFulfillment: { ...o.kitFulfillment, outboundLabels: old } } as never, overrideAccess: true, context: ctx })
    expect((await refundOutboundLabels(payload, id, { key: KEY, fetchImpl })).map((r) => r.refund)).toEqual(['too-old'])
    expect(calls.filter((c) => c.path.endsWith('/refund'))).toHaveLength(0)
  })
})

describe('box usage, for stocking', () => {
  it('counts boxes from recent order plans, not cancelled ones or other sites', async () => {
    const id = await order(5)
    const { fetchImpl } = fakeEasyPost()
    await makeOrderLabels(payload, null, site, id, { key: KEY, fetchImpl })
    const planned = (await read(id)).kitFulfillment!.plan!.boxes!
    const cancelled = await order(5)
    await makeOrderLabels(payload, null, site, cancelled, { key: KEY, fetchImpl })
    const c = await read(cancelled)
    await payload.update({ collection: 'orders', id: cancelled, data: { kitFulfillment: { ...c.kitFulfillment, status: 'cancelled' } } as never, overrideAccess: true, context: ctx })
    const before = await boxUsage(payload, site)
    const type = planned[0]!.boxType
    const row = before.find((u) => u.boxType === type)!
    expect(row.orders).toBeGreaterThanOrEqual(planned.filter((b) => b.boxType === type).length)
    // Cancelling the second order changed nothing: counting it again would add its boxes.
    const all = (await payload.find({ collection: 'orders', where: { and: [{ tenant: { equals: site } }, { 'kitFulfillment.status': { not_equals: 'cancelled' } }] }, pagination: false, depth: 0, overrideAccess: true })).docs as unknown as Order[]
    const expected = all.flatMap((o) => o.kitFulfillment?.plan?.boxes ?? []).filter((b) => b.boxType === type).length
    expect(row.orders).toBe(expected)
    expect(await boxUsage(payload, otherSite)).toEqual([])
    // Older than the window: not counted.
    expect(await boxUsage(payload, site, 90, new Date(Date.now() + 200 * 864e5))).toEqual([])
  })
})

describe('order-time labels through shipping and cancelling', () => {
  it('ships with the label tracking when staff type none, and with theirs when they do', async () => {
    const lotNumber = String(700000 + (Date.now() % 90000))
    const staff = { ...(await payload.findByID({ collection: 'users', id: admin.id, depth: 0 })), collection: 'users' } as unknown as User
    await createLot(payload, staff, site, { lotNumber, expiresOn: '2099-01-01', firstSerial: 1, lastSerial: 2 })
    const code = (n: number) => `${lotNumber}${String(n).padStart(6, '0')}`
    const { fetchImpl } = fakeEasyPost()
    const [a, b] = [await order(1), await order(1)]
    for (const [id, n] of [
      [a, 1],
      [b, 2],
    ] as const) {
      await makeOrderLabels(payload, null, site, id, { key: KEY, fetchImpl })
      await packKit(payload, staff, site, id, code(n))
      await makeSlip(payload, staff, site, id, 'https://kits.example.org')
    }
    const labelTracking = (await read(a)).kitFulfillment!.outboundLabels!.map((l) => l.tracking)
    expect((await markShipped(payload, staff, site, a, [])).tracking).toEqual(labelTracking)
    expect((await read(a)).kitFulfillment!.trackingNumbers).toEqual(labelTracking)
    expect((await markShipped(payload, staff, site, b, ['9400 1111 2222 3333 4444 55'])).tracking).toEqual(['9400111122223333444455'])
    await payload.db.collections['kit-events']!.deleteMany({ tenant: payload.db.collections.tenants!.base.Types.ObjectId.createFromHexString(site) } as never)
    await payload.db.collections.kits!.deleteMany({ tenant: payload.db.collections.tenants!.base.Types.ObjectId.createFromHexString(site) } as never)
    await payload.db.collections['kit-lots']!.deleteMany({ tenant: payload.db.collections.tenants!.base.Types.ObjectId.createFromHexString(site) } as never)
  })

  it('asks for the outbound labels’ refunds when the buyer cancels an unshipped order', async () => {
    const id = await order(1)
    const { fetchImpl, calls } = fakeEasyPost()
    await makeOrderLabels(payload, null, site, id, { key: KEY, fetchImpl })
    const buyer = { ...(await payload.findByID({ collection: 'users', id: keeper.id, depth: 0 })), collection: 'users' } as unknown as User
    expect(await requestHelp(payload, buyer, site, id, { reasons: ['changed-mind'] }, { carrier: { key: KEY, fetchImpl } })).toMatchObject({ outcome: 'refunded' })
    const o = await read(id)
    expect(o.kitFulfillment!.status).toBe('cancelled')
    expect(o.kitFulfillment!.outboundLabels!.every((l) => l.refund === 'submitted')).toBe(true)
    // The return labels were cancelled too: one refund request per label of either kind.
    expect(calls.filter((c) => c.path.endsWith('/refund'))).toHaveLength(o.kitFulfillment!.outboundLabels!.length + (await returnLabels(id)).length)
  })

  it('keeps back an outbound label’s postage only once USPS won’t refund it (production labels only)', async () => {
    const id = await order(1)
    const { fetchImpl } = fakeEasyPost()
    await makeOrderLabels(payload, null, site, id, { key: KEY, fetchImpl })
    const o = await read(id)
    // Made-up: as if paid $45 forty days ago with a production key, its outbound label 35 days old.
    const at = new Date(Date.now() - 35 * 864e5).toISOString()
    await payload.update({ collection: 'orders', id, data: { amount: 4_500, kitFulfillment: { ...o.kitFulfillment, outboundLabels: o.kitFulfillment!.outboundLabels!.map((l) => ({ ...l, mode: 'production', costCents: 640, at })) } } as never, overrideAccess: true, context: ctx })
    const raw = payload.db.collections.orders as unknown as { collection: { updateOne: (f: object, u: object) => Promise<unknown> } }
    await raw.collection.updateOne({ _id: payload.db.collections.tenants!.base.Types.ObjectId.createFromHexString(id) }, { $set: { createdAt: new Date(Date.now() - 40 * 864e5) } })
    // Return labels are test mode (cost nothing): only the outbound one counts.
    const buyer = { ...(await payload.findByID({ collection: 'users', id: keeper.id, depth: 0 })), collection: 'users' } as unknown as User
    expect(await helpOptions(payload, buyer, site, id)).toMatchObject({ phase: 'help', keptBackCents: 640 })
  })
})

describe('Kits rates for Kitting’s box recommendations (crossing kitting-shipping)', () => {
  const box = (id: string, unit: 'in' | 'cm', weight: { value: number; unit: 'g' | 'oz' }) => ({ id, boxType: `Box ${id}`, dimensions: unit === 'in' ? { length: 6.6, width: 6.6, height: 4.6, unit } : { length: 16.764, width: 16.764, height: 11.684, unit }, weight, contents: [{ recipe: 'sample-kit', units: 2 }] })

  it('rates each box as outbound plus its return label, in the same units either way', async () => {
    const { fetchImpl, calls } = fakeEasyPost()
    const r = await kitsShippingProvider({ key: KEY, fetchImpl }).quoteRates({ boxes: [box('a', 'in', { value: 12.4, unit: 'oz' }), box('b', 'cm', { value: 351.5, unit: 'g' })], to: { country: 'US', postalCode: '10001', region: 'NY' }, scope: site, reference: 'r1' }, { payload })
    expect(r.notes).toBeUndefined()
    expect(r.rates.map((x) => x.boxId)).toEqual(['a', 'b'])
    expect(r.rates[0]!.amount).toBe(r.rates[1]!.amount)
    expect(r.rates[0]).toMatchObject({ carrier: 'USPS', service: 'GroundAdvantage + return label', currency: 'USD' })
    expect(r.rates[0]!.rateId).toBeUndefined()
    // Two quotes per box (outbound, return), nothing bought; the return goes to the return hub.
    expect(calls.map((c) => c.path)).toEqual(['/shipments', '/shipments', '/shipments', '/shipments'])
    expect((calls[1]!.body.shipment as { to_address: { street1: string } }).to_address.street1).toBe('GENERAL DELIVERY')
    expect((calls[3]!.body.shipment as { parcel: { weight: number; length: number } }).parcel).toMatchObject({ weight: 12.4, length: 6.6 })
  })

  it('says why in notes instead of rating: no key, no site, no US destination, a site without hubs', async () => {
    const { fetchImpl, calls } = fakeEasyPost()
    const req = { boxes: [box('a', 'in', { value: 12, unit: 'oz' })], to: { country: 'US', postalCode: '10001' }, scope: site }
    const before = process.env.EASYPOST_API_KEY
    delete process.env.EASYPOST_API_KEY
    try {
      expect((await kitsShippingProvider({ fetchImpl }).quoteRates(req, { payload })).notes).toEqual(['EasyPost isn’t set up here.'])
    } finally {
      if (before !== undefined) process.env.EASYPOST_API_KEY = before
    }
    const p = kitsShippingProvider({ key: KEY, fetchImpl })
    expect((await p.quoteRates({ ...req, scope: undefined }, { payload })).notes?.[0]).toMatch(/No site/)
    expect((await p.quoteRates({ ...req, to: { country: 'CA', postalCode: 'K1A0B1' } }, { payload })).notes?.[0]).toMatch(/US destination/)
    expect((await p.quoteRates({ ...req, scope: otherSite }, { payload })).notes?.[0]).toMatch(/No hub ships kit orders/)
    expect(calls).toHaveLength(0)
  })

  it('reports EasyPost refusing one box and still rates the others', async () => {
    let n = 0
    const { fetchImpl } = fakeEasyPost({ fail: (path) => (path === '/shipments' && ++n === 1 ? { status: 422, error: { code: 'PARCEL.INVALID', message: 'Made-up refusal' } } : null) })
    const r = await kitsShippingProvider({ key: KEY, fetchImpl }).quoteRates({ boxes: [box('a', 'in', { value: 12, unit: 'oz' }), box('b', 'in', { value: 12, unit: 'oz' })], to: { country: 'US', postalCode: '10001' }, scope: site }, { payload })
    expect(r.rates.map((x) => x.boxId)).toEqual(['b'])
    expect(r.notes).toEqual(['Box a: EasyPost: Made-up refusal'])
  })
})

describe('a slow run whose claim lapses (Platform’s review of #61)', () => {
  it('stops before buying when another run took the order over, so no box is bought twice', async () => {
    const id = await order(5)
    const second = fakeEasyPost()
    const first = fakeEasyPost()
    let tookOver = false
    // The first run plans, then stalls past ten minutes before its first purchase; a second run takes over and finishes.
    const stalling = (async (url: string, init?: RequestInit) => {
      const body = init?.body ? (JSON.parse(String(init.body)) as { shipment?: { reference?: string } }) : {}
      if (!tookOver && body.shipment?.reference?.includes('-box-1')) {
        tookOver = true
        const raw = payload.db.collections.orders as unknown as { collection: { updateOne: (f: object, u: object) => Promise<unknown> } }
        await raw.collection.updateOne({ _id: payload.db.collections.tenants!.base.Types.ObjectId.createFromHexString(id) }, { $set: { 'kitFulfillment.labels.at': new Date(Date.now() - 11 * 60_000) } })
        expect((await makeOrderLabels(payload, null, site, id, { key: KEY, fetchImpl: second.fetchImpl })).state).toBe('made')
      }
      return first.fetchImpl(url, init)
    }) as unknown as typeof fetch
    expect(await makeOrderLabels(payload, null, site, id, { key: KEY, fetchImpl: stalling })).toMatchObject({ state: 'busy', bought: 0 })
    expect(buys(first.calls)).toBe(0)
    const o = await read(id)
    const boxes = o.kitFulfillment!.plan!.boxes!.length
    expect(buys(second.calls)).toBe(boxes * 2)
    expect(o.kitFulfillment!.outboundLabels).toHaveLength(boxes)
    expect(o.kitFulfillment!.labels!.state).toBe('made')
    expect(await returnLabels(id)).toHaveLength(boxes)
  })

  it('keeps its claim fresh while it works, so a long run with many boxes isn’t taken over', async () => {
    const id = await order(30)
    const { fetchImpl } = fakeEasyPost()
    const seen: number[] = []
    const watching = (async (url: string, init?: RequestInit) => {
      if (String(url).endsWith('/buy')) seen.push(Date.parse(String(((await read(id)).kitFulfillment!.labels as { at?: string }).at)))
      return fetchImpl(url, init)
    }) as unknown as typeof fetch
    expect((await makeOrderLabels(payload, null, site, id, { key: KEY, fetchImpl: watching })).state).toBe('made')
    // Refreshed before every purchase: each is newer than or equal to the one before.
    expect(seen.length).toBeGreaterThan(2)
    expect(seen.every((t, i) => i === 0 || t >= seen[i - 1]!)).toBe(true)
  })
})
