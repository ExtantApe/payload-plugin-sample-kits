import type { Where } from 'payload'

/**
 * What a lab is set up to test: Genomics, Pathogen or Both. A lab sees and handles only
 * the kinds it is set for: batches, kits, receipt and result uploads. Everything here fails closed: a kind nobody
 * recognizes belongs to no lab, and only a lab with no type at all (one made before the field existed) counts as
 * Genomics, which is all that existed then.
 */
export const TEST_KINDS = ['genomics', 'pathogen'] as const
export type TestKind = (typeof TEST_KINDS)[number]

export const LAB_TYPES = ['genomics', 'pathogen', 'both'] as const
export type LabType = (typeof LAB_TYPES)[number]

export const LAB_TYPE_OPTIONS = [
  { label: 'Genomics', value: 'genomics' },
  { label: 'Pathogen', value: 'pathogen' },
  { label: 'Both', value: 'both' },
] as const satisfies readonly { label: string; value: LabType }[]

export const TEST_KIND_OPTIONS = [
  { label: 'Genomics', value: 'genomics' },
  { label: 'Pathogen', value: 'pathogen' },
] as const satisfies readonly { label: string; value: TestKind }[]

/** The lab's type as stored: Genomics when it was never set, null when it holds something unknown. */
export const labTypeOf = (lab: { type?: unknown } | null | undefined): LabType | null => {
  if (!lab) return null
  if (lab.type === undefined || lab.type === null || lab.type === '') return 'genomics'
  return (LAB_TYPES as readonly unknown[]).includes(lab.type) ? (lab.type as LabType) : null
}

/** The kinds of test a lab handles. */
export const labKinds = (lab: { type?: unknown } | null | undefined): TestKind[] => {
  const type = labTypeOf(lab)
  return type === 'both' ? [...TEST_KINDS] : type ? [type] : []
}

export const labHandles = (lab: { type?: unknown } | null | undefined, kind: TestKind | null | undefined): boolean => Boolean(kind) && labKinds(lab).includes(kind!)

/** A batch's kind: Genomics when it was never set (batches made before the field existed), null when unknown. */
export const batchKindOf = (batch: { testKind?: unknown } | null | undefined): TestKind | null => {
  if (!batch) return null
  if (batch.testKind === undefined || batch.testKind === null || batch.testKind === '') return 'genomics'
  return (TEST_KINDS as readonly unknown[]).includes(batch.testKind) ? (batch.testKind as TestKind) : null
}

/** Which kind each kit test is. A new kit test is added here on purpose, or no lab sees its kits. */
const KIT_TEST_KIND: Record<string, TestKind> = { 'cyt-b': 'genomics', autosomal: 'genomics', pathogen: 'pathogen' }

/** The kit test for pathogen work. Its kits name the panel the lab runs. */
export const PATHOGEN_KIT_TEST = 'pathogen'

/** The kind of a kit's test: cyt-b when the kit names none (the default), null for a test nobody has classed. */
export const kindOfKitTest = (test: string | null | undefined): TestKind | null => KIT_TEST_KIND[test || 'cyt-b'] ?? null

/** The query for batches of these kinds. Batches with no kind are Genomics. No kinds matches nothing. */
export const batchKindWhere = (kinds: readonly TestKind[]): Where => {
  const ors: Where[] = []
  if (kinds.includes('genomics')) ors.push({ testKind: { equals: 'genomics' } }, { testKind: { exists: false } })
  if (kinds.includes('pathogen')) ors.push({ testKind: { equals: 'pathogen' } })
  return ors.length ? { or: ors } : { id: { exists: false } }
}
