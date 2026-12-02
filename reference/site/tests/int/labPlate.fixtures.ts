import { zipSync } from 'fflate'

import { DEMO_CYTB, DEMO_CYTB_ALT } from '@/lib/kits/demoSequence'

/**
 * A made-up plate in the layout a sequencing lab really delivers (notes: lab-delivery-sample-zenith-2026-11-25): one
 * `Plate_<date>_<name>/` folder with, per well, `<Well>_<SampleName>_<date>_<time>.ab1` and `.seq`, and the plate's QC
 * report as a CSV (an issues table, then a per-sample table) and a PDF. Everything is invented: the sequences are the
 * public demo cyt-b records the seeds use, the scores and issues are made up, the kit codes are whatever the test
 * passes, and the PDF says it is a sample. No partner's file is copied here.
 */

export type MadeUpWell = {
  well: string
  /** What the lab typed in Sample Name: a kit code, or a nickname. */
  sampleName: string
  /** Base calls; quality 40 each unless `quality` says otherwise. */
  bases: string
  quality?: number[]
  traceScore: number
  crl: number
  issues?: string[]
  time: string
  /** Leave out the trace or the base calls, to test a well with one file. */
  noTrace?: boolean
  noSeq?: boolean
}

export const PLATE_DATE = '20261120'
export const PLATE_NAME = `Plate_${PLATE_DATE}_MADEUPPLATE`

/**
 * A minimal ABIF (.ab1) file: the header and directory, and the entries the reader uses: PBAS2 (base calls), PCON2
 * (one quality byte per base) and SMPL1 (the sample name, a Pascal string). Big-endian, as ABIF is.
 */
export function madeUpTrace(sampleName: string, bases: string, quality: number[]): Uint8Array {
  const enc = new TextEncoder()
  const name = enc.encode(sampleName).subarray(0, 255)
  const entries = [
    { tag: 'PBAS', n: 2, type: 2, data: enc.encode(bases) },
    { tag: 'PCON', n: 2, type: 2, data: Uint8Array.from(quality) },
    { tag: 'SMPL', n: 1, type: 18, data: Uint8Array.from([name.length, ...name]) },
  ]
  const header = 128
  let at = header
  const placed = entries.map((e) => {
    const offset = e.data.length > 4 ? at : 0
    if (e.data.length > 4) at += e.data.length
    return { ...e, offset }
  })
  const dirOffset = at
  const out = new Uint8Array(dirOffset + placed.length * 28)
  const view = new DataView(out.buffer)
  out.set(enc.encode('ABIF'), 0)
  view.setInt16(4, 101)
  // The root directory entry: name tdir, number 1, type 1023, element size 28, count, size, offset.
  out.set(enc.encode('tdir'), 6)
  view.setInt32(10, 1)
  view.setInt16(14, 1023)
  view.setInt16(16, 28)
  view.setInt32(18, placed.length)
  view.setInt32(22, placed.length * 28)
  view.setInt32(26, dirOffset)
  for (const [i, e] of placed.entries()) {
    const d = dirOffset + i * 28
    out.set(enc.encode(e.tag), d)
    view.setInt32(d + 4, e.n)
    view.setInt16(d + 8, e.type)
    view.setInt16(d + 10, 1)
    view.setInt32(d + 12, e.data.length)
    view.setInt32(d + 16, e.data.length)
    if (e.data.length > 4) {
      view.setInt32(d + 20, e.offset)
      out.set(e.data, e.offset)
    } else out.set(e.data, d + 20)
  }
  return out
}

/** The default made-up plate: two good wells for kits, one with no usable read, one named with a nickname. */
export function madeUpWells(codes: [string, string, string]): MadeUpWell[] {
  return [
    { well: 'A1', sampleName: codes[0], bases: DEMO_CYTB, traceScore: 31, crl: 430, time: '101500' },
    { well: 'B1', sampleName: codes[1], bases: DEMO_CYTB_ALT, traceScore: 22, crl: 380, issues: ['The average basecall quality value is below 30.'], time: '101501' },
    { well: 'C1', sampleName: codes[2], bases: 'A', quality: [3], traceScore: 5, crl: 0, issues: ['No sample was detected. Verify that the sample volume follows recommendations in the user manual.'], time: '101502' },
    { well: 'D1', sampleName: 'Made-up Nickname', bases: DEMO_CYTB, traceScore: 29, crl: 420, time: '101503' },
  ]
}

const q = (s: string | number) => `"${String(s).replace(/"/g, '""')}"`

/** The plate's files, by path, as the sequencer would write them. */
export function madeUpPlate(wells: MadeUpWell[], plate = PLATE_NAME): { path: string; data: Uint8Array }[] {
  const enc = new TextEncoder()
  const out: { path: string; data: Uint8Array }[] = []
  const stem = (w: MadeUpWell) => `${w.well}_${w.sampleName}_${PLATE_DATE}_${w.time}`
  for (const w of wells) {
    const quality = w.quality ?? [...w.bases].map(() => 40)
    if (!w.noTrace) out.push({ path: `${plate}/${stem(w)}.ab1`, data: madeUpTrace(w.sampleName, w.bases, quality) })
    // The base calls, FASTA style, with the trace's file name as the header (as the real ones are).
    if (!w.noSeq) out.push({ path: `${plate}/${stem(w)}.seq`, data: enc.encode(`>${stem(w)}.ab1\n${w.bases.match(/.{1,60}/g)!.join('\n')}\n`) })
  }
  const issues = wells.flatMap((w) => (w.issues ?? []).map((i) => [q(`${stem(w)}.ab1`), q('CAUTION(orange)'), q(i)].join(',')))
  const csv = [
    [q('Sample File Name'), q('QC'), q('Issues')].join(','),
    ...issues,
    ['Sample File Name', 'Sample Name', 'Well ID', 'Cap#', 'Median PUP', 'Trace Score', 'CRL', 'Signal Strength'].map(q).join(','),
    ...wells.map((w, i) => [`${stem(w)}.ab1`, w.sampleName, w.well, i + 1, 4, w.traceScore, w.crl, 210.5].map(q).join(',')),
  ].join('\r\n')
  out.push({ path: `${plate}/${plate}_QCReport_${PLATE_DATE}_101500.csv`, data: enc.encode(`${csv}\r\n`) })
  out.push({ path: `${plate}/${plate}_QCReport_${PLATE_DATE}_101500.pdf`, data: enc.encode('%PDF-1.4\n% MADE-UP SAMPLE QC REPORT. NOT A REAL RESULT.\n%%EOF\n') })
  // Something the portal doesn't read: listed and kept, never dropped.
  out.push({ path: `${plate}/run-settings.xml`, data: enc.encode('<run><note>made up</note></run>\n') })
  return out
}

/** The plate zipped, folder and all, as a lab would send it. */
export const madeUpPlateZip = (wells: MadeUpWell[], plate = PLATE_NAME) => zipSync(Object.fromEntries(madeUpPlate(wells, plate).map((f) => [f.path, f.data])))
