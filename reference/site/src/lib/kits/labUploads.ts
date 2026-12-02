import type { Payload, PayloadRequest } from 'payload'
import { APIError } from 'payload'

import { isKitStaff } from '@/collections/Kits/access'
import type { LabUploadOutcome } from '@/collections/Kits'
import { transaction } from '@/lib/animals/keepers'
import { fileBytes } from '@/lib/phylogeny/panels'
import type { User } from '@/payload-types'

import { ctx, idOf, KitError, one, read, recordKitEvent, sys, type KitDoc } from './kits'
import { MARKER_OF } from './lab'
import { baseName, headerLine, isTrace, MAX_LAB_FILE_BYTES, parseQcCsv, parseWellName, qcRowFor, type QcRow } from './plateFiles'
import { fastaProblem, labKits, labOf, matchOne, registerSequence, registerTrace, sha256Hex, type LabKits, type ResultKit, type ResultMatch } from './results'
import { RESULTABLE } from './status'

/**
 * Receiving a lab's results. One call per sample: a plate well's trace
 * (`.ab1`) and base calls (`.seq`) together, or one plain FASTA file. One call per plate file: the QC report or any
 * other file in the delivery, kept with the plate. Every call leaves a `lab-uploads` row saying what happened, so the
 * lab sees its own outcomes after a reload and staff see what needs them.
 *
 * - A sample for a kit this lab was sent is checked, stored privately and handed to the sequence side, with the plate
 *   report's QC flag, issues and scores on its row and its kit event.
 * - A well the QC report scores as no usable read (CRL 0 or Trace Score under 10), or a trace the sequence side
 *   refuses as failed or too short, is a failed sample for its kit: a `failed` kit event the keeper sees in plain
 *   words, and staff replace the kit from Recalls and problems.
 * - A sample whose Sample Name isn't a kit code this lab may report on is kept privately and held for staff, who link
 *   it to a kit (the same checks run again) or set it aside, which deletes its files.
 * - A sample for a known kit whose file the checks refuse is recorded on the kit (`result-refused`, staff only) and on
 *   the lab's list; nothing is stored, so the lab sends a corrected file.
 *
 * The lab never sees keeper or animal: rows and outcomes carry kit codes, wells and the lab's own Sample Names only.
 */

type Req = Partial<PayloadRequest>
export type UploadFile = { name: string; data: Uint8Array }
export type SampleUpload = {
  plate?: string | null
  well?: string | null
  sampleName?: string | null
  trace?: UploadFile | null
  seq?: UploadFile | null
  /** The plate's QC report, as delivered: its row for this well is found by the trace's name. */
  qcCsv?: string | null
  /** Or the QC row itself (a held sample linked later carries its own). */
  qc?: Partial<QcRow> | null
}

export type SampleOutcome =
  | { result: 'received'; code: string; rerun: boolean; upload: string; file: string }
  | { result: 'already'; code: string }
  | { result: 'failed'; code: string; upload: string; message: string }
  | { result: 'held'; code: string | null; reason: NonNullable<ResultMatch['reason']>; upload: string; status?: string }
  | { result: 'refused'; code: string | null; message: string; upload?: string }

/** Kit statuses where a failed read makes the kit a failed sample; past these an earlier result stands. */
const NO_RESULT_YET = ['returned', 'at-lab', 'sequencing'] as const
/** The sequence side's words for a trace with no usable read (`readTrace`): the sample failed, not the file. */
const TRACE_NO_READ = /^This read (failed|is too short to use)/

const mimeOf = (name: string) => {
  const n = name.toLowerCase()
  if (n.endsWith('.pdf')) return 'application/pdf'
  if (n.endsWith('.csv')) return 'text/csv'
  if (isTrace(n)) return 'application/octet-stream'
  return /\.(seq|fasta|fa|fas|fna|ffn|txt)$/.test(n) ? 'text/plain' : 'application/octet-stream'
}

/** Stored privately on the site, owned by the uploader. The stored name never carries the lab's Sample Name. */
async function store(payload: Payload, user: User, tenant: string, f: UploadFile, as: string, kind: 'genetic-data' | 'other', req?: Req) {
  const doc = (await payload.create({
    collection: 'files',
    data: { scope: 'tenant', tenant, kind, visibility: 'private', owner: user.id } as never,
    file: { data: Buffer.from(f.data), mimetype: mimeOf(f.name), name: as, size: f.data.byteLength },
    ...sys,
    context: ctx('lab result file'),
    req,
  })) as unknown as { id: string; checksum?: string | null }
  return { id: String(doc.id), checksum: doc.checksum ?? sha256Hex(f.data) }
}

const removeFiles = async (payload: Payload, ids: string[]) => {
  for (const id of ids) await payload.delete({ collection: 'files', id, ...sys, context: ctx('lab result file removed') }).catch(() => undefined)
}

const qcFields = (qc: Partial<QcRow> | null | undefined) =>
  qc
    ? {
        flag: qc.flag ?? null,
        issues: (qc.issues ?? []).slice(0, 20).map((i) => String(i).slice(0, 300)),
        cap: qc.cap ?? null,
        medianPup: qc.medianPup ?? null,
        traceScore: qc.traceScore ?? null,
        crl: qc.crl ?? null,
        signalStrength: qc.signalStrength ?? null,
      }
    : undefined

/** Plain words for staff and the custody trail: what the QC report said about the well. */
const qcWords = (qc: Partial<QcRow> | null | undefined) => {
  if (!qc) return ''
  const scores = [qc.traceScore != null ? `Trace Score ${qc.traceScore}` : null, qc.crl != null ? `CRL ${qc.crl}` : null].filter(Boolean).join(', ')
  return [scores, ...(qc.issues ?? [])].filter(Boolean).join('. ')
}

type RowData = {
  lab: string
  kind: 'well' | 'report' | 'extra'
  plate?: string | null
  well?: string | null
  sampleName?: string | null
  names: string[]
  files?: string[]
  kit?: string | null
  labBatch?: string | null
  outcome: LabUploadOutcome
  reason?: string | null
  message?: string | null
  sha256?: string | null
  qc?: Partial<QcRow> | null
}

async function writeRow(payload: Payload, user: User, tenant: string, row: RowData, req?: Req, existing?: string | null): Promise<string> {
  const title = [row.plate, row.well, row.kind === 'well' ? row.sampleName : row.names[0]].filter(Boolean).join(' · ').slice(0, 200) || row.names[0] || 'Lab upload'
  const data = {
    tenant,
    title,
    lab: row.lab,
    kind: row.kind,
    plate: row.plate?.slice(0, 200) ?? null,
    well: row.well ?? null,
    sampleName: row.sampleName?.slice(0, 200) ?? null,
    names: row.names.map((n) => n.slice(0, 300)),
    files: row.files ?? [],
    kit: row.kit ?? null,
    labBatch: row.labBatch ?? null,
    outcome: row.outcome,
    reason: row.reason ?? null,
    message: row.message?.slice(0, 500) ?? null,
    sha256: row.sha256 ?? null,
    qc: qcFields(row.qc),
    ...(existing ? {} : { uploadedBy: user.id }),
  }
  if (existing) {
    await payload.update({ collection: 'lab-uploads', id: existing, data: data as never, ...sys, context: ctx(`lab upload ${row.outcome}`), req })
    return existing
  }
  const doc = await payload.create({ collection: 'lab-uploads', data: data as never, ...sys, context: ctx(`lab upload ${row.outcome}`), req })
  return String(doc.id)
}

/** A held row for the same bytes from this lab: sending a plate twice holds its unknown samples once. */
async function heldAlready(payload: Payload, tenant: string, lab: string, sha256: string) {
  const { docs } = await payload.find({ collection: 'lab-uploads', where: { and: [{ tenant: { equals: tenant } }, { lab: { equals: lab } }, { sha256: { equals: sha256 } }, { outcome: { in: ['held', 'kept'] } }] }, limit: 1, ...sys })
  return docs[0] ? String(docs[0].id) : null
}

/** Taxon of the kit's animal, or of its group: the sequence side needs it to pick a panel. */
async function taxonOf(payload: Payload, kit: ResultKit) {
  const animal = kit.animal ? ((await payload.findByID({ collection: 'animals', id: idOf(kit.animal)!, ...sys, disableErrors: true })) as { taxon?: unknown; group?: unknown } | null) : null
  let taxon = idOf(animal?.taxon)
  if (animal && !taxon && animal.group) taxon = idOf(((await payload.findByID({ collection: 'animal-groups', id: idOf(animal.group)!, ...sys, disableErrors: true })) as { taxon?: unknown } | null)?.taxon)
  return taxon
}

/** A batch is complete once every kit in it has an outcome: a result, or a failed sample. */
export async function completeBatchIfDone(payload: Payload, tenant: string, batchId: string | null, req: Req) {
  if (!batchId) return
  const kits = (await payload.find({ collection: 'kits', where: { and: [{ tenant: { equals: tenant } }, { labBatch: { equals: batchId } }] }, ...read, req })).docs as unknown as KitDoc[]
  if (kits.length && kits.every((k) => ['results-in', 'analysis', 'released', 'failed'].includes(k.status)))
    await payload.update({ collection: 'lab-batches', id: batchId, data: { status: 'complete' } as never, ...sys, context: ctx('lab batch complete'), req })
}

type Prepared = {
  well: string | null
  plate: string | null
  sampleName: string | null
  names: string[]
  qc: Partial<QcRow> | null
  /** The bytes the result is judged by: the trace when there is one, else the sequence file. */
  primary: UploadFile
  sha256: string
  seqText: string | null
  header: string | null
  /** A plate well (named by the sequencer), as opposed to a plain FASTA file. */
  plateWell: boolean
}

function prepare(input: SampleUpload): Prepared {
  const primary = input.trace ?? input.seq
  if (!primary) throw new KitError('noFile', 'Choose a file.')
  const named = parseWellName(primary.name) ?? (input.seq ? parseWellName(input.seq.name) : null)
  const seqText = input.seq ? new TextDecoder('utf-8').decode(input.seq.data) : null
  const qc = input.qc ?? (input.qcCsv ? qcRowFor(parseQcCsv(input.qcCsv), { trace: input.trace?.name, stem: named?.stem, well: input.well ?? named?.well }) : null)
  return {
    well: input.well ?? named?.well ?? null,
    plate: input.plate ?? null,
    sampleName: input.sampleName ?? named?.sampleName ?? null,
    names: [input.trace?.name, input.seq?.name].filter((n): n is string => Boolean(n)).map(baseName),
    qc,
    primary,
    sha256: sha256Hex(primary.data),
    seqText,
    header: seqText ? headerLine(seqText) : null,
    plateWell: Boolean(named),
  }
}

/**
 * Take one sample. `link` is staff linking a held sample to a kit: the code is theirs, the files are the ones kept.
 */
export async function receiveSample(
  payload: Payload,
  user: User,
  tenant: string,
  labId: string,
  input: SampleUpload,
  link?: { code: string; upload: string; files: string[] },
): Promise<SampleOutcome> {
  const lab = await labOf(payload, user, tenant, labId)
  const p = prepare(input)
  for (const f of [input.trace, input.seq]) if (f && f.data.byteLength > MAX_LAB_FILE_BYTES) return { result: 'refused', code: null, message: 'This file is over 4 MB, so it wasn’t saved.' }
  const kits = await labKits(payload, tenant, lab.id)
  const match = matchOne({ name: p.primary.name, header: p.header, sha256: p.sha256, size: p.primary.data.byteLength, sampleName: p.sampleName, qcSampleName: p.qc?.sampleName ?? null, qc: p.qc }, kits, link?.code ?? null)
  const base = { lab: lab.id, kind: 'well' as const, plate: p.plate, well: p.well, sampleName: p.sampleName, names: p.names, sha256: p.sha256, qc: p.qc }

  if (match.outcome === 'unmatched') {
    if (link) return { result: 'held', code: match.code, reason: match.reason ?? 'noCode', upload: link.upload, status: match.status }
    // Kept privately for staff to link or set aside. The same bytes are held once.
    const existing = await heldAlready(payload, tenant, lab.id, p.sha256)
    if (existing) return { result: 'held', code: match.code, reason: match.reason ?? 'noCode', upload: existing, status: match.status }
    const files: string[] = []
    try {
      for (const f of [input.trace, input.seq]) if (f) files.push((await store(payload, user, tenant, f, `held-${sha256Hex(f.data).slice(0, 16)}${extOf(f.name)}`, 'genetic-data')).id)
      const upload = await writeRow(payload, user, tenant, { ...base, files, outcome: 'held', reason: match.reason ?? 'noCode', message: heldWords(match) })
      return { result: 'held', code: match.code, reason: match.reason ?? 'noCode', upload, status: match.status }
    } catch (error) {
      await removeFiles(payload, files)
      throw error
    }
  }
  if (match.outcome === 'already') return { result: 'already', code: match.code! }
  const kit = kits.byCode.get(match.code!)!
  if (match.outcome === 'failed') return failSample(payload, user, tenant, lab.id, kit, input, p, base, link, qcWords(p.qc))

  // Which file goes to the sequence side: the trace, if its Sample Name is the kit code (it becomes the record ID);
  // otherwise the base calls, with the header rewritten to the kit code so the lab's own name for the sample stays
  // with the lab.
  const useTrace = Boolean(input.trace && input.trace.name.toLowerCase().endsWith('.ab1') && (!input.seq || p.sampleName === kit.code))
  let text = p.seqText ?? ''
  if (!useTrace && p.plateWell) text = `>${kit.code}${p.well ? ` ${p.well}` : ''}\n${text.replace(/^﻿/, '').split(/\r?\n/).slice(text.startsWith('>') ? 1 : 0).join('\n').trim()}\n`
  const refuse = async (message: string): Promise<SampleOutcome> => {
    await recordKitEvent(payload, {}, kit, { type: 'result-refused', actor: user, source: 'portal', lab: lab.id, labBatch: idOf(kit.labBatch), note: message, details: { name: match.name, sha256: p.sha256, well: p.well, plate: p.plate } })
    const upload = await writeRow(payload, user, tenant, { ...base, kit: kit.id, labBatch: idOf(kit.labBatch), files: [], outcome: 'refused', reason: 'refused', message }, undefined, link?.upload)
    if (link) await removeFiles(payload, link.files)
    return { result: 'refused', code: kit.code, message, upload }
  }
  if (!useTrace) {
    const problem = fastaProblem(text)
    if (problem) return refuse(problem)
  }
  const taxon = await taxonOf(payload, kit)
  const marker = MARKER_OF[kit.test ?? 'cyt-b'] ?? kit.test ?? 'cytb'

  // Stored before the hand-off: the sequence side records the file it's given. Removed again if the hand-off refuses.
  const stored: { id: string; checksum: string; role: 'trace' | 'seq' | 'fasta' }[] = []
  const keep = async (f: UploadFile, role: 'trace' | 'seq' | 'fasta', as: string) => stored.push({ ...(await store(payload, user, tenant, f, as, 'genetic-data')), role })
  const tag = p.sha256.slice(0, 10)
  try {
    if (input.trace) await keep(input.trace, 'trace', `${kit.code}-${tag}${extOf(input.trace.name)}`)
    if (p.plateWell && input.seq) await keep(input.seq, 'seq', `${kit.code}-${tag}.seq`)
    if (!useTrace) {
      const bytes = new TextEncoder().encode(text)
      await keep({ name: 'result.fasta', data: p.plateWell ? bytes : input.seq!.data }, 'fasta', `${kit.code}-${sha256Hex(p.plateWell ? bytes : input.seq!.data).slice(0, 10)}.fasta`)
    }
    const handedFile = stored.find((s) => s.role === (useTrace ? 'trace' : 'fasta'))!
    const outcome = await transaction(payload, async (req) => {
      const fresh = (await payload.findByID({ collection: 'kits', id: kit.id, ...one, req })) as unknown as ResultKit
      if (!RESULTABLE.includes(fresh.status)) throw new KitError('notReady', `Kit ${kit.code} isn’t ready for results: it’s ${fresh.status}.`, { code: kit.code, status: fresh.status })
      const args = { tenant, animal: idOf(kit.animal) ?? '', taxon, kit: kit.id, lab: lab.id, file: handedFile.id, sha256: handedFile.checksum, marker, source: 'kit' as const, collectedAt: kit.sampledAt ?? null, req }
      const handed = useTrace ? await registerTrace(payload, { ...args, bytes: input.trace!.data, fileName: kit.code }) : await registerSequence(payload, { ...args, text: p.plateWell ? text : new TextDecoder('utf-8').decode(input.seq!.data) })
      if (!handed.created) return { already: true as const }
      if (fresh.status === 'returned') await recordKitEvent(payload, req, fresh, { type: 'at-lab', actor: user, source: 'portal', lab: lab.id, labBatch: idOf(kit.labBatch) })
      const rerun = match.outcome === 'rerun'
      await recordKitEvent(payload, req, fresh, {
        type: 'results-in',
        actor: user,
        source: 'portal',
        lab: lab.id,
        labBatch: idOf(kit.labBatch),
        file: handedFile.id,
        details: {
          sha256: handedFile.checksum,
          name: match.name,
          marker,
          rerun,
          sample: handed.sample,
          sequence: handed.sequence,
          ...(p.plateWell ? { plate: p.plate, well: p.well, files: stored.map((s) => s.id) } : {}),
          ...(p.qc ? { qc: qcFields(p.qc) } : {}),
        },
      })
      await completeBatchIfDone(payload, tenant, idOf(kit.labBatch), req)
      const upload = await writeRow(payload, user, tenant, { ...base, kit: kit.id, labBatch: idOf(kit.labBatch), files: stored.map((s) => s.id), outcome: link ? 'linked' : 'received', message: qcWords(p.qc) || null }, req, link?.upload)
      return { already: false as const, rerun, upload }
    })
    if (outcome.already) {
      await removeFiles(payload, stored.map((s) => s.id))
      return { result: 'already', code: kit.code }
    }
    // A linked sample's held copies go once its files are stored under the kit.
    if (link) await removeFiles(payload, link.files)
    return { result: 'received', code: kit.code, rerun: outcome.rerun, upload: outcome.upload, file: handedFile.id }
  } catch (error) {
    await removeFiles(payload, stored.map((s) => s.id))
    if (error instanceof APIError && error.status === 400) {
      // A trace the sequence side judges failed or too short is a failed sample, not a bad file.
      if (useTrace && TRACE_NO_READ.test(error.message)) return failSample(payload, user, tenant, lab.id, kit, input, p, base, link, error.message)
      return refuse(error.message)
    }
    throw error
  }
}

const extOf = (name: string) => /\.[^.]+$/.exec(baseName(name))?.[0]?.toLowerCase() ?? ''

const heldWords = (m: ResultMatch) =>
  m.reason === 'notThisLab'
    ? `Kit code ${m.code} wasn’t sent to this lab.`
    : m.reason === 'notReady'
      ? `Kit ${m.code} isn’t waiting for a result (${m.status}).`
      : m.reason === 'conflict'
        ? 'The names in these files point to different kits.'
        : 'No kit code in the Sample Name, the file name or the header.'

/**
 * No usable read: the files are kept, and the kit becomes a failed sample if it has no result yet. The keeper's
 * tracker then says the test didn't work on this sample and that we'll be in touch; staff replace the kit.
 * A failed re-run of a kit that already has a result is noted on the kit and changes nothing else.
 */
async function failSample(
  payload: Payload,
  user: User,
  tenant: string,
  lab: string,
  kit: ResultKit,
  input: SampleUpload,
  p: Prepared,
  base: Omit<RowData, 'outcome'>,
  link: { upload: string; files: string[] } | undefined,
  why: string,
): Promise<SampleOutcome> {
  const where = [p.well ? `well ${p.well}` : null, p.plate ? `plate ${p.plate}` : null].filter(Boolean).join(', ')
  const message = `No usable read from the sequencer${where ? ` (${where})` : ''}${why ? `: ${why}` : ''}`.replace(/[.\s]+$/, '') + '.'
  const files: string[] = link ? [...link.files] : []
  try {
    if (!link) for (const f of [input.trace, input.seq]) if (f) files.push((await store(payload, user, tenant, f, `${kit.code}-failed-${sha256Hex(f.data).slice(0, 10)}${extOf(f.name)}`, 'genetic-data')).id)
    const upload = await transaction(payload, async (req) => {
      const fresh = (await payload.findByID({ collection: 'kits', id: kit.id, ...one, req })) as unknown as ResultKit
      const details = { sha256: p.sha256, plate: p.plate, well: p.well, files, ...(p.qc ? { qc: qcFields(p.qc) } : {}) }
      if ((NO_RESULT_YET as readonly string[]).includes(fresh.status)) {
        await recordKitEvent(payload, req, fresh, { type: 'failed', actor: user, source: 'portal', lab, labBatch: idOf(kit.labBatch), file: files[0] ?? null, note: message, details })
        await completeBatchIfDone(payload, tenant, idOf(kit.labBatch), req)
      } else await recordKitEvent(payload, req, fresh, { type: 'note', actor: user, source: 'portal', lab, labBatch: idOf(kit.labBatch), note: `${message} The earlier result stands.`, details })
      return writeRow(payload, user, tenant, { ...base, kit: kit.id, labBatch: idOf(kit.labBatch), files, outcome: 'failed', reason: 'noRead', message }, req, link?.upload)
    })
    return { result: 'failed', code: kit.code, upload, message }
  } catch (error) {
    if (!link) await removeFiles(payload, files)
    throw error
  }
}

/** One plain FASTA file, as before plates (kept for the tests and any caller with a single file). */
export function receiveResult(payload: Payload, user: User, tenant: string, labId: string, upload: UploadFile) {
  return receiveSample(payload, user, tenant, labId, { seq: upload, sampleName: baseName(upload.name).replace(/\.[^.]+$/, '') })
}

/** A plate file: the QC report (CSV or PDF) or anything else in the delivery. Kept privately with the plate, once. */
export async function keepPlateFile(payload: Payload, user: User, tenant: string, labId: string, input: { plate?: string | null; file: UploadFile }): Promise<{ result: 'kept' | 'already'; upload: string } | { result: 'refused'; message: string }> {
  const lab = await labOf(payload, user, tenant, labId)
  const name = baseName(input.file.name)
  if (input.file.data.byteLength > MAX_LAB_FILE_BYTES) return { result: 'refused', message: 'This file is over 4 MB, so it wasn’t saved.' }
  const sha256 = sha256Hex(input.file.data)
  const existing = await heldAlready(payload, tenant, lab.id, sha256)
  if (existing) return { result: 'already', upload: existing }
  const report = /qc.?report/i.test(name)
  const stored = await store(payload, user, tenant, input.file, `plate-${sha256.slice(0, 16)}${extOf(name)}`, report ? 'genetic-data' : 'other')
  try {
    const upload = await writeRow(payload, user, tenant, { lab: lab.id, kind: report ? 'report' : 'extra', plate: input.plate ?? null, names: [name], files: [stored.id], outcome: 'kept', sha256 })
    return { result: 'kept', upload }
  } catch (error) {
    await removeFiles(payload, [stored.id])
    throw error
  }
}

// ---------------------------------------------------------------- staff review

type UploadDoc = {
  id: string
  tenant: unknown
  lab: unknown
  kind: 'well' | 'report' | 'extra'
  plate?: string | null
  well?: string | null
  sampleName?: string | null
  names?: string[] | null
  files?: unknown[] | null
  outcome: LabUploadOutcome
  qc?: Partial<QcRow> | null
}

async function heldRow(payload: Payload, user: User, tenant: string, id: string) {
  if (!isKitStaff(user, tenant)) throw new KitError('staffOnly', 'Only the site’s kit staff can do this.')
  const row = /^[a-f0-9]{24}$/.test(id) ? ((await payload.findByID({ collection: 'lab-uploads', id, ...sys, disableErrors: true })) as unknown as UploadDoc | null) : null
  if (!row || idOf(row.tenant) !== tenant) throw new KitError('noUpload', 'That upload isn’t here.')
  if (row.outcome !== 'held') throw new KitError('notHeld', 'That upload isn’t waiting for review any more.')
  return row
}

/**
 * Staff link a held sample to a kit: the kept files go through the same checks and hand-off as an upload, as if the
 * lab had named the kit. The kit must be one this lab was sent and waiting for a result. On a refusal or a failed read
 * the row says so; on a mismatch it stays held.
 */
export async function linkHeld(payload: Payload, user: User, tenant: string, id: string, code: string): Promise<SampleOutcome> {
  const row = await heldRow(payload, user, tenant, id)
  const normalized = /^\d{8,20}$/.test(code.replace(/\s/g, '')) ? code.replace(/\s/g, '') : null
  if (!normalized) throw new KitError('notACode', 'That isn’t a kit code. Kit codes are the 8 to 20 digits under the barcode.')
  const ids = (row.files ?? []).map(idOf).filter((x): x is string => Boolean(x))
  const docs = ids.length ? ((await payload.find({ collection: 'files', where: { id: { in: ids } }, ...sys, pagination: false })).docs as unknown as { id: string; filename?: string | null; prefix?: string | null; checksum?: string | null }[]) : []
  const names = row.names ?? []
  const input: SampleUpload = { plate: row.plate, well: row.well, sampleName: row.sampleName, qc: row.qc ? { ...row.qc, issues: row.qc.issues ?? [] } : null }
  for (const doc of docs) {
    const data = new Uint8Array(await fileBytes(payload, doc))
    // The bytes must be the ones kept: a file changed in storage is never handed on.
    if (doc.checksum && sha256Hex(data) !== doc.checksum) throw new KitError('fileChanged', 'A kept file has changed since it was uploaded. Set it aside and ask the lab to send it again.')
    const original = names.find((n) => (isTrace(n) ? isTrace(doc.filename ?? '') && extOf(n) === extOf(doc.filename ?? '') : !isTrace(doc.filename ?? '') && !isTrace(n))) ?? doc.filename ?? 'file'
    if (isTrace(doc.filename ?? '')) input.trace = { name: original, data }
    else input.seq = { name: original, data }
  }
  const out = await receiveSample(payload, user, tenant, idOf(row.lab)!, input, { code: normalized, upload: row.id, files: ids })
  if (out.result !== 'held') await payload.update({ collection: 'lab-uploads', id: row.id, data: { review: { by: user.id, at: new Date().toISOString(), note: `Linked to kit ${normalized}` } } as never, ...sys, context: ctx('lab upload reviewed') })
  return out
}

/** Staff set a held sample aside: its kept files are deleted and the row says who and why. */
export async function rejectHeld(payload: Payload, user: User, tenant: string, id: string, note?: string) {
  const row = await heldRow(payload, user, tenant, id)
  await removeFiles(payload, (row.files ?? []).map(idOf).filter((x): x is string => Boolean(x)))
  await payload.update({
    collection: 'lab-uploads',
    id: row.id,
    data: { outcome: 'rejected', files: [], review: { by: user.id, at: new Date().toISOString(), note: note?.trim().slice(0, 300) || null } } as never,
    ...sys,
    context: ctx('lab upload set aside'),
  })
  return { ok: true as const }
}

// ---------------------------------------------------------------- what each side sees

export type LabUploadRow = {
  id: string
  kind: 'well' | 'report' | 'extra'
  plate: string | null
  well: string | null
  sampleName: string | null
  names: string[]
  kit: string | null
  code: string | null
  outcome: LabUploadOutcome
  reason: string | null
  message: string | null
  qcFlag: string | null
  qcIssues: string[]
  traceScore: number | null
  crl: number | null
  at: string
  lab: string
}

async function rows(payload: Payload, where: object, limit: number): Promise<LabUploadRow[]> {
  const docs = (await payload.find({ collection: 'lab-uploads', where: where as never, sort: '-createdAt', limit, ...sys })).docs as unknown as (UploadDoc & { kit?: unknown; reason?: string | null; message?: string | null; createdAt: string })[]
  const kitIds = [...new Set(docs.map((d) => idOf(d.kit)).filter((x): x is string => Boolean(x)))]
  const codes = kitIds.length ? new Map(((await payload.find({ collection: 'kits', where: { id: { in: kitIds } }, ...read, select: { code: true } })).docs as unknown as { id: string; code: string }[]).map((k) => [String(k.id), k.code])) : new Map<string, string>()
  return docs.map((d) => ({
    id: String(d.id),
    kind: d.kind,
    plate: d.plate ?? null,
    well: d.well ?? null,
    sampleName: d.sampleName ?? null,
    names: d.names ?? [],
    kit: idOf(d.kit),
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
  }))
}

/**
 * The lab's own uploads, newest first, for its portal page: only rows of a lab this person may use (checked again
 * here), never another lab's. Rows carry kit codes and the lab's own names, nothing about keepers or animals.
 */
export async function labUploadsFor(payload: Payload, user: User, tenant: string, labId: string, limit = 200): Promise<LabUploadRow[]> {
  const lab = await labOf(payload, user, tenant, labId)
  return rows(payload, { and: [{ tenant: { equals: tenant } }, { lab: { equals: lab.id } }] }, limit)
}

/** For kit staff: held samples, failed samples and recent refusals on this site, newest first. */
export async function uploadsForStaff(payload: Payload, user: User, tenant: string, outcomes: LabUploadOutcome[], limit = 200): Promise<LabUploadRow[]> {
  if (!isKitStaff(user, tenant)) throw new KitError('staffOnly', 'Only the site’s kit staff can do this.')
  return rows(payload, { and: [{ tenant: { equals: tenant } }, { outcome: { in: outcomes } }] }, limit)
}

export type { LabKits }
