import { READ_ONLY_MESSAGE } from '@extantape/payload-plugin-masq'
import { masqueradeSign } from '@/lib/users/masqueradeSign'
import type { Endpoint, PayloadRequest } from 'payload'

import { isKitStaff } from '@/collections/Kits/access'
import { getKitOrder, KitError, orderKits } from '@/lib/kits/kits'
import { cancelReturnLabels, refundState } from '@/lib/kits/returns'
import { USPS_REFUND_DAYS } from '@/lib/shipping/easypost'
import type { User } from '@/payload-types'

/**
 * The order screen's return labels: each label with its refund status, and
 * "cancel return labels" for all of the order's kits or the ticked ones. Kit staff of the order's site.
 */
const idOf = (v: unknown) => (v && typeof v === 'object' ? String((v as { id: unknown }).id) : v ? String(v) : '')

async function staffOrder(req: PayloadRequest): Promise<{ error: Response } | { id: string; tenant: string }> {
  if (!req.user) return { error: Response.json({ error: 'Sign in first.' }, { status: 401 }) }
  const id = String(req.routeParams?.id ?? '')
  const raw = /^[a-f0-9]{24}$/.test(id) ? await req.payload.findByID({ collection: 'orders', id, depth: 0, overrideAccess: true, disableErrors: true }) : null
  const tenant = idOf((raw as { tenant?: unknown } | null)?.tenant)
  if (!raw || !isKitStaff(req.user as never, tenant)) return { error: Response.json({ error: 'Not allowed.' }, { status: 403 }) }
  return { id, tenant }
}

/** GET /api/kit-orders/:id/return-labels */
export const orderReturnLabelsEndpoint: Endpoint = {
  path: '/kit-orders/:id/return-labels',
  method: 'get',
  handler: async (req) => {
    const o = await staffOrder(req)
    if ('error' in o) return o.error
    let kits: { id: string; code: string; status: string; returnInPerson?: string | null }[] = []
    try {
      kits = (await orderKits(req.payload, o.tenant, await getKitOrder(req.payload, o.tenant, o.id))).kits
    } catch (error) {
      if (!(error instanceof KitError)) throw error
    }
    const labels = (await req.payload.find({ collection: 'return-labels', where: { order: { equals: o.id } }, sort: 'createdAt', pagination: false, depth: 0, overrideAccess: true })).docs
    return Response.json({
      kits: kits.map((k) => ({ id: k.id, code: k.code, status: k.status, returnInPerson: k.returnInPerson ?? null })),
      labels: labels.map((l) => ({
        id: String(l.id),
        box: l.box ?? null,
        kind: l.kind,
        tracking: l.tracking ?? '',
        status: l.status,
        refund: l.refund ?? null,
        state: refundState(l.refund),
        createdAt: l.createdAt,
        refundableUntil: new Date(new Date(l.createdAt).getTime() + USPS_REFUND_DAYS * 864e5).toISOString(),
      })),
    })
  },
}

/** POST /api/kit-orders/:id/cancel-return-labels { kits: string[] | 'all', where } */
export const cancelReturnLabelsEndpoint: Endpoint = {
  path: '/kit-orders/:id/cancel-return-labels',
  method: 'post',
  handler: async (req) => {
    const o = await staffOrder(req)
    if ('error' in o) return o.error
    if (masqueradeSign(req.payload, req.headers)) return Response.json({ error: READ_ONLY_MESSAGE }, { status: 403 })
    const body = ((await req.json?.().catch(() => null)) ?? {}) as { kits?: unknown; where?: unknown }
    const kits = body.kits === 'all' ? 'all' : Array.isArray(body.kits) ? body.kits.map(String).slice(0, 500) : []
    try {
      const results = await cancelReturnLabels(req.payload, req.user as unknown as User, o.tenant, o.id, { kits, where: String(body.where ?? '') })
      return Response.json({ results })
    } catch (error) {
      if (error instanceof KitError) return Response.json({ error: error.message, code: error.code }, { status: 400 })
      throw error
    }
  },
}
