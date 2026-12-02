import type { PackedBox, RateResult, ShippingAddress, ShippingProvider, ShippingRate } from '@extantape/payload-plugin-kitting'

import type { LabelAddress } from '@/lib/shipping/address'
import { EasyPostError, easypostMode, quoteReturn, quoteShipment } from '@/lib/shipping/easypost'

import { KitError } from './kits'
import { shipFrom } from './orderLabels'
import { returnHub } from './returns'

/**
 * Kits' rates for Kitting's box recommendations (crossing `kitting-shipping`, agreed with Kitting 2026-11-10):
 * one pricing path for both planners. Each packed box is rated as Kits really ships it: an outbound label from
 * the hub that ships orders, plus the one prepaid return label every box gets, to the site's return hub, USPS
 * Ground Advantage first. So Kitting's ranking and Kits' `planShipment` agree.
 *
 * Quotes only (EasyPost charges nothing to quote). The combined rate has no `rateId`: it's two shipments, and
 * Kits buys its own labels (`makeOrderLabels`). Anything that stops a rate is said in `notes`, so Kitting falls
 * back to its own rules and says why.
 */

type Opts = { key?: string; fetchImpl?: typeof fetch }

const IN_PER: Record<string, number> = { in: 1, cm: 1 / 2.54 }
const OZ_PER: Record<string, number> = { oz: 1, lb: 16, g: 1 / 28.349523125, kg: 1000 / 28.349523125 }
const round = (n: number, d = 1) => Math.round(n * 10 ** d) / 10 ** d

/** A packed box in inches and ounces, as EasyPost takes it. */
export function parcelOf(box: PackedBox) {
  const k = IN_PER[box.dimensions.unit] ?? 1
  const w = OZ_PER[box.weight.unit] ?? 1
  return { lengthIn: round(box.dimensions.length * k), widthIn: round(box.dimensions.width * k), heightIn: round(box.dimensions.height * k), weightOz: round(box.weight.value * w) }
}

/** A destination from Kitting's request: ZIP and state are what rating needs; the street is a stand-in. */
const destination = (to: ShippingAddress): LabelAddress => ({ name: 'Rate estimate', company: null, street1: '100 Main St', street2: null, city: to.city ?? '', state: to.region ?? '', zip: to.postalCode, country: 'US', phone: null })

export function kitsShippingProvider(opts: Opts = {}): ShippingProvider {
  return {
    name: 'EasyPost (outbound plus return label)',
    async quoteRates(request, { payload }): Promise<RateResult> {
      const quotedAt = new Date().toISOString()
      const none = (note: string): RateResult => ({ rates: [], quotedAt, notes: [note] })
      if (!easypostMode(opts.key)) return none('EasyPost isn’t set up here.')
      if (request.scope == null) return none('No site given, so there’s no hub to ship from.')
      if (!request.to?.postalCode || (request.to.country && request.to.country.toUpperCase() !== 'US')) return none('Rates need a US destination ZIP code.')
      const tenant = String(request.scope)
      let from: LabelAddress
      let hub: Awaited<ReturnType<typeof returnHub>>
      try {
        ;[from, hub] = [await shipFrom(payload, tenant), await returnHub(payload, tenant)]
      } catch (error) {
        if (error instanceof KitError) return none(error.message)
        throw error
      }
      const to = destination(request.to)
      const rates: ShippingRate[] = []
      const notes: string[] = []
      for (const box of request.boxes) {
        const parcel = parcelOf(box)
        const reference = `kitting-${request.reference ?? 'estimate'}-${box.id}`.slice(0, 80)
        try {
          const out = await quoteShipment({ from, to, parcel, reference }, opts)
          const back = await quoteReturn({ customer: to, hub, parcel, reference }, opts)
          rates.push({ boxId: box.id, carrier: out.rate.carrier, service: `${out.rate.service} + return label`, amount: (out.rateCents + back.rateCents) / 100, currency: 'USD' })
        } catch (error) {
          if (!(error instanceof EasyPostError)) throw error
          notes.push(`${box.boxType}: EasyPost: ${error.message}`)
        }
      }
      return { rates, quotedAt, ...(notes.length ? { notes } : {}) }
    },
  }
}
