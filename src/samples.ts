import type { PayloadRequest, Where } from 'payload'

import { LAB_UPLOAD_OUTCOMES, type LabUploadOutcome } from './collections.js'
import { audit, busy, idOf, inTransaction, isWriteConflict, KitError, ONE, optionsOf, personOf, READ, requireStaff, scoped, siteOf, sysReq } from './internal.js'
import { findKit, recordKitEvent } from './kits.js'
import { labForRequest, type LabDoc } from './lab.js'
import { baseName, codeInName, extensionOf, hasExtension, isQcReport, parseQcCsv, parseWellName, PLATE_FILE_EXTENSIONS, qcRowFor, type PlateQc } from './plates.js'
import { completeBatchIfDone, extensionsOf, fastaHeader, labKits, matchOne, maxPlateBytesOf, sha256Hex, traceExtensionsOf, type ResultMatch } from './results.js'
import { RESULTABLE } from './status.js'
import type { KitDoc, PlatesProvider, ResolvedOptions, ResultFile, SampleFile } from './types.js'

/**
 * Plate deliveries from the lab's portal (`results.plates`). One call per sample: a well's trace and base calls
 * together, or one sequence file. One call per plate file: the QC report, or anything else that came with the plate.
 * Every call that's taken leaves a `lab-uploads` row saying what happened, so the lab sees its own outcomes after a
 * reload and kit staff see what needs them.
 *
 * - A sample for a kit this lab was sent is checked and handed to `results.accept`, with the report's row for its well.
 * - A sample the report scores as no usable read, or that `accept` answers `noRead` for, is a failed sample: the kit
 *   becomes `failed` when it has no result yet, and its files are kept through `plates.keep`.
 * - A sample no kit matches, or one naming a kit this plate already has in another well, is kept through
 *   `plates.keep` and held for kit staff, once per identical file. It leaves hold only when kit staff link it to a kit
 *   or set it aside: sent again with other details, the change is noted on its row and it stays held.
 * - A sample whose file the checks refuse is recorded on the kit and on the lab's list, and nothing is stored.
 *
 * What a file means stays the site's. A lab sees kit codes, wells, its own names for its samples and what happened to
 * each, never a buyer, a keeper, an address, a subject or a result.
 */

export type SampleInput = {
  lab: string
  plate?: string | null
  well?: string | null
  sampleName?: string | null
  trace?: SampleFile | null
  seq?: SampleFile | null
  /**
   * The plate's QC report, as delivered. Its row for this well is found by the trace's name or the stem, or by the
   * well when that row's Sample Name carries this sample's kit code.
   */
  qcCsv?: string | null
}

export type SampleOutcome =
  | { result: 'received'; code: string; rerun: boolean; upload: string }
  | { result: 'already'; code: string | null }
  | { result: 'failed'; code: string; upload: string; message: string; stands: boolean }
  | { result: 'held'; code: string | null; reason: HeldReason; upload: string; status?: string; well?: string | null }
  | { result: 'refused'; code: string | null; reason: 'tooBig' | 'fileType' | 'refused'; message: string; upload?: string }

/**
 * Why a sample is held for kit staff: no kit matches it, the plate already has that kit in another well (`duplicate`),
 * or it was held before and has been sent again with different details (`resent`). A held sample leaves hold only
 * when kit staff link it to a kit or set it aside.
 */
export type HeldReason = NonNullable<ResultMatch['reason']> | 'duplicate' | 'resent'

export type PlateFileOutcome =
  | { result: 'kept'; kind: 'report' | 'extra'; upload: string }
  | { result: 'already'; kind: 'report' | 'extra'; upload: string }
  | { result: 'refused'; reason: 'tooBig' | 'fileType'; message: string }

/** Kit statuses where a failed read makes the kit a failed sample. Past these, the earlier result stands. */
export const NO_RESULT_YET: readonly string[] = ['returned', 'at-lab', 'sequencing']

const notLab = () => new KitError('notLab', 'Only this lab’s portal users can do this.')
const noPlates = () => new KitError('noPlates', 'Plate deliveries aren’t set up here.')
const noFile = () => new KitError('noFile', 'No file came through. Choose the file again.')
const short = (v: unknown, max: number) => (v === null || v === undefined ? null : String(v).trim().slice(0, max) || null)
const megabytes = (bytes: number) => (bytes >= 1024 * 1024 ? `${Math.floor((bytes / (1024 * 1024)) * 10) / 10} MB` : `${Math.max(1, Math.floor(bytes / 1024))} KB`)
const tooBig = (o: ResolvedOptions) => `This file is over ${megabytes(maxPlateBytesOf(o))}, so it wasn’t saved.`
const isFile = (f: unknown): f is SampleFile => Boolean(f) && typeof (f as SampleFile).name === 'string' && (f as SampleFile).data instanceof Uint8Array && (f as SampleFile).data.byteLength > 0

const qcFields = (qc: PlateQc | null) =>
  qc
    ? {
        flag: short(qc.flag, 100),
        issues: (Array.isArray(qc.issues) ? qc.issues : []).slice(0, 20).map((i) => String(i).slice(0, 300)),
        cap: qc.cap ?? null,
        medianPup: qc.medianPup ?? null,
        traceScore: qc.traceScore ?? null,
        crl: qc.crl ?? null,
        signalStrength: qc.signalStrength ?? null,
      }
    : undefined

/** Plain words for the custody trail and the upload's row: what the QC report said about the well. */
const qcWords = (qc: PlateQc | null) => {
  if (!qc) return ''
  const scores = [qc.traceScore != null ? `Trace Score ${qc.traceScore}` : null, qc.crl != null ? `CRL ${qc.crl}` : null].filter(Boolean).join(', ')
  return [scores, ...(Array.isArray(qc.issues) ? qc.issues : [])].filter(Boolean).join('. ').slice(0, 400)
}

const heldWords = (m: ResultMatch) =>
  m.outcome !== 'unmatched'
    ? `The Sample Name, the file name or the header names kit ${m.code}.`
    : m.reason === 'notThisLab'
    ? `Kit code ${m.code} wasn’t sent to this lab.`
    : m.reason === 'notReady'
      ? `Kit ${m.code} isn’t waiting for a result (${m.status}).`
      : m.reason === 'conflict'
        ? 'The names in these files point to different kits.'
        : 'No kit code in the Sample Name, the file name or the header.'

type UploadDoc = {
  id: string | number
  lab: unknown
  kind: 'well' | 'report' | 'extra'
  plate?: string | null
  well?: string | null
  sampleName?: string | null
  names?: string[] | null
  files?: unknown[] | null
  kit?: unknown
  labBatch?: unknown
  outcome: LabUploadOutcome
  reason?: string | null
  message?: string | null
  qc?: Partial<PlateQc> | null
  createdAt: string
}

type RowData = {
  lab: string
  kind: 'well' | 'report' | 'extra'
  plate: string | null
  well?: string | null
  sampleName?: string | null
  names: string[]
  files: (string | number)[]
  kit?: string | number | null
  labBatch?: string | null
  outcome: LabUploadOutcome
  reason?: string | null
  message?: string | null
  sha256: string
  qc?: PlateQc | null
}

/** One row per identical file from one lab on one site: samples and plate files are counted apart. */
const keyOf = (site: string | undefined, lab: string, kind: RowData['kind'], sha256: string) => `${site ?? ''}|${lab}|${kind === 'well' ? 'sample' : 'file'}|${sha256}`
/** Outcomes that settle a file, so the same bytes aren't taken again. A refused file can be sent again. */
const SETTLED: readonly LabUploadOutcome[] = ['received', 'failed', 'held', 'kept', 'linked']

const duplicateKey = (error: unknown): boolean => {
  const e = error as { code?: unknown; cause?: { code?: unknown }; message?: unknown } | null
  return e?.code === 11000 || e?.cause?.code === 11000 || /E11000|duplicate key/i.test(String(e?.message ?? ''))
}

async function priorRow(req: PayloadRequest, key: string): Promise<UploadDoc | null> {
  return ((await req.payload.find({ collection: 'lab-uploads', where: { uploadKey: { equals: key } }, limit: 1, ...READ, req })).docs[0] as unknown as UploadDoc | undefined) ?? null
}

async function writeRow(req: PayloadRequest, o: ResolvedOptions, site: string | undefined, row: RowData, existing?: UploadDoc | null): Promise<string> {
  const title = [row.plate, row.well, row.kind === 'well' ? row.sampleName : row.names[0]].filter(Boolean).join(' · ').slice(0, 200) || row.names[0] || 'Lab upload'
  const data = {
    ...(o.scope ? { [o.scope.field]: site } : {}),
    title,
    lab: row.lab,
    kind: row.kind,
    plate: row.plate,
    well: row.well ?? null,
    sampleName: row.sampleName ?? null,
    names: row.names.map((n) => n.slice(0, 300)),
    // An existing row's files stay on it beside any new ones.
    files: [...new Set([...(existing?.files ?? []).map((f) => idOf(f)!), ...row.files.map(String)])],
    kit: row.kit ?? null,
    labBatch: row.labBatch ?? null,
    outcome: row.outcome,
    reason: row.reason ?? null,
    message: row.message?.slice(0, 500) ?? null,
    sha256: row.sha256,
    uploadKey: SETTLED.includes(row.outcome) ? keyOf(site, row.lab, row.kind, row.sha256) : null,
    qc: qcFields(row.qc ?? null),
    ...(existing ? {} : { uploadedBy: personOf(o, req)?.id ?? null }),
  }
  try {
    if (existing) {
      await req.payload.update({ collection: 'lab-uploads', id: existing.id, data: data as never, overrideAccess: true, depth: 0, req: sysReq(req, audit(`lab upload ${row.outcome}`)) })
      return String(existing.id)
    }
    return String((await req.payload.create({ collection: 'lab-uploads', data: data as never, overrideAccess: true, depth: 0, req: sysReq(req, audit(`lab upload ${row.outcome}`)) })).id)
  } catch (error) {
    // The same file sent twice at once: the unique index lets only one row exist.
    if (duplicateKey(error) || isWriteConflict(error)) throw busy()
    throw error
  }
}

/** Notes a change on a held row. Its outcome, kit and files stay as they are. */
async function updateRow(req: PayloadRequest, row: UploadDoc, data: { message: string }): Promise<void> {
  try {
    await req.payload.update({ collection: 'lab-uploads', id: row.id, data: data as never, overrideAccess: true, depth: 0, req: sysReq(req, audit('lab upload held again')) })
  } catch (error) {
    if (isWriteConflict(error)) throw busy()
    throw error
  }
}

/**
 * The well of this plate that already has a sample taken for this kit from this lab, other than `well`, or undefined.
 * Null means a sample with no well given.
 */
async function wellWithKit(req: PayloadRequest, o: ResolvedOptions, site: string | undefined, lab: string, plate: string, kit: KitDoc, well: string | null): Promise<string | null | undefined> {
  const where = scoped(o, site, { and: [{ lab: { equals: lab } }, { plate: { equals: plate } }, { kit: { equals: kit.id } }, { outcome: { in: ['received', 'failed'] } }] })
  const docs = (await req.payload.find({ collection: 'lab-uploads', where, limit: 50, ...READ, req })).docs as unknown as UploadDoc[]
  const other = docs.find((d) => (d.well ?? null) !== well)
  return other ? (other.well ?? null) : undefined
}

/** The site keeps files privately and answers their ids. Anything else, and nothing is recorded. */
async function keep(plates: PlatesProvider, args: Parameters<PlatesProvider['keep']>[0]): Promise<(string | number)[]> {
  const ids = await plates.keep(args)
  if (!Array.isArray(ids) || ids.length !== args.files.length || !ids.every((id) => (typeof id === 'string' && id) || typeof id === 'number')) throw new Error('results.plates.keep must answer one file id per file it was given.')
  return ids
}

const plainKit = (kit: KitDoc): KitDoc => {
  const { secretHash: _secret, ...plain } = kit
  return plain as KitDoc
}

/**
 * Take one sample of a plate delivery (the lab's portal users, or kit staff). Matched on the server, checked, handed
 * to the site and recorded, all in one transaction: if `results.accept` or `plates.keep` throws, nothing is written.
 */
export async function receiveSample(req: PayloadRequest, input: SampleInput): Promise<SampleOutcome> {
  const o = optionsOf(req.payload)
  const plates = o.results?.plates
  if (!o.results || !plates) throw noPlates()
  if (!personOf(o, req)) throw notLab()
  const site = await siteOf(o, req)
  return inTransaction(req, async (req) => {
    // The lab first, so someone who isn't the lab's learns nothing about any upload.
    const lab = await labForRequest(req, o, site, input?.lab ?? '')
    const trace = isFile(input?.trace) ? { name: baseName(input.trace.name).slice(0, 300), data: input.trace.data } : null
    const sequence = isFile(input?.seq) ? { name: baseName(input.seq.name).slice(0, 300), data: input.seq.data } : null
    const primary = trace ?? sequence
    if (!primary) throw noFile()
    const max = maxPlateBytesOf(o)
    if ([trace, sequence].some((f) => f && f.data.byteLength > max)) return { result: 'refused' as const, code: null, reason: 'tooBig' as const, message: tooBig(o) }
    if ((trace && !hasExtension(trace.name, traceExtensionsOf(o))) || (sequence && !hasExtension(sequence.name, extensionsOf(o))))
      return { result: 'refused' as const, code: null, reason: 'fileType' as const, message: 'Not a result file. Send a trace with its base calls, or a FASTA or plain text file.' }

    const wellName = plates.wellName ?? parseWellName
    const named = wellName(primary.name) ?? (sequence ? wellName(sequence.name) : null)
    const well = short(input.well, 10) ?? named?.well ?? null
    const plate = short(input.plate, 200)
    const sampleName = short(input.sampleName, 200) ?? named?.sampleName ?? null
    const text = sequence ? new TextDecoder('utf-8').decode(sequence.data) : null
    const header = text === null ? null : fastaHeader(text)
    // The kit code this sample names itself, when every place that names one agrees: a report row found by its well
    // alone counts only when its Sample Name carries the same code.
    const ownCodes = new Set([codeInName(sampleName, () => null), codeInName(header, plates.wellName), codeInName(primary.name, plates.wellName)].filter((c): c is string => Boolean(c)))
    const report = typeof input.qcCsv === 'string' && input.qcCsv.length <= max ? (plates.readReport ?? parseQcCsv)(input.qcCsv) : null
    const qc = report instanceof Map ? qcRowFor(report, { trace: trace?.name, stem: named?.stem, well, code: ownCodes.size === 1 ? [...ownCodes][0] : null }, traceExtensionsOf(o)) : null
    const sha256 = sha256Hex(primary.data)
    const names = [trace?.name, sequence?.name].filter((n): n is string => Boolean(n))
    const files = [trace, sequence].filter((f): f is SampleFile => Boolean(f))
    const labRef = { id: lab.id, name: lab.name }
    const base = { lab: String(lab.id), kind: 'well' as const, plate, well, sampleName, names, sha256, qc }

    const kits = await labKits(req, o, site, lab)
    const match = matchOne(o, { name: primary.name, header, sha256, size: primary.data.byteLength, sampleName, qcSampleName: qc?.sampleName ?? null, qc }, kits, true)
    const prior = await priorRow(req, keyOf(site, String(lab.id), 'well', sha256))
    // One kit in two wells of one plate is a mix-up: the later well is held for kit staff.
    const otherWell = match.outcome !== 'unmatched' && match.outcome !== 'already' && plate ? await wellWithKit(req, o, site, String(lab.id), plate, kits.byCode.get(match.code!)!, well) : undefined
    const heldFor: HeldReason | null = match.outcome === 'unmatched' ? (match.reason ?? 'noCode') : otherWell !== undefined ? 'duplicate' : null

    if (prior?.outcome === 'held') {
      // A held sample stays held until kit staff link it or set it aside. Sent again as it was, nothing changes.
      // Sent with details that would match it differently, the change is noted on its row for kit staff.
      const same = heldFor === prior.reason && (prior.sampleName ?? null) === sampleName && (prior.well ?? null) === well && (prior.plate ?? null) === plate
      if (same) return { result: 'held' as const, code: match.code, reason: heldFor!, upload: String(prior.id), status: match.status, ...(heldFor === 'duplicate' ? { well: otherWell } : {}) }
      const change = `Sent again${[plate ? `on plate ${plate}` : null, well ? `in well ${well}` : null, sampleName ? `with Sample Name ${sampleName}` : null].filter(Boolean).map((x) => ` ${x}`).join(',')}. ${heldFor === 'duplicate' ? `Kit ${match.code} is already in well ${otherWell ?? '(not named)'} of this plate.` : heldWords(match)} Waiting for kit staff.`
      const message = (prior.message ?? '').includes(change) ? (prior.message ?? '') : `${prior.message ? `${prior.message} ` : ''}${change}`.slice(-500)
      await updateRow(req, prior, { message })
      return { result: 'held' as const, code: match.code, reason: 'resent' as const, upload: String(prior.id) }
    }
    if (heldFor) {
      // The same file again: held once, and a sample that already has its outcome isn't held on top of it.
      if (prior) return { result: 'already' as const, code: match.code }
      const kept = await keep(plates, { kind: 'held', files, kit: null, lab: labRef, plate, req })
      const message = heldFor === 'duplicate' ? `Kit ${match.code} is already in well ${otherWell ?? '(not named)'} of this plate.` : heldWords(match)
      const upload = await writeRow(req, o, site, { ...base, files: kept, outcome: 'held', reason: heldFor, message })
      return { result: 'held' as const, code: match.code, reason: heldFor, upload, status: match.status, ...(heldFor === 'duplicate' ? { well: otherWell } : {}) }
    }
    if (match.outcome === 'already' || prior) return { result: 'already' as const, code: match.code }

    const kit = (await findKit(req, match.code!, site))!
    if (!RESULTABLE.includes(kit.status)) throw new KitError('notReady', `Kit ${kit.code} isn’t ready for results: it’s ${kit.status}.`, { code: kit.code, status: kit.status })
    const labBatch = idOf(kit.labBatch)
    const where = { plate, well }
    const record = async (event: Parameters<typeof recordKitEvent>[2]) => {
      try {
        await recordKitEvent(req, kit, event)
      } catch (error) {
        if (isWriteConflict(error)) throw busy()
        throw error
      }
    }

    const fail = async (why: string) => {
      const at = [well ? `well ${well}` : null, plate ? `plate ${plate}` : null].filter(Boolean).join(', ')
      const message = `No usable read from the sequencer${at ? ` (${at})` : ''}${why ? `: ${why}` : ''}`.replace(/[.\s]+$/, '').slice(0, 480) + '.'
      const kept = await keep(plates, { kind: 'failed', files, kit: plainKit(kit), lab: labRef, plate, req })
      const details = { sha256, name: primary.name, ...where, files: kept.map(String), ...(qc ? { qc: qcFields(qc) } : {}) }
      const stands = !NO_RESULT_YET.includes(kit.status)
      if (stands) await record({ type: 'note', source: 'portal', lab: String(lab.id), labBatch, note: `${message} The earlier result stands.`, details })
      else {
        await record({ type: 'failed', source: 'portal', lab: String(lab.id), labBatch, file: kept[0] === undefined ? null : String(kept[0]), note: message, details })
        await completeBatchIfDone(req, o, site, labBatch)
      }
      const upload = await writeRow(req, o, site, { ...base, files: kept, kit: kit.id, labBatch, outcome: 'failed', reason: 'noRead', message }, prior)
      return { result: 'failed' as const, code: kit.code, upload, message, stands }
    }
    const refuse = async (message: string) => {
      await record({ type: 'result-refused', source: 'portal', lab: String(lab.id), labBatch, note: message, details: { name: primary.name, sha256, ...where } })
      // A held copy stays held: the refusal gets its own row, and the lab sends a corrected file.
      const upload = await writeRow(req, o, site, { ...base, files: [], kit: kit.id, labBatch, outcome: 'refused', reason: 'refused', message })
      return { result: 'refused' as const, code: kit.code, reason: 'refused' as const, message: message.slice(0, 300), upload }
    }

    if (match.outcome === 'failed') return fail(qcWords(qc))
    // A lone sequence file is checked as any result file is. A trace is the site's to read.
    const problem = !trace && text !== null ? (o.results!.check?.(text) ?? null) : null
    if (problem) return refuse(problem)
    const rerun = match.outcome === 'rerun'
    const file: ResultFile = { name: primary.name, data: primary.data, text, sha256, size: primary.data.byteLength, fileId: null, type: null, sample: { trace, sequence, plate, well, sampleName, qc } }
    const answer = await o.results!.accept({ kit, file, lab: labRef, rerun, req })
    if (!answer || !['ready', 'review', 'failed'].includes(answer.status)) throw new Error('results.accept must answer { status: "ready" | "review" | "failed" }.')
    const summary = String(answer.summary ?? '').trim()
    if (answer.status === 'failed') return answer.noRead === true ? fail(summary) : refuse(summary || 'The file couldn’t be used.')
    const stored = (Array.isArray(answer.files) ? answer.files : [answer.file]).map((f) => idOf(f)).filter((f): f is string => Boolean(f))
    if (kit.status === 'returned') await record({ type: 'at-lab', source: 'portal', lab: String(lab.id), labBatch })
    await record({
      type: 'results-in',
      source: 'portal',
      lab: String(lab.id),
      labBatch,
      file: idOf(answer.file) ?? stored[0] ?? null,
      details: { sha256, name: primary.name, marker: kit.test ?? null, rerun, status: answer.status, ...where, files: stored, ...(qc ? { qc: qcFields(qc) } : {}) },
    })
    await completeBatchIfDone(req, o, site, labBatch)
    const upload = await writeRow(req, o, site, { ...base, files: stored, kit: kit.id, labBatch, outcome: 'received', message: qcWords(qc) || null }, prior)
    return { result: 'received' as const, code: kit.code, rerun, upload }
  })
}

/**
 * Keep one plate file (the lab's portal users, or kit staff): the QC report, or anything else that came with the
 * plate. Stored privately through `plates.keep`, once per identical file. A file type the site didn't list is refused.
 */
export async function keepPlateFile(req: PayloadRequest, input: { lab: string; plate?: string | null; name: string; data: Uint8Array }): Promise<PlateFileOutcome> {
  const o = optionsOf(req.payload)
  const plates = o.results?.plates
  if (!o.results || !plates) throw noPlates()
  if (!personOf(o, req)) throw notLab()
  const site = await siteOf(o, req)
  return inTransaction(req, async (req) => {
    const lab = await labForRequest(req, o, site, input?.lab ?? '')
    const file = { name: baseName(String(input?.name ?? '')).slice(0, 300), data: input?.data }
    if (!isFile(file)) throw noFile()
    if (file.data.byteLength > maxPlateBytesOf(o)) return { result: 'refused' as const, reason: 'tooBig' as const, message: tooBig(o) }
    const allowed = plates.fileExtensions === 'any' ? null : [...(plates.fileExtensions ?? PLATE_FILE_EXTENSIONS), ...traceExtensionsOf(o), ...extensionsOf(o)]
    if (!extensionOf(file.name) || (allowed && !hasExtension(file.name, allowed))) return { result: 'refused' as const, reason: 'fileType' as const, message: 'That kind of file isn’t kept here, so it wasn’t saved.' }
    const kind = (plates.isReport ?? isQcReport)(file.name) === true ? ('report' as const) : ('extra' as const)
    const sha256 = sha256Hex(file.data)
    const prior = await priorRow(req, keyOf(site, String(lab.id), kind, sha256))
    if (prior) return { result: 'already' as const, kind, upload: String(prior.id) }
    const plate = short(input.plate, 200)
    const kept = await keep(plates, { kind, files: [file], kit: null, lab: { id: lab.id, name: lab.name }, plate, req })
    const upload = await writeRow(req, o, site, { lab: String(lab.id), kind, plate, names: [file.name], files: kept, outcome: 'kept', sha256 })
    return { result: 'kept' as const, kind, upload }
  })
}

// ---------------------------------------------------------------- what each side sees

/** A row as the lab sees it: kit codes, wells, the lab's own names and what happened. No file ids and no kit ids. */
export type LabUploadRow = {
  id: string
  kind: 'well' | 'report' | 'extra'
  plate: string | null
  well: string | null
  sampleName: string | null
  names: string[]
  code: string | null
  outcome: LabUploadOutcome
  reason: string | null
  message: string | null
  qcFlag: string | null
  qcIssues: string[]
  traceScore: number | null
  crl: number | null
  at: string
}
/** A row as kit staff see it: the lab's view, plus the lab, the kit, its batch and where the files were kept. */
export type StaffUploadRow = LabUploadRow & { lab: string; kit: string | null; labBatch: string | null; files: string[] }

const limitOf = (n: unknown) => Math.min(500, Math.max(1, Math.floor(Number(n)) || 200))

async function rows(req: PayloadRequest, o: ResolvedOptions, site: string | undefined, where: Where, limit: unknown): Promise<StaffUploadRow[]> {
  const docs = (await req.payload.find({ collection: 'lab-uploads', where: scoped(o, site, where), sort: '-createdAt', limit: limitOf(limit), ...ONE, pagination: false, req })).docs as unknown as UploadDoc[]
  const kitIds = [...new Set(docs.map((d) => idOf(d.kit)).filter((x): x is string => Boolean(x)))]
  const codes = new Map<string, string>()
  if (kitIds.length) for (const k of (await req.payload.find({ collection: 'kits', where: scoped(o, site, { id: { in: kitIds } }), ...READ, req })).docs as unknown as KitDoc[]) codes.set(String(k.id), k.code)
  return docs.map((d) => ({
    id: String(d.id),
    kind: d.kind,
    plate: d.plate ?? null,
    well: d.well ?? null,
    sampleName: d.sampleName ?? null,
    names: d.names ?? [],
    code: codes.get(idOf(d.kit) ?? '') ?? null,
    outcome: d.outcome,
    reason: d.reason ?? null,
    message: d.message ?? null,
    qcFlag: d.qc?.flag ?? null,
    qcIssues: d.qc?.issues ?? [],
    traceScore: d.qc?.traceScore ?? null,
    crl: d.qc?.crl ?? null,
    at: d.createdAt,
    lab: idOf(d.lab) ?? '',
    kit: idOf(d.kit),
    labBatch: idOf(d.labBatch),
    files: (d.files ?? []).map((f) => idOf(f)).filter((f): f is string => Boolean(f)),
  }))
}

/**
 * A lab's own uploads, newest first (its portal users, or kit staff): only rows of a lab this request may use, on
 * this site. Each row carries kit codes and the lab's own names, and nothing about who a kit is for.
 */
export async function labUploads(req: PayloadRequest, input: { lab: string; limit?: number }): Promise<LabUploadRow[]> {
  const o = optionsOf(req.payload)
  if (!o.results?.plates) throw noPlates()
  if (!personOf(o, req)) throw notLab()
  const site = await siteOf(o, req)
  const lab: LabDoc = await labForRequest(req, o, site, input?.lab ?? '')
  return (await rows(req, o, site, { lab: { equals: lab.id } }, input?.limit)).map(({ lab: _lab, kit: _kit, labBatch: _batch, files: _files, ...row }) => row)
}

/** For kit staff: this site's uploads with these outcomes, newest first. Default: held and failed samples and refusals. */
export async function labUploadsForStaff(req: PayloadRequest, input: { outcomes?: LabUploadOutcome[]; limit?: number } = {}): Promise<StaffUploadRow[]> {
  const o = optionsOf(req.payload)
  if (!o.results?.plates) throw noPlates()
  await requireStaff(o, req)
  const site = await siteOf(o, req)
  const outcomes = (Array.isArray(input?.outcomes) ? input.outcomes : ['held', 'failed', 'refused']).filter((x): x is LabUploadOutcome => (LAB_UPLOAD_OUTCOMES as readonly string[]).includes(x))
  if (!outcomes.length) return []
  return rows(req, o, site, { outcome: { in: outcomes } }, input?.limit)
}
