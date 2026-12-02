import type { Payload, PayloadRequest } from 'payload'

import { addressKey, AddressError, labelAddress, type LabelAddress, type StoredAddress } from '@/lib/shipping/address'
import { buyReturnLabel, EasyPostError, type Parcel, refundLabel, USPS_REFUND_DAYS } from '@/lib/shipping/easypost'
import { isKitStaff } from '@/collections/Kits/access'
import type { User } from '@/payload-types'

import { normalizeKitCode } from './codes'
import { ctx, findKit, getKitOrder, idOf, KitError, type KitDoc, orderKits, recordKitEvent, sys } from './kits'
import { planBoxes } from './packing'

/**
 * Prepaid return labels: **one per outbound box**; the keeper batches the kits and
 * sends one parcel back. EasyPost Wallet labels are charged when they're made, so:
 * - labels are made at packing, never earlier, to the hub's *current* address, USPS Ground Advantage;
 * - each is a `return-labels` record with its cost, tracking and date, for reporting unused-label spend;
 * - when a hub's address changes, labels of orders not yet shipped that point at the old address are
 *   listed for a reprint, which asks EasyPost to refund the old one (USPS: within 30 days, unscanned);
 * - the keeper's "Get your return label" gives the order's current label again at no cost, buys a new
 *   one only if none points at the current address, and can make one extra label for a kit they want to
 *   send back early (one per kit).
 * Pay-on-Delivery returns, if EasyPost enables them later, change only the billing, not this flow.
 */

/** EasyPost options, and optionally the hub labels go to instead of the site's default (the tour seed's own hub). */
type Opts = Parameters<typeof buyReturnLabel>[1] & { hub?: string }
type HubDoc = { id: string; name: string; address?: StoredAddress | null; placeholder?: boolean | null }
type LabelDoc = { id: string; order: unknown; box?: number | null; kind: 'box' | 'extra'; status: 'active' | 'replaced' | 'cancelled'; kits?: unknown[] | null; tracking?: string | null; costCents?: number | null; labelUrl?: string | null; shipmentId?: string | null; hub?: unknown; addressKey?: string | null; mode?: string | null; refund?: string | null; createdAt: string }
type OrderAddress = { firstName?: string | null; lastName?: string | null; phone?: string | null; addressLine1?: string | null; addressLine2?: string | null; city?: string | null; state?: string | null; postalCode?: string | null }

/**
 * What a return parcel weighs: a placeholder until the owner gives the real packaging. Labels made
 * with it say so (`placeholderWeight`).
 */
export const RETURN_PARCEL_PLACEHOLDER: Parcel = { weightOz: 8 }

const refundable = (createdAt?: string | null) => Boolean(createdAt) && Date.now() - new Date(createdAt!).getTime() < USPS_REFUND_DAYS * 864e5

/** The hub kits return to: the one asked for (same site only), else the site's default return hub. */
async function hubFor(payload: Payload, tenant: string, opts: Opts = {}): Promise<HubDoc> {
  if (!opts.hub) return returnHub(payload, tenant)
  const hub = (await payload.findByID({ collection: 'hubs', id: opts.hub, ...sys, disableErrors: true })) as unknown as (HubDoc & { tenant?: unknown }) | null
  if (!hub || idOf(hub.tenant) !== tenant) throw new KitError('noReturnHub', 'That hub isn’t on this site.')
  return hub
}

/** The hub kits return to: the site's default return hub. */
export async function returnHub(payload: Payload, tenant: string): Promise<HubDoc> {
  const { docs } = await payload.find({ collection: 'hubs', where: { and: [{ tenant: { equals: tenant } }, { defaultReturn: { equals: true } }, { active: { not_equals: false } }] }, limit: 1, ...sys, pagination: false })
  if (!docs[0]) throw new KitError('noReturnHub', 'No hub takes returns yet. Tick “Kits return here by default” on one in the admin.')
  return docs[0] as unknown as HubDoc
}

/** The hub's address as it goes on a label now, and its fingerprint. Refuses placeholder or incomplete hubs. */
export function hubLabel(hub: HubDoc): { to: LabelAddress; key: string } {
  try {
    const to = labelAddress(hub.address, { placeholder: hub.placeholder })
    return { to, key: addressKey(to) }
  } catch (error) {
    if (error instanceof AddressError) throw new KitError('hubAddress', `${hub.name}’s address can’t go on a label yet (${error.problems.join(', ')}).`, { hub: hub.name, problems: error.problems.join(', ') })
    throw error
  }
}

export async function customerAddress(payload: Payload, orderId: string): Promise<LabelAddress> {
  const o = (await payload.findByID({ collection: 'orders', id: orderId, ...sys })) as unknown as { shippingAddress?: OrderAddress | null }
  const a = o.shippingAddress ?? {}
  try {
    return labelAddress({ kind: 'street', name: [a.firstName, a.lastName].filter(Boolean).join(' '), line1: a.addressLine1, line2: a.addressLine2, city: a.city, state: a.state, postalCode: a.postalCode, phone: a.phone })
  } catch {
    throw new KitError('customerAddress', 'This order has no complete shipping address.')
  }
}

const easypost = (error: unknown): never => {
  if (error instanceof EasyPostError) throw new KitError('easypost', `EasyPost: ${error.message}`, { message: error.message })
  throw error
}

/** How many outbound boxes the order goes in: the plan its labels were made from, else the packing plan (one if there are no box types). */
async function boxCount(payload: Payload, tenant: string, kits: number, saved?: unknown): Promise<number> {
  const planned = (saved as { boxes?: unknown[] } | null | undefined)?.boxes?.length
  if (planned) return planned
  const types = (await payload.find({ collection: 'box-types', where: { and: [{ tenant: { equals: tenant } }, { active: { equals: true } }] }, pagination: false, ...sys })).docs
  const plan = planBoxes(kits, types.map((b) => ({ id: String(b.id), name: String(b.name), kitsPerBox: Number(b.kitsPerBox), emptyWeightOz: b.emptyWeightOz ?? null })))
  return Math.max(1, plan?.boxes.length ?? 1)
}

const activeLabels = async (payload: Payload, order: string, req?: Partial<PayloadRequest>) =>
  (await payload.find({ collection: 'return-labels', where: { and: [{ order: { equals: order } }, { status: { equals: 'active' } }] }, sort: 'box', pagination: false, ...sys, req })).docs as unknown as LabelDoc[]

export async function buy(payload: Payload, actor: User | null, tenant: string, order: { id: string }, hub: HubDoc, key: string, data: { box: number | null; kind: 'box' | 'extra'; kits?: string[] }, opts: Opts, source: 'admin' | 'customer' | 'system', parcel: Parcel = RETURN_PARCEL_PLACEHOLDER) {
  const customer = await customerAddress(payload, order.id)
  const label = await buyReturnLabel({ customer, hub, parcel, reference: `order-${order.id.slice(-8)}-${data.kind}-${data.box ?? data.kits?.[0]?.slice(-6)}` }, opts).catch(easypost)
  const doc = (await payload.create({
    collection: 'return-labels',
    data: { tenant, order: order.id, ...data, status: 'active', tracking: label.tracking, carrier: label.carrier, service: label.service, costCents: label.rateCents, mode: label.mode, labelUrl: label.labelUrl, shipmentId: label.shipmentId, hub: hub.id, addressKey: key, placeholderWeight: true } as never,
    ...sys,
    context: ctx(`return label (${data.kind})`),
  })) as unknown as LabelDoc
  // On every kit's trail it covers, so the custody history shows the label too.
  const kits = data.kits?.length ? data.kits : (await orderKits(payload, tenant, (await getKitOrder(payload, tenant, order.id)) as never)).kits.map((k) => k.id)
  for (const id of kits) await recordKitEvent(payload, {}, { id, tenant }, { type: 'label-printed', actor, source, order: order.id, hub: hub.id, details: { returnLabel: doc.id, tracking: label.tracking, kind: data.kind, box: data.box } })
  return doc
}

export type OrderLabels = { made: number; current: number; labels: { box: number | null; kind: string; tracking: string; labelUrl: string }[] }

/**
 * At packing: one return label per outbound box, to the hub's current address. Boxes that already have
 * a current label keep it (no second purchase); a label for an old address must be reprinted first.
 */
export async function makeOrderReturnLabels(payload: Payload, actor: User, tenant: string, orderId: string, opts: Opts = {}): Promise<OrderLabels> {
  const order = await getKitOrder(payload, tenant, orderId)
  if (order.kitFulfillment?.status === 'shipped' || order.kitFulfillment?.status === 'cancelled') throw new KitError('orderClosed', 'This order has already shipped or was cancelled.')
  const { kits, total } = await orderKits(payload, tenant, order)
  if (kits.length < total) throw new KitError('notPacked', `Pack all ${total} kits first (${kits.length} so far).`, { total, packed: kits.length })
  const hub = await hubFor(payload, tenant, opts)
  const { key } = hubLabel(hub)
  const existing = (await activeLabels(payload, order.id)).filter((l) => l.kind === 'box')
  if (existing.some((l) => l.addressKey !== key)) throw new KitError('staleLabel', 'Some of this order’s return labels are for the hub’s old address. Reprint them on Recalls and problems.')
  const byMail = returnsByMail(kits).length
  const boxes = byMail ? await boxCount(payload, tenant, byMail, order.kitFulfillment?.plan) : 0
  let made = 0
  for (let box = 1; box <= boxes; box++) {
    if (existing.some((l) => l.box === box)) continue
    existing.push(await buy(payload, actor, tenant, order, hub, key, { box, kind: 'box' }, opts, 'admin'))
    made++
  }
  return { made, current: existing.length - made, labels: existing.map((l) => ({ box: l.box ?? null, kind: l.kind, tracking: l.tracking ?? '', labelUrl: l.labelUrl ?? '' })) }
}

/** Kits that go back by post. One handed in at an event needs no label. */
export const returnsByMail = <K extends { returnInPerson?: string | null }>(kits: K[]) => kits.filter((k) => !k.returnInPerson?.trim())

/**
 * Active labels of orders not yet shipped that point at an older address of their hub: each label is checked
 * against its own hub (the site's default, or the one it was made for).
 */
export async function staleReturnLabels(payload: Payload, tenant: string) {
  const labels = (await payload.find({ collection: 'return-labels', where: { and: [{ tenant: { equals: tenant } }, { status: { equals: 'active' } }] }, sort: 'createdAt', pagination: false, ...sys })).docs as unknown as LabelDoc[]
  const keys = new Map<string, string | null>()
  const currentKey = async (hubId: string | null) => {
    const k = hubId ?? ''
    if (!keys.has(k)) {
      const hub = await hubFor(payload, tenant, { hub: hubId ?? undefined }).catch(() => null)
      let key: string | null = null
      try {
        key = hub ? hubLabel(hub).key : null
      } catch {
        key = null
      }
      keys.set(k, key)
    }
    return keys.get(k)!
  }
  const out: { id: string; order: string; box: number | null; tracking: string; createdAt: string; refundable: boolean }[] = []
  for (const l of labels) {
    const key = await currentKey(idOf(l.hub))
    if (!key || l.addressKey === key) continue
    const o = (await payload.findByID({ collection: 'orders', id: idOf(l.order)!, ...sys, disableErrors: true })) as { kitFulfillment?: { status?: string | null } | null } | null
    if (o && o.kitFulfillment?.status !== 'shipped') out.push({ id: l.id, order: idOf(l.order)!, box: l.box ?? null, tracking: l.tracking ?? '', createdAt: l.createdAt, refundable: refundable(l.createdAt) })
  }
  return out
}

async function replace(payload: Payload, label: LabelDoc, opts: Opts) {
  const refund = !label.shipmentId ? 'none' : refundable(label.createdAt) ? await refundLabel(label.shipmentId, opts).catch((e: unknown) => (e instanceof EasyPostError ? `refused: ${e.message}` : 'failed')) : 'too-old'
  await payload.update({ collection: 'return-labels', id: label.id, data: { status: 'replaced', refund } as never, ...sys, context: ctx('return label replaced') })
  return refund
}

/**
 * Reprint a label of an unshipped order for the hub's current address: ask EasyPost to refund the old
 * one (within USPS's 30 days; after that it's recorded as too old), then make the new one.
 */
export async function reprintReturnLabel(payload: Payload, actor: User, tenant: string, labelId: string, opts: Opts = {}) {
  const label = (await payload.findByID({ collection: 'return-labels', id: labelId, ...sys, disableErrors: true })) as unknown as (LabelDoc & { tenant?: unknown }) | null
  if (!label || idOf(label.tenant) !== tenant || label.status !== 'active') throw new KitError('noLabel', 'That return label isn’t here, or was already replaced.')
  const order = await getKitOrder(payload, tenant, idOf(label.order)!)
  if (order.kitFulfillment?.status === 'shipped') throw new KitError('notPackedNow', 'This order has shipped; the keeper can get a new label from their kits page.')
  // To the current address of the label's own hub.
  const hub = await hubFor(payload, tenant, { hub: opts.hub ?? idOf(label.hub) ?? undefined })
  const { key } = hubLabel(hub)
  if (label.addressKey === key) throw new KitError('labelCurrent', 'This label already has the hub’s current address.')
  // The new label first: if buying fails, the old one stays active and nothing is refunded.
  const made = await buy(payload, actor, tenant, order, hub, key, { box: label.box ?? null, kind: label.kind, kits: (label.kits ?? []).map((k) => idOf(k)!) }, opts, 'admin')
  const refund = await replace(payload, label, opts)
  return { refund, tracking: made.tracking ?? '', labelUrl: made.labelUrl ?? '' }
}

/**
 * The keeper's "Get your return label" for a kit of theirs: the order's current box label again at no
 * cost, or a new one if none points at the hub's current address (the old one is replaced). With
 * `extra`, one label of its own for this kit, to send it back early; asking again gives the same one.
 */
export async function customerReturnLabel(payload: Payload, user: User, tenant: string, code: string, input: { extra?: boolean } = {}, opts: Opts = {}) {
  const normalized = normalizeKitCode(code)
  const kit = (normalized ? await findKit(payload, tenant, normalized) : null) as KitDoc | null
  if (!kit || (user.id !== idOf(kit.buyer) && user.id !== idOf(kit.activatedBy))) throw new KitError('notYourKit', 'That kit isn’t one you’ve activated.')
  // An event date that was missed or canceled frees the kit for a mail return, in this one click.
  if (!returnsByMail([kit]).length && (await (await import('./eventReturns')).releaseForMail(payload, kit))) kit.returnInPerson = null
  if (!returnsByMail([kit]).length) throw new KitError('returnInPerson', `Kit ${kit.code} is being handed in at ${kit.returnInPerson}, so it doesn’t need a return label.`, { code: kit.code, event: kit.returnInPerson ?? '' })
  if (!['shipped', 'delivered', 'activated', 'sampled'].includes(kit.status)) throw new KitError('noReturnLabel', `Kit ${kit.code} is ${kit.status}, so it doesn’t need a return label now.`, { code: kit.code, status: kit.status })
  const orderId = idOf(kit.order)
  if (!orderId) throw new KitError('notSold', `Kit ${kit.code} wasn’t sold, so there’s nothing to replace.`, { code: kit.code })
  const hub = await returnHub(payload, tenant)
  const { key } = hubLabel(hub)
  const active = await activeLabels(payload, orderId)
  const mine = input.extra ? active.filter((l) => l.kind === 'extra' && (l.kits ?? []).some((k) => idOf(k) === kit.id)) : active.filter((l) => l.kind === 'box')
  const current = mine.find((l) => l.addressKey === key)
  if (current) return { result: 'current' as const, labelUrl: current.labelUrl ?? '', tracking: current.tracking ?? '' }
  // None for the current address: make a new one, then retire the stale one (refund if still possible).
  // In that order, so a failed purchase leaves the old label in place.
  const stale = mine[0]
  const made = await buy(payload, user, tenant, { id: orderId }, hub, key, input.extra ? { box: null, kind: 'extra', kits: [kit.id] } : { box: stale?.box ?? 1, kind: 'box' }, opts, 'customer')
  if (stale) await replace(payload, stale, opts)
  return { result: 'made' as const, labelUrl: made.labelUrl ?? '', tracking: made.tracking ?? '' }
}

/** Return-label spend with a production key, for reporting. */
export async function returnLabelSpend(payload: Payload, tenant: string) {
  const labels = (await payload.find({ collection: 'return-labels', where: { and: [{ tenant: { equals: tenant } }, { mode: { equals: 'production' } }] }, pagination: false, ...sys, select: { costCents: true, status: true, refund: true } })).docs as unknown as { costCents?: number | null; status: string; refund?: string | null }[]
  return labels.reduce(
    (t, l) => {
      t.labels++
      t.cents += l.costCents ?? 0
      // Retired without its money back (or a refund that can't come): lost postage.
      if (l.status !== 'active' && l.refund !== 'submitted' && l.refund !== 'refunded') t.lostCents += l.costCents ?? 0
      return t
    },
    { labels: 0, cents: 0, lostCents: 0 },
  )
}

// ---------------------------------------------------------------- cancelling unused labels

/** A label's refund, in the words staff see: requested, refunded, refused, too late, or failed (never hidden). */
export type RefundState = 'requested' | 'refunded' | 'refused' | 'too-late' | 'failed'
export function refundState(refund: string | null | undefined): RefundState | null {
  if (!refund || refund === 'none') return null
  if (refund === 'submitted') return 'requested'
  if (refund === 'refunded') return 'refunded'
  if (refund === 'too-old') return 'too-late'
  if (refund === 'rejected' || refund === 'not_applicable' || refund.startsWith('refused')) return 'refused'
  return 'failed'
}

/** A refusal or a "too late" is final; a failure (EasyPost unreachable, no key) can be tried again. */
const settled = (l: LabelDoc) => ['refused', 'too-late'].includes(refundState(l.refund) ?? '')

/**
 * Ask EasyPost to refund one unused label. USPS refunds only unscanned labels within 30 days of purchase:
 * past that nothing is asked and it's recorded as too late. A refusal (say, already scanned) keeps the label
 * usable and records EasyPost's words; only a requested refund retires the label.
 */
async function cancelLabel(payload: Payload, label: LabelDoc, opts: Opts, req?: Partial<PayloadRequest>): Promise<RefundState> {
  const save = (data: Record<string, unknown>) => payload.update({ collection: 'return-labels', id: label.id, data: data as never, ...sys, context: ctx('return label cancelled'), req })
  if (!refundable(label.createdAt)) {
    await save({ refund: 'too-old' })
    return 'too-late'
  }
  try {
    const status = label.shipmentId ? await refundLabel(label.shipmentId, opts) : 'not_applicable'
    const state = refundState(status)!
    await save(state === 'refused' ? { refund: status } : { status: 'cancelled', refund: status })
    return state
  } catch (error) {
    const refused = error instanceof EasyPostError && error.code !== 'NO_KEY' && error.status >= 400 && error.status < 500
    await save({ refund: `${refused ? 'refused' : 'failed'}: ${error instanceof Error ? error.message : String(error)}`.slice(0, 300) })
    return refused ? 'refused' : 'failed'
  }
}

export type CancelledLabel = { label: string; tracking: string; box: number | null; kind: string; result: RefundState }

/**
 * The return labels an order no longer needs once some of its kits come back in person: its box labels are
 * interchangeable, so it keeps as many as its kits going back by post need, and asks for the rest to be
 * refunded (the last boxes first); a keeper's extra label goes when its kit comes back in person. Labels
 * already refused or too late stay as they are.
 */
export async function cancelUnneededReturnLabels(payload: Payload, actor: User | null, tenant: string, orderId: string, opts: Opts = {}, req?: Partial<PayloadRequest>): Promise<CancelledLabel[]> {
  const order = await getKitOrder(payload, tenant, orderId, req)
  const { kits } = await orderKits(payload, tenant, order, req)
  const byMail = returnsByMail(kits)
  const needed = byMail.length ? await boxCount(payload, tenant, byMail.length) : 0
  const active = await activeLabels(payload, orderId, req)
  const boxes = active.filter((l) => l.kind === 'box').sort((a, b) => (b.box ?? 0) - (a.box ?? 0))
  const spare = Math.max(0, boxes.length - needed)
  const inPerson = new Set(kits.filter((k) => !returnsByMail([k]).length).map((k) => k.id))
  const toCancel = [
    ...boxes.filter((l) => !settled(l)).slice(0, spare),
    ...active.filter((l) => l.kind === 'extra' && !settled(l) && (l.kits ?? []).length > 0 && (l.kits ?? []).every((k) => inPerson.has(idOf(k)!))),
  ]
  const out: CancelledLabel[] = []
  for (const l of toCancel) {
    const result = await cancelLabel(payload, l, opts, req)
    out.push({ label: l.id, tracking: l.tracking ?? '', box: l.box ?? null, kind: l.kind, result })
    for (const k of kits.filter((k) => inPerson.has(k.id)))
      await recordKitEvent(payload, req ?? {}, k, { type: 'note', actor, source: actor ? 'admin' : 'system', order: orderId, note: `Return label ${l.tracking ?? ''} not needed (returned in person): refund ${result}.`, details: { returnLabel: l.id, refund: result } })
  }
  return out
}

/**
 * Staff on the order screen: mark the ticked kits (or all) as coming back in person, then cancel the labels
 * that frees. `where` names the event or hub.
 */
export async function cancelReturnLabels(payload: Payload, user: User, tenant: string, orderId: string, input: { kits: string[] | 'all'; where: string }, opts: Opts = {}) {
  if (!isKitStaff(user as never, tenant)) throw new KitError('notStaff', 'Only kit staff can do that.')
  const order = await getKitOrder(payload, tenant, orderId)
  const where = input.where.trim().slice(0, 200)
  if (!where) throw new KitError('returnWhere', 'Say where the kits come back: the event or the hub.')
  const { kits } = await orderKits(payload, tenant, order)
  const chosen = input.kits === 'all' ? kits : kits.filter((k) => (input.kits as string[]).includes(k.id) || (input.kits as string[]).includes(k.code))
  if (!chosen.length) throw new KitError('chooseKits', 'Tick the kits that come back in person.')
  for (const k of chosen)
    if (!k.returnInPerson?.trim())
      await payload.update({ collection: 'kits', id: k.id, data: { returnInPerson: where } as never, overrideAccess: false, user: { ...user, collection: 'users' } as never, context: { ...ctx('returns in person'), skipLabelCancel: true } })
  return cancelUnneededReturnLabels(payload, user, tenant, orderId, opts)
}

/** EasyPost's later answer to a refund we asked for: "requested" becomes refunded or refused. Other labels are left alone. */
export async function applyRefundEvent(payload: Payload, ev: { tracking: string; status: string }): Promise<'updated' | 'unknown-label' | 'unchanged'> {
  const label = (await payload.find({ collection: 'return-labels', where: { tracking: { equals: ev.tracking } }, limit: 1, ...sys })).docs[0] as unknown as LabelDoc | undefined
  if (!label) return applyOutboundRefundEvent(payload, ev)
  if (label.refund !== 'submitted' || ev.status === 'submitted') return 'unchanged'
  await payload.update({ collection: 'return-labels', id: label.id, data: { refund: ev.status } as never, ...sys, context: ctx('label refund answered') })
  return 'updated'
}

/** The same answer for an outbound label bought at order time (kept on its order). */
async function applyOutboundRefundEvent(payload: Payload, ev: { tracking: string; status: string }): Promise<'updated' | 'unknown-label' | 'unchanged'> {
  const order = (await payload.find({ collection: 'orders', where: { 'kitFulfillment.outboundLabels.tracking': { equals: ev.tracking } }, limit: 1, ...sys, select: { kitFulfillment: true } })).docs[0] as unknown as { id: string; kitFulfillment?: { outboundLabels?: { tracking?: string | null; refund?: string | null }[] | null } } | undefined
  const labels = order?.kitFulfillment?.outboundLabels ?? []
  const i = labels.findIndex((l) => l.tracking === ev.tracking)
  if (!order || i < 0) return 'unknown-label'
  if (labels[i]!.refund !== 'submitted' || ev.status === 'submitted') return 'unchanged'
  const next = labels.map((l, j) => (j === i ? { ...l, refund: ev.status } : l))
  await payload.update({ collection: 'orders', id: order.id, data: { kitFulfillment: { ...order.kitFulfillment, outboundLabels: next } } as never, ...sys, context: ctx('label refund answered') })
  return 'updated'
}
