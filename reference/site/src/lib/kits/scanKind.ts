import type { ScanKind } from '@extantape/payload-plugin-scan'
import type { Payload, PayloadRequest } from 'payload'

import { isKitStaff } from '@/collections/Kits/access'
import { findTenantByHost, getHostFromHeaders } from '@/lib/tenancy/host'

/**
 * The `k` scan link, `/k/<kit code>`. Kit staff of the site
 * get the kit's record; its buyer or activator gets the activation wizard or their kit page; nobody else learns whether
 * the code exists. The code is looked up on the site the request is for, and Scan answers signed-out people before any
 * of this runs. A code never activates a kit: the secret stays in the link's fragment, which no server sees.
 */

/** Statuses in which the wizard can still activate a kit. */
const WAITING = ['packed', 'shipped', 'delivered']

const idOf = (v: unknown): string => (v && typeof v === 'object' ? String((v as { id: unknown }).id) : v ? String(v) : '')

async function kitHere(payload: Payload, req: Partial<PayloadRequest>, code: string) {
  const site = await findTenantByHost(payload, getHostFromHeaders(req.headers))
  if (!site) return null
  const { docs } = await payload.find({
    collection: 'kits',
    where: { and: [{ tenant: { equals: site.id } }, { code: { equals: code } }] },
    limit: 1,
    pagination: false,
    depth: 0,
    joins: false,
    overrideAccess: true,
    select: { tenant: true, status: true, buyer: true, activatedBy: true },
  })
  return docs[0] ?? null
}

const active = (user: unknown) => (user as { status?: string } | null)?.status === 'active'

export const kitScanKind: ScanKind = {
  pattern: /^\d{8,20}$/,
  scopeOf: async ({ code, req, payload }) => {
    // Depth 0, so the site is its id. Anything else counts as no site.
    const tenant: unknown = (await kitHere(payload, req, code))?.tenant
    return typeof tenant === 'string' || typeof tenant === 'number' ? tenant : null
  },
  // Scan passes a null site to ask "kit staff anywhere?".
  isStaff: async ({ user, scope }) => active(user) && (scope === null ? isKitStaff(user as never) : isKitStaff(user as never, scope)),
  resolve: async ({ code, user, staff, req, payload }) => {
    if (!active(user)) return null
    const kit = await kitHere(payload, req, code)
    if (!kit) return null
    if (staff) return { to: `/admin/collections/kits/${kit.id}` }
    const me = String((user as { id: unknown }).id)
    const activatedByMe = idOf(kit.activatedBy) === me
    if (!activatedByMe && idOf(kit.buyer) !== me) return null
    if (!idOf(kit.activatedBy) && WAITING.includes(String(kit.status))) return { to: `/settings/tests/activate?kit=${code}` }
    if (activatedByMe && kit.status === 'activated') return { to: `/settings/tests/activate?resume=${code}` }
    return { to: `/settings/tests/kits/${code}` }
  },
}
