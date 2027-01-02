import type { Payload } from 'payload'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import {
  addBuiltKit,
  boxUsage,
  createBatch,
  createLot,
  findKit,
  KitError,
  kittingOnBuild,
  ordersWithLabelProblems,
  recalledAwaitingReplacement,
  recordKitEvent,
  returnLabelSpend,
  unbatchKit,
} from '../src/index.js'
import { returnsPage, scanUnbatch, type ServerResult } from '../src/server/index.js'
import { reqAs } from '../src/testing.js'
import { person, startPayload, stopMongo, type Harness } from './harness.js'

// The staff-only functions, each called by someone who isn't kit staff of the site: nobody signed in, a signed-in
// person with no kit role, and kit staff of the other site. Each is refused, with nothing written and nothing of
// site A returned. Made-up people, lots, orders, labels and batches on made-up sites A and B.
type Person = Awaited<ReturnType<typeof person>>
let h: Harness
let payload: Payload
let staffA: Person, staffB: Person, buyer: Person, stranger: Person
let labA = '', labB = ''
let orderA = ''
let batchA = ''
let batchB = ''
const LOT = '848484'
const c = (n: number) => `${LOT}${String(n).padStart(6, '0')}`
const BATCHED = c(1)
const RECALLED = c(2)
const NEVER_BUILT = c(50)

const as = (u: Person | null) => reqAs(payload, u as never)
async function kitErr(p: Promise<unknown>, code: string): Promise<KitError> {
  const error = await p.then(
    () => null,
    (e: unknown) => e,
  )
  expect(error, `expected KitError ${code}`).toBeInstanceOf(KitError)
  expect((error as KitError).code).toBe(code)
  return error as KitError
}
function refused<T>(r: ServerResult<T>, code: string) {
  expect(r.ok, `expected refusal ${code}`).toBe(false)
  if (r.ok) throw new Error('unreachable')
  expect(r.error.code).toBe(code)
  // Nothing comes back with a refusal but the code and the words.
  expect(Object.keys(r).sort()).toEqual(['error', 'ok'])
  return r.error
}
const kitsWithCode = async (code: string) => (await payload.count({ collection: 'kits', where: { code: { equals: code } }, overrideAccess: true })).totalDocs
const eventsOf = async (code: string) => {
  const kit = (await payload.find({ collection: 'kits', where: { code: { equals: code } }, limit: 1, overrideAccess: true, depth: 0 })).docs[0]
  return (await payload.find({ collection: 'kit-events', where: { kit: { equals: kit!.id } }, sort: 'createdAt', pagination: false, overrideAccess: true, depth: 0 })).docs.map((e) => String((e as unknown as { type: string }).type))
}
const labBatchOf = async (code: string) => {
  const kit = (await payload.find({ collection: 'kits', where: { code: { equals: code } }, limit: 1, overrideAccess: true, depth: 0 })).docs[0] as { labBatch?: unknown } | undefined
  return kit?.labBatch ? String(kit.labBatch) : null
}

beforeAll(async () => {
  h = await startPayload()
  payload = h.payload
  staffA = await person(payload, 'A', 'staff')
  staffB = await person(payload, 'B', 'staff')
  buyer = await person(payload, 'A')
  stranger = await person(payload, 'A')
  const sys = { overrideAccess: true } as const
  labA = String((await payload.create({ collection: 'labs', data: { tenant: 'A', name: 'Made-up Lab' } as never, ...sys })).id)
  labB = String((await payload.create({ collection: 'labs', data: { tenant: 'B', name: 'Made-up Lab B' } as never, ...sys })).id)
  await createLot(await as(staffA), { lotNumber: LOT, expiresOn: '2099-01-01', firstSerial: 1, lastSerial: 3 })

  // A kit in an assembling batch, for unbatchKit.
  batchA = String((await createBatch(await as(staffA), { lab: labA, size: 2 })).id)
  batchB = String((await createBatch(await as(staffB), { lab: labB, size: 2 })).id)
  const batched = (await findKit(await as(staffA), BATCHED, 'A'))!
  await recordKitEvent(await as(staffA), batched, { type: 'batched', source: 'scan', labBatch: batchA, set: { labBatch: batchA } })

  // A sold kit from a recalled lot, waiting for its replacement.
  const recalled = (await findKit(await as(staffA), RECALLED, 'A'))!
  await recordKitEvent(await as(staffA), recalled, { type: 'recalled', set: { buyer: buyer.id } })

  // An order whose labels failed, with a box in its plan; a shipped lab batch with a box; a production return label.
  const now = new Date().toISOString()
  orderA = String(
    (
      await payload.create({
        collection: 'orders',
        data: {
          tenant: 'A',
          ref: 'made-up staff-only order',
          customer: buyer.id,
          kitLines: [{ kind: 'count', quantity: 1 }],
          kitFulfillment: { status: 'to-pack', plan: { boxes: [{ boxType: 'made-up-box', name: 'Made-up Box' }] }, labels: { state: 'failed', error: 'Made-up carrier refusal.', at: now } },
        } as never,
        ...sys,
      })
    ).id,
  )
  await payload.create({ collection: 'lab-batches', data: { tenant: 'A', number: 9001, size: 1, lab: labA, status: 'shipped', shippedAt: now, plan: { boxes: [{ boxType: 'made-up-box', name: 'Made-up Box' }] } } as never, ...sys })
  await payload.create({ collection: 'return-labels', data: { tenant: 'A', order: orderA, box: 1, kind: 'box', status: 'active', mode: 'production', costCents: 812, tracking: '9400100000000000000084' } as never, ...sys })
}, 120_000)

afterAll(async () => {
  await payload?.destroy()
  await stopMongo()
})

describe('staff-only functions, refused to everyone else', () => {
  it('has something for site A’s staff to see, so the refusals below aren’t empty by chance', async () => {
    const req = await as(staffA)
    expect((await ordersWithLabelProblems(req)).map((o) => o.id)).toEqual([orderA])
    expect(await boxUsage(req)).toEqual([{ boxType: 'made-up-box', name: 'Made-up Box', orders: 1, labBatches: 1, total: 2 }])
    expect((await recalledAwaitingReplacement(req)).map((k) => k.code)).toEqual([RECALLED])
    expect(await returnLabelSpend(req)).toEqual({ labels: 1, cents: 812, lostCents: 0 })
    expect(await labBatchOf(BATCHED)).toBe(batchA)
  })

  it('refuses the reports to anyone who isn’t kit staff, and gives another site’s staff none of site A’s rows', async () => {
    for (const who of [buyer, stranger, null]) {
      await kitErr(ordersWithLabelProblems(await as(who)), 'notStaff')
      await kitErr(boxUsage(await as(who)), 'notStaff')
      await kitErr(boxUsage(await as(who), { days: 3650 }), 'notStaff')
      await kitErr(recalledAwaitingReplacement(await as(who)), 'notStaff')
      await kitErr(returnLabelSpend(await as(who)), 'notStaff')
      // The page that shows two of them refuses the same way, with nothing but the refusal.
      refused(await returnsPage(await as(who)), 'notStaff')
    }
    const b = await as(staffB)
    expect(await ordersWithLabelProblems(b)).toEqual([])
    expect(await boxUsage(b, { days: 3650 })).toEqual([])
    expect(await recalledAwaitingReplacement(b)).toEqual([])
    expect(await returnLabelSpend(b)).toEqual({ labels: 0, cents: 0, lostCents: 0 })
  })

  it('refuses unbatchKit and its scan to anyone who isn’t kit staff of the batch’s site, and the kit stays in its batch', async () => {
    for (const who of [buyer, stranger, null]) {
      await kitErr(unbatchKit(await as(who), { batch: batchA, code: BATCHED }), 'notStaff')
      refused(await scanUnbatch(await as(who), { batch: batchA, code: BATCHED }), 'notStaff')
    }
    // Site B's staff can't see site A's batch, nor reach site A's kit from their own batch.
    await kitErr(unbatchKit(await as(staffB), { batch: batchA, code: BATCHED }), 'noBatch')
    refused(await scanUnbatch(await as(staffB), { batch: batchA, code: BATCHED }), 'noBatch')
    await kitErr(unbatchKit(await as(staffB), { batch: batchB, code: BATCHED }), 'notInBatch')
    expect(await labBatchOf(BATCHED)).toBe(batchA)
    expect(await eventsOf(BATCHED)).not.toContain('unbatched')
  })

  it('refuses addBuiltKit to anyone who isn’t kit staff of the lot’s site, and no kit is made', async () => {
    for (const who of [buyer, stranger, null]) await kitErr(addBuiltKit(await as(who), NEVER_BUILT), 'notStaff')
    // Site B's staff don't have site A's lot.
    await kitErr(addBuiltKit(await as(staffB), NEVER_BUILT), 'unknownLot')
    expect(await kitsWithCode(NEVER_BUILT)).toBe(0)
  })

  it('refuses a Kitting build by anyone who isn’t kit staff of the unit’s site, and no kit is made', async () => {
    const onBuild = kittingOnBuild({ recipeKey: 'sample-kit' })
    const recipe = { key: 'sample-kit' }
    const build = async (who: Person | null, scope: string | null) => onBuild({ payload, req: await as(who), unit: { externalId: NEVER_BUILT, scope }, recipe })
    // Signed in without a kit role: the build reaches addBuiltKit, which refuses.
    for (const who of [buyer, stranger]) await kitErr(build(who, 'A'), 'notStaff')
    // Nobody signed in: no site, so the build is refused before addBuiltKit.
    await kitErr(build(null, 'A'), 'wrongSite')
    // Site B's staff: refused for site A's unit, and for a unit of their own site with site A's lot.
    await kitErr(build(staffB, 'A'), 'wrongSite')
    await kitErr(build(staffB, 'B'), 'unknownLot')
    expect(await kitsWithCode(NEVER_BUILT)).toBe(0)
  })
})
