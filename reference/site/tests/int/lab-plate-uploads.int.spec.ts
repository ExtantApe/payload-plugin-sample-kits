import { getPayload, type Payload } from 'payload'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import config from '@/payload.config'
import type { User } from '@/payload-types'
import { createLot, KitError } from '@/lib/kits/kits'
import { batchKit, createBatch } from '@/lib/kits/lab'
import { keepPlateFile, labUploadsFor, linkHeld, receiveSample, rejectHeld, uploadsForStaff, type SampleUpload } from '@/lib/kits/labUploads'
import { codeInName, parseQcCsv, parseWellName, plateOf, qcRowFor, qcSaysNoRead, sortDelivery } from '@/lib/kits/plateFiles'
import { matchResults, sha256Hex } from '@/lib/kits/results'
import { DEMO_CYTB } from '@/lib/kits/demoSequence'

import { makeFixture, newRun, removeFixture, type Fixture } from './biosecurityFixture'
import { madeUpPlate, madeUpPlateZip, madeUpWells, PLATE_NAME, type MadeUpWell } from './labPlate.fixtures'

/**
 * Plate uploads in the lab portal: a plate folder as the sequencer makes it
 * (per-well .ab1 and .seq named <Well>_<SampleName>_<date>_<time>, a QC report CSV and PDF, anything else), with the
 * kit code in Sample Name. Made-up plate (labPlate.fixtures.ts), made-up kit codes, made-up site (biosecurityFixture).
 * Gail is the Genomics lab's partner, Otto another lab's; Ann bought and activated the kits.
 */
let payload: Payload
let f: Fixture
const run = newRun('lp')
const LOT = String(100000 + ((Date.now() + 377) % 800000)).slice(0, 6)
const ctx = { disableRevalidate: true }
let hubOp: User
let gail: User
let otto: User
let lab: string
let otherLab: string
let batch: string
const codes: string[] = []
const animals: string[] = []
const as = (u: User) => ({ overrideAccess: false as const, user: { ...u, collection: 'users' as const } })
const code = (serial: number) => `${LOT}${String(serial).padStart(6, '0')}`
const kitErr = async (p: Promise<unknown>, expected: string) => {
  const error = await p.then(
    () => null,
    (e: unknown) => e,
  )
  expect(error, `expected KitError ${expected}`).toBeInstanceOf(KitError)
  expect((error as KitError).code).toBe(expected)
}
const kitOf = async (c: string) => (await payload.find({ collection: 'kits', where: { code: { equals: c } }, depth: 0, overrideAccess: true })).docs[0]!
const events = async (c: string, type: string) => (await payload.find({ collection: 'kit-events', where: { and: [{ kit: { equals: (await kitOf(c)).id } }, { type: { equals: type } }] }, depth: 0, overrideAccess: true })).docs
const fileCount = async () => (await payload.count({ collection: 'files', where: { tenant: { equals: f.site.id } }, overrideAccess: true })).totalDocs

/** One well from the made-up plate, as the portal sends it: its trace, its base calls and the plate's QC report. */
function wellUpload(wells: MadeUpWell[], well: string): SampleUpload {
  const files = madeUpPlate(wells)
  const byWell = files.filter((x) => parseWellName(x.path)?.well === well)
  const pick = (ext: string) => {
    const hit = byWell.find((x) => x.path.endsWith(ext))
    return hit ? { name: hit.path.split('/').pop()!, data: hit.data } : null
  }
  const csv = files.find((x) => x.path.endsWith('.csv'))!
  return { plate: PLATE_NAME, well, trace: pick('.ab1'), seq: pick('.seq'), qcCsv: new TextDecoder().decode(csv.data) }
}

beforeAll(async () => {
  payload = await getPayload({ config })
  const db = payload.db as unknown as { collections: Record<string, { ensureIndexes: () => Promise<void> }> }
  await Promise.all(['kit-lots', 'kits', 'kit-events', 'hubs', 'labs', 'lab-batches', 'lab-uploads'].map((c) => db.collections[c]!.ensureIndexes()))
  f = await makeFixture(payload, run)
  const user = (name: string, roles: string[]) =>
    payload.create({
      collection: 'users',
      data: { email: `${name}-${run}@example.org`, firstName: `Fixture ${name}`, lastName: `Q${name}${run}`, password: `pw-${run}-${name}-long`, status: 'active', tenants: [{ tenant: f.site.id, roles }], location: { country: 'US', postalCode: '85234' } } as never,
      context: ctx,
    }) as Promise<User>
  hubOp = await user('logistics', ['logistics'])
  gail = await user('gail', ['member', 'lab'])
  otto = await user('otto', ['member', 'lab'])
  lab = String((await payload.create({ collection: 'labs', data: { tenant: f.site.id, name: `Plate lab ${run}`, type: 'genomics', portalUsers: [gail.id], placeholder: true } as never, overrideAccess: true, context: ctx })).id)
  otherLab = String((await payload.create({ collection: 'labs', data: { tenant: f.site.id, name: `Other lab ${run}`, type: 'genomics', portalUsers: [otto.id], placeholder: true } as never, overrideAccess: true, context: ctx })).id)
  await payload.create({ collection: 'hubs', data: { tenant: f.site.id, name: `Hub ${run}`, operators: [hubOp.id], defaultReturn: true } as never, overrideAccess: true, context: ctx })
  await createLot(payload, hubOp, f.site.id, { lotNumber: LOT, model: 'R1160-1', expiresOn: '2099-01-01', firstSerial: 1, lastSerial: 8 })
  // Eight made-up kits, each activated by Ann for one of her animals and back at the hub.
  for (let i = 1; i <= 8; i++) {
    const animal = String((await payload.create({ collection: 'animals', data: { tenant: f.site.id, name: `Made-up Plate Tortoise ${i} ${run}`, group: f.annGroup } as never, ...as(f.ann) })).id)
    animals.push(animal)
    codes.push(code(i))
    await payload.db.updateOne({ collection: 'kits', where: { code: { equals: code(i) } }, data: { status: 'returned', animal, buyer: f.ann.id, activatedBy: f.ann.id } as never })
  }
  batch = String((await createBatch(payload, hubOp, f.site.id, { lab, size: 24 })).id)
  for (const c of codes) await batchKit(payload, hubOp, f.site.id, batch, c)
  await payload.update({ collection: 'lab-batches', id: batch, data: { status: 'received', shippedAt: new Date().toISOString() } as never, overrideAccess: true, context: ctx })
  await payload.db.updateMany({ collection: 'kits', where: { labBatch: { equals: batch } }, data: { status: 'at-lab' } as never })
}, 300_000)

afterAll(async () => {
  if (f) {
    const sites = [f.site.id, f.other.id]
    // Files through Payload first (removeFixture), then the rest by site: everything here is this run's.
    for (const collection of ['lab-uploads', 'samples', 'sequences', 'kit-events', 'kits', 'kit-lots', 'lab-batches', 'labs', 'hubs'] as const) await payload.db.collections[collection]?.deleteMany({ tenant: { $in: sites } } as never)
  }
  await removeFixture(payload, run)
})

describe('reading a plate as delivered', () => {
  it('reads well names, plate folders and both tables of the QC report', () => {
    expect(parseWellName('A1_275864000115_20261009_135423.ab1')).toMatchObject({ well: 'A1', sampleName: '275864000115', date: '20261009', time: '135423' })
    // Sample names may hold spaces and underscores; the well's zero is dropped.
    expect(parseWellName('E01_Made up_name_20261009_153921.seq')).toMatchObject({ well: 'E1', sampleName: 'Made up_name' })
    expect(parseWellName('275864000115.fasta')).toBeNull()
    // The run's date in a well name is never read as a kit code; the Sample Name is, spaces and all.
    expect(codeInName('A1_Made-up Pet_20261120_101500.ab1')).toBeNull()
    expect(codeInName('>E1_Made up 275864000115_20261120_101500.ab1')).toBe('275864000115')
    expect(codeInName('>275864000115 cytb')).toBe('275864000115')
    expect(plateOf(`${PLATE_NAME}/A1_x_20261120_101500.ab1`)).toBe(PLATE_NAME)
    expect(plateOf(`outer/${PLATE_NAME}/sub/A1.ab1`)).toBe(PLATE_NAME)
    expect(plateOf('A1.ab1')).toBeNull()
    const csv = new TextDecoder().decode(madeUpPlate(madeUpWells(['1', '2', '3'])).find((x) => x.path.endsWith('.csv'))!.data)
    const rows = parseQcCsv(csv)
    const c1 = qcRowFor(rows, { trace: 'C1_3_20261120_101502.ab1' })!
    expect(c1).toMatchObject({ well: 'C1', sampleName: '3', flag: 'CAUTION(orange)', traceScore: 5, crl: 0, cap: 3 })
    expect(c1.issues[0]).toMatch(/No sample was detected/)
    expect(qcRowFor(rows, { well: 'B1' })).toMatchObject({ traceScore: 22, issues: ['The average basecall quality value is below 30.'] })
    expect(qcRowFor(rows, { trace: 'A1_1_20261120_101500.ab1' })!.issues).toEqual([])
    // A CRL of 0 or a Trace Score under 10 is no usable read; missing scores never are.
    expect(qcSaysNoRead(c1)).toBe(true)
    expect(qcSaysNoRead({ crl: 17, traceScore: 6 })).toBe(true)
    expect(qcSaysNoRead({ crl: 380, traceScore: 22 })).toBe(false)
    expect(qcSaysNoRead(null)).toBe(false)
    expect(qcSaysNoRead({ crl: null, traceScore: null })).toBe(false)
  })

  it('pairs each well’s trace and base calls, and lists every other file, dropping none', () => {
    const files = madeUpPlate(madeUpWells(['1', '2', '3']))
    const extra = { path: `${PLATE_NAME}/A1_1_20261120_101500.scf`, size: 1 }
    const d = sortDelivery([...files.map((x) => ({ path: x.path, size: x.data.byteLength })), extra, { path: 'loose/275864000115.fasta', size: 9 }])
    expect(d.plates).toContain(PLATE_NAME)
    const wells = d.wells.filter((w) => w.plate === PLATE_NAME)
    expect(wells.map((w) => [w.well, w.sampleName, Boolean(w.trace), Boolean(w.seq)])).toEqual([
      ['A1', '1', true, true],
      ['B1', '2', true, true],
      ['C1', '3', true, true],
      ['D1', 'Made-up Nickname', true, true],
    ])
    expect(d.wells.find((w) => w.seq === 'loose/275864000115.fasta')).toMatchObject({ well: null, sampleName: '275864000115', trace: null })
    // The QC CSV and PDF are reports; the XML and the second trace format are extras. Everything is accounted for.
    expect(d.files.map((x) => [x.kind, x.path.split('/').pop()])).toEqual(
      expect.arrayContaining([
        ['report', `${PLATE_NAME}_QCReport_20261120_101500.csv`],
        ['report', `${PLATE_NAME}_QCReport_20261120_101500.pdf`],
        ['extra', 'run-settings.xml'],
        ['extra', 'A1_1_20261120_101500.scf'],
      ]),
    )
    const accounted = d.wells.flatMap((w) => [w.trace, w.seq]).filter(Boolean).length + d.files.length
    expect(accounted).toBe(files.length + 2)
    // The zip a lab sends holds the same folder.
    expect(madeUpPlateZip(madeUpWells(['1', '2', '3'])).byteLength).toBeGreaterThan(1000)
  })
})

describe('plate uploads', () => {
  it('previews each well: ready, failed for no usable read, or kept for staff when no kit matches', async () => {
    const wells = madeUpWells([codes[0]!, codes[1]!, codes[2]!])
    const items = ['A1', 'B1', 'C1', 'D1'].map((w) => {
      const u = wellUpload(wells, w)
      const qc = qcRowFor(parseQcCsv(u.qcCsv!), { trace: u.trace!.name })
      return { name: u.trace!.name, header: `>${u.trace!.name}`, sha256: sha256Hex(u.trace!.data), size: u.trace!.data.byteLength, sampleName: parseWellName(u.trace!.name)!.sampleName, qcSampleName: qc?.sampleName, qc }
    })
    const before = await fileCount()
    const m = await matchResults(payload, gail, f.site.id, lab, items)
    expect(m.map((x) => [x.code, x.outcome, x.reason ?? null])).toEqual([
      [codes[0], 'ready', null],
      [codes[1], 'ready', null],
      [codes[2], 'failed', null],
      [null, 'unmatched', 'noCode'],
    ])
    // A code only in the QC report's Sample Name is found too.
    expect((await matchResults(payload, gail, f.site.id, lab, [{ name: 'A1_well_20261120_101500.ab1', qcSampleName: codes[0] }]))[0]).toMatchObject({ code: codes[0], outcome: 'ready' })
    expect(await fileCount()).toBe(before)
  })

  it('keeps the QC report and any other plate file privately, once', async () => {
    const files = madeUpPlate(madeUpWells([codes[0]!, codes[1]!, codes[2]!]))
    for (const x of files.filter((y) => !parseWellName(y.path))) {
      const out = await keepPlateFile(payload, gail, f.site.id, lab, { plate: PLATE_NAME, file: { name: x.path.split('/').pop()!, data: x.data } })
      expect(out.result).toBe('kept')
    }
    const csv = files.find((x) => x.path.endsWith('.csv'))!
    expect((await keepPlateFile(payload, gail, f.site.id, lab, { plate: PLATE_NAME, file: { name: 'again.csv', data: csv.data } })).result).toBe('already')
    const kept = (await payload.find({ collection: 'lab-uploads', where: { and: [{ lab: { equals: lab } }, { outcome: { equals: 'kept' } }] }, depth: 1, overrideAccess: true })).docs
    expect(kept.map((r) => r.kind).sort()).toEqual(['extra', 'report', 'report'])
    for (const r of kept) expect(r.files).toEqual([expect.objectContaining({ visibility: 'private', scope: 'tenant' })])
    // A file over 4 MB is said, not stored.
    expect(await keepPlateFile(payload, gail, f.site.id, lab, { file: { name: 'big.pdf', data: new Uint8Array(4 * 1024 * 1024 + 1) } })).toMatchObject({ result: 'refused' })
  })

  it('saves a good well from its trace, with the QC report’s scores and issues on the result', async () => {
    const wells = madeUpWells([codes[0]!, codes[1]!, codes[2]!])
    const out = await receiveSample(payload, gail, f.site.id, lab, wellUpload(wells, 'A1'))
    expect(out).toMatchObject({ result: 'received', code: codes[0], rerun: false })
    const kit = await kitOf(codes[0]!)
    expect(kit.status).toBe('results-in')
    const sample = (await payload.find({ collection: 'samples' as never, where: { kit: { equals: kit.id } }, depth: 0, overrideAccess: true })).docs[0] as { id: string }
    const seq = (await payload.find({ collection: 'sequences' as never, where: { sample: { equals: sample.id } }, depth: 0, overrideAccess: true })).docs[0] as unknown as { recordId: string; trace?: { status: string }; residues: string }
    // Read from the trace, trimmed by quality; its record ID is the kit code, the Sample Name.
    expect(seq).toMatchObject({ recordId: codes[0], trace: { status: 'usable' }, residues: DEMO_CYTB })
    const [ev] = await events(codes[0]!, 'results-in')
    expect(ev!.details).toMatchObject({ plate: PLATE_NAME, well: 'A1', qc: { traceScore: 31, crl: 430 } })
    // Trace and base calls stored privately; the stored names never carry the lab's Sample Name.
    const row = (await payload.findByID({ collection: 'lab-uploads', id: (out as { upload: string }).upload, depth: 1, overrideAccess: true })) as unknown as { outcome: string; names: string[]; files: { filename: string; visibility: string; kind: string }[]; qc: { traceScore: number } }
    expect(row).toMatchObject({ outcome: 'received', qc: { traceScore: 31 } })
    expect(row.names).toEqual([expect.stringMatching(/^A1_.*\.ab1$/), expect.stringMatching(/^A1_.*\.seq$/)])
    expect(row.files.map((x) => [x.visibility, x.kind])).toEqual([
      ['private', 'genetic-data'],
      ['private', 'genetic-data'],
    ])
    // The same plate again changes nothing.
    expect(await receiveSample(payload, gail, f.site.id, lab, wellUpload(wells, 'A1'))).toEqual({ result: 'already', code: codes[0] })

    // B1's QC issue travels with it.
    const b = await receiveSample(payload, gail, f.site.id, lab, wellUpload(wells, 'B1'))
    expect(b).toMatchObject({ result: 'received', code: codes[1] })
    const rowB = await payload.findByID({ collection: 'lab-uploads', id: (b as { upload: string }).upload, depth: 0, overrideAccess: true })
    expect(rowB.qc).toMatchObject({ flag: 'CAUTION(orange)', issues: ['The average basecall quality value is below 30.'], traceScore: 22 })
  })

  it('records a well with no usable read as a failed sample the keeper and staff see', async () => {
    const wells = madeUpWells([codes[0]!, codes[1]!, codes[2]!])
    const out = await receiveSample(payload, gail, f.site.id, lab, wellUpload(wells, 'C1'))
    expect(out).toMatchObject({ result: 'failed', code: codes[2] })
    expect((out as { message: string }).message).toMatch(/^No usable read from the sequencer \(well C1, plate .*\): Trace Score 5, CRL 0\. No sample was detected/)
    // The keeper reads their kit as failed; the tracker words it plainly (kits.my.problem.failed).
    const mine = (await payload.find({ collection: 'kits', where: { code: { equals: codes[2] } }, depth: 0, ...as(f.ann) })).docs[0]!
    expect(mine.status).toBe('failed')
    const [ev] = await events(codes[2]!, 'failed')
    expect(ev).toMatchObject({ source: 'portal', details: { well: 'C1', qc: { crl: 0 } } })
    // Staff see it on Lab files.
    expect((await uploadsForStaff(payload, hubOp, f.site.id, ['failed'])).map((r) => r.code)).toEqual([codes[2]])
    // Nothing reached the sequence side for it.
    expect((await payload.count({ collection: 'samples' as never, where: { kit: { equals: (await kitOf(codes[2]!)).id } }, overrideAccess: true })).totalDocs).toBe(0)
  })

  it('treats a trace the sequence side judges failed as a failed sample, and a refused file as refused', async () => {
    // Good QC scores, but every base below the quality cutoff: the sequence side says the read failed.
    const poor: MadeUpWell[] = [{ well: 'E1', sampleName: codes[4]!, bases: DEMO_CYTB, quality: [...DEMO_CYTB].map(() => 2), traceScore: 30, crl: 400, time: '101504' }]
    expect(await receiveSample(payload, gail, f.site.id, lab, wellUpload(poor, 'E1'))).toMatchObject({ result: 'failed', code: codes[4] })
    expect((await kitOf(codes[4]!)).status).toBe('failed')
    // Base calls that aren't DNA, for a known kit: refused, recorded on the kit for staff and on the lab's list; nothing stored.
    const bad: MadeUpWell[] = [{ well: 'F1', sampleName: codes[5]!, bases: 'HELLOWORLD', traceScore: 30, crl: 400, time: '101505', noTrace: true }]
    const n = await fileCount()
    const out = await receiveSample(payload, gail, f.site.id, lab, wellUpload(bad, 'F1'))
    expect(out).toMatchObject({ result: 'refused', code: codes[5] })
    expect(await fileCount()).toBe(n)
    expect(await events(codes[5]!, 'result-refused')).toHaveLength(1)
    const row = await payload.findByID({ collection: 'lab-uploads', id: (out as { upload: string }).upload, depth: 0, overrideAccess: true })
    expect(row).toMatchObject({ outcome: 'refused', files: [] })
  })

  it('keeps a sample whose Sample Name isn’t a kit code privately, for staff only, once', async () => {
    const wells = madeUpWells([codes[0]!, codes[1]!, codes[2]!])
    const n = await fileCount()
    const out = await receiveSample(payload, gail, f.site.id, lab, wellUpload(wells, 'D1'))
    expect(out).toMatchObject({ result: 'held', code: null, reason: 'noCode' })
    expect(await fileCount()).toBe(n + 2)
    // Sending it again holds nothing new.
    expect(await receiveSample(payload, gail, f.site.id, lab, wellUpload(wells, 'D1'))).toMatchObject({ result: 'held', upload: (out as { upload: string }).upload })
    expect(await fileCount()).toBe(n + 2)
    const row = await payload.findByID({ collection: 'lab-uploads', id: (out as { upload: string }).upload, depth: 1, overrideAccess: true })
    expect(row).toMatchObject({ outcome: 'held', sampleName: 'Made-up Nickname', well: 'D1' })
    for (const x of row.files as { visibility: string; filename: string }[]) {
      expect(x.visibility).toBe('private')
      expect(x.filename).not.toMatch(/Nickname/)
    }
    // Through the API only kit staff read these rows: not the lab partner, not the keeper.
    await expect(payload.find({ collection: 'lab-uploads', where: { lab: { equals: lab } }, depth: 0, ...as(gail) })).rejects.toThrow(/not allowed/)
    await expect(payload.find({ collection: 'lab-uploads', where: { lab: { equals: lab } }, depth: 0, ...as(f.ann) })).rejects.toThrow(/not allowed/)
    expect((await payload.find({ collection: 'lab-uploads', where: { lab: { equals: lab } }, depth: 0, ...as(hubOp) })).totalDocs).toBeGreaterThan(0)
    // Nobody writes them through the API, staff included.
    await expect(payload.update({ collection: 'lab-uploads', id: row.id, data: { outcome: 'linked' } as never, ...as(hubOp) })).rejects.toThrow(/not allowed/)
    expect((await uploadsForStaff(payload, hubOp, f.site.id, ['held'])).map((r) => r.id)).toEqual([row.id])
    await kitErr(uploadsForStaff(payload, gail, f.site.id, ['held']), 'staffOnly')
    // The held files themselves: no results-in event names them, so the lab partner's file rule leaves them out.
    const heldIds = (row.files as { id: string }[]).map((x) => x.id)
    expect((await payload.find({ collection: 'files', where: { id: { in: heldIds } }, depth: 0, ...as(gail) })).totalDocs).toBe(0)
    expect((await payload.find({ collection: 'files', where: { id: { in: heldIds } }, depth: 0, ...as(f.ann) })).totalDocs).toBe(0)
  })

  it('shows the lab its own outcomes after a reload, and nothing of another lab’s or of keepers', async () => {
    const rows = await labUploadsFor(payload, gail, f.site.id, lab)
    const byWell = Object.fromEntries(rows.filter((r) => r.well).map((r) => [r.well, r.outcome]))
    expect(byWell).toMatchObject({ A1: 'received', B1: 'received', C1: 'failed', D1: 'held', E1: 'failed', F1: 'refused' })
    expect(rows.filter((r) => r.outcome === 'kept')).toHaveLength(3)
    expect(rows.find((r) => r.well === 'C1')).toMatchObject({ code: codes[2], crl: 0, qcIssues: [expect.stringMatching(/No sample was detected/)] })
    // Kit codes and the lab's own names only: never the keeper or the animal.
    const text = JSON.stringify(rows)
    expect(text).not.toContain(f.ann.email)
    expect(text).not.toContain('Plate Tortoise')
    for (const a of animals) expect(text).not.toContain(a)
    // Another lab's partner can't read this lab's list, and sees none of it on their own.
    await kitErr(labUploadsFor(payload, otto, f.site.id, lab), 'notLab')
    expect(await labUploadsFor(payload, otto, f.site.id, otherLab)).toEqual([])
    await kitErr(labUploadsFor(payload, f.ann, f.site.id, lab), 'notLab')
  })

  it('lets staff link a held sample to a kit, through the same checks, without the nickname reaching the sequence', async () => {
    const [held] = await uploadsForStaff(payload, hubOp, f.site.id, ['held'])
    const kept = ((await payload.findByID({ collection: 'lab-uploads', id: held!.id, depth: 0, overrideAccess: true })).files ?? []).map(String)
    // Only staff link, and only to a kit this lab was sent and still waiting.
    await kitErr(linkHeld(payload, gail, f.site.id, held!.id, codes[3]!), 'staffOnly')
    expect(await linkHeld(payload, hubOp, f.site.id, held!.id, '999999000001')).toMatchObject({ result: 'held', reason: 'notThisLab' })
    expect(await linkHeld(payload, hubOp, f.site.id, held!.id, codes[0]!)).toMatchObject({ result: 'received', code: codes[0], rerun: true })
    // That linked it; the next attempt finds nothing waiting.
    await kitErr(linkHeld(payload, hubOp, f.site.id, held!.id, codes[3]!), 'notHeld')
    const row = await payload.findByID({ collection: 'lab-uploads', id: held!.id, depth: 0, overrideAccess: true })
    expect(row).toMatchObject({ outcome: 'linked', review: { note: `Linked to kit ${codes[0]}` } })
    // The held copies are gone; the kit's own copies replace them.
    for (const id of kept) expect(await payload.findByID({ collection: 'files', id, depth: 0, overrideAccess: true, disableErrors: true })).toBeNull()
    // Handed on from the base calls with the header rewritten, so the record ID is the kit code, not the nickname.
    const sequences = (await payload.find({ collection: 'sequences' as never, where: { tenant: { equals: f.site.id } }, depth: 0, overrideAccess: true, pagination: false })).docs as unknown as { recordId: string }[]
    expect(sequences.map((s) => s.recordId).join(' ')).not.toMatch(/Nickname/)
  })

  it('lets staff set a held sample aside, deleting its files', async () => {
    const stray: MadeUpWell[] = [{ well: 'G1', sampleName: 'Another Made-up Pet', bases: DEMO_CYTB, traceScore: 30, crl: 400, time: '101506' }]
    const out = (await receiveSample(payload, gail, f.site.id, lab, wellUpload(stray, 'G1'))) as { upload: string }
    const files = ((await payload.findByID({ collection: 'lab-uploads', id: out.upload, depth: 0, overrideAccess: true })).files ?? []).map(String)
    expect(files).toHaveLength(2)
    await kitErr(rejectHeld(payload, gail, f.site.id, out.upload), 'staffOnly')
    await rejectHeld(payload, hubOp, f.site.id, out.upload, 'Not one of ours')
    for (const id of files) expect(await payload.findByID({ collection: 'files', id, depth: 0, overrideAccess: true, disableErrors: true })).toBeNull()
    expect(await payload.findByID({ collection: 'lab-uploads', id: out.upload, depth: 0, overrideAccess: true })).toMatchObject({ outcome: 'rejected', files: [], review: { note: 'Not one of ours' } })
    await kitErr(rejectHeld(payload, hubOp, f.site.id, out.upload), 'notHeld')
  })

  it('completes the batch once every kit has a result or a failed sample', async () => {
    expect((await payload.findByID({ collection: 'lab-batches', id: batch, depth: 0, overrideAccess: true })).status).toBe('received')
    // The rest of the plate: G1 to H1 with kit codes (F1's kit still needs a good file).
    const rest: MadeUpWell[] = [3, 5, 6, 7].map((i, n) => ({ well: `H${n + 1}`, sampleName: codes[i]!, bases: DEMO_CYTB, traceScore: 30, crl: 400, time: `10160${n}` }))
    for (const w of rest) expect(await receiveSample(payload, gail, f.site.id, lab, wellUpload(rest, w.well))).toMatchObject({ result: 'received' })
    expect((await payload.findByID({ collection: 'lab-batches', id: batch, depth: 0, overrideAccess: true })).status).toBe('complete')
  })
})
