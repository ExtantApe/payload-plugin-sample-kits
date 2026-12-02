import { randomUUID } from 'node:crypto'
import type { Payload } from 'payload'

import { AddressError, labelAddress, type LabelAddress, type StoredAddress } from '@/lib/shipping/address'
import { buyQuote, EasyPostError, easypostMode, quoteReturn, quoteShipment, refundLabel, USPS_REFUND_DAYS } from '@/lib/shipping/easypost'
import { isKitStaff } from '@/collections/Kits/access'
import { ExternalSideEffectBlockedError } from '@/lib/sideEffects'
import type { User } from '@/payload-types'

import { getKitOrder, idOf, KitError, type OutboundLabel, sys } from './kits'
import { buy, customerAddress, hubLabel, returnHub } from './returns'
import { type BoxTypeDoc, planShipment, type Pricer, type ShipmentPlan } from './shipmentPlan'

/**
 * Labels at order time. Kits are packed but not sealed until the order
 * ships, so the boxes are known from the order itself: as soon as an order can be packed (paid, or a
 * pre-order released), its box plan is chosen by label cost and, per box, the outbound label and the prepaid
 * return label are bought together. The plan is saved on the order and packing follows it. The buyer sees the
 * tracking numbers at once.
 *
 * - Once per order: a claim on the order stops two runs buying twice. A box that already has its labels is
 *   skipped, so a run that failed half way can be retried and buys only what's missing.
 * - Never blocks the order: without an EasyPost key nothing is tried (staff can make them later); a failure is
 *   recorded on the order (`kitFulfillment.labels`) and listed for staff, who retry from the packing page.
 * - A production key buys real postage only with external side effects on (the client checks).
 * - Weights are placeholders until real packaging weights are set; every label made with them says so.
 */

type Opts = { key?: string; fetchImpl?: typeof fetch }
type OrderRow = { id: string; tenant: unknown; kitLines?: { quantity?: number | null }[] | null; kitFulfillment?: Record<string, unknown> & { returnAt?: string | null; status?: string | null; plan?: { boxes?: SavedBox[] } | null; outboundLabels?: OutboundLabel[] | null; labels?: { state?: string | null } | null; trackingNumbers?: string[] | null } }
type SavedBox = { box: number; boxType: string; name: string; kits: number; parcel: { lengthIn: number; widthIn: number; heightIn: number; weightOz: number } | null }

const audit = (reason: string) => ({ audit: { origin: 'job', system: 'kits', reason } })
const LABELABLE = ['to-pack', 'packed']

/** The sender: the site's hub that kit orders ship from. */
export async function shipFrom(payload: Payload, tenant: string): Promise<LabelAddress> {
  const { docs } = await payload.find({ collection: 'hubs', where: { and: [{ tenant: { equals: tenant } }, { shipsOrders: { equals: true } }, { active: { not_equals: false } }] }, limit: 1, pagination: false, ...sys })
  const hub = docs[0] as unknown as { name: string; address?: StoredAddress | null; placeholder?: boolean | null } | undefined
  if (!hub) throw new KitError('noShipFrom', 'No hub ships kit orders yet. Tick “Kit orders ship from here” on one in the admin.')
  try {
    return labelAddress(hub.address, { placeholder: hub.placeholder })
  } catch (error) {
    if (error instanceof AddressError) throw new KitError('hubAddress', `${hub.name}’s address can’t go on a label yet (${error.problems.join(', ')}).`, { hub: hub.name, problems: error.problems.join(', ') })
    throw error
  }
}

const update = (payload: Payload, id: string, f: Record<string, unknown>, reason: string) => payload.update({ collection: 'orders', id, data: { kitFulfillment: f } as never, ...sys, context: audit(reason) })

/** Claim the order for one labelling run (a raw conditional update: two runs can't both win). */
type Model = { collection: { updateOne: (f: object, u: object) => Promise<{ modifiedCount: number }> }; base: { Types: { ObjectId: new (id: string) => unknown } } }

async function claim(payload: Payload, id: string, run: string): Promise<boolean> {
  const model = payload.db.collections.orders as unknown as Model
  const r = await model.collection.updateOne(
    {
      _id: new model.base.Types.ObjectId(id),
      'kitFulfillment.status': { $in: LABELABLE },
      // A run that stopped mid-way (a crash) frees the order after ten minutes.
      $or: [{ 'kitFulfillment.labels.state': { $nin: ['making', 'made'] } }, { 'kitFulfillment.labels.state': 'making', 'kitFulfillment.labels.at': { $lt: new Date(Date.now() - 10 * 60_000) } }],
    },
    { $set: { 'kitFulfillment.labels.state': 'making', 'kitFulfillment.labels.at': new Date(), 'kitFulfillment.labels.run': run } },
  )
  return r.modifiedCount === 1
}

/** Another run took the order over (this one went quiet for ten minutes): stop before buying anything more. */
class LostClaim extends Error {}

/**
 * Right before each purchase: is the order still this run's? If so, its claim is refreshed, so a slow run with many
 * boxes never lapses while it's working. If not, nothing more is bought.
 */
async function stillMine(payload: Payload, id: string, run: string) {
  const model = payload.db.collections.orders as unknown as Model
  const r = await model.collection.updateOne({ _id: new model.base.Types.ObjectId(id), 'kitFulfillment.labels.state': 'making', 'kitFulfillment.labels.run': run }, { $set: { 'kitFulfillment.labels.at': new Date() } })
  if (r.modifiedCount !== 1) throw new LostClaim()
}

export type OrderLabelsResult = { state: 'made' | 'skipped' | 'busy' | 'failed'; boxes: number; bought: number; error?: string }

/**
 * Make an order's labels: the box plan (unless it has one), then for each box an outbound and a return label.
 * Kit staff from the packing page, or the system when an order becomes packable (`actor` null).
 */
export async function makeOrderLabels(payload: Payload, actor: User | null, tenant: string, orderId: string, opts: Opts = {}): Promise<OrderLabelsResult> {
  if (actor && !isKitStaff(actor as never, tenant)) throw new KitError('notStaff', 'Only kit staff can do that.')
  const order = (await getKitOrder(payload, tenant, orderId)) as unknown as OrderRow
  const f = order.kitFulfillment ?? {}
  if (!LABELABLE.includes(String(f.status))) throw new KitError('orderClosed', f.status === 'pre-order' ? 'Pre-orders get their labels when they’re released.' : 'This order has already shipped or was cancelled.')
  if (!easypostMode(opts.key)) {
    if (actor) throw new KitError('easypost', 'EasyPost: EasyPost isn’t set up here (EASYPOST_API_KEY).', { message: 'EasyPost isn’t set up here (EASYPOST_API_KEY).' })
    return { state: 'skipped', boxes: 0, bought: 0 }
  }
  const run = randomUUID()
  if (!(await claim(payload, order.id, run))) return { state: f.labels?.state === 'made' ? 'made' : 'busy', boxes: f.plan?.boxes?.length ?? 0, bought: 0 }
  let bought = 0
  let saved = { ...f, labels: { state: 'making', at: new Date().toISOString(), run } } as Record<string, unknown>
  try {
    const [from, hub] = [await shipFrom(payload, tenant), await returnHub(payload, tenant)]
    const { key: hubKey } = hubLabel(hub)
    const customer = await customerAddress(payload, order.id)
    const total = (order.kitLines ?? []).reduce((s, l) => s + Number(l.quantity ?? 0), 0)
    let boxes = f.plan?.boxes
    if (!boxes?.length) {
      const types = (await payload.find({ collection: 'box-types', where: { and: [{ tenant: { equals: tenant } }, { active: { equals: true } }] }, pagination: false, ...sys })).docs as unknown as BoxTypeDoc[]
      const price: Pricer = async (_box, parcel) => {
        const ref = `plan-${order.id.slice(-8)}`
        const out = await quoteShipment({ from, to: customer, parcel, reference: ref }, opts)
        // Kits handed in at an event get no return label, so there's nothing to price for it.
        const back = f.returnAt ? null : await quoteReturn({ customer, hub, parcel, reference: ref }, opts)
        return { outboundCents: out.rateCents, returnCents: back?.rateCents ?? 0 }
      }
      // Kits handed in at an event need no return label, so returns aren't priced either.
      const plan: ShipmentPlan | null = await planShipment(total, types.map((t) => ({ ...t, id: String(t.id) })), price, f.returnAt ? 0 : total)
      if (!plan?.boxes.length) throw new KitError('noBoxes', 'No box type fits this order. Add box types with how many kits fit.')
      if (plan.boxes.some((b) => !b.parcel)) throw new KitError('boxSize', 'A box in this order’s plan has no outside size, so it can’t get a label. Add its outside size in the admin.')
      boxes = plan.boxes.map((b) => ({ box: b.box, boxType: b.boxType, name: b.name, kits: b.kits, parcel: b.parcel }))
      saved = { ...saved, plan: { boxes, priced: plan.priced, totalCents: plan.totalCents, placeholderWeights: true, at: new Date().toISOString() } }
      await update(payload, order.id, saved, 'order box plan')
    }
    const outbound = [...((saved.outboundLabels as OutboundLabel[] | undefined) ?? [])]
    const returns = (await payload.find({ collection: 'return-labels', where: { and: [{ order: { equals: order.id } }, { status: { equals: 'active' } }, { kind: { equals: 'box' } }] }, pagination: false, ...sys })).docs as unknown as { box?: number | null }[]
    for (const b of boxes) {
      const parcel = b.parcel!
      if (!outbound.some((l) => l.box === b.box)) {
        const quote = await quoteShipment({ from, to: customer, parcel, reference: `order-${order.id.slice(-8)}-box-${b.box}` }, opts)
        await stillMine(payload, order.id, run)
        const label = await buyQuote(quote, opts)
        bought++
        outbound.push({ box: b.box, boxType: b.boxType, kits: b.kits, tracking: label.tracking, carrier: label.carrier, service: label.service, costCents: label.rateCents, labelUrl: label.labelUrl, shipmentId: label.shipmentId, mode: label.mode, weightOz: parcel.weightOz, at: new Date().toISOString() })
        // Saved after every purchase, so a later failure never forgets a label that was paid for.
        saved = { ...saved, outboundLabels: outbound, trackingNumbers: outbound.map((l) => l.tracking), labels: { state: 'making', at: new Date().toISOString(), run } }
        await update(payload, order.id, saved, 'outbound label')
      }
      if (!f.returnAt && !returns.some((r) => r.box === b.box)) {
        await stillMine(payload, order.id, run)
        await buy(payload, null, tenant, order, hub as never, hubKey, { box: b.box, kind: 'box' }, opts, 'system', { weightOz: parcel.weightOz, lengthIn: parcel.lengthIn, widthIn: parcel.widthIn, heightIn: parcel.heightIn })
        bought++
      }
    }
    saved = { ...saved, labels: { state: 'made', error: null, at: new Date().toISOString() } }
    await update(payload, order.id, saved, 'labels made')
    return { state: 'made', boxes: boxes.length, bought }
  } catch (error) {
    // The order is another run's now: it records its own outcome; this one only stops.
    if (error instanceof LostClaim) return { state: 'busy', boxes: f.plan?.boxes?.length ?? 0, bought }
    const known = error instanceof KitError || error instanceof EasyPostError || error instanceof ExternalSideEffectBlockedError
    const message = error instanceof KitError ? error.message : error instanceof EasyPostError ? `EasyPost: ${error.message}` : error instanceof ExternalSideEffectBlockedError ? 'Real postage is off here (external side effects), so nothing was bought.' : 'Something went wrong making the labels.'
    if (!known) payload.logger.error({ err: error, order: order.id }, 'Order labels not made')
    // Re-read: labels bought before the failure are already saved on the order.
    const now = ((await payload.findByID({ collection: 'orders', id: order.id, ...sys })) as unknown as OrderRow).kitFulfillment ?? {}
    await update(payload, order.id, { ...now, labels: { state: 'failed', error: message.slice(0, 300), at: new Date().toISOString() } }, 'labels failed')
    if (actor) throw error instanceof KitError ? error : new KitError('easypost', message, { message })
    return { state: 'failed', boxes: f.plan?.boxes?.length ?? 0, bought, error: message }
  }
}

/** After an order becomes packable: make its labels, never failing the caller (failures are on the order). */
export async function labelOrderInBackground(payload: Payload, orderId: string, opts: Opts = {}): Promise<OrderLabelsResult | null> {
  try {
    const order = (await payload.findByID({ collection: 'orders', id: orderId, ...sys, disableErrors: true })) as unknown as OrderRow | null
    if (!order) return null
    return await makeOrderLabels(payload, null, idOf(order.tenant)!, orderId, opts)
  } catch (error) {
    payload.logger.error({ err: error, order: orderId }, 'Order labels not started')
    return null
  }
}

/**
 * Make an order's labels once the response is sent (Next's `after`), so buying never slows checkout. Outside a
 * request (scripts, tests, Stripe's webhook through Payload) it runs at once instead.
 */
export async function scheduleOrderLabels(payload: Payload, orderId: string, opts: Opts = {}): Promise<void> {
  const run = () => labelOrderInBackground(payload, orderId, opts).then(() => undefined)
  try {
    const { after } = await import('next/server')
    after(run)
  } catch {
    await run()
  }
}

/** Orders whose labels failed, for the kits Problems page. */
export async function ordersWithLabelProblems(payload: Payload, tenant: string) {
  const { docs } = await payload.find({ collection: 'orders', where: { and: [{ tenant: { equals: tenant } }, { 'kitFulfillment.labels.state': { equals: 'failed' } }, { 'kitFulfillment.status': { in: LABELABLE } }] }, pagination: false, ...sys, select: { kitFulfillment: true, coId: true, createdAt: true } })
  return (docs as unknown as { id: string; coId?: string | null; kitFulfillment?: { labels?: { error?: string | null; at?: string | null } } }[]).map((o) => ({ id: o.id, coId: o.coId ?? null, error: o.kitFulfillment?.labels?.error ?? '', at: o.kitFulfillment?.labels?.at ?? null }))
}

/**
 * Cancel an unshipped order's outbound labels (a refund or cancellation). USPS refunds a label only within
 * 30 days and never scanned; past that it's recorded "too-old". Each label keeps its answer.
 */
export async function refundOutboundLabels(payload: Payload, orderId: string, opts: Opts = {}): Promise<{ box: number; refund: string }[]> {
  const order = (await payload.findByID({ collection: 'orders', id: orderId, ...sys })) as unknown as OrderRow
  const f = order.kitFulfillment ?? {}
  const labels = [...(f.outboundLabels ?? [])]
  const out: { box: number; refund: string }[] = []
  for (const [i, l] of labels.entries()) {
    if (l.refund && l.refund !== 'failed') continue
    const fresh = l.at && Date.now() - new Date(l.at).getTime() < USPS_REFUND_DAYS * 864e5
    const refund = !l.shipmentId ? 'none' : !fresh ? 'too-old' : await refundLabel(l.shipmentId, opts).catch((e: unknown) => (e instanceof EasyPostError ? `refused: ${e.message}`.slice(0, 200) : 'failed'))
    labels[i] = { ...l, refund }
    out.push({ box: l.box, refund })
  }
  if (out.length) await update(payload, order.id, { ...f, outboundLabels: labels }, 'outbound labels refunded')
  return out
}

export type BoxUse = { boxType: string; name: string; orders: number; labBatches: number; total: number }

/**
 * Which boxes get used, to guide stocking: every box in the saved plans of
 * orders and lab batches from the last `days` days, by box type, most used first.
 */
export async function boxUsage(payload: Payload, tenant: string, days = 90, now = new Date()): Promise<BoxUse[]> {
  const since = new Date(now.getTime() - days * 864e5).toISOString()
  const use = new Map<string, BoxUse>()
  const add = (b: { boxType?: unknown; name?: unknown }, kind: 'orders' | 'labBatches') => {
    const key = String(b.boxType ?? '')
    if (!key) return
    const u = use.get(key) ?? { boxType: key, name: String(b.name ?? key), orders: 0, labBatches: 0, total: 0 }
    u[kind]++
    u.total++
    use.set(key, u)
  }
  const orders = (await payload.find({ collection: 'orders', where: { and: [{ tenant: { equals: tenant } }, { 'kitFulfillment.plan': { exists: true } }, { createdAt: { greater_than_equal: since } }] }, pagination: false, ...sys, select: { kitFulfillment: true } })).docs as unknown as { kitFulfillment?: { status?: string; plan?: { boxes?: { boxType?: string; name?: string }[] } } }[]
  for (const o of orders) if (o.kitFulfillment?.status !== 'cancelled') for (const b of o.kitFulfillment?.plan?.boxes ?? []) add(b, 'orders')
  const batches = (await payload.find({ collection: 'lab-batches', where: { and: [{ tenant: { equals: tenant } }, { shippedAt: { greater_than_equal: since } }] }, pagination: false, ...sys, select: { plan: true } })).docs as unknown as { plan?: { boxes?: { boxType?: string; name?: string }[] } | null }[]
  for (const lb of batches) for (const b of lb.plan?.boxes ?? []) add(b, 'labBatches')
  return [...use.values()].sort((a, b) => b.total - a.total || a.name.localeCompare(b.name))
}
