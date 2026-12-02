import type { Payload } from 'payload'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import type { Tenant, User } from '@/payload-types'
import { PROGRESS_STEPS, progressOf, type KitStatus } from '@/lib/kits/status'

import { madeUpReleasePanel, NORTH, read as madeUpRead, SOUTH } from './labRelease.fixtures'

/**
 * The release path: approving a lineage result moves its kit through Analysis to Released
 * in the approval's transaction, and tells only the animal's keeper, or a young keeper's guardians. A rejected
 * result moves nothing and tells nobody. Made-up site, people, panel and sequences, all removed afterwards.
 *
 * Guardian links are behind GUARDIANS_ENABLED, turned on here before the config loads. Staff notices go to a
 * made-up staff inbox, and every email is caught here, never sent.
 */
process.env.GUARDIANS_ENABLED = 'true'
const inboxBefore = process.env.ACCOUNT_REQUESTS_NOTIFY
const STAFF = 'staff-inbox@example.org'
const mail: { to: string[]; subject: string; text: string }[] = []

let payload: Payload
let lib: {
  createLot: typeof import('@/lib/kits/kits').createLot
  releaseForApprovedResult: typeof import('@/lib/kits/release').releaseForApprovedResult
  registerSequence: typeof import('@/lib/kits/results').registerSequence
  importPanel: typeof import('@/lib/phylogeny/importPanel').importPanel
  sweepSequences: typeof import('@/lib/phylogeny/sweep').sweepSequences
}
const run = `rel${Date.now().toString(36)}`
const LOT = String(100000 + ((Date.now() + 911) % 800000)).slice(0, 6)
const ctx = { disableRevalidate: true }
let site: Tenant
let keeper: User
let buyer: User
let kid: User
let guardian: User
let otherKid: User
let otherGuardian: User
let loneKid: User
let earlier: User
let stranger: User
let genealogist: User
let labPartner: User
let hubOp: User
let labId: string
let taxonId: string
const kits: Record<'adult' | 'rejected' | 'young' | 'rollback' | 'lone', { code: string; id: string; animal: string }> = {} as never
const as = (u: User) => ({ overrideAccess: false as const, user: { ...u, collection: 'users' as const } })

const kitOf = async (code: string) => (await payload.find({ collection: 'kits', where: { code: { equals: code } }, depth: 0, overrideAccess: true })).docs[0]!
const eventTypes = async (kit: string) => (await payload.find({ collection: 'kit-events', where: { kit: { equals: kit } }, sort: 'createdAt', depth: 0, overrideAccess: true, pagination: false })).docs.map((e) => e.type)
const notices = async () =>
  (await payload.find({ collection: 'notifications' as never, where: { and: [{ tenant: { equals: site.id } }, { kind: { like: 'kit-result' } }] }, sort: 'createdAt', depth: 0, overrideAccess: true, pagination: false })).docs as unknown as {
    recipient: string
    kind: string
    params: Record<string, string>
    link?: string
  }[]
const resultFor = async (animal: string) => (await payload.find({ collection: 'assignments', where: { subject: { equals: animal } }, depth: 0, overrideAccess: true })).docs[0]!
const review = (animal: string, reviewStatus: 'approved' | 'rejected', by = genealogist) =>
  resultFor(animal).then((r) => payload.update({ collection: 'assignments', id: r.id, data: { reviewStatus } as never, ...as(by) }))

beforeAll(async () => {
  const { getPayload } = await import('payload')
  payload = await getPayload({ config: (await import('@/payload.config')).default })
  lib = {
    createLot: (await import('@/lib/kits/kits')).createLot,
    releaseForApprovedResult: (await import('@/lib/kits/release')).releaseForApprovedResult,
    registerSequence: (await import('@/lib/kits/results')).registerSequence,
    importPanel: (await import('@/lib/phylogeny/importPanel')).importPanel,
    sweepSequences: (await import('@/lib/phylogeny/sweep')).sweepSequences,
  }
  const db = payload.db as unknown as { collections: Record<string, { ensureIndexes: () => Promise<void> }> }
  await Promise.all(['kit-lots', 'kits', 'kit-events', 'hubs', 'labs', 'samples', 'sequences', 'panels', 'assignments', 'guardianships'].map((c) => db.collections[c]!.ensureIndexes()))
  site = (await payload.create({ collection: 'tenants', data: { name: run, slug: run, generateSlug: false, status: 'active', domains: [{ domain: `${run}.localhost`, canonical: true }] } as never, context: ctx })) as Tenant
  const user = (name: string, roles: string[], extra: object = {}) =>
    payload.create({
      collection: 'users',
      data: { email: `${name}-${run}@example.org`, firstName: `Fixture ${name}`, lastName: `Q${name}${run}`, password: `pw-${run}-${name}-long`, status: 'active', tenants: [{ tenant: site.id, roles }], location: { country: 'US', postalCode: '85234' }, ...extra } as never,
      context: ctx,
    }) as Promise<User>
  keeper = await user('keeper', ['member'])
  buyer = await user('buyer', ['member'])
  kid = await user('kid', ['member'], { minorUntil: '2099-01', lastName: undefined })
  guardian = await user('guardian', ['member'], { ageChecked: 'adult' })
  stranger = await user('stranger', ['member'])
  otherKid = await user('otherkid', ['member'], { minorUntil: '2099-01', lastName: undefined })
  otherGuardian = await user('otherguardian', ['member'], { ageChecked: 'adult' })
  // A young keeper with no guardian linked.
  loneKid = await user('lonekid', ['member'], { minorUntil: '2099-01', lastName: undefined })
  earlier = await user('earlier', ['member'])
  genealogist = await user('genealogist', ['genealogist'])
  labPartner = await user('labpartner', ['member', 'lab'])
  hubOp = await user('logistics', ['logistics'])
  await payload.create({ collection: 'guardianships' as never, data: { guardian: guardian.id, minor: kid.id, status: 'active', startedAt: new Date().toISOString(), madeBy: guardian.id } as never, overrideAccess: true })
  // Another family: a guardian of another young keeper, who was once linked to this kid and isn't any more.
  await payload.create({ collection: 'guardianships' as never, data: { guardian: otherGuardian.id, minor: otherKid.id, status: 'active', startedAt: new Date().toISOString(), madeBy: otherGuardian.id } as never, overrideAccess: true })
  await payload.create({ collection: 'guardianships' as never, data: { guardian: otherGuardian.id, minor: kid.id, status: 'ended', startedAt: '2026-01-01T00:00:00.000Z', endedAt: '2026-02-01T00:00:00.000Z', madeBy: otherGuardian.id } as never, overrideAccess: true })

  const source = (await payload.create({ collection: 'sources', data: { scope: 'platform', name: `Release test ${run}`, key: run, type: 'research', provides: ['taxonomy'] } as never })) as { id: string }
  const release = (await payload.create({ collection: 'source-releases', data: { source: source.id, key: run, version: '1' } as never })) as { id: string }
  taxonId = String((await payload.create({ collection: 'taxa', data: { name: `Chelonoidis ${run}`, rank: 'species', status: 'accepted', sourceKey: `${run}-sp`, sourceRelease: release.id } as never, context: { ...ctx, audit: false } })).id)
  const { panel, fasta } = madeUpReleasePanel(`made-up-release-${run}`, run)
  await lib.importPanel(payload, { panel, fasta, taxon: taxonId, showExploratory: true })

  labId = String((await payload.create({ collection: 'labs', data: { tenant: site.id, name: `Release lab ${run}`, type: 'genomics', portalUsers: [labPartner.id], placeholder: true } as never, overrideAccess: true, context: ctx })).id)
  await payload.create({ collection: 'hubs', data: { tenant: site.id, name: `Hub ${run}`, operators: [hubOp.id], defaultReturn: true } as never, overrideAccess: true, context: ctx })
  await lib.createLot(payload, hubOp, site.id, { lotNumber: LOT, model: 'R1160-1', expiresOn: '2099-01-01', firstSerial: 1, lastSerial: 5 })

  // Three made-up kits with a result in: two for the adult keeper's animals (one bought by someone else), one for a
  // young keeper's animal. Each lab file is registered as the portal does, then swept into a pending result.
  const plan: ['adult' | 'rejected' | 'young' | 'rollback' | 'lone', User, User, number[]][] = [
    ['adult', keeper, buyer, NORTH],
    ['rejected', keeper, keeper, SOUTH],
    ['young', kid, kid, NORTH],
    ['rollback', stranger, stranger, SOUTH],
    ['lone', loneKid, loneKid, NORTH],
  ]
  for (const [i, [key, owner, payer, lineage]] of plan.entries()) {
    const group = String((await payload.create({ collection: 'animal-groups', data: { tenant: site.id, taxon: taxonId } as never, ...as(owner) })).id)
    const animal = String((await payload.create({ collection: 'animals', data: { tenant: site.id, name: `Made-up Shelly ${key}`, group, visibility: 'private' } as never, ...as(owner) })).id)
    const code = `${LOT}${String(i + 1).padStart(6, '0')}`
    await payload.db.updateOne({ collection: 'kits', where: { code: { equals: code } }, data: { status: 'results-in', animal, buyer: payer.id, activatedBy: owner.id } as never })
    const kit = String((await kitOf(code)).id)
    const text = `>${code} made-up read\n${madeUpRead(lineage)}\n`
    const file = (await payload.create({
      collection: 'files',
      data: { scope: 'tenant', tenant: site.id, kind: 'genetic-data', visibility: 'private' } as never,
      file: { data: Buffer.from(text), mimetype: 'text/plain', name: `${run}-${key}.fasta`, size: Buffer.byteLength(text) },
      context: ctx,
    })) as unknown as { id: string; checksum: string }
    await lib.registerSequence(payload, { tenant: String(site.id), animal, kit, lab: labId, file: String(file.id), sha256: file.checksum, text, marker: 'cytb' })
    kits[key] = { code, id: kit, animal }
  }
  await lib.sweepSequences(payload)
  process.env.ACCOUNT_REQUESTS_NOTIFY = STAFF
  vi.spyOn(payload, 'sendEmail').mockImplementation(async (m: unknown) => {
    const msg = m as { to: string | string[]; subject: string; text: string }
    mail.push({ to: Array.isArray(msg.to) ? msg.to : [msg.to], subject: msg.subject, text: msg.text })
    return {} as never
  })
}, 300_000)

afterAll(async () => {
  delete process.env.GUARDIANS_ENABLED
  if (inboxBefore === undefined) delete process.env.ACCOUNT_REQUESTS_NOTIFY
  else process.env.ACCOUNT_REQUESTS_NOTIFY = inboxBefore
  vi.restoreAllMocks()
  if (!payload || !site) return
  const people = [keeper, buyer, kid, guardian, otherKid, otherGuardian, loneKid, earlier, stranger, genealogist, labPartner, hubOp].filter(Boolean).map((u) => u.id)
  await payload.db.collections['guardianships']?.deleteMany({ $or: [{ guardian: { $in: people } }, { minor: { $in: people } }] } as never)
  await payload.db.collections['notifications']?.deleteMany({ recipient: { $in: people } } as never)
  for (const collection of ['assignments', 'samples', 'sequences', 'kit-events', 'kits', 'kit-lots', 'labs', 'hubs', 'animals', 'animal-groups'] as const) await payload.db.collections[collection]?.deleteMany({ tenant: site.id } as never)
  await payload.delete({ collection: 'files', where: { tenant: { equals: site.id } }, overrideAccess: true, context: ctx }).catch(() => undefined)
  const panels = (await payload.find({ collection: 'panels', where: { key: { equals: `made-up-release-${run}` } }, depth: 0, overrideAccess: true })).docs
  for (const p of panels) {
    // The panel's stored artifact (a platform file) goes through Payload, so its file on disk goes too.
    const artifact = (p as { artifact?: unknown }).artifact
    if (artifact) await payload.delete({ collection: 'files', id: String(typeof artifact === 'object' ? (artifact as { id: unknown }).id : artifact), overrideAccess: true, context: ctx }).catch(() => undefined)
    await payload.db.collections['panels']?.deleteMany({ _id: p.id } as never)
  }
  await payload.delete({ collection: 'users', where: { id: { in: people } }, overrideAccess: true, context: ctx }).catch(() => undefined)
  await payload.delete({ collection: 'taxa', where: { sourceKey: { equals: `${run}-sp` } }, overrideAccess: true, context: { ...ctx, audit: false } }).catch(() => undefined)
  await payload.delete({ collection: 'source-releases', where: { key: { equals: run } }, overrideAccess: true }).catch(() => undefined)
  await payload.delete({ collection: 'sources', where: { key: { equals: run } }, overrideAccess: true }).catch(() => undefined)
  await payload.delete({ collection: 'tenants', id: site.id, context: ctx }).catch(() => undefined)
}, 120_000)

describe('releasing a kit when its lineage result is approved', () => {
  it('rolls the approval back when the kit can’t be released, so a result is never shown with the kit still at the lab', async () => {
    const realCreate = payload.create.bind(payload)
    payload.create = ((args: { collection: string }) => {
      if (args.collection === 'kit-events') throw new Error('Made-up failure writing the kit event')
      return realCreate(args as never)
    }) as typeof payload.create
    try {
      await expect(review(kits.rollback.animal, 'approved')).rejects.toThrow(/Made-up failure/)
    } finally {
      payload.create = realCreate as typeof payload.create
    }
    expect((await resultFor(kits.rollback.animal)).reviewStatus).toBe('pending')
    expect((await kitOf(kits.rollback.code)).status).toBe('results-in')
    expect(await notices()).toEqual([])
  })

  it('waits at Results in, telling nobody, while the result waits for review', async () => {
    for (const k of Object.values(kits)) {
      expect((await kitOf(k.code)).status).toBe('results-in')
      expect((await resultFor(k.animal)).reviewStatus).toBe('pending')
    }
    expect(await notices()).toEqual([])
  })

  it('moves the kit through Analysis to Released on approval, and tells only the keeper', async () => {
    const before = await eventTypes(kits.adult.id)
    await review(kits.adult.animal, 'approved')
    const kit = await kitOf(kits.adult.code)
    expect(kit.status).toBe('released')
    expect((await eventTypes(kits.adult.id)).slice(before.length)).toEqual(['analysis', 'released'])
    const sent = await notices()
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({ recipient: String(keeper.id), kind: 'kit-result-released', params: { animal: 'Made-up Shelly adult' }, link: `/animals/${kits.adult.animal}/lineage` })
    // Not the buyer, the reviewer, the lab or anyone else; and no lab is named in it.
    for (const u of [buyer, genealogist, labPartner, stranger, kid, guardian]) expect(sent.some((n) => String(n.recipient) === String(u.id)), u.email).toBe(false)
    expect(JSON.stringify(sent[0]!.params)).not.toContain('Release lab')
  })

  it("shows Released on the keeper's and the buyer's tracker, read as them", async () => {
    for (const u of [keeper, buyer]) {
      const mine = (await payload.find({ collection: 'kits', where: { code: { equals: kits.adult.code } }, depth: 0, ...as(u) })).docs[0]!
      expect(mine.status).toBe('released')
      expect(PROGRESS_STEPS[progressOf(mine.status as KitStatus).step]).toBe('results')
    }
  })

  it('leaves a kit where it was when its result is rejected, and tells nobody', async () => {
    const before = await eventTypes(kits.rejected.id)
    const count = (await notices()).length
    await review(kits.rejected.animal, 'rejected')
    expect((await kitOf(kits.rejected.code)).status).toBe('results-in')
    expect(await eventTypes(kits.rejected.id)).toEqual(before)
    expect(await notices()).toHaveLength(count)
  })

  it("tells a young keeper's guardian, and not the young keeper, when their animal's result is approved", async () => {
    const count = (await notices()).length
    await review(kits.young.animal, 'approved')
    expect((await kitOf(kits.young.code)).status).toBe('released')
    const sent = (await notices()).slice(count)
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({ recipient: String(guardian.id), kind: 'kit-result-released-guardian', link: `/animals/${kits.young.animal}/lineage` })
    expect((await notices()).some((n) => String(n.recipient) === String(kid.id))).toBe(false)
  })

  it("tells the site's staff, and nobody else, when a young keeper with no guardian has a result approved", async () => {
    const count = (await notices()).length
    const mailBefore = mail.length
    await review(kits.lone.animal, 'approved')
    expect((await kitOf(kits.lone.code)).status).toBe('released')
    // No notice to anyone: not the young keeper, and there is no guardian to tell.
    expect((await notices()).slice(count)).toEqual([])
    const staff = mail.slice(mailBefore).filter((m) => m.to.includes(STAFF))
    expect(staff).toHaveLength(1)
    expect(staff[0]!.subject).toBe('A young keeper’s result needs a guardian')
    expect(staff[0]!.text).toContain('Made-up Shelly lone')
    expect(staff[0]!.text).toContain(`/admin/collections/users/${loneKid.id}`)
    // It names the animal only: never the young person or their address.
    expect(staff[0]!.text).not.toContain('Fixture lonekid')
    expect(staff[0]!.text).not.toContain(loneKid.email)
    // A young keeper with a guardian, approved earlier, sent staff nothing.
    expect(mail.filter((m) => m.subject === 'A young keeper’s result needs a guardian')).toHaveLength(1)
  })

  it('releases once: a second call or a withdrawal moves nothing and tells nobody again', async () => {
    const count = (await notices()).length
    const events = await eventTypes(kits.adult.id)
    const result = await resultFor(kits.adult.animal)
    expect(await lib.releaseForApprovedResult(payload, result as never, {})).toEqual({ released: false, why: 'not-ready', kit: kits.adult.id })
    await payload.update({ collection: 'assignments', id: result.id, data: { reviewStatus: 'withdrawn' } as never, ...as(genealogist) })
    expect(await eventTypes(kits.adult.id)).toEqual(events)
    expect(await notices()).toHaveLength(count)
  })
})
