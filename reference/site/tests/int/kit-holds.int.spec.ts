import { getPayload, type Payload } from 'payload'
import type Stripe from 'stripe'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import config from '@/payload.config'
import type { User } from '@/payload-types'

/**
 * Kit checkout sets specific in-stock kits aside, so the last kit can't be sold twice. Proves the concurrent
 * race for the last kit, a hold that expires (or whose checkout fails) going back to stock, a hold moving to the order
 * when payment succeeds and staying until packing, packing any kit without losing anyone's hold, and the fail-closed
 * path: a hold that can't be confirmed is a backorder (direct-only payment), never a sale of stock nobody holds.
 *
 * Stripe is stood in for: `createPaymentIntent` records the payment policy it was asked for and returns a made-up
 * intent; payments are finalized with a made-up succeeded or processing intent. Made-up site, people, lot and kits.
 */

const policies: string[] = []
let failNextIntent = false
vi.mock('@/lib/store/checkout', async (orig) => ({
  ...(await orig<typeof import('@/lib/store/checkout')>()),
  assertStoreOpen: () => undefined,
  createPaymentIntent: async (policy: string, params: { amount: number }) => {
    // Let the other checkouts in a race reach their hold before this one returns.
    await new Promise((r) => setTimeout(r, 5))
    if (failNextIntent) {
      failNextIntent = false
      throw new Error('made-up Stripe outage')
    }
    policies.push(policy)
    return { id: `pi_madeup${Math.random().toString(36).slice(2)}`, client_secret: 'made-up-secret', amount: params.amount }
  },
}))
vi.mock('@/lib/kits/sellable', async (orig) => ({ ...(await orig<typeof import('@/lib/kits/sellable')>()), kitsCanSell: () => true }))
vi.mock('@/lib/sideEffects', async (orig) => ({ ...(await orig<typeof import('@/lib/sideEffects')>()), assertExternalSideEffectAllowed: () => undefined }))

let payload: Payload
const run = `kh${Date.now().toString(36)}`
const ctx = { disableRevalidate: true }
let site: string
let buyers: User[] = []
let staff: User
let lotSeq = 0
const shipTo = { email: '', firstName: 'Made', lastName: 'Up', phone: '5555550100', addressLine1: '2 Test Rd', city: 'Sampletown', state: 'AZ', postalCode: '85998' }
const one = { animals: [], groups: [], count: 1, credits: 0 }
type HeldKit = { id: string; code: string; status: string; hold?: { ref?: string | null; until?: string | null } | null }
const tenantOid = () => payload.db.collections.tenants!.base.Types.ObjectId.createFromHexString(site)

const kits = async () => (await payload.find({ collection: 'kits', where: { tenant: { equals: site } }, sort: 'createdAt', pagination: false, depth: 0, overrideAccess: true })).docs as unknown as HeldKit[]
const liveHolds = async () => {
  const { liveHold } = await import('@/lib/kits/holds')
  return (await kits()).filter((k) => k.status === 'in-stock' && liveHold(k.hold))
}
/** A fresh lot of `n` in-stock kits, with every earlier kit, order and payment gone. */
async function stock(n: number) {
  for (const c of ['kit-events', 'kits', 'kit-lots', 'orders', 'transactions'] as const) await payload.db.collections[c]!.deleteMany({ tenant: tenantOid() } as never)
  policies.length = 0
  const { createLot } = await import('@/lib/kits/kits')
  await createLot(payload, staff, site, { lotNumber: `${740 + ++lotSeq}${Date.now() % 1000}`.slice(0, 8), expiresOn: '2099-01-01', firstSerial: 1, lastSerial: n })
  return kits()
}
const checkout = async (buyer = buyers[0]!) => (await import('@/lib/kits/checkout')).startKitCheckout(payload, buyer, site, one, { ...shipTo, email: String(buyer.email) }, false, { research: true })
const txFor = async (pi: string) => (await payload.find({ collection: 'transactions', where: { 'stripe.paymentIntentID': { equals: pi } }, limit: 1, depth: 0, overrideAccess: true })).docs[0] as unknown as { id: string; amount: number; kitOrder?: { holdRef?: string } }
/** The intent ids made so far, newest last (the mock doesn't return them to the test directly). */
const intents = async () => ((await payload.find({ collection: 'transactions', where: { tenant: { equals: site } }, sort: 'createdAt', pagination: false, depth: 0, overrideAccess: true })).docs as unknown as { stripe: { paymentIntentID: string } }[]).map((t) => t.stripe.paymentIntentID)
const intent = async (pi: string, status: Stripe.PaymentIntent.Status) =>
  ({ id: pi, status, amount: (await txFor(pi)).amount, currency: 'usd', metadata: { firstName: 'Made', lastName: 'Up' }, shipping: { phone: shipTo.phone, address: { line1: shipTo.addressLine1, city: shipTo.city, state: shipTo.state, postal_code: shipTo.postalCode, country: 'US' } } }) as unknown as Stripe.PaymentIntent

beforeAll(async () => {
  payload = await getPayload({ config })
  const db = payload.db as unknown as { collections: Record<string, { ensureIndexes: () => Promise<void> }> }
  await Promise.all(['kit-lots', 'kits', 'kit-events', 'orders', 'transactions'].map((c) => db.collections[c]!.ensureIndexes()))
  site = String((await payload.create({ collection: 'tenants', data: { name: `kh-${run}`, slug: `kh-${run}`, generateSlug: false, status: 'active', domains: [{ domain: `kh-${run}.localhost`, canonical: true }] }, context: ctx })).id)
  const user = (name: string, roles: string[]) => payload.create({ collection: 'users', data: { email: `${name}-${run}@example.org`, name: `${name} ${run}`, password: `pw-${run}-${name}-long`, status: 'active', tenants: [{ tenant: site, roles }] } as never, context: ctx }) as Promise<User>
  staff = await user('staff', ['logistics'])
  buyers = []
  for (let i = 0; i < 5; i++) buyers.push(await user(`buyer${i}`, ['member']))
  await payload.create({ collection: 'products', data: { tenant: site, title: `Kit ${run}`, slug: `kit-${run}`, _status: 'published', kit: { isKit: true, tiers: [{ minQuantity: 1, priceInUSD: 19_000 }] } } as never, overrideAccess: true, context: ctx })
})

afterAll(async () => {
  vi.restoreAllMocks()
  for (const c of ['kit-events', 'kits', 'kit-lots', 'orders', 'transactions', 'products', 'notifications'] as const) await payload.db.collections[c]?.deleteMany({ tenant: tenantOid() } as never)
  for (const u of [staff, ...buyers]) if (u) await payload.delete({ collection: 'users', id: u.id, context: ctx })
  await payload.delete({ collection: 'tenants', id: site, context: ctx })
})

beforeEach(() => {
  failNextIntent = false
})

describe('the last kit', () => {
  it('goes to one of two buyers checking out at the same moment; the other gets the backorder path', async () => {
    await stock(1)
    await Promise.all([checkout(buyers[0]), checkout(buyers[1])])
    expect(policies.sort()).toEqual(['direct-only', 'standard'])
    expect(await liveHolds()).toHaveLength(1)
  })

  it('with three kits and five buyers at once, exactly three are sold from stock', async () => {
    await stock(3)
    await Promise.all(buyers.map((b) => checkout(b)))
    expect(policies.filter((p) => p === 'standard')).toHaveLength(3)
    expect(policies.filter((p) => p === 'direct-only')).toHaveLength(2)
    const held = await liveHolds()
    expect(new Set(held.map((k) => k.hold?.ref)).size).toBe(3)
  })
})

describe('a hold that ends', () => {
  it('expires: the kit is free again for the next buyer', async () => {
    await stock(1)
    const { holdForCheckout } = await import('@/lib/kits/holds')
    // A checkout that started two hours ago and was never paid.
    expect(await holdForCheckout(payload, site, 1, new Date(Date.now() - 2 * 3_600_000))).not.toBeNull()
    expect(await liveHolds()).toHaveLength(0)
    await checkout()
    expect(policies).toEqual(['standard'])
    expect(await liveHolds()).toHaveLength(1)
  })

  it('is let go when the payment can’t start, and when the payment fails', async () => {
    await stock(1)
    failNextIntent = true
    await expect(checkout()).rejects.toThrow(/made-up Stripe outage/)
    expect(await liveHolds()).toHaveLength(0)
    await checkout()
    const [pi] = await intents()
    expect(await liveHolds()).toHaveLength(1)
    const { recordFailedPayment } = await import('@/lib/store/paymentFailed')
    await recordFailedPayment(payload, { id: pi, receipt_email: null } as unknown as Stripe.PaymentIntent)
    expect(await liveHolds()).toHaveLength(0)
  })
})

describe('a hold when payment succeeds', () => {
  it('moves to the order and stays until packing, so a later buyer is a backorder', async () => {
    await stock(1)
    await checkout(buyers[0])
    const [pi] = await intents()
    const ref = (await txFor(pi!)).kitOrder?.holdRef
    expect(ref).toMatch(/^checkout:/)
    const { finalizeCheckout } = await import('@/lib/store/checkout')
    const done = await finalizeCheckout(payload, pi!, await intent(pi!, 'succeeded'))
    expect(done.status).toBe('paid')
    const orderID = (done as { orderID: string }).orderID
    const [kit] = await kits()
    expect(kit!.hold).toMatchObject({ ref: `order:${orderID}`, until: null })
    // Hours later, the paid order's kit is still taken: the next buyer can't buy it from stock.
    await checkout(buyers[1])
    expect(policies).toEqual(['standard', 'direct-only'])
  })

  it('keeps a delayed (processing) payment’s kits for days, not an hour', async () => {
    await stock(1)
    await checkout()
    const [pi] = await intents()
    const { finalizeCheckout } = await import('@/lib/store/checkout')
    expect((await finalizeCheckout(payload, pi!, await intent(pi!, 'processing'))).status).toBe('processing')
    const [kit] = await kits()
    expect(new Date(kit!.hold!.until!).getTime()).toBeGreaterThan(Date.now() + 9 * 86_400_000)
  })

  it('packing any kit keeps every hold whole; unpacking holds it again; cancelling lets go', async () => {
    const [a, b, c] = await stock(3)
    await checkout(buyers[0])
    const [pi] = await intents()
    const { finalizeCheckout } = await import('@/lib/store/checkout')
    const orderID = ((await finalizeCheckout(payload, pi!, await intent(pi!, 'succeeded'))) as { orderID: string }).orderID
    await checkout(buyers[1])
    const byId = async (id: string) => (await kits()).find((k) => k.id === id)!
    // The order holds kit A, buyer 1's checkout kit B, and C is free.
    expect((await byId(a!.id)).hold?.ref).toBe(`order:${orderID}`)
    const otherRef = (await byId(b!.id)).hold?.ref
    expect(otherRef).toMatch(/^checkout:/)
    // Staff scan kit B into the order: buyer 1's hold moves to A, the order's own.
    const { packKit, unpackKit } = await import('@/lib/kits/kits')
    await packKit(payload, staff, site, orderID, b!.code)
    expect((await byId(b!.id)).status).toBe('packed')
    expect((await byId(a!.id)).hold?.ref).toBe(otherRef)
    expect((await byId(c!.id)).hold?.ref ?? null).toBeNull()
    expect(await liveHolds()).toHaveLength(1)
    // Taken back out, kit B is the order's again; the order is cancelled and lets it go.
    await unpackKit(payload, staff, site, orderID, b!.code)
    expect((await byId(b!.id)).hold).toMatchObject({ ref: `order:${orderID}`, until: null })
    const order = (await payload.findByID({ collection: 'orders', id: orderID, depth: 0, overrideAccess: true })) as unknown as { kitFulfillment: Record<string, unknown> }
    await payload.update({ collection: 'orders', id: orderID, data: { kitFulfillment: { ...order.kitFulfillment, status: 'cancelled' } } as never, overrideAccess: true, context: ctx })
    expect((await byId(b!.id)).hold?.ref ?? null).toBeNull()
  })
})

describe('failing closed', () => {
  it('a hold the database won’t confirm is a backorder, with nothing left held', async () => {
    await stock(2)
    const model = (payload.db as unknown as { collections: Record<string, { findOneAndUpdate: (...a: unknown[]) => unknown }> }).collections.kits!
    const real = model.findOneAndUpdate.bind(model)
    let calls = 0
    const spy = vi.spyOn(model, 'findOneAndUpdate').mockImplementation(((...args: unknown[]) => {
      // The first kit is held, the second fails: the order must not be sold from stock.
      if (++calls === 2) return { lean: () => Promise.reject(new Error('made-up database failure')) }
      return real(...args)
    }) as never)
    try {
      await (await import('@/lib/kits/checkout')).startKitCheckout(payload, buyers[0]!, site, { ...one, count: 2 }, { ...shipTo, email: String(buyers[0]!.email) }, false, { research: true })
    } finally {
      spy.mockRestore()
    }
    expect(policies).toEqual(['direct-only'])
    expect(await liveHolds()).toHaveLength(0)
  })

  it('more kits than are free is a backorder, and holds none', async () => {
    await stock(1)
    await (await import('@/lib/kits/checkout')).startKitCheckout(payload, buyers[0]!, site, { ...one, count: 2 }, { ...shipTo, email: String(buyers[0]!.email) }, false, { research: true })
    expect(policies).toEqual(['direct-only'])
    expect(await liveHolds()).toHaveLength(0)
  })

  it('packing refuses a kit set aside for someone else when there’s nothing to give them', async () => {
    const [a] = await stock(1)
    await checkout(buyers[0])
    const order = await payload.create({ collection: 'orders', data: { tenant: site, customer: buyers[1]!.id, customerEmail: buyers[1]!.email, status: 'processing', currency: 'USD', amount: 0, shippingAddress: { ...shipTo, country: 'US' }, kitLines: [{ kind: 'count', quantity: 1, test: 'cyt-b' }], kitFulfillment: { status: 'to-pack' } } as never, overrideAccess: true, context: ctx })
    const { packKit } = await import('@/lib/kits/kits')
    await expect(packKit(payload, staff, site, String(order.id), a!.code)).rejects.toMatchObject({ code: 'heldForAnother' })
    expect((await kits())[0]!.status).toBe('in-stock')
    expect(await liveHolds()).toHaveLength(1)
  })
})

describe('further hold checks', () => {
  it('one buyer holds one checkout’s kits at a time: a new checkout lets the earlier one go', async () => {
    await stock(2)
    await checkout(buyers[0])
    await checkout(buyers[0])
    await checkout(buyers[0])
    expect(await liveHolds()).toHaveLength(1)
    // So the other kit is still free for someone else.
    await checkout(buyers[1])
    expect(policies).toEqual(['standard', 'standard', 'standard', 'standard'])
    expect(await liveHolds()).toHaveLength(2)
  })

  it('a delayed payment that is processing keeps its kits when the same buyer starts another checkout', async () => {
    await stock(2)
    await checkout(buyers[0])
    const [pi] = await intents()
    const { finalizeCheckout } = await import('@/lib/store/checkout')
    await finalizeCheckout(payload, pi!, await intent(pi!, 'processing'))
    const ref = (await txFor(pi!)).kitOrder?.holdRef
    await checkout(buyers[0])
    const held = await liveHolds()
    expect(held).toHaveLength(2)
    expect(held.some((k) => k.hold?.ref === ref && new Date(k.hold!.until!).getTime() > Date.now() + 9 * 86_400_000)).toBe(true)
  })

  it('an order staff move on by hand (credits-held to to-pack) gets its kits set aside', async () => {
    await stock(2)
    const order = await payload.create({ collection: 'orders', data: { tenant: site, customer: buyers[1]!.id, customerEmail: buyers[1]!.email, status: 'processing', currency: 'USD', amount: 0, shippingAddress: { ...shipTo, country: 'US' }, kitLines: [{ kind: 'count', quantity: 1, test: 'cyt-b' }], kitFulfillment: { status: 'credits-held' } } as never, overrideAccess: true, context: ctx })
    expect(await liveHolds()).toHaveLength(0)
    await payload.update({ collection: 'orders', id: order.id, data: { kitFulfillment: { status: 'to-pack' } } as never, overrideAccess: true, context: ctx })
    const held = await liveHolds()
    expect(held.map((k) => k.hold?.ref)).toEqual([`order:${order.id}`])
  })

  it('a path that sets kits aside itself is not doubled by the orders hook', async () => {
    await stock(2)
    const order = await payload.create({ collection: 'orders', data: { tenant: site, customer: buyers[1]!.id, customerEmail: buyers[1]!.email, status: 'processing', currency: 'USD', amount: 0, shippingAddress: { ...shipTo, country: 'US' }, kitLines: [{ kind: 'count', quantity: 1, test: 'cyt-b' }], kitFulfillment: { status: 'credits-held' } } as never, overrideAccess: true, context: ctx })
    await payload.update({ collection: 'orders', id: order.id, data: { kitFulfillment: { status: 'to-pack' } } as never, overrideAccess: true, context: { ...ctx, kitHoldsHandled: true } })
    expect(await liveHolds()).toHaveLength(0)
    await (await import('@/lib/kits/holds')).holdForOrder(payload, String(order.id))
    expect(await liveHolds()).toHaveLength(1)
  })

  it('the Stripe webhook asks for processing payments, so delayed payments keep their kits', async () => {
    const fs = await import('node:fs')
    expect(fs.readFileSync('scripts/stripe-webhook.ts', 'utf8')).toContain("'payment_intent.processing'")
  })
})
