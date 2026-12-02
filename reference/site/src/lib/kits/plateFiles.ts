/**
 * Reading a lab's plate delivery as the sequencer makes it. Pure:
 * used in the browser to sort a zip before anything is sent, and on the server to check each well again.
 *
 * A plate is one folder, `Plate_<YYYYMMDD>_<PlateName>/`, holding per well a trace (`.ab1`) and its base calls
 * (`.seq`, FASTA style with the trace's file name as the header), both named `<Well>_<SampleName>_<YYYYMMDD>_<HHMMSS>`,
 * and the plate's QC report as a CSV and a PDF. The lab puts our kit code in Sample Name, so every name carries it.
 * Plain FASTA files named with the kit code still work. Anything else is listed and kept with the plate, never dropped.
 */

/** Sequence files the portal reads as one sample each. */
export const SEQUENCE_EXTENSIONS = ['.seq', '.fasta', '.fa', '.fas', '.fna', '.ffn', '.txt'] as const
/** Sanger traces. Only `.ab1` is read; the others are kept with the well. */
export const TRACE_EXTENSIONS = ['.ab1', '.abi', '.scf'] as const
/** What the file picker offers. Any other file inside a zip is still listed and kept. */
export const PICKER_ACCEPT = [...SEQUENCE_EXTENSIONS, ...TRACE_EXTENSIONS, '.csv', '.pdf', '.zip'].join(',')
/**
 * Largest single file the portal takes: each request is capped near 4.5 MB by the host, so one file stops at 4 MB. A
 * trace is about 0.5 MB and a plate's QC PDF about 3 MB. Bigger files are listed as too big, never dropped silently.
 */
export const MAX_LAB_FILE_BYTES = 4 * 1024 * 1024

export const baseName = (path: string) => path.split(/[\\/]/).pop() ?? path
const lower = (s: string) => s.toLowerCase()
const extOf = (name: string) => {
  const m = /\.[^.]+$/.exec(baseName(name))
  return m ? lower(m[0]) : ''
}
export const isTrace = (name: string) => (TRACE_EXTENSIONS as readonly string[]).includes(extOf(name))
export const isSequenceFile = (name: string) => (SEQUENCE_EXTENSIONS as readonly string[]).includes(extOf(name))

/** The kit code in a piece of text: 8 to 20 digits standing alone (the tube barcode is 12). */
export const codeIn = (s: string | null | undefined) => /(?<!\d)(\d{8,20})(?!\d)/.exec(s ?? '')?.[1] ?? null

/**
 * The kit code in a file name or header line. A sequencer's well name (`A1_<SampleName>_<date>_<time>`, also the
 * header of its `.seq`) is read for its Sample Name only, so the run's date is never taken for a code.
 */
export function codeInName(s: string | null | undefined): string | null {
  const text = (s ?? '').replace(/^>/, '').trim()
  const well = parseWellName(text) ?? parseWellName(text.split(/\s/)[0] ?? '')
  return well ? codeIn(well.sampleName) : codeIn(text)
}

/** `<Well>_<SampleName>_<YYYYMMDD>_<HHMMSS>`, the sequencer's per-well name. Sample names may hold spaces and underscores. */
const WELL_NAME = /^([A-P](?:0?[1-9]|1\d|2[0-4]))_(.+)_(\d{8})_(\d{6})$/i

export type WellName = { well: string; sampleName: string; date: string; time: string; stem: string }

/** The parts of a per-well file name, or null for any other name. */
export function parseWellName(name: string): WellName | null {
  const stem = baseName(name).replace(/\.[^.]+$/, '')
  const m = WELL_NAME.exec(stem)
  if (!m) return null
  const well = `${m[1]![0]!.toUpperCase()}${Number(m[1]!.slice(1))}`
  return { well, sampleName: m[2]!.trim(), date: m[3]!, time: m[4]!, stem }
}

/** `Plate_<YYYYMMDD>_<PlateName>`: the plate folder, if a path sits in one. */
export function plateOf(path: string): string | null {
  const parts = path.split(/[\\/]/).filter(Boolean)
  for (let i = parts.length - 2; i >= 0; i--) if (/^plate_/i.test(parts[i]!)) return parts[i]!
  return parts.length > 1 ? parts[parts.length - 2]! : null
}

export const isQcReport = (name: string) => /qc.?report/i.test(baseName(name)) && ['.csv', '.pdf'].includes(extOf(name))

// ---------------------------------------------------------------- the QC report CSV

export type QcRow = {
  /** The trace file the row is about, as the sequencer named it. */
  file: string
  sampleName: string | null
  well: string | null
  /** The worst flag on the issues table, as written (for example "CAUTION(orange)"). */
  flag: string | null
  issues: string[]
  cap: number | null
  medianPup: number | null
  traceScore: number | null
  crl: number | null
  signalStrength: number | null
}

/** One CSV line into cells: quoted cells, doubled quotes inside them, commas. */
function cells(line: string): string[] {
  const out: string[] = []
  let cell = ''
  let quoted = false
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!
    if (quoted) {
      if (c === '"' && line[i + 1] === '"') {
        cell += '"'
        i++
      } else if (c === '"') quoted = false
      else cell += c
    } else if (c === '"') quoted = true
    else if (c === ',') {
      out.push(cell.trim())
      cell = ''
    } else cell += c
  }
  out.push(cell.trim())
  return out
}

const num = (s: string | undefined) => {
  if (s == null || s.trim() === '') return null
  const n = Number(s)
  return Number.isFinite(n) ? n : null
}

/**
 * The sequencer's QC report: two tables in one file, each starting with a `Sample File Name` header row. The issues
 * table (`QC`, `Issues`) can name a file more than once; the per-sample table carries Sample Name, Well ID, Cap#,
 * Median PUP, Trace Score, CRL and Signal Strength. Columns are found by their header, so order doesn't matter. Rows
 * are keyed by the trace's file name, lower case.
 */
export function parseQcCsv(text: string): Map<string, QcRow> {
  const rows = new Map<string, QcRow>()
  const row = (file: string) => {
    const key = lower(baseName(file))
    let r = rows.get(key)
    if (!r) rows.set(key, (r = { file: baseName(file), sampleName: null, well: null, flag: null, issues: [], cap: null, medianPup: null, traceScore: null, crl: null, signalStrength: null }))
    return r
  }
  let header: string[] | null = null
  for (const line of text.replace(/^﻿/, '').split(/\r?\n/)) {
    if (!line.trim()) continue
    const c = cells(line)
    if (lower(c[0] ?? '') === 'sample file name') {
      header = c.map((h) => lower(h).replace(/[^a-z#]/g, ''))
      continue
    }
    if (!header || !c[0]) continue
    const at = (name: string) => {
      const i = header!.indexOf(name)
      return i >= 0 ? c[i] : undefined
    }
    const r = row(c[0])
    if (header.includes('issues') || header.includes('qc')) {
      const flag = at('qc')
      if (flag && !r.flag) r.flag = flag
      const issue = at('issues')
      if (issue && !r.issues.includes(issue)) r.issues.push(issue)
    } else {
      r.sampleName = at('samplename') || r.sampleName
      const well = at('wellid')
      if (well) r.well = well.toUpperCase()
      r.cap = num(at('cap#')) ?? r.cap
      r.medianPup = num(at('medianpup')) ?? r.medianPup
      r.traceScore = num(at('tracescore')) ?? r.traceScore
      r.crl = num(at('crl')) ?? r.crl
      r.signalStrength = num(at('signalstrength')) ?? r.signalStrength
    }
  }
  return rows
}

/** The QC row for a well: by its trace's name, else by its stem with any trace extension, else by its well ID. */
export function qcRowFor(rows: Map<string, QcRow>, well: { trace?: string | null; stem?: string | null; well?: string | null }): QcRow | null {
  if (well.trace) {
    const r = rows.get(lower(baseName(well.trace)))
    if (r) return r
  }
  if (well.stem) for (const ext of TRACE_EXTENSIONS) {
    const r = rows.get(lower(`${well.stem}${ext}`))
    if (r) return r
  }
  if (well.well) for (const r of rows.values()) if (r.well === well.well.toUpperCase()) return r
  return null
}

/**
 * Below these the sequencer got no usable read (notes: a Trace Score near 0 and a CRL of 0). The CRL is the length of
 * the longest stretch of good bases; a cyt-b read needs at least 100 good bases, as the sequence check also says.
 */
export const NO_READ = { maxCrl: 0, minTraceScore: 10 } as const

/** The QC report says this well has no usable read. Unknown (no QC row, no scores) is never a failure. */
export function qcSaysNoRead(qc: { crl?: number | null; traceScore?: number | null } | null | undefined): boolean {
  if (!qc) return false
  if (qc.crl != null && qc.crl <= NO_READ.maxCrl) return true
  return qc.traceScore != null && qc.traceScore < NO_READ.minTraceScore
}

// ---------------------------------------------------------------- sorting a delivery

export type DeliveryEntry = { path: string; size: number }

/** One sample: a well's trace and base calls, or a plain FASTA file. */
export type WellGroup = {
  kind: 'well'
  /** Stable within one delivery: the plate and the file stem. */
  key: string
  plate: string | null
  well: string | null
  sampleName: string | null
  stem: string
  trace: string | null
  seq: string | null
  /** Further files for the same well while sorting; they end up as plate files. */
  more: string[]
}
/** A file kept with the plate: its QC report, or anything the portal doesn't read. */
export type PlateFile = { kind: 'report' | 'extra'; key: string; plate: string | null; path: string }

export type Delivery = { wells: WellGroup[]; files: PlateFile[]; plates: string[] }

/**
 * Sorts what the lab chose into samples and plate files. A well's `.ab1` and `.seq` pair up by their shared name; a
 * FASTA file stands alone, its sample name being its own name. Everything else is a plate file: the QC report, or an
 * extra that is listed and kept. Nothing is left out.
 */
export function sortDelivery(entries: DeliveryEntry[]): Delivery {
  const wells = new Map<string, WellGroup>()
  const files: PlateFile[] = []
  const plates = new Set<string>()
  for (const e of entries) {
    const name = baseName(e.path)
    const plate = plateOf(e.path)
    if (plate) plates.add(plate)
    const parsed = parseWellName(name)
    const sequence = isSequenceFile(name)
    const trace = isTrace(name)
    if (isQcReport(name)) {
      files.push({ kind: 'report', key: `${plate ?? ''}/${name}`, plate, path: e.path })
      continue
    }
    if (!sequence && !trace) {
      files.push({ kind: 'extra', key: `${plate ?? ''}/${name}`, plate, path: e.path })
      continue
    }
    const stem = parsed?.stem ?? name.replace(/\.[^.]+$/, '')
    // Plain FASTA files pair with nothing: each is its own sample, even when two share a stem (a.fa and a.fasta).
    const key = parsed ? `${plate ?? ''}/${lower(stem)}` : `${plate ?? ''}/${lower(name)}`
    let g = wells.get(key)
    if (!g) wells.set(key, (g = { kind: 'well', key, plate, well: parsed?.well ?? null, sampleName: parsed?.sampleName ?? stem, stem, trace: null, seq: null, more: [] }))
    if (trace && !g.trace && extOf(name) === '.ab1') g.trace = e.path
    else if (sequence && !g.seq) g.seq = e.path
    else g.more.push(e.path)
  }
  // A further file for a well (a second trace format), or a well with only a trace the portal doesn't read, is kept as
  // a plate file, so it's listed and stored with the rest.
  const samples: WellGroup[] = []
  for (const g of wells.values()) {
    for (const path of g.more) files.push({ kind: 'extra', key: `${g.plate ?? ''}/${baseName(path)}`, plate: g.plate, path })
    g.more = []
    if (g.trace || g.seq) samples.push(g)
  }
  return { wells: samples, files, plates: [...plates] }
}

/** The first line of a sequence file, if it's a FASTA header. */
export const headerLine = (text: string) => {
  const first = text.replace(/^﻿/, '').split(/\r?\n/, 1)[0] ?? ''
  return first.startsWith('>') ? first.slice(0, 300) : null
}
