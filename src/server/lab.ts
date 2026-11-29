import type { PayloadRequest } from 'payload'

import { confirmBatchReceived, labPortal, labsFor, type PortalBatch } from '../lab.js'
import { PLATE_FILE_EXTENSIONS } from '../plates.js'
import { matchResults, maxBase64Of, maxPlateBytesOf, receiveResult, RESULT_EXTENSIONS, tooBigForBase64, traceExtensionsOf, uploadLimitOf, type ResultItem, type ResultMatch } from '../results.js'
import { keepPlateFile, labUploads, receiveSample, type HeldReason, type LabUploadRow } from '../samples.js'
import { KitError } from '../internal.js'
import { KIT_STATUS_LABELS, type KitStatus } from '../status.js'
import { say, serve, text, type ServerResult } from './result.js'

/**
 * Server functions for the lab portal (`/lab`): the lab's portal users and kit staff. What a lab sees is only what
 * `labPortal` reads out: kit codes, statuses and markers. Never a buyer, a keeper, an address, a subject or a result.
 */

export type LabPageData = {
  labs: { id: string; name: string }[]
  /** The lab shown, or null when the person must choose one (or has none). */
  lab: { id: string; name: string; fileNaming: string | null } | null
  batches: PortalBatch[]
  /**
   * How files go up: `fileId` when the site set `results.verifyUpload` (the page's uploader puts the file in the site's
   * storage first and sends its id), else `base64` through the action. `maxBytes` is the largest file either way.
   */
  upload: {
    extensions: string[]
    maxBytes: number
    by: 'fileId' | 'base64'
    /** Set when the site takes plate deliveries (`results.plates`): what `submitSample` and `submitPlateFile` take. */
    plates?: { maxBytes: number; traceExtensions: string[]; fileExtensions: string[] | 'any' }
  }
  /** With plate deliveries: what this lab sent and what happened to each, newest first. `labPage` always sets it. */
  uploads?: LabUploadRow[]
}

/** `/lab`: the labs this person works for, and the chosen one's batches. Anyone with no lab gets the same refusal. */
export function labPage(req: PayloadRequest, input: { lab?: string } = {}): Promise<ServerResult<LabPageData>> {
  return serve(req, async (o) => {
    const labs = await labsFor(req)
    if (!labs.length) throw new KitError('notLab', 'This page is for the labs we work with. If you work at one, ask us to add you to its portal.')
    const wanted = input?.lab ? text(input.lab, 64) : labs.length === 1 ? labs[0]!.id : null
    const plates = o.results?.plates
    const upload: LabPageData['upload'] = { extensions: o.results?.extensions ?? [...RESULT_EXTENSIONS], maxBytes: uploadLimitOf(o), by: o.results?.verifyUpload ? ('fileId' as const) : ('base64' as const) }
    if (plates) upload.plates = { maxBytes: maxPlateBytesOf(o), traceExtensions: traceExtensionsOf(o), fileExtensions: plates.fileExtensions === 'any' ? 'any' : [...(plates.fileExtensions ?? PLATE_FILE_EXTENSIONS)] }
    if (!wanted) return { labs, lab: null, batches: [], upload, uploads: [] }
    const portal = await labPortal(req, { lab: wanted })
    return { labs, lab: portal.lab, batches: portal.batches, upload, uploads: plates ? await labUploads(req, { lab: wanted, limit: 200 }) : [] }
  })
}

/** The lab says a shipped batch arrived. */
export function submitBatchReceived(req: PayloadRequest, input: { batch: string }): Promise<ServerResult<{ kits: number; already: boolean; message: string }>> {
  return serve(req, async (o) => {
    const r = await confirmBatchReceived(req, { batch: text(input?.batch, 64) })
    return { ...r, message: r.already ? say(o, 'lab.alreadyReceived', 'This batch was already marked as received.') : say(o, 'lab.received', 'Thanks. Kits marked as at the lab: {n}.', { n: r.kits }) }
  })
}

export type PreviewRow = ResultMatch & { explanation: string }

const REASON_WORDS: Record<NonNullable<ResultMatch['reason']>, string> = {
  noCode: 'No kit code in the file name or the first line. Rename the file to start with the kit code.',
  notThisLab: 'That kit wasn’t sent to this lab. Check the code.',
  conflict: 'The file name and the first line name different kits. Fix one so they match.',
  notReady: 'That kit can’t take a result now (it’s {status}). Contact us if that looks wrong.',
  tooBig: 'The file is too big. Results are one sample per file.',
  fileType: 'Not a result file. Use a FASTA or plain text file.',
}

/** Which kit each chosen file is for, before anything is sent. Writes nothing. */
export function previewResultFiles(req: PayloadRequest, input: { lab: string; items: ResultItem[] }): Promise<ServerResult<{ matches: PreviewRow[] }>> {
  return serve(req, async (o) => {
    const matches = await matchResults(req, { lab: text(input?.lab, 64), items: Array.isArray(input?.items) ? input.items.slice(0, 1000) : [] })
    return {
      matches: matches.map((m) => ({
        ...m,
        explanation:
          m.outcome === 'ready'
            ? say(o, 'lab.outcome.ready', 'Ready to send.')
            : m.outcome === 'rerun'
              ? say(o, 'lab.outcome.rerun', 'Ready to send, as a re-run: this kit already has a result.')
              : m.outcome === 'already'
                ? say(o, 'lab.outcome.already', 'Already received. It won’t be sent again.')
                : m.outcome === 'failed'
                  ? say(o, 'lab.outcome.failed', 'The QC report shows no usable read. It will be recorded as a failed sample.')
                  : say(o, `lab.reason.${m.reason ?? 'noCode'}`, REASON_WORDS[m.reason ?? 'noCode'], { status: m.status ? (KIT_STATUS_LABELS[m.status as KitStatus] ?? m.status).toLowerCase() : '' }),
      })),
    }
  })
}

export type UploadAnswer = { result: 'received' | 'already' | 'refused' | 'unmatched'; code: string | null; rerun: boolean; message: string }

/**
 * One confirmed result file. With `results.verifyUpload`, `{ lab, fileId }`: the file is already in the site's storage,
 * and bytes are refused (`uploadById`). Without it, `{ lab, name, data }`, with `data` as bytes or base64, up to
 * `results.maxBase64Bytes` (`uploadTooBig` past it), and a file id is refused. Matched again on the server, checked,
 * handed to `results.accept` and recorded, in one transaction.
 */
export function submitResultFile(req: PayloadRequest, input: { lab: string; name: string; data: Uint8Array | string } | { lab: string; fileId: string }): Promise<ServerResult<UploadAnswer>> {
  return serve(req, async (o) => {
    const lab = text(input?.lab, 64)
    const byId = Boolean(o.results?.verifyUpload)
    const given = (input ?? {}) as { name?: unknown; data?: unknown; fileId?: unknown }
    let r
    if (byId || given.fileId !== undefined) {
      if (byId && given.data !== undefined) throw new KitError('uploadById', 'Files are uploaded to storage first here, then sent by their id. Reload the page and send the file again.')
      r = await receiveResult(req, { lab, fileId: text(given.fileId, 200) })
    } else {
      const raw = given.data
      const cap = maxBase64Of(o)
      // Measured on the text before it's decoded, so an oversized body is never turned into bytes.
      if (typeof raw === 'string' && raw.length > Math.ceil((cap * 4) / 3) + 4) throw tooBigForBase64(o)
      const data = raw instanceof Uint8Array ? raw : typeof raw === 'string' ? new Uint8Array(Buffer.from(raw, 'base64')) : null
      if (!data || !data.byteLength) throw new KitError('noFile', 'No file came through. Choose the file again.')
      if (data.byteLength > cap) throw tooBigForBase64(o)
      if (data.byteLength > uploadLimitOf(o)) throw new KitError('tooBig', 'The file is too big. Results are one sample per file.')
      r = await receiveResult(req, { lab, name: text(given.name, 300), data })
    }
    if (r.result === 'received') return { result: 'received', code: r.code, rerun: r.rerun, message: r.rerun ? say(o, 'lab.rerunIn', 'Kit {code}: re-run received.', { code: r.code }) : say(o, 'lab.resultIn', 'Kit {code}: result received.', { code: r.code }) }
    if (r.result === 'already') return { result: 'already', code: r.code, rerun: false, message: say(o, 'lab.outcome.already', 'Already received. It won’t be sent again.') }
    if (r.result === 'refused') return { result: 'refused', code: r.code, rerun: false, message: say(o, 'lab.refused', 'Kit {code}: not taken. {reason}', { code: r.code, reason: r.message }) }
    const m = r.match
    return { result: 'unmatched', code: m.code, rerun: false, message: say(o, `lab.reason.${m.reason ?? 'noCode'}`, REASON_WORDS[m.reason ?? 'noCode'], { status: m.status ? (KIT_STATUS_LABELS[m.status as KitStatus] ?? m.status).toLowerCase() : '' }) }
  })
}

export type SampleAnswer = { result: 'received' | 'already' | 'failed' | 'held' | 'refused'; code: string | null; rerun: boolean; upload: string | null; message: string }
type SentFile = { name: string; data: Uint8Array | string } | null | undefined

/** One file as sent: bytes, or base64 measured before it's decoded so an oversized body is never turned into bytes. */
function bytesOf(file: SentFile, cap: number): { name: string; data: Uint8Array } | null | 'tooBig' {
  if (!file || typeof file !== 'object') return null
  const raw = file.data
  if (typeof raw === 'string' && raw.length > Math.ceil((cap * 4) / 3) + 4) return 'tooBig'
  const data = raw instanceof Uint8Array ? raw : typeof raw === 'string' ? new Uint8Array(Buffer.from(raw, 'base64')) : null
  if (!data || !data.byteLength) return null
  return data.byteLength > cap ? 'tooBig' : { name: text(file.name, 300), data }
}
const overCap = (cap: number) => `This file is over ${cap >= 1024 * 1024 ? `${Math.floor((cap / (1024 * 1024)) * 10) / 10} MB` : `${Math.max(1, Math.floor(cap / 1024))} KB`}, so it wasn’t saved.`

const HELD_WORDS: Record<HeldReason, string> = {
  duplicate: 'This plate already has that kit in well {well}. The sample is held for us to look at.',
  resent: 'This sample is already held for us to look at. We’ve noted what changed.',
  noCode: 'No kit code in the Sample Name, the file name or the first line. It’s held for us to look at.',
  notThisLab: 'That kit wasn’t sent to this lab. The sample is held for us to look at.',
  conflict: 'The names in these files point to different kits. The sample is held for us to look at.',
  notReady: 'That kit isn’t waiting for a result (it’s {status}). The sample is held for us to look at.',
  tooBig: 'The file is too big.',
  fileType: 'Not a result file.',
}

/**
 * One sample of a plate delivery (`results.plates`): `{ lab, plate?, well?, sampleName?, trace?, seq?, qcCsv? }`, with
 * each file as `{ name, data }` and `data` as bytes or base64. Matched on the server, checked, handed to the site and
 * recorded in one transaction. The answer says what happened in words the lab can read.
 */
export function submitSample(
  req: PayloadRequest,
  input: { lab: string; plate?: string | null; well?: string | null; sampleName?: string | null; trace?: SentFile; seq?: SentFile; qcCsv?: string | null },
): Promise<ServerResult<SampleAnswer>> {
  return serve(req, async (o) => {
    if (!o.results?.plates) throw new KitError('noPlates', 'Plate deliveries aren’t set up here.')
    const cap = maxPlateBytesOf(o)
    const trace = bytesOf(input?.trace, cap)
    const seq = bytesOf(input?.seq, cap)
    const qcCsv = typeof input?.qcCsv === 'string' && input.qcCsv.length <= cap ? input.qcCsv : null
    const r =
      trace === 'tooBig' || seq === 'tooBig'
        ? // Still asked as this person for this lab, so someone who isn't the lab's gets the same refusal as ever.
          await receiveSample(req, { lab: text(input?.lab, 64), trace: { name: 'too-big', data: new Uint8Array(cap + 1) } })
        : await receiveSample(req, { lab: text(input?.lab, 64), plate: input?.plate ? text(input.plate, 200) : null, well: input?.well ? text(input.well, 10) : null, sampleName: input?.sampleName ? text(input.sampleName, 200) : null, trace, seq, qcCsv })
    if (r.result === 'received') return { result: 'received', code: r.code, rerun: r.rerun, upload: r.upload, message: r.rerun ? say(o, 'lab.rerunIn', 'Kit {code}: re-run received.', { code: r.code }) : say(o, 'lab.resultIn', 'Kit {code}: result received.', { code: r.code }) }
    if (r.result === 'already') return { result: 'already', code: r.code, rerun: false, upload: null, message: say(o, 'lab.outcome.already', 'Already received. It won’t be sent again.') }
    if (r.result === 'failed') return { result: 'failed', code: r.code, rerun: false, upload: r.upload, message: say(o, 'lab.sampleFailed', 'Kit {code}: recorded as a failed sample. {reason}', { code: r.code, reason: r.message }) }
    if (r.result === 'held') return { result: 'held', code: r.code, rerun: false, upload: r.upload, message: say(o, `lab.held.${r.reason}`, HELD_WORDS[r.reason], { status: r.status ? (KIT_STATUS_LABELS[r.status as KitStatus] ?? r.status).toLowerCase() : '', well: r.well ?? '(not named)' }) }
    if (r.reason === 'tooBig') return { result: 'refused', code: null, rerun: false, upload: null, message: say(o, 'lab.fileTooBig', overCap(cap)) }
    if (r.reason === 'fileType') return { result: 'refused', code: null, rerun: false, upload: null, message: say(o, 'lab.sampleType', r.message) }
    return { result: 'refused', code: r.code, rerun: false, upload: r.upload ?? null, message: say(o, 'lab.refused', 'Kit {code}: not taken. {reason}', { code: r.code ?? '', reason: r.message }) }
  })
}

export type PlateFileAnswer = { result: 'kept' | 'already' | 'refused'; kind: 'report' | 'extra' | null; upload: string | null; message: string }

/** One plate file (`results.plates`): the QC report, or anything else in the delivery. `{ lab, plate?, name, data }`, with `data` as bytes or base64. */
export function submitPlateFile(req: PayloadRequest, input: { lab: string; plate?: string | null; name: string; data: Uint8Array | string }): Promise<ServerResult<PlateFileAnswer>> {
  return serve(req, async (o) => {
    if (!o.results?.plates) throw new KitError('noPlates', 'Plate deliveries aren’t set up here.')
    const cap = maxPlateBytesOf(o)
    const file = bytesOf({ name: input?.name, data: input?.data }, cap)
    if (!file) throw new KitError('noFile', 'No file came through. Choose the file again.')
    const r = await keepPlateFile(req, { lab: text(input?.lab, 64), plate: input?.plate ? text(input.plate, 200) : null, name: file === 'tooBig' ? text(input?.name, 300) : file.name, data: file === 'tooBig' ? new Uint8Array(cap + 1) : file.data })
    if (r.result === 'kept') return { result: 'kept', kind: r.kind, upload: r.upload, message: r.kind === 'report' ? say(o, 'lab.reportKept', 'QC report kept with the plate.') : say(o, 'lab.fileKept', 'Kept with the plate.') }
    if (r.result === 'already') return { result: 'already', kind: r.kind, upload: r.upload, message: say(o, 'lab.fileAlready', 'Already kept. It won’t be saved again.') }
    return { result: 'refused', kind: null, upload: null, message: r.reason === 'tooBig' ? say(o, 'lab.fileTooBig', overCap(cap)) : say(o, 'lab.fileNotKept', r.message) }
  })
}
