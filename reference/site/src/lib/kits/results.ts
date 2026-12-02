import { registerSequence as registerPhylogenySequence, registerTrace as registerPhylogenyTrace } from '@extantape/payload-plugin-onephylogeny'
import { createHash } from 'node:crypto'

import type { Payload, PayloadRequest } from 'payload'

import type { User } from '@/payload-types'

import { idOf, KitError, read, sys, type KitDoc } from './kits'
import { codeIn, codeInName, qcSaysNoRead } from './plateFiles'

const plain = { ...sys, pagination: false } as const
import { canUseLab, canUseLabFor, type BatchDoc, type LabDoc } from './lab'
import { batchKindWhere, kindOfKitTest } from './labKinds'
import { RESULTABLE } from './status'

/**
 * The lab uploads result files in its portal, a plate folder as the sequencer makes
 * it or plain FASTA files. Each sample is matched to a kit by the kit code in its Sample Name, its file name,
 * its header or the plate's QC report, previewed, and written only when the uploader confirms (./labUploads.ts).
 * Files are stored privately (`files`, the site's scope) and handed to the sequence side through one call,
 * `registerTrace` or `registerSequence`. Nothing here releases anything to customers:
 * results reach them only after review.
 */

type Req = Partial<PayloadRequest>

/** File types read as one sample's result: sequence files and Sanger traces. A zip of them is unpacked in the browser first. */
export const RESULT_EXTENSIONS = ['.fasta', '.fa', '.fas', '.fna', '.ffn', '.seq', '.txt', '.ab1'] as const
export { MAX_LAB_FILE_BYTES as MAX_RESULT_BYTES } from './plateFiles'
import { MAX_LAB_FILE_BYTES as MAX_RESULT_BYTES } from './plateFiles'

const baseName = (name: string) => name.split(/[\\/]/).pop() ?? name
export const hasResultExtension = (name: string) => RESULT_EXTENSIONS.some((e) => baseName(name).toLowerCase().endsWith(e))
export const sha256Hex = (data: Uint8Array | string) => createHash('sha256').update(data).digest('hex')

/** The first line of a file, if it's a FASTA header. */
export { headerLine as fastaHeader } from './plateFiles'

const DNA = /^[ACGTURYKMSWBDHVN.-]+$/i

/**
 * Why a result file can't be taken, in plain words, or null. The same checks the sequence plugin
 * makes (one record, not empty, DNA letters), so most refusals happen before anything is stored.
 */
export function fastaProblem(text: string): string | null {
  const body = text.replace(/^﻿/, '').trim()
  if (!body) return 'The file is empty.'
  const lines = body.split(/\r?\n/)
  if (!lines[0]!.startsWith('>')) return 'This isn’t a FASTA file: the first line should start with ">" and the kit code.'
  const headers = lines.filter((l) => l.startsWith('>')).length
  if (headers > 1) return `The file has ${headers} records. Upload one sample per file.`
  const sequence = lines.slice(1).join('').replace(/\s/g, '')
  if (!sequence) return 'The file has a header but no sequence.'
  if (!DNA.test(sequence)) return 'The sequence has letters that aren’t DNA (A, C, G, T and the usual ambiguity codes).'
  return null
}

// ---------------------------------------------------------------- the hand-off

export type RegisterSequenceArgs = {
  tenant: string
  animal: string
  taxon?: string | null
  kit: string
  lab: string
  /** The `files` record holding the raw file. */
  file: string
  sha256: string
  /** The file's contents, as stored. */
  text: string
  marker: string
  source?: 'kit' | 'upload' | 'historic'
  collectedAt?: string | null
  req?: Req
}
export type RegisterSequenceResult = { sample: string | null; sequence: string | null; created: boolean }

/**
 * The hand-off to the sequence side: `registerSequence` from
 * @extantape/payload-plugin-onephylogeny records the lab's file as a sample and a sequence, status
 * "received", where the phylogeny sweep picks it up. It refuses what it can't use (not one record, not DNA,
 * too short for the marker, no animal or species, the hash) as a 400, which the lab portal shows as a
 * refusal. Calling it again with the same kit and file changes nothing (`created: false`). Kits checks
 * first that this lab may submit for this kit; the plugin writes with full access.
 */
export async function registerSequence(payload: Payload, args: RegisterSequenceArgs): Promise<RegisterSequenceResult> {
  const out = await registerPhylogenySequence(payload, {
    tenant: args.tenant,
    animal: args.animal ?? '',
    ...(args.taxon ? { taxon: args.taxon } : {}),
    kit: args.kit,
    lab: args.lab,
    file: args.file,
    sha256: args.sha256,
    text: args.text,
    marker: args.marker,
    source: args.source ?? 'kit',
    ...(args.collectedAt ? { collectedAt: args.collectedAt } : {}),
    req: args.req as never,
  })
  return { sample: String(out.sample.id), sequence: String(out.sequence.id), created: out.created }
}

/**
 * The same hand-off for a Sanger trace (.ab1): the plugin trims the read by quality and refuses, as a 400, a file that
 * isn't a chromatogram and a read that failed or is too short to use. The trace's own sample name becomes the
 * sequence's record ID, so only a trace whose Sample Name is the kit code is handed off this way (./labUploads.ts).
 */
export async function registerTrace(payload: Payload, args: Omit<RegisterSequenceArgs, 'text'> & { bytes: Uint8Array; fileName?: string }): Promise<RegisterSequenceResult> {
  const out = await registerPhylogenyTrace(payload, {
    tenant: args.tenant,
    animal: args.animal ?? '',
    ...(args.taxon ? { taxon: args.taxon } : {}),
    kit: args.kit,
    lab: args.lab,
    file: args.file,
    sha256: args.sha256,
    bytes: args.bytes,
    ...(args.fileName ? { fileName: args.fileName } : {}),
    marker: args.marker,
    source: args.source ?? 'kit',
    ...(args.collectedAt ? { collectedAt: args.collectedAt } : {}),
    req: args.req as never,
  })
  return { sample: String(out.sample.id), sequence: String(out.sequence.id), created: out.created }
}

// ---------------------------------------------------------------- matching

export type ResultKit = KitDoc & { labBatch?: unknown; test?: string | null; sampledAt?: string | null }

/**
 * Genomics kits in genomics batches that went to this lab, by code, with the SHA-256 of results already received.
 * Result files here are sequences, so a pathogen batch or kit is never matched: to the uploader it is a kit
 * that wasn't sent to this lab.
 */
export async function labKits(payload: Payload, tenant: string, lab: string, req?: Req) {
  const batches = (
    await payload.find({ collection: 'lab-batches', where: { and: [{ tenant: { equals: tenant } }, { lab: { equals: lab } }, { status: { in: ['shipped', 'received', 'complete'] } }, batchKindWhere(['genomics'])] }, ...read, req })
  ).docs as unknown as BatchDoc[]
  const kits = batches.length
    ? ((await payload.find({ collection: 'kits', where: { and: [{ tenant: { equals: tenant } }, { labBatch: { in: batches.map((b) => b.id) } }] }, ...read, req })).docs as unknown as ResultKit[]).filter((k) => kindOfKitTest(k.test) === 'genomics')
    : []
  const events = kits.length
    ? (await payload.find({ collection: 'kit-events', where: { and: [{ kit: { in: kits.map((k) => k.id) } }, { type: { equals: 'results-in' } }] }, ...plain, req })).docs
    : []
  const received = new Map<string, Set<string>>()
  for (const e of events) {
    const sha = (e.details as { sha256?: string } | null)?.sha256
    if (sha) received.set(idOf(e.kit)!, (received.get(idOf(e.kit)!) ?? new Set()).add(sha))
  }
  return { byCode: new Map(kits.map((k) => [k.code, k])), received }
}

export type ResultItem = {
  name: string
  header?: string | null
  sha256?: string | null
  size?: number | null
  /** A plate well's Sample Name, from its file names, and the Sample Name the QC report gives for it. */
  sampleName?: string | null
  qcSampleName?: string | null
  /** The QC report's scores for the well, to tell a well with no usable read. */
  qc?: { crl?: number | null; traceScore?: number | null } | null
}
export type ResultMatch = {
  name: string
  code: string | null
  /** `failed`: the QC report says the well has no usable read, recorded as a failed sample for the kit. */
  outcome: 'ready' | 'rerun' | 'already' | 'failed' | 'unmatched'
  /** Why a file can't be matched: no code in it, a code not sent to this lab, two codes, a kit not ready, too big, not a result file. */
  reason?: 'noCode' | 'notThisLab' | 'conflict' | 'notReady' | 'tooBig' | 'fileType'
  status?: string
}

export type LabKits = Awaited<ReturnType<typeof labKits>>

/**
 * Which kit a sample is for. Every place a code can be (the Sample Name, the file name, the header, the QC report's
 * Sample Name) is read; codes this lab was sent count, and two different ones refuse the match. A `force` code (staff
 * linking a held sample) is the only one read.
 */
export function matchOne(item: ResultItem, kits: LabKits, force?: string | null): ResultMatch {
  const name = baseName(item.name)
  if (!hasResultExtension(name)) return { name, code: null, outcome: 'unmatched', reason: 'fileType' }
  if ((item.size ?? 0) > MAX_RESULT_BYTES) return { name, code: null, outcome: 'unmatched', reason: 'tooBig' }
  const found = force ? [force] : [codeIn(item.sampleName), codeInName(item.header), codeInName(name), codeIn(item.qcSampleName)].filter((c): c is string => Boolean(c))
  const known = found.filter((c) => kits.byCode.has(c))
  if (new Set(known).size > 1) return { name, code: null, outcome: 'unmatched', reason: 'conflict' }
  const code = known[0] ?? null
  if (!code) return { name, code: found[0] ?? null, outcome: 'unmatched', reason: found.length ? 'notThisLab' : 'noCode' }
  const kit = kits.byCode.get(code)!
  if (!RESULTABLE.includes(kit.status)) return { name, code, outcome: 'unmatched', reason: 'notReady', status: kit.status }
  const shas = kits.received.get(kit.id)
  if (item.sha256 && shas?.has(item.sha256)) return { name, code, outcome: 'already' }
  if (qcSaysNoRead(item.qc)) return { name, code, outcome: 'failed' }
  return { name, code, outcome: shas?.size ? 'rerun' : 'ready' }
}


/** The preview: which kit each file is for, and which files don't match. Writes nothing. */
export async function matchResults(payload: Payload, user: User, tenant: string, labId: string, items: ResultItem[]): Promise<ResultMatch[]> {
  const lab = await labOf(payload, user, tenant, labId)
  const kits = await labKits(payload, tenant, lab.id)
  // A second file for the same kit in one upload is saved after the first, so it's a re-run.
  const seen = new Set<string>()
  return items.slice(0, 1000).map((item) => {
    const m = matchOne(item, kits)
    if (m.outcome === 'ready' || m.outcome === 'rerun') {
      if (seen.has(m.code!)) m.outcome = 'rerun'
      seen.add(m.code!)
    }
    return m
  })
}

export async function labOf(payload: Payload, user: User, tenant: string, labId: string, req?: Req): Promise<LabDoc> {
  if (!/^[a-f0-9]{24}$/.test(labId)) throw new KitError('noLab', 'Choose a lab.')
  const lab = (await payload.findByID({ collection: 'labs', id: labId, ...sys, disableErrors: true, req })) as unknown as LabDoc | null
  if (!lab || idOf(lab.tenant) !== tenant) throw new KitError('noLab', 'Choose a lab.')
  if (!canUseLab(user, lab)) throw new KitError('notLab', 'Only this lab’s portal users can do this.')
  // Sequence uploads are genomics work: a lab set up for pathogen tests only has none.
  if (!canUseLabFor(user, lab, 'genomics')) throw new KitError('labNotGenomics', 'This lab isn’t set up for genomics tests.')
  return lab
}
