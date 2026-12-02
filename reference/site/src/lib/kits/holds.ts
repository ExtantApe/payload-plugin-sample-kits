import { randomUUID } from 'node:crypto'

import type { CollectionAfterChangeHook, Payload, PayloadRequest, Where } from 'payload'

import { KitError } from './kits'

/**
 * Kit holds. A kit counted as "in stock" can already be promised: a buyer is paying for it,
 * or a paid order hasn't been packed yet (a kit leaves "in stock" only when it's scanned into a box). So checkout holds
 * specific in-stock kits, and "free" means in stock and not held.
 *
 * - Card checkout: `holdForCheckout` holds one kit per kit ordered for `CHECKOUT_HOLD_MINUTES`, each with an atomic
 *   conditional update, so two buyers can never hold the same kit. If it can't hold every kit (none left, or the
 *   database refused), it holds none and the order is a backorder: direct-only payment (src/lib/store/paymentPolicy.ts).
 * - A delayed payment (ACH) that is processing keeps its hold for `DELAYED_HOLD_DAYS` (`extendHold`).
 * - Paid, or paid with credits, or a pre-order released: the order holds its kits with no end (`holdForOrder`), moving
 *   the checkout's hold over first. A hold that expired and was taken is topped up from free kits; if there are none
 *   left, the order is short and that's logged as an error for staff.
 * - Packing takes any kit: the order's own held kit, a free one (one of the order's holds is let go), or one held for
 *   someone else (they get one of this order's holds, or a free kit; if neither exists, packing refuses).
 *   Unpacking holds the kit for the order again. A cancelled or shipped order lets its holds go (`releaseClosedOrderHolds`).
 * - Expired holds need no clean-up: a kit whose hold has ended is free again.
 */

export const CHECKOUT_HOLD_MINUTES = 60
export const DELAYED_HOLD_DAYS = 10

export type KitHold = { ref?: string | null; until?: string | Date | null }

export const orderHoldRef = (orderId: string) => `order:${orderId}`
const newCheckoutRef = () => `checkout:${randomUUID()}`

/** A hold still in force: set, and either with no end (an order's) or ending in the future (a checkout's). */
export const liveHold = (hold: KitHold | null | undefined, now = new Date()): { ref: string; until: string | null } | null => {
  if (!hold?.ref) return null
  if (hold.until && new Date(hold.until).getTime() <= now.getTime()) return null
  return { ref: hold.ref, until: hold.until ? new Date(hold.until).toISOString() : null }
}

type Model = {
  findOneAndUpdate: (filter: object, update: object, options: object) => { lean: () => Promise<{ _id: unknown } | null> }
  updateMany: (filter: object, update: object) => Promise<{ modifiedCount: number }>
  countDocuments: (filter: object) => Promise<number>
  base: { Types: { ObjectId: new (id: string) => unknown } }
}
const kitsModel = (payload: Payload) => (payload.db as unknown as { collections: Record<string, Model> }).collections.kits!

/** In stock and not held, as a raw MongoDB filter. */
const freeFilter = (model: Model, tenant: string, now: Date) => ({
  tenant: new model.base.Types.ObjectId(tenant),
  status: 'in-stock',
  $or: [{ 'hold.ref': null }, { 'hold.until': { $lt: now } }],
})

/**
 * Hold up to `count` free kits for `ref`, one at a time, oldest first. Each is one conditional update (only a kit still
 * free is taken), so two callers racing for the last kit can't both get it. Returns how many were held.
 */
export async function claimFreeKits(payload: Payload, tenant: string, count: number, ref: string, until: Date | null): Promise<number> {
  const model = kitsModel(payload)
  let held = 0
  while (held < count) {
    const doc = await model.findOneAndUpdate(freeFilter(model, tenant, new Date()), { $set: { 'hold.ref': ref, 'hold.until': until } }, { sort: { createdAt: 1, _id: 1 }, projection: { _id: 1 } }).lean()
    if (!doc) break
    held++
  }
  return held
}

/** Let every kit held for `ref` go. */
export async function releaseHold(payload: Payload, ref: string): Promise<number> {
  return (await kitsModel(payload).updateMany({ 'hold.ref': ref }, { $set: { 'hold.ref': null, 'hold.until': null } })).modifiedCount
}

/**
 * Card checkout: hold one kit per kit ordered. Returns the hold, or null when every kit couldn't be held, which makes
 * the order a backorder. Fails closed: an error counts as not held, and any part held is let go (or simply expires).
 */
export async function holdForCheckout(payload: Payload, tenant: string, quantity: number, now = new Date()): Promise<{ ref: string; until: string } | null> {
  const ref = newCheckoutRef()
  const until = new Date(now.getTime() + CHECKOUT_HOLD_MINUTES * 60_000)
  try {
    if ((await claimFreeKits(payload, tenant, quantity, ref, until)) === quantity) return { ref, until: until.toISOString() }
  } catch (error) {
    payload.logger.warn({ err: error, tenant }, 'Kit hold failed: the order is treated as a backorder')
  }
  await releaseHold(payload, ref).catch(() => undefined)
  return null
}

/** A delayed payment is processing: keep its kits held while the bank settles it. */
export async function extendHold(payload: Payload, ref: string, now = new Date()): Promise<number> {
  const until = new Date(now.getTime() + DELAYED_HOLD_DAYS * 86_400_000)
  return (await kitsModel(payload).updateMany({ 'hold.ref': ref, 'hold.until': { $ne: null } }, { $set: { 'hold.until': until } })).modifiedCount
}

/**
 * An order can be packed: it holds one in-stock kit per kit it still needs, with no end. The checkout's hold (`from`)
 * moves over first; anything missing is taken from free kits. Returns how many it is still short (0 when fully held).
 * Safe to repeat.
 */
type HoldingOrder = { tenant?: unknown; kitLines?: { quantity?: number | null }[] | null; kitFulfillment?: { status?: string | null } | null }

export async function holdForOrder(payload: Payload, orderId: string, from?: string | null, known?: HoldingOrder): Promise<number> {
  // `known`: the order as a hook sees it, before its transaction commits (a fresh read wouldn't see the new status yet).
  const order = known ?? ((await payload.findByID({ collection: 'orders', id: orderId, depth: 0, overrideAccess: true, disableErrors: true })) as unknown as HoldingOrder | null)
  if (!order || !['to-pack', 'packed'].includes(String(order.kitFulfillment?.status ?? ''))) return 0
  const tenant = order.tenant && typeof order.tenant === 'object' ? String((order.tenant as { id: unknown }).id) : String(order.tenant)
  const total = (order.kitLines ?? []).reduce((n, l) => n + Number(l.quantity ?? 0), 0)
  const packed = (await payload.count({ collection: 'kits', where: { order: { equals: orderId } }, overrideAccess: true })).totalDocs
  const ref = orderHoldRef(orderId)
  const model = kitsModel(payload)
  if (from) await model.updateMany({ 'hold.ref': from, status: 'in-stock' }, { $set: { 'hold.ref': ref, 'hold.until': null } })
  const held = await model.countDocuments({ 'hold.ref': ref, status: 'in-stock' })
  const needed = Math.max(0, total - packed - held)
  const short = needed - (needed ? await claimFreeKits(payload, tenant, needed, ref, null) : 0)
  if (short > 0) payload.logger.error({ order: orderId, short }, 'Kit order is short of stock: it waits for kits to come in')
  return short
}

type Req = Partial<PayloadRequest>
type HeldKit = { id: string; code?: string; hold?: KitHold | null }
const sys = { overrideAccess: true, depth: 0 } as const
const NO_HOLD = { hold: { ref: null, until: null } }

/**
 * Packing scans `kit` into `orderId`, inside the packing transaction. Keeps every hold whole: the order lets one of its
 * own holds go (it's using this kit instead), and a kit held for someone else passes its hold to one of this order's
 * held kits or to a free one. Refuses when the kit is held for someone else and there's nothing to give them.
 */
export async function settleHoldAtPacking(payload: Payload, tenant: string, orderId: string, kit: HeldKit, req: Req, now = new Date()) {
  const mine = orderHoldRef(orderId)
  const held = liveHold(kit.hold, now)
  if (held?.ref === mine) return
  const find = async (where: Where) =>
    ((await payload.find({ collection: 'kits', where: { and: [{ tenant: { equals: tenant } }, { status: { equals: 'in-stock' } }, { id: { not_equals: kit.id } }, where] }, sort: 'createdAt', limit: 1, pagination: false, ...sys, req })).docs[0] as unknown as HeldKit | undefined)
  // Only a kit still in the state just read is changed, so a racing checkout or packer can't be overwritten.
  const move = async (to: HeldKit, where: Where, hold: { ref: string | null; until: string | null }) => {
    const r = await payload.update({ collection: 'kits', where: { and: [{ id: { equals: to.id } }, { status: { equals: 'in-stock' } }, where] }, data: { hold } as never, ...sys, context: { audit: { origin: 'web', system: 'kits', reason: 'kit hold moved at packing' } }, req })
    return r.docs.length === 1
  }
  const ours: Where = { 'hold.ref': { equals: mine } }
  const spare = await find(ours)
  if (!held) {
    if (spare) await move(spare, ours, NO_HOLD.hold)
    return
  }
  if (spare && (await move(spare, ours, held))) return
  const free: Where = { or: [{ 'hold.ref': { equals: null } }, { 'hold.until': { less_than: now.toISOString() } }] }
  const other = await find(free)
  if (other && (await move(other, free, held))) return
  const code = kit.code ?? ''
  throw new KitError('heldForAnother', `Kit ${code} is set aside for another order. Scan a kit that isn’t set aside.`, { code })
}

/** The hold a kit taken back out of an order gets: it's that order's again. */
export const unpackedHold = (orderId: string) => ({ hold: { ref: orderHoldRef(orderId), until: null } })
export const clearedHold = NO_HOLD

/** Orders hook: a cancelled or shipped kit order lets go of the kits it still holds. */
export const releaseClosedOrderHolds: CollectionAfterChangeHook = async ({ doc, previousDoc, req }) => {
  const closed = (o: { status?: string | null; kitFulfillment?: { status?: string | null } | null } | null | undefined) =>
    Boolean(o && (['cancelled', 'canceled'].includes(String(o.status)) || ['cancelled', 'canceled', 'shipped'].includes(String(o.kitFulfillment?.status))))
  if (!doc?.kitLines?.length || !closed(doc) || closed(previousDoc)) return doc
  try {
    await req.payload.update({ collection: 'kits', where: { 'hold.ref': { equals: orderHoldRef(String(doc.id)) } }, data: NO_HOLD as never, ...sys, context: { audit: { origin: 'web', system: 'kits', reason: 'order closed: kit holds let go' } }, req })
  } catch (error) {
    req.payload.logger.error({ err: error, order: doc.id }, 'Kit holds not let go for a closed order')
  }
  return doc
}

/**
 * Orders hook: an order that becomes packable some other way than checkout or the pre-order release (staff moving a
 * credits-held order on, say) gets its kits set aside then. The paths that hold kits themselves say so with
 * `context.kitHoldsHandled`, so a checkout's hold isn't doubled by a second claim. Unpacking (packed to to-pack) is
 * left alone: the unpacked kit is held for the order already.
 */
export const holdWhenPackable: CollectionAfterChangeHook = async ({ doc, previousDoc, operation, req, context }) => {
  if (operation !== 'update' || context?.kitHoldsHandled || !doc?.kitLines?.length) return doc
  const before = String(previousDoc?.kitFulfillment?.status ?? '')
  if (doc.kitFulfillment?.status !== 'to-pack' || ['to-pack', 'packed'].includes(before)) return doc
  try {
    await holdForOrder(req.payload, String(doc.id), null, doc as HoldingOrder)
  } catch (error) {
    req.payload.logger.error({ err: error, order: doc.id }, 'Kits not set aside for an order made packable')
  }
  return doc
}

/**
 * Starting a new card checkout lets go of the same buyer's earlier unpaid ones, so one account can hold at most one
 * checkout's kits at a time. A delayed payment that is processing has had its hold extended past the checkout window,
 * and keeps it.
 */
export async function releaseBuyersCheckoutHolds(payload: Payload, tenant: string, userId: string, now = new Date()): Promise<number> {
  const since = new Date(now.getTime() - CHECKOUT_HOLD_MINUTES * 60_000)
  const { docs } = await payload.find({
    collection: 'transactions',
    where: { and: [{ tenant: { equals: tenant } }, { customer: { equals: userId } }, { status: { equals: 'pending' } }, { createdAt: { greater_than_equal: since.toISOString() } }] },
    pagination: false,
    depth: 0,
    overrideAccess: true,
    select: { kitOrder: true } as never,
  })
  const refs = (docs as unknown as { kitOrder?: { holdRef?: string | null } | null }[]).map((t) => t.kitOrder?.holdRef).filter((r): r is string => Boolean(r?.startsWith('checkout:')))
  if (!refs.length) return 0
  const windowEnd = new Date(now.getTime() + CHECKOUT_HOLD_MINUTES * 60_000)
  return (await kitsModel(payload).updateMany({ 'hold.ref': { $in: refs }, 'hold.until': { $ne: null, $lte: windowEnd } }, { $set: { 'hold.ref': null, 'hold.until': null } })).modifiedCount
}
