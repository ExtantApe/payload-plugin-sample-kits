import { randomInt } from 'node:crypto'

import { billableLb, type ParcelSize } from '@/lib/kits/boxLadder'

/**
 * A stand-in for EasyPost in test mode, for tests, the tour seed and the rate study's dry run, until a
 * test key is saved. Nothing leaves this process. It answers the calls our client makes (shipments with
 * rates, buy, refund, address verification) in EasyPost's shapes.
 *
 * **Its prices are made up.** They follow USPS's shape (by billable pound and zone, dimensional weight past
 * one cubic foot, nonstandard fees for long or big boxes) so the logic can be tested, but no number from it
 * may be used to set a price. Every rate it gives says so in `fake: true`.
 */

const API = process.env.EASYPOST_API_URL ?? 'https://example.org/v2'
type Rate = { id: string; carrier: string; service: string; rate: string; currency: 'USD'; fake: true }
type Sent = { from_address?: { zip?: string }; to_address?: { zip?: string }; parcel?: { weight?: number; length?: number; width?: number; height?: number } }

/** A made-up zone from the two ZIP codes' first three digits: 1 next door, up to 8 far away. */
export function fakeZone(fromZip = '', toZip = ''): number {
  const a = Number(String(fromZip).slice(0, 3))
  const b = Number(String(toZip).slice(0, 3))
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 5
  // Alaska (995–999) and Hawaii (967–968) are always the farthest zone, wherever their ZIPs sort.
  const remote = (z: number) => (z >= 995 && z <= 999) || z === 967 || z === 968
  if (remote(a) !== remote(b)) return 8
  return Math.min(8, 1 + Math.floor(Math.abs(a - b) / 120))
}

/** Made-up USPS-like prices, in cents. Ground Advantage, and Priority Mail at about 1.4×. */
export function fakePrices(p: ParcelSize, zone: number): { ground: number; priority: number } {
  const lb = billableLb(p)
  const light = p.weightOz <= 15.99 && Math.round(p.lengthIn) * Math.round(p.widthIn) * Math.round(p.heightIn) <= 1728
  let ground = light ? 450 + zone * 25 + Math.ceil(p.weightOz / 4) * 20 : 700 + zone * 60 + (lb - 1) * (35 + zone * 12)
  const long = Math.max(p.lengthIn, p.widthIn, p.heightIn)
  const cubic = Math.round(p.lengthIn) * Math.round(p.widthIn) * Math.round(p.heightIn)
  // Only the highest nonstandard fee applies (USPS).
  ground += Math.max(long > 30 ? 1500 : long > 22 ? 400 : 0, cubic > 3456 ? 1500 : 0)
  return { ground, priority: Math.round(ground * 1.4) }
}

const digits = (n: number) => Array.from({ length: n }, () => randomInt(10)).join('')

/** A fake EasyPost `fetch`. `calls` records what was asked (paths and bodies), for tests. */
export function fakeEasyPost(over: { refund?: 'submitted' | 'rejected'; fail?: (path: string) => { status: number; error: { code: string; message: string } } | null } = {}) {
  const shipments = new Map<string, Rate[]>()
  const calls: { path: string; body: Record<string, unknown> }[] = []
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    const path = String(url).replace(API, '')
    const body = (init?.body ? JSON.parse(String(init.body)) : {}) as Record<string, unknown>
    calls.push({ path, body })
    const json = (status: number, reply: unknown) => new Response(JSON.stringify(reply), { status, headers: { 'Content-Type': 'application/json' } })
    const failure = over.fail?.(path)
    if (failure) return json(failure.status, { error: failure.error })
    if (path === '/shipments') {
      const s = (body.shipment ?? {}) as Sent
      const p = s.parcel ?? {}
      const size: ParcelSize = { lengthIn: p.length ?? 6, widthIn: p.width ?? 6, heightIn: p.height ?? 2, weightOz: p.weight ?? 1 }
      const { ground, priority } = fakePrices(size, fakeZone(s.from_address?.zip, s.to_address?.zip))
      const id = `shp_fake${digits(10)}`
      const rates: Rate[] = [
        { id: `rate_g${digits(8)}`, carrier: 'USPS', service: 'GroundAdvantage', rate: (ground / 100).toFixed(2), currency: 'USD', fake: true },
        { id: `rate_p${digits(8)}`, carrier: 'USPS', service: 'Priority', rate: (priority / 100).toFixed(2), currency: 'USD', fake: true },
      ]
      shipments.set(id, rates)
      return json(201, { id, rates })
    }
    const buy = path.match(/^\/shipments\/([^/]+)\/buy$/)
    if (buy) {
      const rates = shipments.get(buy[1]!)
      const chosen = rates?.find((r) => r.id === (body.rate as { id?: string } | undefined)?.id)
      if (!chosen) return json(422, { error: { code: 'SHIPMENT.RATE.INVALID', message: 'That rate isn’t on this shipment.' } })
      return json(200, { id: buy[1], tracking_code: `9400${digits(18)}`, postage_label: { label_url: `https://example.org/labels/${buy[1]}.pdf` }, tracker: { public_url: `https://example.org/track/${buy[1]}` }, selected_rate: chosen })
    }
    const refund = path.match(/^\/shipments\/([^/]+)\/refund$/)
    if (refund) return json(200, { id: refund[1], refund_status: over.refund ?? 'submitted' })
    if (path === '/addresses') {
      const a = (body.address ?? {}) as { street1?: string; zip?: string }
      return json(201, { ...a, verifications: { delivery: { success: true, errors: [] } } })
    }
    return json(404, { error: { code: 'NOT_FOUND', message: `The fake EasyPost doesn’t answer ${path}.` } })
  }) as unknown as typeof fetch
  return { fetchImpl, calls, shipments }
}
