import type { Payload, PayloadRequest } from 'payload'

import { editorEmails, sendSiteEmail, siteFor } from '@/lib/email'
import { messages } from '@/lib/email/messages'
import { notify } from '@/lib/notifications'
import type { NotificationKind } from '@/lib/notifications/kinds'
import { staffInbox } from '@/lib/users/accountRequests'
import { guardiansOn } from '@/lib/users/guardians'
import { isMinorAccount } from '@/lib/users/minors'
import type { User } from '@/payload-types'

import { idOf, one, read, recordKitEvent, sys, type KitDoc } from './kits'
import type { KitStatus } from './status'

/**
 * The release path: a reviewer approves a lineage result, and the kit it came from moves
 * through Analysis to Released, in the approval's own transaction, so the keeper's tracker shows Results the moment the
 * result is visible and never before. A rejected or still pending result moves nothing.
 *
 * Who is told: only the animal's keeper (its owner now, the person who can read the result). When the keeper is a young
 * person, their linked guardians are told instead (a result goes to the guardian first). Nobody
 * else: not the buyer, not the lab, not the reviewer, not group stewards. If a young keeper has no guardian linked, or
 * guardian links are off, the kit is still released and the site's staff get a notice to help link a guardian;
 * the young keeper isn't told, and the result is shared the normal way once a guardian is linked.
 */

type Req = Partial<PayloadRequest>

/** Kits that can be released: a result has come in. Anything else (failed, replaced, void, already released) stays. */
export const RELEASABLE: readonly KitStatus[] = ['results-in', 'analysis']

export type ReleaseOutcome =
  | { released: false; why: 'no-kit' | 'not-ready'; kit?: string }
  | { released: true; kit: string; notified: string[]; to: 'keeper' | 'guardians' | 'staff' | 'nobody' }

type AssignmentDoc = { id: string | number; subject?: unknown; sequence?: unknown; tenant?: unknown; reviewer?: string | null }

/** The kit a lineage result came from: result, then sequence, then sample, then kit. Null for results without a kit. */
async function kitForResult(payload: Payload, result: AssignmentDoc, req: Req): Promise<KitDoc | null> {
  const sequenceId = idOf(result.sequence)
  if (!sequenceId) return null
  const sequence = (await payload.findByID({ collection: 'sequences', id: sequenceId, ...sys, disableErrors: true, req })) as { sample?: unknown } | null
  const sampleId = idOf(sequence?.sample)
  if (!sampleId) return null
  const sample = (await payload.findByID({ collection: 'samples', id: sampleId, ...sys, disableErrors: true, req })) as { kit?: unknown } | null
  const kitId = idOf(sample?.kit)
  if (!kitId) return null
  return (await payload.findByID({ collection: 'kits', id: kitId, ...one, disableErrors: true, req })) as unknown as KitDoc | null
}

/** Everyone linked as a guardian of this young person now. None when guardian links are off. */
async function guardiansOf(payload: Payload, kid: string, req: Req): Promise<string[]> {
  if (!guardiansOn()) return []
  const { docs } = await payload.find({ collection: 'guardianships' as never, where: { and: [{ minor: { equals: kid } }, { status: { equals: 'active' } }] }, ...read, req })
  return [...new Set((docs as unknown as { guardian: unknown }[]).map((d) => idOf(d.guardian)).filter((g): g is string => Boolean(g)))]
}

/**
 * Releases the kit behind an approved lineage result and tells its keeper. Called from the results' afterChange hook
 * with the approval's `req`; every write here shares its transaction, so it commits or rolls back with the approval. Safe to call twice: a kit
 * already released is left alone and nobody is told again.
 */
export async function releaseForApprovedResult(payload: Payload, result: AssignmentDoc, approval: Req): Promise<ReleaseOutcome> {
  // The writes are the system's, not the reviewer's (a genealogist isn't kit staff, and the kits' own write guard reads
  // the request's user), but they share the approval's transaction. The reviewer is still named on each kit event.
  const req: Req = { transactionID: approval.transactionID }
  const kit = await kitForResult(payload, result, req)
  if (!kit) return { released: false, why: 'no-kit' }
  if (!RELEASABLE.includes(kit.status)) return { released: false, why: 'not-ready', kit: kit.id }
  const actor = (approval.user as User | null | undefined) ?? null
  const details = { result: String(result.id) }
  if (kit.status !== 'analysis') await recordKitEvent(payload, req, kit, { type: 'analysis', actor, source: 'system', note: 'Lineage result made and sent for review', details })
  await recordKitEvent(payload, req, kit, { type: 'released', actor, source: 'system', note: 'Lineage result approved', details })

  const told = await tellKeeper(payload, req, {
    animal: idOf(result.subject) ?? idOf(kit.animal),
    tenant: idOf(result.tenant) ?? idOf(kit.tenant),
    actor,
    kinds: { keeper: 'kit-result-released', guardian: 'kit-result-released-guardian' },
    // Both point at the result itself: a linked guardian reads it there, read-only.
    link: (animal) => `/animals/${animal}/lineage`,
  })
  return { released: true, kit: kit.id, ...told }
}

type Told = { notified: string[]; to: 'keeper' | 'guardians' | 'staff' | 'nobody' }

/**
 * Tells whoever reads a released result for this animal now: its owner, or, when the owner is a young person, their
 * linked guardians instead. Nobody else. An account that can't be read counts as a young person's, so only
 * guardians could be told (fails closed). A young keeper with no guardian linked, or guardian links off: the site's
 * staff get a notice to follow up, and nobody else is told.
 */
async function tellKeeper(
  payload: Payload,
  req: Req,
  input: { animal: string | null; tenant: string | null; actor: User | null; kinds: { keeper: NotificationKind; guardian: NotificationKind }; link: (animal: string) => string },
): Promise<Told> {
  const animalId = input.animal
  const tenant = input.tenant
  const animal = animalId ? ((await payload.findByID({ collection: 'animals', id: animalId, ...sys, disableErrors: true, req })) as { name?: string | null; owner?: unknown } | null) : null
  const keeperId = idOf(animal?.owner)
  if (!animal || !animalId || !keeperId || !tenant) return { notified: [], to: 'nobody' }
  const keeper = (await payload.findByID({ collection: 'users', id: keeperId, ...sys, disableErrors: true, req })) as { minorUntil?: string | null } | null
  const young = !keeper || isMinorAccount(keeper)
  const recipients = young ? await guardiansOf(payload, keeperId, req) : [keeperId]
  const notified: string[] = []
  for (const recipient of recipients) {
    const outcome = await notify(
      payload,
      { tenant, recipient, actor: input.actor ? String(input.actor.id) : null, kind: young ? input.kinds.guardian : input.kinds.keeper, params: { animal: String(animal.name ?? '') }, link: input.link(animalId) },
      req,
    )
    if (outcome.outcome === 'stored') notified.push(recipient)
  }
  if (young && recipients.length === 0) return { notified, to: (await tellStaffNoGuardian(payload, tenant, keeperId, String(animal.name ?? ''))) ? 'staff' : 'nobody' }
  return { notified, to: young ? 'guardians' : 'keeper' }
}

/**
 * A result was released for a young keeper with no guardian linked (the site's staff are told to follow up). The site's staff hear about it through the usual staff inbox, with a link to the keeper's account so they can
 * help link a guardian. It names the animal only: never the young person, their age or the finding. A notice that
 * can't be sent never fails the release; it's logged by its type and the release reports nobody told.
 */
async function tellStaffNoGuardian(payload: Payload, tenant: string, keeper: string, animal: string): Promise<boolean> {
  try {
    const site = await siteFor(payload, tenant)
    const to = staffInbox() ?? (await editorEmails(payload, tenant))
    if (to.length === 0) return false
    await sendSiteEmail(payload, site, { to, ...messages.youngKeeperResultNoGuardian(site, animal, `${site.origin}/admin/collections/users/${keeper}`) })
    return true
  } catch (error) {
    payload.logger.error({ type: error instanceof Error ? error.name : typeof error, tenant }, 'Staff could not be told about a young keeper’s result with no guardian')
    return false
  }
}

export type PathogenReleaseOutcome = { released: boolean; kit: string } & Told

/**
 * The pathogen release: a lab-tested pathogen result needs no staff review
 * before the keeper sees it: unlike a lineage result, which our own analysis makes from a sequence and a genealogist
 * checks, it is the lab's own finished report, entered by the lab that ran the test. So entering it releases it: the
 * kit moves from Results in to Released in the entry's own transaction, and the keeper is told, or a young keeper's
 * guardians. The young keeper is not told; they see the result once a guardian shares it.
 *
 * A correction moves nothing once the kit is released, and tells the same people that the result
 * was corrected. Nobody else is ever told: not the buyer, the lab, staff or an earlier keeper. No notice names the lab.
 */
export async function releasePathogenResult(
  payload: Payload,
  req: Req,
  input: { kit: Pick<KitDoc, 'id' | 'tenant' | 'status'>; test: string; animal: string; actor: User | null; corrected: boolean },
): Promise<PathogenReleaseOutcome> {
  const { kit } = input
  let released = false
  // A result entered before this release path existed may still sit at Results in; its correction releases it.
  if (RELEASABLE.includes(kit.status)) {
    await recordKitEvent(payload, req, kit, { type: 'released', actor: input.actor, source: 'system', note: 'Pathogen result entered by the lab', details: { test: input.test } })
    released = true
  }
  const told = await tellKeeper(payload, req, {
    animal: input.animal,
    tenant: idOf(kit.tenant),
    actor: input.actor,
    kinds: input.corrected ? { keeper: 'lab-result-corrected', guardian: 'lab-result-corrected-guardian' } : { keeper: 'lab-result-ready', guardian: 'lab-result-ready-guardian' },
    link: (animal) => `/animals/${animal}/lab-results`,
  })
  return { released, kit: kit.id, ...told }
}
