/**
 * Reading a plate delivery as a capillary sequencer makes it. Pure, with no Node or Payload imports, so a site's
 * uploader can sort a folder or a zip in the browser before anything is sent, and the server reads each sample again.
 *
 * A plate is usually one folder holding, per well, a trace and its base calls, both named
 * `<Well>_<SampleName>_<YYYYMMDD>_<HHMMSS>`, plus the plate's QC report. The lab puts the kit code in Sample Name, so
 * every name carries it. Plain FASTA files named with the kit code work too. Every default here can be replaced
 * through `results.plates`.
 */

/** Trace files taken by default. */
export const TRACE_EXTENSIONS = ['.ab1', '.abi', '.scf'] as const
/** Sequence files read as one sample each by default (the same list as `RESULT_EXTENSIONS`). */
export const SEQUENCE_EXTENSIONS = ['.fasta', '.fa', '.fas', '.fna', '.ffn', '.seq', '.txt'] as const
/** Plate files kept by default besides traces and sequence files: the QC report as a CSV or a PDF. */
export const PLATE_FILE_EXTENSIONS = ['.csv', '.pdf'] as const
/** Largest single plate file by default: 4 MiB, since many hosts cap a request near 4.5 MB. */
export const MAX_PLATE_FILE_BYTES = 4 * 1024 * 1024

export const baseName = (path: string) => String(path ?? '').split(/[\\/]/).pop() ?? ''
const lower = (s: string) => s.toLowerCase()
export const extensionOf = (name: string) => {
  const m = /\.[^.]+$/.exec(baseName(name))
  return m ? lower(m[0]) : ''
}
export const hasExtension = (name: string, extensions: readonly string[]) => extensions.map(lower).includes(extensionOf(name))
export const isTrace = (name: string, extensions: readonly string[] = TRACE_EXTENSIONS) => hasExtension(name, extensions)

/** The kit code in a piece of text: 8 to 20 digits standing alone. */
export const codeIn = (s: string | null | undefined) => /(?<!\d)(\d{8,20})(?!\d)/.exec(s ?? '')?.[1] ?? null

export type WellName = { well: string; sampleName: string; date: string; time: string; stem: string }

const WELL_NAME = /^([A-P](?:0?[1-9]|1\d|2[0-4]))_(.+)_(\d{8})_(\d{6})$/i

/**
 * The parts of a per-well file name, `<Well>_<SampleName>_<YYYYMMDD>_<HHMMSS>`, or null for any other name. Wells run
 * A1 to P24 (a 384-well plate). Sample names may hold spaces and underscores.
 */
export function parseWellName(name: string): WellName | null {
  const stem = baseName(name).replace(/\.[^.]+$/, '')
  const m = WELL_NAME.exec(stem)
  if (!m) return null
  const well = `${m[1]![0]!.toUpperCase()}${Number(m[1]!.slice(1))}`
  return { well, sampleName: m[2]!.trim(), date: m[3]!, time: m[4]!, stem }
}

/**
 * The kit code in a file name or a header line. A per-well name (also the header of its base calls) is read for its
 * Sample Name only, so the run's date is never taken for a code.
 */
export function codeInName(s: string | null | undefined, wellName: (name: string) => WellName | null = parseWellName): string | null {
  const text = String(s ?? '').replace(/^>/, '').trim()
  const well = wellName(text) ?? wellName(text.split(/\s/)[0] ?? '')
  return well ? codeIn(well.sampleName) : codeIn(text)
}

/** The plate a path sits in: the nearest folder named `Plate_…`, else the file's own folder, else null. */
export function plateOf(path: string): string | null {
  const parts = String(path ?? '').split(/[\\/]/).filter(Boolean)
  for (let i = parts.length - 2; i >= 0; i--) if (/^plate_/i.test(parts[i]!)) return parts[i]!
  return parts.length > 1 ? parts[parts.length - 2]! : null
}

/** A plate's QC report by its name: "QC report" in it, as a CSV or a PDF. */
export const isQcReport = (name: string) => /qc.?report/i.test(baseName(name)) && ['.csv', '.pdf'].includes(extensionOf(name))

// ---------------------------------------------------------------- the QC report

/** What the plate's QC report says about one well. */
export type PlateQc = {
  /** The trace file the row is about, as the sequencer named it. */
  file: string
  sampleName: string | null
  well: string | null
  /** The first flag on the issues table, as written. */
  flag: string | null
  issues: string[]
  cap: number | null
  medianPup: number | null
  traceScore: number | null
  /** Contiguous read length: the longest stretch of good bases. */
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
 * The default reader for a QC report CSV: one or more tables in one file, each starting with a `Sample File Name`
 * header row. A table with `QC` or `Issues` columns lists problems and can name a file more than once. A table without
 * them carries Sample Name, Well ID, Cap#, Median PUP, Trace Score, CRL and Signal Strength. Columns are found by
 * their header, so their order doesn't matter. Rows come back keyed by the trace's file name in lower case.
 */
export function parseQcCsv(text: string): Map<string, PlateQc> {
  const rows = new Map<string, PlateQc>()
  const row = (file: string) => {
    const key = lower(baseName(file))
    let r = rows.get(key)
    if (!r) rows.set(key, (r = { file: baseName(file), sampleName: null, well: null, flag: null, issues: [], cap: null, medianPup: null, traceScore: null, crl: null, signalStrength: null }))
    return r
  }
  let header: string[] | null = null
  for (const line of String(text ?? '').replace(/^﻿/, '').split(/\r?\n/)) {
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

/**
 * The QC row for a well: by its trace's name, else by its stem with a trace extension, else by its well ID when that
 * row's Sample Name carries the sample's kit code (`code`). A row found by well ID alone, for another sample or with no
 * code to compare, isn't used.
 */
export function qcRowFor(rows: Map<string, PlateQc>, well: { trace?: string | null; stem?: string | null; well?: string | null; code?: string | null }, traceExtensions: readonly string[] = TRACE_EXTENSIONS): PlateQc | null {
  if (well.trace) {
    const r = rows.get(lower(baseName(well.trace)))
    if (r) return r
  }
  if (well.stem)
    for (const ext of traceExtensions) {
      const r = rows.get(lower(`${well.stem}${ext}`))
      if (r) return r
    }
  if (well.well && well.code) for (const r of rows.values()) if (r.well === well.well.toUpperCase() && codeIn(r.sampleName) === well.code) return r
  return null
}

/** At or below this CRL, or under this Trace Score, the default rule says the sequencer got no usable read. */
export const NO_READ = { maxCrl: 0, minTraceScore: 10 } as const

/** The default rule for a well with no usable read. A well with no QC row or no scores is never called a failure. */
export function qcSaysNoRead(qc: { crl?: number | null; traceScore?: number | null } | null | undefined): boolean {
  if (!qc) return false
  if (qc.crl != null && qc.crl <= NO_READ.maxCrl) return true
  return qc.traceScore != null && qc.traceScore < NO_READ.minTraceScore
}

// ---------------------------------------------------------------- sorting a delivery

export type DeliveryEntry = { path: string; size: number }

/** One sample: a well's trace and base calls, or a plain sequence file. */
export type WellGroup = {
  /** Stable within one delivery: the plate and the file stem. */
  key: string
  plate: string | null
  well: string | null
  sampleName: string | null
  stem: string
  trace: string | null
  seq: string | null
}
/** A file kept with the plate: its QC report, or anything else in the delivery. */
export type PlateFile = { kind: 'report' | 'extra'; key: string; plate: string | null; path: string }
export type Delivery = { wells: WellGroup[]; files: PlateFile[]; plates: string[] }

/**
 * Sorts what a lab chose into samples and plate files, for a site's uploader. A well's trace and base calls pair up by
 * their shared name. A plain sequence file stands alone, with its own name as its sample name. Everything else is a
 * plate file: the QC report, or an extra. Nothing is left out, so the uploader can list every file with its outcome.
 */
export function sortDelivery(entries: DeliveryEntry[], traceExtensions: readonly string[] = TRACE_EXTENSIONS, sequenceExtensions: readonly string[] = SEQUENCE_EXTENSIONS): Delivery {
  const wells = new Map<string, WellGroup & { more: string[] }>()
  const files: PlateFile[] = []
  const plates = new Set<string>()
  for (const e of entries) {
    const name = baseName(e.path)
    const plate = plateOf(e.path)
    if (plate) plates.add(plate)
    const parsed = parseWellName(name)
    const sequence = hasExtension(name, sequenceExtensions)
    const trace = isTrace(name, traceExtensions)
    if (isQcReport(name)) {
      files.push({ kind: 'report', key: `${plate ?? ''}/${name}`, plate, path: e.path })
      continue
    }
    if (!sequence && !trace) {
      files.push({ kind: 'extra', key: `${plate ?? ''}/${name}`, plate, path: e.path })
      continue
    }
    const stem = parsed?.stem ?? name.replace(/\.[^.]+$/, '')
    // Plain sequence files pair with nothing: each is its own sample, even when two share a stem.
    const key = parsed ? `${plate ?? ''}/${lower(stem)}` : `${plate ?? ''}/${lower(name)}`
    let g = wells.get(key)
    if (!g) wells.set(key, (g = { key, plate, well: parsed?.well ?? null, sampleName: parsed?.sampleName ?? stem, stem, trace: null, seq: null, more: [] }))
    if (trace && !g.trace) g.trace = e.path
    else if (sequence && !g.seq) g.seq = e.path
    else g.more.push(e.path)
  }
  // A further file for a well (a second trace format) is kept as a plate file, so it's listed and stored too.
  const samples: WellGroup[] = []
  for (const { more, ...g } of wells.values()) {
    for (const path of more) files.push({ kind: 'extra', key: `${g.plate ?? ''}/${baseName(path)}`, plate: g.plate, path })
    samples.push(g)
  }
  return { wells: samples, files, plates: [...plates] }
}
