import type { Payload, PayloadRequest } from 'payload'

import { getUserTenantIDs, isPlatformAdmin, KIT_STAFF_ROLES } from '@/access/tenancy'
import { viewerLabs } from '@/lib/organizations/labs'
import { transaction } from '@/lib/animals/keepers'
import { externalSideEffectsEnabled } from '@/lib/sideEffects'
import type { User } from '@/payload-types'

import { normalizeKitCode } from './codes'
import { batchKindOf, kindOfKitTest, labHandles, type TestKind } from './labKinds'
import { ctx, findKit, idOf, KitError, one, read, recordKitEvent, sys, type KitDoc } from './kits'

/** Reads of collections without join fields, one query at a time (see kits.ts, not copied here). */
const plain = { ...sys, pagination: false } as const
import { planBoxes, type PackingPlan } from './packing'
import { CHECKABLE_IN } from './status'

/**
 * Kits come back to a hub, are checked in by scan, go into a lab
 * batch, and the batch ships to the lab with a notice (tracking number and kit list). The lab
 * confirms receipt in its portal. Every change is a kit event, in one transaction.
 */

type Req = Partial<PayloadRequest>
export type HubDoc = { id: string; name: string; tenant: unknown; operators?: unknown[] | null; defaultReturn?: boolean | null; active?: boolean | null; placeholder?: boolean | null }
export type LabDoc = {
  id: string
  name: string
  tenant: unknown
  /** Genomics, Pathogen or Both. Missing on labs made before the field: Genomics. */
  type?: string | null
  active?: boolean | null
  placeholder?: boolean | null
  batchSizes?: number[] | null
  fileNaming?: string | null
  portalUsers?: unknown[] | null
  contacts?: { name?: string | null; email: string; notices?: boolean | null }[] | null
}
export type BatchDoc = {
  id: string
  tenant: unknown
  title?: string | null
  number: number
  size: number
  lab: unknown
  /** Genomics or Pathogen. Missing on batches made before the field: Genomics. */
  testKind?: string | null
  hub?: unknown
  status: 'assembling' | 'shipped' | 'received' | 'complete' | 'cancelled'
  shippedAt?: string | null
  receivedAt?: string | null
  trackingNumbers?: string[] | null
  plan?: PackingPlan | null
  notice?: { delivery?: string | null; to?: string[] | null; subject?: string | null; text?: string | null; csv?: string | null; at?: string | null } | null
}

/** Marker names the sequence plugin uses for each kit test (crossing kits-lab-results). */
export const MARKER_OF: Record<string, string> = { 'cyt-b': 'cytb' }

// ---------------------------------------------------------------- who works where

/**
 * The hub a person works at on this site: the one listing them as an operator, else the site's
 * default return hub, else its first active hub. Site administrators work at the default one.
 */
export async function hubFor(payload: Payload, user: User, tenant: string, req?: Req): Promise<HubDoc | null> {
  const hubs = (await payload.find({ collection: 'hubs', where: { and: [{ tenant: { equals: tenant } }, { active: { not_equals: false } }] }, sort: 'createdAt', ...plain, req })).docs as unknown as HubDoc[]
  return hubs.find((h) => (h.operators ?? []).some((o) => idOf(o) === user.id)) ?? hubs.find((h) => h.defaultReturn) ?? hubs[0] ?? null
}

/** May this person use the lab portal for `lab`? Lab partners listed on it, and the site's kit staff (uploading for the lab). */
export function canUseLab(user: User | null | undefined, lab: Pick<LabDoc, 'tenant' | 'portalUsers'>): boolean {
  if (!user) return false
  if (isPlatformAdmin(user)) return true
  const tenant = idOf(lab.tenant) ?? ''
  if (getUserTenantIDs(user, KIT_STAFF_ROLES).includes(tenant)) return true
  return getUserTenantIDs(user, ['lab']).includes(tenant) && (lab.portalUsers ?? []).some((u) => idOf(u) === user.id)
}

/**
 * May this person do this kind of work for `lab`? The same people as `canUseLab`, and only while the lab is
 * set up for the kind. A lab set to Genomics has no pathogen work for anyone to do, staff included, and the reverse.
 */
export function canUseLabFor(user: User | null | undefined, lab: Pick<LabDoc, 'tenant' | 'portalUsers' | 'type'>, kind: TestKind | null | undefined): boolean {
  return labHandles(lab, kind) && canUseLab(user, lab)
}

/**
 * The labs this person may open the portal for, on this site. `readOnly` marks a lab they only look at, as a Viewer in
 * its organization: the page shows them no actions, and every action refuses them anyway (`canUseLab`).
 */
export async function labsFor(payload: Payload, user: User, tenant: string): Promise<(LabDoc & { readOnly: boolean })[]> {
  const labs = (await payload.find({ collection: 'labs', where: { tenant: { equals: tenant } }, sort: 'name', ...plain })).docs as unknown as LabDoc[]
  const viewing = new Set((await viewerLabs(payload, user, tenant)).map((l) => l.id))
  return labs.flatMap((l): (LabDoc & { readOnly: boolean })[] => (canUseLab(user, l) ? [{ ...l, readOnly: false }] : viewing.has(String(l.id)) ? [{ ...l, readOnly: true }] : []))
}

// ---------------------------------------------------------------- hub check-in

export type CheckInResult = { code: string; result: 'checked-in' | 'already'; hub: string; warnings: ('notSampled' | 'otherHub')[] }

/**
 * Check a returned kit in at the hub. Only kits a keeper activated can come back:
 * an unactivated kit has no animal, so it's refused and set aside. A kit that wasn't marked as
 * sampled, or that was meant for another hub, is accepted with a warning.
 */
export async function checkInKit(payload: Payload, user: User, tenant: string, input: string): Promise<CheckInResult> {
  const code = normalizeKitCode(input)
  if (!code) throw new KitError('notACode', 'That isn’t a kit code. Kit codes are the 8 to 20 digits under the barcode.')
  return transaction(payload, async (req) => {
    const hub = await hubFor(payload, user, tenant, req)
    if (!hub) throw new KitError('noHub', 'Add a hub in the admin first.')
    const kit = await findKit(payload, tenant, code, req)
    if (!kit) throw new KitError('unknownKit', `Kit ${code} isn’t in stock here. Receive it into stock first.`, { code })
    if (kit.status === 'returned') return { code, result: 'already' as const, hub: hub.name, warnings: [] }
    if (['in-stock', 'packed', 'shipped', 'delivered'].includes(kit.status))
      throw new KitError('notActivatedYet', `Kit ${code} was never activated, so it isn’t linked to an animal. Set it aside and contact the keeper.`, { code })
    if (!CHECKABLE_IN.includes(kit.status)) throw new KitError('cantCheckIn', `Kit ${code} can’t be checked in: it’s ${kit.status}.`, { code, status: kit.status })
    const warnings: CheckInResult['warnings'] = []
    if (kit.status === 'activated') warnings.push('notSampled')
    const meantFor = idOf((kit as KitDoc & { hub?: unknown }).hub)
    if (meantFor && meantFor !== hub.id) warnings.push('otherHub')
    await recordKitEvent(payload, req, kit, {
      type: 'returned',
      actor: user,
      source: 'scan',
      hub: hub.id,
      note: warnings.length ? warnings.join(', ') : undefined,
      set: { hub: hub.id },
    })
    return { code, result: 'checked-in' as const, hub: hub.name, warnings }
  })
}

// ---------------------------------------------------------------- lab batches

export async function getBatch(payload: Payload, tenant: string, batchId: string, req?: Req): Promise<BatchDoc> {
  if (!/^[a-f0-9]{24}$/.test(batchId)) throw new KitError('noBatch', 'That batch wasn’t found.')
  const batch = (await payload.findByID({ collection: 'lab-batches', id: batchId, ...one, disableErrors: true, req })) as unknown as BatchDoc | null
  if (!batch || idOf(batch.tenant) !== tenant) throw new KitError('noBatch', 'That batch wasn’t found.')
  return batch
}

export async function batchKits(payload: Payload, tenant: string, batchId: string, req?: Req) {
  return (await payload.find({ collection: 'kits', where: { and: [{ tenant: { equals: tenant } }, { labBatch: { equals: batchId } }] }, sort: 'code', ...read, req })).docs as unknown as (KitDoc & { test?: string | null; panel?: unknown })[]
}

export type PanelSummary = { name: string; targets: string[] }

/**
 * The pathogen panels these kits name, by id: the panel's name and what it tests for, for the lab's notice and portal.
 * Pathogen names only: nothing about keepers or animals.
 */
export async function panelsOf(payload: Payload, kits: { panel?: unknown }[], req?: Req): Promise<Map<string, PanelSummary>> {
  const ids = [...new Set(kits.map((k) => idOf(k.panel)).filter((p): p is string => Boolean(p)))]
  if (!ids.length) return new Map()
  const panels = (await payload.find({ collection: 'test-panels', where: { id: { in: ids } }, depth: 1, pagination: false, overrideAccess: true, select: { name: true, pathogens: true }, req })).docs as unknown as {
    id: string
    name: string
    pathogens?: ({ name?: string | null } | string)[] | null
  }[]
  return new Map(panels.map((p) => [String(p.id), { name: p.name, targets: (p.pathogens ?? []).map((x) => (typeof x === 'object' ? (x?.name ?? '') : '')).filter(Boolean) }]))
}

const batchTitle = (n: number, lab: string) => `Batch ${n} · ${lab}`

/**
 * A new, empty batch for a lab, at the person's hub. `size` defaults to the lab's smallest accepted size. `kind` is
 * Genomics unless given, and the lab has to be set up for it.
 */
export async function createBatch(payload: Payload, user: User, tenant: string, input: { lab: string; size?: number | null; kind?: TestKind }) {
  return transaction(payload, async (req) => {
    if (!/^[a-f0-9]{24}$/.test(input.lab)) throw new KitError('noLab', 'Choose a lab.')
    const lab = (await payload.findByID({ collection: 'labs', id: input.lab, ...sys, disableErrors: true, req })) as unknown as LabDoc | null
    if (!lab || idOf(lab.tenant) !== tenant || lab.active === false) throw new KitError('noLab', 'Choose a lab.')
    const kind: TestKind = input.kind ?? 'genomics'
    if (!labHandles(lab, kind)) throw new KitError(kind === 'pathogen' ? 'labNotPathogen' : 'labNotGenomics', kind === 'pathogen' ? 'This lab isn’t set up for pathogen tests.' : 'This lab isn’t set up for genomics tests.')
    const size = Number(input.size || Math.min(...(lab.batchSizes?.length ? lab.batchSizes : [24])))
    if (!Number.isInteger(size) || size < 1 || size > 500) throw new KitError('batchSize', 'A batch holds 1 to 500 kits.')
    const hub = await hubFor(payload, user, tenant, req)
    const last = (await payload.find({ collection: 'lab-batches', where: { tenant: { equals: tenant } }, sort: '-number', limit: 1, ...read, req })).docs[0] as unknown as BatchDoc | undefined
    const number = (last?.number ?? 0) + 1
    const batch = (await payload.create({
      collection: 'lab-batches',
      data: { tenant, number, title: batchTitle(number, lab.name), size, lab: lab.id, testKind: kind, hub: hub?.id ?? null, status: 'assembling' } as never,
      ...sys,
      context: ctx('lab batch started'),
      req,
    })) as unknown as BatchDoc
    return batch
  })
}

export type BatchScanResult = { code: string; count: number; size: number }

/** Scan a checked-in kit into a batch that's still being filled. */
export async function batchKit(payload: Payload, user: User, tenant: string, batchId: string, input: string): Promise<BatchScanResult> {
  const code = normalizeKitCode(input)
  if (!code) throw new KitError('notACode', 'That isn’t a kit code. Kit codes are the 8 to 20 digits under the barcode.')
  return transaction(payload, async (req) => {
    const batch = await getBatch(payload, tenant, batchId, req)
    if (batch.status !== 'assembling') throw new KitError('batchClosed', 'This batch has already shipped.')
    const kit = (await findKit(payload, tenant, code, req)) as (KitDoc & { labBatch?: unknown; test?: string | null }) | null
    if (!kit) throw new KitError('unknownKit', `Kit ${code} isn’t in stock here. Receive it into stock first.`, { code })
    if (idOf(kit.labBatch) === batch.id) throw new KitError('alreadyInBatch', `Kit ${code} is already in this batch.`, { code })
    if (kit.labBatch) throw new KitError('inOtherBatch', `Kit ${code} is already in another batch.`, { code })
    if (kit.status !== 'returned') throw new KitError('notCheckedIn', `Check kit ${code} in at the hub first: it’s ${kit.status}.`, { code, status: kit.status })
    // A batch holds one kind of test, so the lab it goes to only ever gets work it is set up for.
    const batchKind = batchKindOf(batch)
    if (!batchKind || kindOfKitTest(kit.test) !== batchKind) throw new KitError('kitKind', `Kit ${code} is a different kind of test from this batch.`, { code })
    // A pathogen kit tells the lab what to run through its panel; without one the lab couldn't know.
    if (batchKind === 'pathogen' && !idOf((kit as { panel?: unknown }).panel)) throw new KitError('noPanel', `Kit ${code} has no pathogen panel yet. Choose its panel first.`, { code })
    const count = (await batchKits(payload, tenant, batch.id, req)).length
    if (count >= batch.size) throw new KitError('batchFull', `This batch already has all ${batch.size} kits.`, { size: batch.size })
    // Claim the kit only if no other batch has it, so two people can't put one kit in two batches.
    const claimed = await payload.update({
      collection: 'kits',
      where: { and: [{ id: { equals: kit.id } }, { or: [{ labBatch: { exists: false } }, { labBatch: { equals: null } }] }] },
      data: { labBatch: batch.id } as never,
      ...sys,
      context: ctx('kit batched'),
      req,
    })
    if (claimed.docs.length !== 1) throw new KitError('inOtherBatch', `Kit ${code} is already in another batch.`, { code })
    await recordKitEvent(payload, req, kit, { type: 'batched', actor: user, source: 'scan', lab: idOf(batch.lab), labBatch: batch.id })
    return { code, count: count + 1, size: batch.size }
  })
}

/** Take a kit back out of a batch before it ships. */
export async function unbatchKit(payload: Payload, user: User, tenant: string, batchId: string, input: string) {
  const code = normalizeKitCode(input)
  if (!code) throw new KitError('notACode', 'That isn’t a kit code.')
  return transaction(payload, async (req) => {
    const batch = await getBatch(payload, tenant, batchId, req)
    if (batch.status !== 'assembling') throw new KitError('batchClosed', 'This batch has already shipped.')
    const kit = (await findKit(payload, tenant, code, req)) as (KitDoc & { labBatch?: unknown }) | null
    if (!kit || idOf(kit.labBatch) !== batch.id) throw new KitError('notInBatch', `Kit ${code} isn’t in this batch.`, { code })
    await recordKitEvent(payload, req, kit, { type: 'unbatched', actor: user, source: 'scan', labBatch: batch.id, set: { labBatch: null } })
    return { code }
  })
}

/**
 * The notice for the lab: plain text plus a CSV kit list. Kit codes and tests only: nothing about keepers or animals.
 * A pathogen batch lists each kit's panel and what it tests for, and says where results go.
 */
export function labNotice(input: {
  site: string
  lab: string
  batch: number
  shippedOn: string
  tracking: string[]
  kits: { code: string; test?: string | null; panel?: unknown }[]
  portal: string
  fileNaming?: string | null
  kind?: TestKind
  panels?: Map<string, PanelSummary>
}) {
  const pathogen = input.kind === 'pathogen'
  const subject = `${input.site}: batch ${input.batch} shipped, ${input.kits.length} samples, tracking ${input.tracking.join(', ')}`
  const panelOf = (k: { panel?: unknown }) => input.panels?.get(idOf(k.panel) ?? '') ?? null
  const csvCell = (v: string) => (/[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v)
  const text = [
    `Hello ${input.lab},`,
    '',
    `${pathogen ? 'Pathogen batch' : 'Batch'} ${input.batch} from ${input.site} shipped on ${input.shippedOn}.`,
    `Tracking: ${input.tracking.join(', ')}`,
    `Samples: ${input.kits.length}. The kit list is attached as a CSV and repeated below.`,
    '',
    ...input.kits.map((k) => {
      if (!pathogen) return `${k.code}  ${MARKER_OF[k.test ?? 'cyt-b'] ?? k.test ?? ''}`
      const p = panelOf(k)
      return `${k.code}  ${p ? `${p.name}: ${p.targets.join(', ')}` : 'panel not found'}`
    }),
    '',
    pathogen ? `Please confirm receipt and enter each kit’s results, with your PDF report, at ${input.portal}` : `Please confirm receipt and upload results at ${input.portal}`,
    pathogen
      ? 'Run each kit’s panel as listed. Keep the kit code as the sample ID on your report, so each result links to its kit.'
      : 'Type each kit code in Sample Name on the sequencer, so each well comes back named like A1_123456000115_<date>_<time>.ab1, and upload the plate folder as the sequencer makes it (zipped). Plain FASTA files named with the kit code work too.',
    ...(input.fileNaming?.trim() ? [`Also: ${input.fileNaming.trim()}`] : []),
    '',
    'Thank you.',
  ].join('\n')
  const csv = pathogen
    ? ['kit_code,panel,targets,batch', ...input.kits.map((k) => {
        const p = panelOf(k)
        return [k.code, csvCell(p?.name ?? ''), csvCell(p?.targets.join('; ') ?? ''), String(input.batch)].join(',')
      })].join('\n')
    : ['kit_code,marker,batch', ...input.kits.map((k) => `${k.code},${MARKER_OF[k.test ?? 'cyt-b'] ?? k.test ?? ''},${input.batch}`)].join('\n')
  return { subject, text, csv }
}

export type ShipBatchResult = { kits: number; delivery: 'sent' | 'not-sent-side-effects-off' | 'not-sent-test-addresses' | 'no-contacts' | 'failed' }

/**
 * Ship a batch to its lab: tracking numbers typed in. A size
 * the lab doesn't list needs `oddSizeOk`. The notice is stored on the batch; it's emailed only where
 * external side effects are on, after the batch is saved.
 */
export async function shipBatch(payload: Payload, user: User, tenant: string, batchId: string, input: { tracking: string[]; oddSizeOk?: boolean; origin: string }): Promise<ShipBatchResult> {
  const tracking = input.tracking.map((t) => t.replace(/\s/g, '').toUpperCase()).filter((t) => /^[A-Z0-9]{8,40}$/.test(t)).slice(0, 20)
  if (!tracking.length) throw new KitError('noTracking', 'Enter the tracking number from the label.')
  const result = await transaction(payload, async (req) => {
    const batch = await getBatch(payload, tenant, batchId, req)
    if (batch.status !== 'assembling') throw new KitError('batchClosed', 'This batch has already shipped.')
    const kits = await batchKits(payload, tenant, batch.id, req)
    if (!kits.length) throw new KitError('batchEmpty', 'Scan kits into the batch first.')
    const lab = (await payload.findByID({ collection: 'labs', id: idOf(batch.lab)!, ...sys, req })) as unknown as LabDoc
    // The lab's type may have changed since the batch was started: nothing ships to a lab that no longer takes this kind.
    if (!labHandles(lab, batchKindOf(batch))) throw new KitError('labKindChanged', 'This lab is no longer set up for this kind of test. Change the lab’s type, or start a new batch for another lab.')
    const sizes = lab.batchSizes ?? []
    if (sizes.length && !sizes.includes(kits.length) && !input.oddSizeOk)
      throw new KitError('oddSize', `The lab takes batches of ${sizes.join(', ')}; this one has ${kits.length}. Tick the box to ship it anyway.`, { sizes: sizes.join(', '), n: kits.length })
    const site = (await payload.findByID({ collection: 'tenants', id: tenant, ...sys, req })) as { name?: string }
    const boxTypes = (await payload.find({ collection: 'box-types', where: { and: [{ tenant: { equals: tenant } }, { active: { equals: true } }] }, ...plain, req })).docs.map((b) => ({
      id: String(b.id),
      name: String(b.name),
      kitsPerBox: Number(b.kitsPerBox),
      emptyWeightOz: (b as { emptyWeightOz?: number | null }).emptyWeightOz ?? null,
    }))
    const at = new Date().toISOString()
    const notice = labNotice({
      site: site.name ?? 'Example Site',
      lab: lab.name,
      batch: batch.number,
      shippedOn: at.slice(0, 10),
      tracking,
      kits,
      portal: `${input.origin.replace(/\/$/, '')}/lab`,
      fileNaming: lab.placeholder ? null : lab.fileNaming,
      kind: batchKindOf(batch) ?? 'genomics',
      panels: batchKindOf(batch) === 'pathogen' ? await panelsOf(payload, kits, req) : undefined,
    })
    const to = (lab.contacts ?? []).filter((c) => c.notices !== false && c.email).map((c) => c.email)
    const delivery: ShipBatchResult['delivery'] = !to.length ? 'no-contacts' : externalSideEffectsEnabled() ? 'sent' : 'not-sent-side-effects-off'
    for (const kit of kits) await recordKitEvent(payload, req, kit, { type: 'sent-to-lab', actor: user, lab: lab.id, labBatch: batch.id, details: { tracking } })
    await payload.update({
      collection: 'lab-batches',
      id: batch.id,
      data: { status: 'shipped', shippedAt: at, trackingNumbers: tracking, plan: planBoxes(kits.length, boxTypes), notice: { ...notice, to, delivery, at } } as never,
      ...sys,
      context: ctx('lab batch shipped'),
      req,
    })
    return { kits: kits.length, delivery, to, notice, batch: batch.id }
  })
  if (result.delivery === 'sent') {
    try {
      const sent = (await payload.sendEmail({ to: result.to, subject: result.notice.subject, text: result.notice.text, attachments: [{ filename: `batch-${batchId.slice(-6)}.csv`, content: result.notice.csv }] })) as { suppressed?: boolean } | undefined
      // The email guard drops mail to addresses that can't exist (.invalid, used by test data): say so, not "sent".
      if (sent?.suppressed) {
        await payload.update({ collection: 'lab-batches', id: batchId, data: { notice: { ...result.notice, to: result.to, delivery: 'not-sent-test-addresses', at: new Date().toISOString() } } as never, ...sys, context: ctx('lab notice suppressed') })
        return { kits: result.kits, delivery: 'not-sent-test-addresses' }
      }
    } catch (err) {
      payload.logger.error({ err, batch: batchId }, 'Lab notice failed to send')
      await payload.update({ collection: 'lab-batches', id: batchId, data: { notice: { ...result.notice, to: result.to, delivery: 'failed', at: new Date().toISOString() } } as never, ...sys, context: ctx('lab notice failed') })
      return { kits: result.kits, delivery: 'failed' }
    }
  }
  return { kits: result.kits, delivery: result.delivery }
}

/** The lab confirms a shipped batch arrived: its kits move to "at the lab". */
export async function confirmBatchReceived(payload: Payload, user: User, tenant: string, batchId: string) {
  return transaction(payload, async (req) => {
    const batch = await getBatch(payload, tenant, batchId, req)
    const lab = (await payload.findByID({ collection: 'labs', id: idOf(batch.lab)!, ...sys, req })) as unknown as LabDoc
    // One answer for "not your lab" and "not a kind your lab handles", so a refusal says nothing about the batch.
    if (!canUseLabFor(user, lab, batchKindOf(batch))) throw new KitError('notLab', 'Only this lab’s portal users can do this.')
    if (batch.status === 'received' || batch.status === 'complete') return { kits: 0, already: true }
    if (batch.status !== 'shipped') throw new KitError('batchNotShipped', 'This batch hasn’t shipped yet.')
    const kits = await batchKits(payload, tenant, batch.id, req)
    let moved = 0
    for (const kit of kits)
      if (kit.status === 'returned') {
        await recordKitEvent(payload, req, kit, { type: 'at-lab', actor: user, source: 'portal', lab: lab.id, labBatch: batch.id })
        moved++
      }
    await payload.update({ collection: 'lab-batches', id: batch.id, data: { status: 'received', receivedAt: new Date().toISOString() } as never, ...sys, context: ctx('lab batch received'), req })
    return { kits: moved, already: false }
  })
}
