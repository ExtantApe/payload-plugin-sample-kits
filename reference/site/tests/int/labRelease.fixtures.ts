import { buildPanel, writeFasta, type BuildPanelInput } from '@extantape/onephylogeny-core'

/**
 * A made-up reference panel and made-up reads for the release path (lab-release.int.spec.ts and the /lab use-it check
 * in tests/ui/lab-portal.ts): a 600-base random reference and two made-up lineages, North and South, told apart at
 * three sites, as in phylogeny.int.spec.ts. Nothing here is a real sequence.
 */
function randomSeq(n: number, seed: number) {
  let a = seed >>> 0
  let out = ''
  for (let i = 0; i < n; i++) {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    out += 'ACGT'[((t ^ (t >>> 14)) >>> 0) % 4]
  }
  return out
}
const ref = randomSeq(600, 29)
const mutate = (at: number[]) => [...ref].map((c, i) => (at.includes(i) ? (c === 'A' ? 'C' : 'A') : c)).join('')
export const NORTH = [40, 220, 470]
export const SOUTH = [60, 240, 490]

/** A 480-base made-up read of one lineage, as a lab would send it. */
export const read = (lineage: number[]) => mutate(lineage).slice(80, 560)

/** The made-up panel, its id and the taxon key given. */
export function madeUpReleasePanel(id: string, taxonKey: string) {
  const input: BuildPanelInput = {
    settings: {
      id,
      version: '0.1.0',
      groups: [
        { id: 'north', label: 'Made-up North', region: 'Northern Lowlands' },
        { id: 'south', label: 'Made-up South', region: 'Southern Hills' },
      ],
      notCovered: ['Everywhere else'],
      validatedScope: ['north vs south in whole, 50+ columns (exploratory)'],
      rules: { minSharedColumns: 50, minDepthPerColumn: 1, minBlocksForExclusion: 1, minDecisiveSites: 2, tolerance: 1 },
    },
    taxa: [{ source: 'made-up', id: taxonKey }],
    marker: { kind: 'gene', gene: 'cytb' },
    reference: { accession: 'MADEUP.1', length: 600 },
    sources: [],
    builtBy: taxonKey,
    referenceSequence: ref,
    claims: [{ a: 'north', b: 'south', window: 'whole', minColumns: 50, sites: { a: 3, b: 3 }, basis: 'exploratory' }],
    members: [
      ...[1, 2, 3].map((i) => ({ record: `n${i}`, group: 'north', aligned: mutate([...NORTH, 100 + i]), provenanceClass: 'wild-documented' as const, block: `nb${i}` })),
      ...[1, 2, 3].map((i) => ({ record: `s${i}`, group: 'south', aligned: mutate([...SOUTH, 300 + i]), provenanceClass: 'wild-documented' as const, block: `sb${i}` })),
    ],
  }
  const bundle = buildPanel(input)
  return { panel: bundle.panel, fasta: writeFasta([{ id: '__reference__', sequence: ref }, ...Object.entries(bundle.sequences).map(([id, sequence]) => ({ id, sequence }))]) }
}
