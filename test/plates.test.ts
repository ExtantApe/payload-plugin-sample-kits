import { handleEndpoints, type Payload } from 'payload'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import {
  activateKit,
  batchKit,
  checkInKit,
  codeInName,
  createBatch,
  createLot,
  fastaProblem,
  findKit,
  hashSecret,
  isQcReport,
  keepPlateFile,
  KitError,
  LAB_UPLOAD_INDEX,
  labUploads,
  labUploadsForStaff,
  matchResults,
  parseQcCsv,
  parseWellName,
  plateOf,
  qcRowFor,
  qcSaysNoRead,
  receiveSample,
  recordKitEvent,
  sampleKits,
  shipBatch,
  sortDelivery,
  type ResultFile,
  type SampleKitsOptions,
} from '../src/index.js'
import { labPage, previewResultFiles, submitPlateFile, submitSample, type ServerResult } from '../src/server/index.js'
import { fakeAccess, fakeSubjects, reqAs } from '../src/testing.js'
import { person, startPayload, stopMongo, type Harness } from './harness.js'

// Plate deliveries. Made-up people, labs, kits, plates and files on two made-up sites, A and B. "Storage" is the
// harness's small `files` collection, written through the request so a rollback takes it back too.
type Person = Awaited<ReturnType<typeof person>>
type Doc = Record<string, any>
let h: Harness
let payload: Payload
let plain: Payload
let staffA: Person, adminA: Person, maintainerA: Person, keeper: Person, stranger: Person, labUser: Person, otherLabUser: Person, revoked: Person, staffB: Person, labUserB: Person
let labA = '', labA2 = '', labB = ''
const LOT = '737373'
const c = (n: number) => `${LOT}${String(n).padStart(6, '0')}`
let serial = 0
const kept: { kind: string; names: string[]; kit: string | null; kitFields: string[]; plate: string | null }[] = []
const accepted: ResultFile[] = []
const flags = { keepThrows: false, keepLies: false, acceptThrows: false }
const PLATE = 'Plate_20261120_MadeUp'

const as = (u: Person | null, p: Payload = payload) => reqAs(p, u as never)
const bytes = (text: string) => new TextEncoder().encode(text)
const seqFile = (name: string, body = 'ACGTACGTACGTNNACGT', header = name) => ({ name, data: bytes(`>${header}\n${body}\n`) })
const traceFile = (name: string, body = 'made-up trace bytes') => ({ name, data: bytes(`ABIF ${name} ${body}`) })
/** A well's name as a sequencer writes it. */
const wellStem = (well: string, sample: string) => `${well}_${sample}_20261120_101500`
const qcCsv = (rows: { file: string; sample: string; well: string; score: number; crl: number; issue?: string }[]) =>
  [
    'Sample File Name,QC,Issues',
    ...rows.filter((r) => r.issue).map((r) => `${r.file},CAUTION(made-up),"${r.issue}"`),
    '',
    'Sample File Name,Sample Name,Well ID,Cap#,Median PUP,Trace Score,CRL,Signal Strength',
    ...rows.map((r) => `${r.file},${r.sample},${r.well},3,12.5,${r.score},${r.crl},800`),
  ].join('\r\n')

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
}
const sys = { overrideAccess: true, depth: 0 } as const
const kit = async (code: string) => (await findKit(await as(staffA), code, 'A'))!
const uploadRows = async (p: Payload = payload) => (await p.find({ collection: 'lab-uploads', limit: 500, sort: 'createdAt', ...sys })).docs as unknown as Doc[]
const eventsOf = async (code: string) => (await payload.find({ collection: 'kit-events', where: { kit: { equals: (await kit(code)).id } }, sort: 'createdAt', limit: 100, ...sys })).docs as unknown as Doc[]
const storedFiles = async () => (await payload.count({ collection: 'files', overrideAccess: true })).totalDocs
/** Everything a sample can write, counted, to prove a refusal wrote nothing. */
const footprint = async () => ({ rows: (await uploadRows()).length, files: await storedFiles(), events: (await payload.count({ collection: 'kit-events', overrideAccess: true })).totalDocs, kept: kept.length, accepted: accepted.length })

/** A kit the keeper activated and sampled, checked in at the hub. */
async function returnedKit() {
  const code = c(++serial)
  const req = await as(staffA)
  await recordKitEvent(req, await kit(code), { type: 'activated', set: { activatedBy: keeper.id, activatedAt: new Date().toISOString(), subjectKind: 'animal', subjectId: 's1' } })
  await recordKitEvent(req, await kit(code), { type: 'sampled' })
  await checkInKit(req, { code })
  return code
}
async function shippedBatch(codes: string[], lab = labA) {
  const batch = await createBatch(await as(staffA), { lab, size: codes.length })
  for (const code of codes) await batchKit(await as(staffA), { batch: String(batch.id), code })
  await shipBatch(await as(staffA), { batch: String(batch.id), tracking: ['9400100000000000000077'], oddSizeOk: true })
  return String(batch.id)
}
const batchStatus = async (id: string) => ((await payload.findByID({ collection: 'lab-batches', id, ...sys })) as Doc).status

const options = (o: SampleKitsOptions): SampleKitsOptions => ({
  ...o,
  // A lab user is one of the site's people whose lab role hasn't been taken away (made up: `revoked` has lost it).
  scope: { ...o.scope!, isLabUser: (req, lab) => (req.user as { site?: string } | null)?.site === (lab as { tenant?: string }).tenant && String(req.user?.id) !== String(revoked?.id) },
  results: {
    check: fastaProblem,
    // The made-up site: stores what it's given and reads nothing. Words in a file stand in for what a real reader finds.
    accept: async ({ kit, file, req }) => {
      if (flags.acceptThrows) throw new Error('made-up results failure')
      accepted.push(file)
      const body = new TextDecoder().decode(file.data ?? new Uint8Array())
      if (body.includes('MADE-UP-SHORT')) return { status: 'failed', noRead: true, summary: 'This made-up read is too short to use.' }
      if (body.includes('MADE-UP-BAD')) return { status: 'failed', summary: 'The made-up check refused this file.' }
      const ids: string[] = []
      for (const f of [file.sample?.trace, file.sample?.sequence]) if (f) ids.push(String((await req.payload.create({ collection: 'files', data: { name: `${kit.code}-result` } as never, overrideAccess: true, req })).id))
      return { status: 'ready', file: ids[0], files: ids }
    },
    view: async () => null,
    plates: {
      keep: async ({ kind, files, kit, plate, req }) => {
        if (flags.keepThrows) throw new Error('made-up storage failure')
        kept.push({ kind, names: files.map((f) => f.name), kit: kit ? String(kit.id) : null, kitFields: kit ? Object.keys(kit) : [], plate })
        const ids: string[] = []
        for (const f of files) ids.push(String((await req.payload.create({ collection: 'files', data: { name: `${kind}-${f.data.byteLength}` } as never, overrideAccess: true, req })).id))
        return flags.keepLies ? ids.slice(1) : ids
      },
      maxBytes: 5_000,
    },
  },
})

beforeAll(async () => {
  h = await startPayload(options)
  payload = h.payload
  staffA = await person(payload, 'A', 'staff')
  adminA = await person(payload, 'A', 'admin')
  maintainerA = await person(payload, 'A', 'maintainer')
  keeper = await person(payload, 'A')
  stranger = await person(payload, 'A')
  labUser = await person(payload, 'A')
  otherLabUser = await person(payload, 'A')
  revoked = await person(payload, 'A')
  staffB = await person(payload, 'B', 'staff')
  labUserB = await person(payload, 'B')
  h.subjects.add({ kind: 'animal', id: 's1', owner: keeper.id, name: 'Made-up Pebble' })
  const address = { kind: 'street', name: 'Made-up Hub', line1: '1 Example Way', city: 'Testville', state: 'AZ', postalCode: '85000' }
  await payload.create({ collection: 'hubs', data: { tenant: 'A', name: 'Made-up Hub', address, defaultReturn: true } as never, ...sys })
  // Site B's lab user is listed on site A's lab too, by mistake: the site still keeps them out.
  labA = String((await payload.create({ collection: 'labs', data: { tenant: 'A', name: 'Made-up Lab', portalUsers: [labUser.id, labUserB.id, revoked.id] } as never, ...sys })).id)
  labA2 = String((await payload.create({ collection: 'labs', data: { tenant: 'A', name: 'Made-up Other Lab', portalUsers: [otherLabUser.id] } as never, ...sys })).id)
  labB = String((await payload.create({ collection: 'labs', data: { tenant: 'B', name: 'Made-up Lab B', portalUsers: [labUserB.id] } as never, ...sys })).id)
  await createLot(await as(staffA), { lotNumber: LOT, expiresOn: '2099-01-01', firstSerial: 1, lastSerial: 60 })
}, 240_000)

afterAll(async () => {
  await payload?.destroy()
  await plain?.destroy()
  await stopMongo()
})

beforeEach(() => {
  Object.assign(flags, { keepThrows: false, keepLies: false, acceptThrows: false })
})

describe('reading a plate delivery (pure)', () => {
  it('reads a well name, and never takes the run date for a kit code', () => {
    expect(parseWellName('a03_737373000001_20261120_101500.ab1')).toEqual({ well: 'A3', sampleName: '737373000001', date: '20261120', time: '101500', stem: 'a03_737373000001_20261120_101500' })
    expect(parseWellName('P24_made up_name_20261120_101500.seq')?.sampleName).toBe('made up_name')
    for (const name of ['737373000001.fasta', 'Q1_x_20261120_101500.ab1', 'A25_x_20261120_101500.ab1', 'A1_x_2026112_101500.ab1']) expect(parseWellName(name)).toBeNull()
    expect(codeInName('B2_737373000002_20261120_101500.seq')).toBe('737373000002')
    expect(codeInName('>B2_made-up-name_20261120_101500 extra words')).toBeNull()
    expect(codeInName('737373000002-rerun.fasta')).toBe('737373000002')
  })

  it('finds the plate folder and the QC report', () => {
    expect(plateOf(`delivery/${PLATE}/A1_x_20261120_101500.ab1`)).toBe(PLATE)
    expect(plateOf('some-folder/file.fasta')).toBe('some-folder')
    expect(plateOf('file.fasta')).toBeNull()
    expect(isQcReport('MadeUp_QC_Report.csv')).toBe(true)
    expect(isQcReport('MadeUp QCReport.pdf')).toBe(true)
    expect(isQcReport('qc_report.exe')).toBe(false)
    expect(isQcReport('notes.csv')).toBe(false)
  })

  it('reads the QC report by its headers, whatever their order, and calls only a known bad score a failure', () => {
    const file = `${wellStem('A1', '737373000001')}.ab1`
    const rows = parseQcCsv(
      ['﻿Sample File Name,Issues,QC', `${file},"Low signal, noisy",CAUTION(made-up)`, `${file},Short read,FAIL(made-up)`, '', 'Sample File Name,CRL,Trace Score,Well ID,Sample Name', `${file},0,4,a1,737373000001`, 'B1_x_20261120_101500.ab1,,,B1,x'].join('\n'),
    )
    expect(rows.get(file.toLowerCase())).toMatchObject({ flag: 'CAUTION(made-up)', issues: ['Low signal, noisy', 'Short read'], crl: 0, traceScore: 4, well: 'A1', sampleName: '737373000001' })
    expect(qcRowFor(rows, { trace: file.toUpperCase() })?.well).toBe('A1')
    expect(qcRowFor(rows, { stem: wellStem('A1', '737373000001') })?.well).toBe('A1')
    // By well ID only when the row's Sample Name carries the sample's own kit code: never another sample's row.
    expect(qcRowFor(rows, { well: 'a1', code: '737373000001' })?.crl).toBe(0)
    expect(qcRowFor(rows, { well: 'a1', code: '737373000002' })).toBeNull()
    expect(qcRowFor(rows, { well: 'a1' })).toBeNull()
    expect(qcRowFor(rows, { well: 'b1', code: '737373000001' })).toBeNull()
    expect(qcRowFor(rows, { well: 'C1', code: '737373000001' })).toBeNull()
    expect(qcSaysNoRead(rows.get(file.toLowerCase()))).toBe(true)
    expect(qcSaysNoRead({ crl: 420, traceScore: 9 })).toBe(true)
    expect(qcSaysNoRead({ crl: 420, traceScore: 41 })).toBe(false)
    // Unknown is never a failure: no row, or a row with no scores.
    expect(qcSaysNoRead(null)).toBe(false)
    expect(qcSaysNoRead(rows.get('b1_x_20261120_101500.ab1'))).toBe(false)
  })

  it('sorts a delivery into samples and plate files, leaving nothing out', () => {
    const stem = wellStem('A1', '737373000001')
    const d = sortDelivery([`${PLATE}/${stem}.ab1`, `${PLATE}/${stem}.seq`, `${PLATE}/${stem}.scf`, `${PLATE}/MadeUp_QC_Report.csv`, `${PLATE}/readme.docx`, '737373000002.fasta', '737373000002.fa'].map((path) => ({ path, size: 10 })))
    expect(d.plates).toEqual([PLATE])
    expect(d.wells.map((w) => [w.well, w.sampleName, w.trace !== null, w.seq !== null])).toEqual([['A1', '737373000001', true, true], [null, '737373000002', false, true], [null, '737373000002', false, true]])
    expect(d.files.map((f) => [f.kind, f.path.split('/').pop()])).toEqual([['report', 'MadeUp_QC_Report.csv'], ['extra', 'readme.docx'], ['extra', `${stem}.scf`]])
  })
})

describe('who may send a plate delivery', () => {
  it('refuses everyone who isn’t this lab’s, with one answer, and writes nothing', async () => {
    const code = await returnedKit()
    await shippedBatch([code])
    const before = await footprint()
    const sample = { lab: labA, seq: seqFile(`${code}.fasta`) }
    // Signed out, a stranger, another lab's user, a lab user whose role was taken away, and site B's people.
    for (const who of [null, stranger, keeper, otherLabUser, revoked, labUserB, staffB]) {
      await kitErr(receiveSample(await as(who), sample), 'notLab')
      await kitErr(keepPlateFile(await as(who), { lab: labA, name: 'MadeUp_QC_Report.csv', data: bytes('made-up') }), 'notLab')
      await kitErr(labUploads(await as(who), { lab: labA }), 'notLab')
      refused(await submitSample(await as(who), { lab: labA, seq: { name: `${code}.fasta`, data: Buffer.from(sample.seq.data).toString('base64') } }), 'notLab')
      refused(await submitPlateFile(await as(who), { lab: labA, name: 'MadeUp_QC_Report.csv', data: bytes('made-up') }), 'notLab')
      // A file over the limit tells them nothing either.
      refused(await submitSample(await as(who), { lab: labA, trace: { name: 'x.ab1', data: new Uint8Array(6_000) } }), 'notLab')
    }
    // A lab that doesn't exist and a lab id that isn't one answer the same.
    await kitErr(receiveSample(await as(labUser), { ...sample, lab: '000000000000000000000000' }), 'notLab')
    await kitErr(receiveSample(await as(labUser), { ...sample, lab: '../labs' }), 'notLab')
    // Site B's lab user can't reach site A's lab even with their own lab's page working.
    expect(await labUploads(await as(labUserB), { lab: labB })).toEqual([])
    expect(await footprint()).toEqual(before)
    expect((await kit(code)).status).toBe('returned')
  })

  it('lets only kit staff read the staff list, and only their own site’s rows', async () => {
    for (const who of [null, stranger, labUser, keeper]) await kitErr(labUploadsForStaff(await as(who)), 'notStaff')
    expect(await labUploadsForStaff(await as(staffB), { outcomes: ['held', 'failed', 'refused', 'received', 'kept'] })).toEqual([])
  })
})

describe('samples', () => {
  it('takes a well’s trace and base calls for the kit named in Sample Name, with the report’s row', async () => {
    const code = await returnedKit()
    const batch = await shippedBatch([code])
    const stem = wellStem('C7', code)
    const trace = traceFile(`${stem}.ab1`)
    const csv = qcCsv([{ file: `${stem}.ab1`, sample: code, well: 'C7', score: 48, crl: 512, issue: 'Made-up mixed base at 40' }])
    const r = await submitSample(await as(labUser), { lab: labA, plate: PLATE, trace: { name: `some/path/${stem}.ab1`, data: Buffer.from(trace.data).toString('base64') }, seq: seqFile(`${stem}.seq`, 'ACGTACGT', stem), qcCsv: csv })
    expect(r).toMatchObject({ ok: true, data: { result: 'received', code, rerun: false, message: `Kit ${code}: result received.` } })
    // The site got both files, where they sat and the report's row. The primary file is the trace.
    const file = accepted.at(-1)!
    expect(file).toMatchObject({ name: `${stem}.ab1`, fileId: null, sample: { plate: PLATE, well: 'C7', sampleName: code, qc: { traceScore: 48, crl: 512, flag: 'CAUTION(made-up)' } } })
    expect(file.sample!.trace!.data).toEqual(trace.data)
    expect(file.sample!.sequence!.name).toBe(`${stem}.seq`)
    expect((await kit(code)).status).toBe('results-in')
    expect(await batchStatus(batch)).toBe('complete')
    const event = (await eventsOf(code)).at(-1)!
    expect(event).toMatchObject({ type: 'results-in', source: 'portal', details: { plate: PLATE, well: 'C7', rerun: false, qc: { traceScore: 48, crl: 512 } } })
    expect(event.details.files).toHaveLength(2)
    const row = (await uploadRows()).at(-1)!
    expect(row).toMatchObject({ tenant: 'A', kind: 'well', outcome: 'received', plate: PLATE, well: 'C7', sampleName: code, names: [`${stem}.ab1`, `${stem}.seq`], qc: { traceScore: 48, issues: ['Made-up mixed base at 40'] } })
    expect(row.files).toHaveLength(2)
    expect(String(row.uploadedBy)).toBe(String(labUser.id))
    // The same sample again: already received, and nothing new anywhere.
    const before = await footprint()
    expect(await receiveSample(await as(labUser), { lab: labA, plate: PLATE, trace, seq: seqFile(`${stem}.seq`, 'ACGTACGT', stem), qcCsv: csv })).toEqual({ result: 'already', code })
    expect(await footprint()).toEqual(before)
  })

  it('takes a plain FASTA file, checks it, and records a re-run', async () => {
    const code = await returnedKit()
    await shippedBatch([code])
    expect(await receiveSample(await as(labUser), { lab: labA, seq: seqFile(`${code}.fasta`) })).toMatchObject({ result: 'received', code, rerun: false })
    expect(accepted.at(-1)!.text).toContain('ACGTACGT')
    expect(await receiveSample(await as(labUser), { lab: labA, seq: seqFile(`${code}-again.fasta`, 'ACGTTTTT') })).toMatchObject({ result: 'received', code, rerun: true })
    // Kit staff may send for the lab.
    expect(await receiveSample(await as(staffA), { lab: labA, seq: seqFile(`${code}-staff.fasta`, 'ACGTGGGG') })).toMatchObject({ result: 'received', rerun: true })
    // A file the check refuses is recorded on the kit and the lab's list, and the site isn't asked.
    const asked = accepted.length
    const bad = await receiveSample(await as(labUser), { lab: labA, seq: { name: `${code}.fasta`, data: bytes(`>${code}\nNOT DNA!\n`) } })
    expect(bad).toMatchObject({ result: 'refused', code, reason: 'refused' })
    expect(accepted.length).toBe(asked)
    expect((await eventsOf(code)).at(-1)).toMatchObject({ type: 'result-refused' })
    expect((await uploadRows()).at(-1)).toMatchObject({ outcome: 'refused', files: [] })
    // A file the site refuses, the same way.
    const refusedBySite = await submitSample(await as(labUser), { lab: labA, seq: { name: `${code}.fasta`, data: bytes(`>${code}\nACGT\n`) }, trace: traceFile(`${code}.ab1`, 'MADE-UP-BAD') })
    expect(refusedBySite).toMatchObject({ ok: true, data: { result: 'refused', code, message: `Kit ${code}: not taken. The made-up check refused this file.` } })
    // A refused file can be sent again once it's fixed: refusals don't count as the same file twice.
    expect((await uploadRows()).filter((r) => r.outcome === 'refused').every((r) => r.uploadKey == null)).toBe(true)
    expect((await kit(code)).status).toBe('results-in')
  })

  it('refuses a wrong file type or a file over the limit, and saves nothing', async () => {
    const code = await returnedKit()
    await shippedBatch([code])
    const before = await footprint()
    expect(await receiveSample(await as(labUser), { lab: labA, trace: { name: `${code}.exe`, data: bytes('made-up') } })).toMatchObject({ result: 'refused', reason: 'fileType', code: null })
    expect(await receiveSample(await as(labUser), { lab: labA, seq: { name: `${code}.pdf`, data: bytes('made-up') } })).toMatchObject({ result: 'refused', reason: 'fileType' })
    expect(await receiveSample(await as(labUser), { lab: labA, trace: traceFile(`${code}.ab1`), seq: { name: `${code}.ab1`, data: bytes('made-up') } })).toMatchObject({ result: 'refused', reason: 'fileType' })
    expect(await receiveSample(await as(labUser), { lab: labA, seq: { name: `${code}.fasta`, data: new Uint8Array(5_001).fill(65) } })).toMatchObject({ result: 'refused', reason: 'tooBig', message: 'This file is over 4 KB, so it wasn’t saved.' })
    // Base64 over the limit is refused before it's decoded.
    expect(await submitSample(await as(labUser), { lab: labA, trace: { name: `${code}.ab1`, data: 'A'.repeat(7_000) } })).toMatchObject({ ok: true, data: { result: 'refused', code: null } })
    await kitErr(receiveSample(await as(labUser), { lab: labA }), 'noFile')
    await kitErr(receiveSample(await as(labUser), { lab: labA, seq: { name: `${code}.fasta`, data: new Uint8Array() } }), 'noFile')
    expect(await keepPlateFile(await as(labUser), { lab: labA, name: 'made-up-tool.exe', data: bytes('made-up') })).toMatchObject({ result: 'refused', reason: 'fileType' })
    expect(await keepPlateFile(await as(labUser), { lab: labA, name: 'no-extension', data: bytes('made-up') })).toMatchObject({ result: 'refused', reason: 'fileType' })
    expect(await keepPlateFile(await as(labUser), { lab: labA, name: 'MadeUp_QC_Report.pdf', data: new Uint8Array(5_001) })).toMatchObject({ result: 'refused', reason: 'tooBig' })
    expect(await submitPlateFile(await as(labUser), { lab: labA, name: 'MadeUp_QC_Report.pdf', data: 'A'.repeat(7_000) })).toMatchObject({ ok: true, data: { result: 'refused', upload: null } })
    refused(await submitPlateFile(await as(labUser), { lab: labA, name: 'MadeUp_QC_Report.pdf', data: '' }), 'noFile')
    expect(await footprint()).toEqual(before)
    expect((await kit(code)).status).toBe('returned')
  })

  it('holds a sample no kit matches, once per identical file, and says the same for any code it wasn’t sent', async () => {
    const mine = await returnedKit()
    const elsewhere = await returnedKit()
    await shippedBatch([mine])
    await shippedBatch([elsewhere], labA2)
    const notShipped = await returnedKit()
    const before = await footprint()
    const stem = wellStem('D4', 'made-up-control')
    const sample = { lab: labA, plate: PLATE, trace: traceFile(`${stem}.ab1`), seq: seqFile(`${stem}.seq`, 'ACGT', stem) }
    const held = await receiveSample(await as(labUser), sample)
    // The run date in the well name isn't taken for a kit code.
    expect(held).toMatchObject({ result: 'held', code: null, reason: 'noCode' })
    expect(kept.at(-1)).toEqual({ kind: 'held', names: [`${stem}.ab1`, `${stem}.seq`], kit: null, kitFields: [], plate: PLATE })
    // The whole plate sent again: the same row, nothing stored twice.
    const again = await receiveSample(await as(labUser), sample)
    expect(again).toMatchObject({ result: 'held', upload: (held as { upload: string }).upload })
    expect(await footprint()).toEqual({ ...before, rows: before.rows + 1, files: before.files + 2, kept: before.kept + 1 })
    // A kit sent to another lab, a kit not sent anywhere, a code on no kit at all: one answer, so a lab can't probe codes.
    const answers = []
    for (const code of [elsewhere, notShipped, '999999000001']) {
      const r = await submitSample(await as(labUser), { lab: labA, seq: seqFile(`${code}.fasta`, `ACGT${code}`) })
      expect(r).toMatchObject({ ok: true, data: { result: 'held', code } })
      answers.push(r.ok ? r.data.message : '')
    }
    expect(new Set(answers).size).toBe(1)
    expect((await kit(elsewhere)).status).toBe('returned')
    // Two different kits named in one sample: it is held for staff.
    const other = await returnedKit()
    await shippedBatch([other])
    expect(await receiveSample(await as(labUser), { lab: labA, sampleName: mine, seq: seqFile(`${other}.fasta`) })).toMatchObject({ result: 'held', reason: 'conflict', code: null })
    expect((await uploadRows()).filter((r) => r.outcome === 'held').every((r) => r.kit == null && r.files.length > 0)).toBe(true)
  })

  it('holds one row when the same unknown file arrives twice at the same moment', async () => {
    const before = await footprint()
    const sample = { lab: labA, seq: seqFile('made-up-twice.fasta', 'ACGTACGTAAAA') }
    const both = await Promise.all([1, 2].map(async () => receiveSample(await as(labUser), sample).catch((e: unknown) => e)))
    const taken = both.filter((r) => !(r instanceof Error)) as { result: string }[]
    expect(taken.length).toBeGreaterThanOrEqual(1)
    for (const r of taken) expect(r.result).toBe('held')
    for (const e of both.filter((r) => r instanceof Error)) expect((e as KitError).code).toBe('busy')
    const after = await footprint()
    expect(after.rows).toBe(before.rows + 1)
    expect(after.files).toBe(before.files + 1)
  })

  it('keeps a held sample held when it’s sent again with details that would match it, and notes the change', async () => {
    const code = await returnedKit()
    const batch = await shippedBatch([code])
    // No code anywhere: held.
    const fasta = { name: 'made-up-unnamed.fasta', data: bytes('>made-up-unnamed\nACGTCCCCACGTAAAC\n') }
    const held = (await receiveSample(await as(labUser), { lab: labA, seq: fasta })) as { result: string; upload: string }
    expect(held).toMatchObject({ result: 'held', reason: 'noCode' })
    const asked = accepted.length
    // The same bytes, now with the kit code as Sample Name: still held, on the same row, and the kit doesn't move.
    const again = await submitSample(await as(labUser), { lab: labA, sampleName: code, seq: fasta })
    expect(again).toMatchObject({ ok: true, data: { result: 'held', upload: held.upload, message: 'This sample is already held for us to look at. We’ve noted what changed.' } })
    expect(accepted.length).toBe(asked)
    expect((await kit(code)).status).toBe('returned')
    expect(await batchStatus(batch)).toBe('shipped')
    const row = (await uploadRows()).find((r) => String(r.id) === held.upload)!
    expect(row).toMatchObject({ outcome: 'held', reason: 'noCode', kit: null, sampleName: null })
    expect(row.message).toContain(`Sent again with Sample Name ${code}. The Sample Name, the file name or the header names kit ${code}. Waiting for kit staff.`)
    expect(row.files).toHaveLength(1)
    // Sent a third time the same way: the note isn't repeated, and nothing else is written.
    const before = await footprint()
    expect(await receiveSample(await as(labUser), { lab: labA, sampleName: code, seq: fasta })).toMatchObject({ result: 'held', reason: 'resent' })
    expect(await footprint()).toEqual(before)
    expect(((await payload.findByID({ collection: 'lab-uploads', id: held.upload, ...sys })) as Doc).message).toBe(row.message)
    expect(await labUploads(await as(labUser), { lab: labA })).toContainEqual(expect.objectContaining({ id: held.upload, outcome: 'held', code: null }))
  })

  it('keeps a held sample held after its kit’s batch ships', async () => {
    const code = await returnedKit()
    const sample = { lab: labA, seq: seqFile(`${code}.fasta`, 'ACGTCCCCACGT') }
    const held = (await receiveSample(await as(labUser), sample)) as { result: string; upload: string }
    expect(held.result).toBe('held')
    await shippedBatch([code])
    expect(await receiveSample(await as(labUser), sample)).toMatchObject({ result: 'held', reason: 'resent', upload: held.upload })
    expect((await uploadRows()).find((r) => String(r.id) === held.upload)).toMatchObject({ outcome: 'held', kit: null })
    expect((await kit(code)).status).toBe('returned')
  })

  it('holds the second well of a plate that names a kit already in another well', async () => {
    const code = await returnedKit()
    await shippedBatch([code])
    const a1 = { lab: labA, plate: PLATE, well: 'A1', seq: seqFile(`${wellStem('A1', code)}.seq`, 'ACGTACGTAAAA', wellStem('A1', code)) }
    const b1 = { lab: labA, plate: PLATE, well: 'B1', seq: seqFile(`${wellStem('B1', code)}.seq`, 'ACGTACGTCCCC', wellStem('B1', code)) }
    expect(await receiveSample(await as(labUser), a1)).toMatchObject({ result: 'received', code, rerun: false })
    const asked = accepted.length
    const second = await submitSample(await as(labUser), b1)
    expect(second).toMatchObject({ ok: true, data: { result: 'held', code, message: 'This plate already has that kit in well A1. The sample is held for us to look at.' } })
    expect(accepted.length).toBe(asked)
    expect(kept.at(-1)).toMatchObject({ kind: 'held', kit: null, plate: PLATE })
    expect((await uploadRows()).at(-1)).toMatchObject({ outcome: 'held', reason: 'duplicate', well: 'B1', kit: null, message: `Kit ${code} is already in well A1 of this plate.` })
    expect((await eventsOf(code)).filter((e) => e.type === 'results-in')).toHaveLength(1)
    // B1 again as it was: the same held row, nothing new.
    const before = await footprint()
    expect(await receiveSample(await as(labUser), b1)).toMatchObject({ result: 'held', reason: 'duplicate' })
    expect(await footprint()).toEqual(before)
    // A1 sent again with new bytes is a re-run of the same well, as before; so is the kit on another plate.
    expect(await receiveSample(await as(labUser), { ...a1, seq: seqFile(`${wellStem('A1', code)}.seq`, 'ACGTACGTGGGG', wellStem('A1', code)) })).toMatchObject({ result: 'received', rerun: true })
    expect(await receiveSample(await as(labUser), { ...b1, plate: 'Plate_20261121_MadeUp', seq: seqFile(`${wellStem('B1', code)}.seq`, 'ACGTACGTTTTT', wellStem('B1', code)) })).toMatchObject({ result: 'received', rerun: true })
  })

  it('never takes another sample’s report row found by its well alone', async () => {
    const code = await returnedKit()
    await shippedBatch([code])
    const other = 'A1_other-sample_20261120_101500.ab1'
    const csv = ['Sample File Name,Sample Name,Well ID,Cap#,Median PUP,Trace Score,CRL,Signal Strength', `${other},other-sample,A1,3,12.5,2,0,800`].join('\r\n')
    const r = await receiveSample(await as(labUser), { lab: labA, plate: PLATE, well: 'A1', trace: traceFile(`${code}.ab1`), qcCsv: csv })
    expect(r).toMatchObject({ result: 'received', code })
    expect((await kit(code)).status).toBe('results-in')
    expect(accepted.at(-1)!.sample!.qc).toBeNull()
    // The same row with this kit's code as its Sample Name is this sample's, and fails it.
    const fresh = await returnedKit()
    await shippedBatch([fresh])
    const own = ['Sample File Name,Sample Name,Well ID,Cap#,Median PUP,Trace Score,CRL,Signal Strength', `A2_renamed_20261120_101500.ab1,${fresh},A2,3,12.5,2,0,800`].join('\r\n')
    expect(await receiveSample(await as(labUser), { lab: labA, plate: 'Plate_20261122_MadeUp', well: 'A2', trace: traceFile(`${fresh}.ab1`), qcCsv: own })).toMatchObject({ result: 'failed', code: fresh })
  })
})

describe('failed samples', () => {
  it('makes the kit a failed sample when the report shows no usable read, keeps the files, and completes the batch', async () => {
    const good = await returnedKit()
    const bad = await returnedKit()
    const batch = await shippedBatch([good, bad])
    const stem = wellStem('E5', bad)
    const sample = { lab: labA, plate: PLATE, trace: traceFile(`${stem}.ab1`), seq: seqFile(`${stem}.seq`, 'NNNN', stem), qcCsv: qcCsv([{ file: `${stem}.ab1`, sample: bad, well: 'E5', score: 3, crl: 0, issue: 'Made-up: no signal' }]) }
    const asked = accepted.length
    const preview = await previewResultFiles(await as(labUser), { lab: labA, items: [{ name: `${stem}.ab1`, sampleName: bad, qc: { crl: 0, traceScore: 3 } }] })
    expect(preview).toMatchObject({ ok: true, data: { matches: [{ code: bad, outcome: 'failed' }] } })
    const r = await submitSample(await as(labUser), sample)
    expect(r).toMatchObject({ ok: true, data: { result: 'failed', code: bad } })
    expect(r.ok && r.data.message).toBe(`Kit ${bad}: recorded as a failed sample. No usable read from the sequencer (well E5, plate ${PLATE}): Trace Score 3, CRL 0. Made-up: no signal.`)
    // The site's reader isn't asked about a well the report already failed. Its files are kept, with the kit and no secret.
    expect(accepted.length).toBe(asked)
    expect(kept.at(-1)).toMatchObject({ kind: 'failed', kit: String((await kit(bad)).id), plate: PLATE })
    expect(kept.at(-1)!.kitFields).not.toContain('secretHash')
    expect((await kit(bad)).status).toBe('failed')
    expect((await eventsOf(bad)).at(-1)).toMatchObject({ type: 'failed', source: 'portal', details: { well: 'E5', qc: { crl: 0 } } })
    expect((await uploadRows()).at(-1)).toMatchObject({ outcome: 'failed', reason: 'noRead', well: 'E5' })
    expect(await batchStatus(batch)).toBe('shipped')
    // The plate again: the failed sample is already recorded, and it isn't held on top.
    const before = await footprint()
    expect(await receiveSample(await as(labUser), sample)).toEqual({ result: 'already', code: bad })
    expect(await footprint()).toEqual(before)
    // Every kit now has an outcome once the other one's result is in.
    expect(await receiveSample(await as(labUser), { lab: labA, seq: seqFile(`${good}.fasta`) })).toMatchObject({ result: 'received' })
    expect(await batchStatus(batch)).toBe('complete')
  })

  it('takes the site’s word that a read is too short, and leaves an earlier result standing', async () => {
    const code = await returnedKit()
    await shippedBatch([code])
    // First a good result.
    expect(await receiveSample(await as(labUser), { lab: labA, seq: seqFile(`${code}.fasta`) })).toMatchObject({ result: 'received' })
    // Then a re-run the site's reader calls too short: noted, and the kit keeps its result.
    const short = { lab: labA, plate: PLATE, trace: traceFile(`${wellStem('F6', code)}.ab1`, 'MADE-UP-SHORT') }
    const rerun = await receiveSample(await as(labUser), short)
    expect(rerun).toMatchObject({ result: 'failed', code, stands: true })
    // The same re-run again is already recorded: no second note and no second row.
    const noted = await footprint()
    expect(await receiveSample(await as(labUser), short)).toEqual({ result: 'already', code })
    expect(await footprint()).toEqual(noted)
    expect((await kit(code)).status).toBe('results-in')
    const note = (await eventsOf(code)).at(-1)!
    expect(note.type).toBe('note')
    expect(note.note).toMatch(/This made-up read is too short to use\. The earlier result stands\.$/)
    // A kit with no result yet, the same answer from the site: a failed sample.
    const fresh = await returnedKit()
    await shippedBatch([fresh])
    expect(await receiveSample(await as(labUser), { lab: labA, trace: traceFile(`${wellStem('G7', fresh)}.ab1`, 'MADE-UP-SHORT') })).toMatchObject({ result: 'failed', code: fresh, stands: false })
    expect((await kit(fresh)).status).toBe('failed')
  })
})

describe('when the site’s side fails', () => {
  it('writes nothing if storage or the reader throws, or storage answers the wrong ids', async () => {
    const code = await returnedKit()
    const batch = await shippedBatch([code])
    const stem = wellStem('H8', code)
    const failing = { lab: labA, trace: traceFile(`${stem}.ab1`), qcCsv: qcCsv([{ file: `${stem}.ab1`, sample: code, well: 'H8', score: 2, crl: 0 }]) }
    const before = await footprint()
    flags.keepThrows = true
    await expect(receiveSample(await as(labUser), failing)).rejects.toThrow('made-up storage failure')
    await expect(receiveSample(await as(labUser), { lab: labA, seq: seqFile('made-up-unknown.fasta') })).rejects.toThrow('made-up storage failure')
    await expect(keepPlateFile(await as(labUser), { lab: labA, name: 'MadeUp_QC_Report.csv', data: bytes('made-up report a') })).rejects.toThrow('made-up storage failure')
    // Through the page, the lab gets a plain refusal and no detail.
    const page = await submitSample(await as(labUser), failing)
    expect(page.ok).toBe(false)
    expect(JSON.stringify(page)).not.toContain('made-up storage failure')
    flags.keepThrows = false
    flags.acceptThrows = true
    await expect(receiveSample(await as(labUser), { lab: labA, seq: seqFile(`${code}.fasta`) })).rejects.toThrow('made-up results failure')
    flags.acceptThrows = false
    expect(await footprint()).toEqual(before)
    // Storage that answers fewer ids than files: refused, and its own write is rolled back with the rest.
    flags.keepLies = true
    await expect(receiveSample(await as(labUser), failing)).rejects.toThrow(/one file id per file/)
    flags.keepLies = false
    expect(await footprint()).toEqual({ ...before, kept: before.kept + 1 })
    expect((await kit(code)).status).toBe('returned')
    expect(await batchStatus(batch)).toBe('shipped')
  })
})

describe('plate files', () => {
  it('keeps the QC report and other listed files privately, once each', async () => {
    const before = await footprint()
    const report = bytes(qcCsv([{ file: 'A1_x_20261120_101500.ab1', sample: 'x', well: 'A1', score: 40, crl: 400 }]))
    const first = await submitPlateFile(await as(labUser), { lab: labA, plate: PLATE, name: `${PLATE}/MadeUp_QC_Report.csv`, data: Buffer.from(report).toString('base64') })
    expect(first).toMatchObject({ ok: true, data: { result: 'kept', kind: 'report', message: 'QC report kept with the plate.' } })
    expect(kept.at(-1)).toMatchObject({ kind: 'report', names: ['MadeUp_QC_Report.csv'], kit: null, plate: PLATE })
    const again = await keepPlateFile(await as(labUser), { lab: labA, plate: PLATE, name: 'MadeUp_QC_Report.csv', data: report })
    expect(again).toEqual({ result: 'already', kind: 'report', upload: first.ok ? first.data.upload : '' })
    expect(await keepPlateFile(await as(labUser), { lab: labA, plate: PLATE, name: 'run-notes.csv', data: bytes('made-up notes') })).toMatchObject({ result: 'kept', kind: 'extra' })
    expect(await keepPlateFile(await as(labUser), { lab: labA, plate: PLATE, name: 'A1_x_20261120_101500.scf', data: bytes('made-up second trace') })).toMatchObject({ result: 'kept', kind: 'extra' })
    expect(await footprint()).toEqual({ ...before, rows: before.rows + 3, files: before.files + 3, kept: before.kept + 3 })
    // Another lab sending the same bytes keeps its own copy: one lab's file never answers for another's.
    expect(await keepPlateFile(await as(otherLabUser), { lab: labA2, name: 'MadeUp_QC_Report.csv', data: report })).toMatchObject({ result: 'kept' })
    expect((await uploadRows()).filter((r) => r.outcome === 'kept').every((r) => r.kit == null && r.files.length === 1)).toBe(true)
  })
})

describe('what each side sees', () => {
  it('shows a lab its own rows with codes and its own names, and nothing private', async () => {
    const mine = await labUploads(await as(labUser), { lab: labA })
    expect(mine.length).toBeGreaterThan(8)
    expect(new Set(mine.map((r) => r.outcome))).toEqual(new Set(['received', 'failed', 'held', 'refused', 'kept']))
    for (const row of mine) expect(Object.keys(row).sort()).toEqual(['at', 'code', 'crl', 'id', 'kind', 'names', 'outcome', 'plate', 'qcFlag', 'qcIssues', 'reason', 'sampleName', 'message', 'traceScore', 'well'].sort())
    const json = JSON.stringify(mine)
    const all = await uploadRows()
    const private_ = [keeper.email, String(keeper.id), 'Made-up Pebble', 's1"', labA2, ...all.flatMap((r) => (r.files as unknown[]).map(String)), ...all.map((r) => r.kit).filter(Boolean).map(String)]
    for (const word of private_) expect(json).not.toContain(word)
    // Newest first, and the other lab sees only its own one file.
    expect(mine.map((r) => r.at)).toEqual([...mine.map((r) => r.at)].sort().reverse())
    expect((await labUploads(await as(otherLabUser), { lab: labA2 })).map((r) => r.names)).toEqual([['MadeUp_QC_Report.csv']])
    await kitErr(labUploads(await as(otherLabUser), { lab: labA }), 'notLab')
    // The page carries the same list, and what the uploader may send.
    const page = await labPage(await as(labUser))
    expect(page.ok && page.data.uploads).toEqual(await labUploads(await as(labUser), { lab: labA, limit: 200 }))
    expect(page.ok && page.data.upload.plates).toEqual({ maxBytes: 5_000, traceExtensions: ['.ab1', '.abi', '.scf'], fileExtensions: ['.csv', '.pdf'] })
    expect(JSON.stringify(page)).not.toContain(keeper.email)
  })

  it('shows kit staff what needs them, on their site only', async () => {
    const waiting = await labUploadsForStaff(await as(staffA))
    expect(new Set(waiting.map((r) => r.outcome))).toEqual(new Set(['held', 'failed', 'refused']))
    expect(waiting.find((r) => r.outcome === 'held')!.files.length).toBeGreaterThan(0)
    expect(waiting.find((r) => r.outcome === 'failed')!.kit).toBeTruthy()
    expect((await labUploadsForStaff(await as(staffA), { outcomes: ['kept'] })).every((r) => r.kind !== 'well')).toBe(true)
    expect(await labUploadsForStaff(await as(staffA), { outcomes: ['made-up' as never] })).toEqual([])
    expect(await labUploadsForStaff(await as(staffB), { outcomes: ['held', 'failed', 'refused', 'received', 'kept'] })).toEqual([])
  })

  it('keeps the rows closed through the Local API and REST', async () => {
    const api = (u: Person | null) => ({ overrideAccess: false as const, user: u ? ({ ...u, collection: 'users' } as never) : undefined })
    const tokens = new Map<string, string>()
    const rest = async (u: Person | null, path: string, init: RequestInit = {}) => {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' }
      if (u) {
        if (!tokens.has(u.id)) tokens.set(u.id, (await payload.login({ collection: 'users', data: { email: u.email, password: u.password } })).token!)
        headers.Authorization = `JWT ${tokens.get(u.id)}`
      }
      const res = await handleEndpoints({ config: Promise.resolve(payload.config), payloadInstanceCacheKey: h.key, request: new Request(`http://localhost/api${path}`, { ...init, headers }) } as never)
      return { status: res.status, body: (await res.json()) as Doc }
    }
    const row = (await uploadRows()).find((r) => r.outcome === 'held')!
    // A lab, a keeper, a stranger and nobody read nothing. Site B's staff see no row of site A's.
    for (const who of [null, labUser, otherLabUser, keeper, stranger]) {
      await expect(payload.find({ collection: 'lab-uploads', ...api(who) })).rejects.toThrow()
      expect((await rest(who, '/lab-uploads')).status).toBe(403)
      expect([403, 404]).toContain((await rest(who, `/lab-uploads/${row.id}`)).status)
    }
    expect((await payload.find({ collection: 'lab-uploads', ...api(staffB) })).docs).toEqual([])
    expect((await rest(staffB, '/lab-uploads')).body.docs).toEqual([])
    expect((await rest(staffB, `/lab-uploads/${row.id}`)).status).toBe(404)
    const seen = await rest(staffA, `/lab-uploads/${row.id}`)
    expect(seen.status).toBe(200)
    expect(seen.body.outcome).toBe('held')
    // The dedupe key is never read out, by anyone.
    expect(seen.body.uploadKey).toBeUndefined()
    expect(((await payload.findByID({ collection: 'lab-uploads', id: row.id, ...api(maintainerA) })) as Doc).uploadKey).toBeUndefined()
    // Nobody writes a row by hand, and only a maintainer deletes one.
    for (const who of [labUser, staffA, adminA, maintainerA]) {
      await expect(payload.create({ collection: 'lab-uploads', data: { lab: labA, kind: 'well', outcome: 'received' } as never, ...api(who) })).rejects.toThrow()
      await expect(payload.update({ collection: 'lab-uploads', id: row.id, data: { outcome: 'received' } as never, ...api(who) })).rejects.toThrow()
    }
    expect((await rest(staffA, `/lab-uploads/${row.id}`, { method: 'PATCH', body: JSON.stringify({ outcome: 'received', kit: (await kit(c(1))).id }) })).status).toBe(403)
    expect((await rest(labUser, '/lab-uploads', { method: 'POST', body: JSON.stringify({ lab: labA, kind: 'well', outcome: 'received' }) })).status).toBe(403)
    for (const who of [labUser, staffA, adminA, staffB]) await expect(payload.delete({ collection: 'lab-uploads', id: row.id, ...api(who) })).rejects.toThrow()
    expect(((await payload.findByID({ collection: 'lab-uploads', id: row.id, ...sys })) as Doc).outcome).toBe('held')
    const spare = (await uploadRows()).find((r) => r.outcome === 'kept')!
    await payload.delete({ collection: 'lab-uploads', id: spare.id, ...api(maintainerA) })
    expect((await uploadRows()).some((r) => String(r.id) === String(spare.id))).toBe(false)
  })
})

describe('setting it up', () => {
  it('makes the unique index for identical files, and previews a trace only when plates are on', async () => {
    const indexes = await (payload.db as unknown as { collections: Record<string, { collection: { indexes: () => Promise<Doc[]> } }> }).collections['lab-uploads']!.collection.indexes()
    expect(indexes.find((i) => i.name === LAB_UPLOAD_INDEX)).toMatchObject({ unique: true, key: { uploadKey: 1 } })
    const code = await returnedKit()
    await shippedBatch([code])
    const stem = wellStem('A2', code)
    expect(await matchResults(await as(labUser), { lab: labA, items: [{ name: `${stem}.ab1` }, { name: `${stem}.ab1`, qc: { crl: 300, traceScore: 50 } }] })).toMatchObject([{ code, outcome: 'ready' }, { code, outcome: 'rerun' }])
  })

  it('refuses plate calls where plates aren’t set up, and keeps single result files as they were', async () => {
    plain = (await startPayload((o) => ({ ...o, results: { accept: async () => ({ status: 'ready' }), view: async () => null } }))).payload
    const staff = await person(plain, 'A', 'staff')
    const lab = String((await plain.create({ collection: 'labs', data: { tenant: 'A', name: 'Made-up Lab' } as never, ...sys })).id)
    await kitErr(receiveSample(await as(staff, plain), { lab, seq: seqFile('737373000001.fasta') }), 'noPlates')
    await kitErr(keepPlateFile(await as(staff, plain), { lab, name: 'MadeUp_QC_Report.csv', data: bytes('made-up') }), 'noPlates')
    refused(await submitSample(await as(staff, plain), { lab, seq: seqFile('737373000001.fasta') }), 'noPlates')
    refused(await submitPlateFile(await as(staff, plain), { lab, name: 'MadeUp_QC_Report.csv', data: bytes('made-up') }), 'noPlates')
    const page = await labPage(await as(staff, plain), { lab })
    expect(page.ok && page.data.uploads).toEqual([])
    expect(page.ok && page.data.upload.plates).toBeUndefined()
    // Without plates a trace isn't a result file, and no QC score fails a preview.
    expect(await matchResults(await as(staff, plain), { lab, items: [{ name: '737373000001.ab1' }, { name: '737373000001.fasta', qc: { crl: 0, traceScore: 0 } }] })).toMatchObject([{ outcome: 'unmatched', reason: 'fileType' }, { outcome: 'unmatched', reason: 'notThisLab' }])
    // Without plates there's no lab-uploads collection at all.
    expect(plain.collections['lab-uploads']).toBeUndefined()
    expect(plain.config.collections.map((col) => col.slug)).not.toContain('lab-uploads')
    await kitErr(labUploads(await as(staff, plain), { lab }), 'noPlates')
    await kitErr(labUploadsForStaff(await as(staff, plain)), 'noPlates')
  })

  it('refuses to start with plate options that can’t work', () => {
    const good = (): SampleKitsOptions => ({ access: fakeAccess(), subjects: fakeSubjects(), tests: [{ label: 'Made-up test', value: 'test-a' }] })
    const results = { accept: async () => ({ status: 'ready' as const }), view: async () => null }
    const keep = async () => []
    const config = { secret: 'test-secret-not-for-production', collections: [{ slug: 'users', auth: true, fields: [] }, { slug: 'orders', fields: [] }, { slug: 'products', fields: [] }, { slug: 'files', fields: [] }] }
    const start = (plates: unknown, more: object = {}) => () => sampleKits({ ...good(), results: { ...results, ...more, plates: plates as never } })(config as never)
    expect(start({})).toThrow(/`results.plates.keep` must be a function/)
    expect(start(null)).toThrow(/`results.plates.keep` must be a function/)
    expect(start({ keep }, { verifyUpload: async () => ({}) })).toThrow(/can’t be combined with `results.verifyUpload`/)
    expect(start({ keep, maxBytes: 0 })).toThrow(/`results.plates.maxBytes`/)
    expect(start({ keep, traceExtensions: ['ab1'] })).toThrow(/`results.plates.traceExtensions`/)
    expect(start({ keep, fileExtensions: [] })).toThrow(/`results.plates.fileExtensions`/)
    expect(start({ keep, noRead: 'never' })).toThrow(/`results.plates.noRead` must be a function/)
    expect(start({ keep, fileExtensions: 'any', traceExtensions: ['.ab1'], maxBytes: 1 })).not.toThrow()
  })
})

describe('a site that moves onto the plugin', () => {
  it('keeps its printed secrets working when Payload’s secret is the pepper they were hashed with', async () => {
    // The format is fixed: sha256 of `${pepper}|kit|${code}|${secret}`, as hex. Made-up pepper, code and secret.
    expect(hashSecret('made-up-pepper-for-tests', '404040000007', 'K7M2P9QRTV')).toBe('a32c747ac7486fcc1abebc1f1377d315ee3bb05b0938710adde7d58a8a44e14c')
    // A hash another system wrote that way, with this Payload's secret as the pepper, activates here.
    const code = c(++serial)
    const k = await kit(code)
    await recordKitEvent(await as(staffA), k, { type: 'delivered' })
    await payload.db.updateOne({ collection: 'kits', where: { id: { equals: k.id } }, data: { secretHash: hashSecret(payload.config.secret, code, 'K7M2P9QRTV') } } as never)
    await kitErr(activateKit(await as(keeper), { code, secret: 'K7M2P-9QRTW', subject: { kind: 'animal', id: 's1' } }), 'badSecret')
    expect(await activateKit(await as(keeper), { code, secret: 'k7m2p-9qrtv', subject: { kind: 'animal', id: 's1' } })).toMatchObject({ code })
    expect((await kit(code)).status).toBe('activated')
  })
})
