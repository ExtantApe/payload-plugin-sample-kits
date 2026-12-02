import { assertExternalSideEffectAllowed } from '@/lib/sideEffects'

import { AddressError, labelAddress, type LabelAddress, type StoredAddress } from './address'

/**
 * EasyPost (wallet-billed labels): labels billed by EasyPost (its Wallet
 * carriers), USPS Ground Advantage by default. One key, `EASYPOST_API_KEY`: a test key makes
 * test labels that cost nothing; a production key buys real postage, so it passes the
 * side-effects switch like any other fulfillment. Both addresses are always sent in full from our
 * records, so EasyPost's account defaults (sender, return address) are never used.
 *
 * Plain REST with fetch, no SDK. Not yet run against EasyPost itself:
 * the request shapes follow its documentation and are checked in test mode once the key is saved.
 */

/** Placeholder: test keys carry a provider-specific prefix, set by the site. */
const TEST_KEY_PREFIX = 'test_'
const API = process.env.EASYPOST_API_URL ?? 'https://example.org/v2'

export type EasyPostMode = 'test' | 'production'
export const easypostMode = (key = process.env.EASYPOST_API_KEY): EasyPostMode | null => (!key ? null : key.startsWith(TEST_KEY_PREFIX) ? 'test' : 'production')

/** Every EasyPost call gives up after this long. */
export const CALL_TIMEOUT_MS = 60_000

type Opts = { key?: string; fetchImpl?: typeof fetch; timeoutMs?: number }

export class EasyPostError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details: { field?: string; message?: string }[] = [],
  ) {
    super(message)
  }
}

async function call<T>(method: 'GET' | 'POST', path: string, body: unknown, opts: Opts = {}): Promise<T> {
  const key = opts.key ?? process.env.EASYPOST_API_KEY
  if (!key) throw new EasyPostError(0, 'NO_KEY', 'EasyPost isn’t set up here (EASYPOST_API_KEY).')
  let res: Response
  // A hung call gives up long before a labelling run's ten-minute claim could lapse.
  try {
    res = await (opts.fetchImpl ?? fetch)(`${API}${path}`, {
      signal: AbortSignal.timeout(opts.timeoutMs ?? CALL_TIMEOUT_MS),
      method,
      headers: { Authorization: `Basic ${Buffer.from(`${key}:`).toString('base64')}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  } catch (error) {
    const name = (error as Error)?.name
    if (name !== 'TimeoutError' && name !== 'AbortError') throw error
    // A purchase that timed out may still have gone through at EasyPost: say so, never "nothing was bought".
    throw new EasyPostError(0, 'TIMEOUT', path.endsWith('/buy') ? 'EasyPost didn’t answer in time. The label may have been bought anyway: check EasyPost’s shipments for this order before trying again.' : 'EasyPost didn’t answer in time. Nothing was bought; try again.')
  }
  const json = (await res.json().catch(() => ({}))) as { error?: { code?: string; message?: string; errors?: { field?: string; message?: string }[] } } & T
  if (!res.ok) throw new EasyPostError(res.status, json.error?.code ?? 'HTTP_ERROR', json.error?.message ?? `EasyPost answered ${res.status}.`, json.error?.errors ?? [])
  return json
}

const toEasyPost = (a: LabelAddress) => ({ name: a.name, company: a.company, street1: a.street1, street2: a.street2, city: a.city, state: a.state, zip: a.zip, country: a.country, phone: a.phone })

export type Verification = { ok: boolean; errors: string[]; corrected: { street1?: string; zip?: string } | null }

/**
 * Ask EasyPost (USPS data) whether an address is deliverable. Reports its words as they are: a
 * refusal is shown to staff, never quietly worked around.
 */
export async function verifyAddress(a: LabelAddress, opts: Opts = {}): Promise<Verification> {
  const r = await call<{ street1?: string; zip?: string; verifications?: { delivery?: { success?: boolean; errors?: { code?: string; message?: string }[] } } }>('POST', '/addresses', { address: { ...toEasyPost(a), verify: true } }, opts)
  const v = r.verifications?.delivery
  return {
    ok: Boolean(v?.success),
    errors: (v?.errors ?? []).map((e) => [e.code, e.message].filter(Boolean).join(': ')),
    corrected: v?.success && (r.street1 !== a.street1 || r.zip !== a.zip) ? { street1: r.street1, zip: r.zip } : null,
  }
}

export type Parcel = { weightOz: number; lengthIn?: number | null; widthIn?: number | null; heightIn?: number | null }
export type Rate = { id: string; carrier: string; service: string; rate: string }
export type Label = { shipmentId: string; tracking: string; carrier: string; service: string; rateCents: number; labelUrl: string; trackerUrl: string | null; mode: EasyPostMode }

/** Ground Advantage first (owner's default), else the cheapest allowed rate. */
export function pickRate(rates: Rate[], carrier: 'any' | 'USPS'): Rate | null {
  const allowed = rates.filter((r) => carrier === 'any' || r.carrier.toUpperCase() === 'USPS')
  return allowed.find((r) => r.carrier.toUpperCase() === 'USPS' && r.service === 'GroundAdvantage') ?? [...allowed].sort((a, b) => Number(a.rate) - Number(b.rate))[0] ?? null
}

export type Quote = { shipmentId: string; rate: Rate; rateCents: number; mode: EasyPostMode }

const parcelBody = (p: Parcel) => ({ weight: p.weightOz, ...(p.lengthIn ? { length: p.lengthIn, width: p.widthIn, height: p.heightIn } : {}) })

/**
 * Ask EasyPost what a parcel costs, without buying anything (creating a shipment is free). Gives the rate
 * we would buy (Ground Advantage first), and the shipment to buy it on. The carrier is limited by the
 * destination (PO Box, General Delivery: USPS only).
 */
export async function quoteShipment(input: { from: LabelAddress; to: LabelAddress; parcel: Parcel; carrier?: 'any' | 'USPS'; reference: string }, opts: Opts = {}): Promise<Quote> {
  const mode = easypostMode(opts.key)
  if (!mode) throw new EasyPostError(0, 'NO_KEY', 'EasyPost isn’t set up here (EASYPOST_API_KEY).')
  if (!(input.parcel.weightOz > 0)) throw new EasyPostError(0, 'NO_WEIGHT', 'The parcel needs a weight.')
  const shipment = await call<{ id: string; rates?: Rate[] }>('POST', '/shipments', { shipment: { from_address: toEasyPost(input.from), to_address: toEasyPost(input.to), parcel: parcelBody(input.parcel), reference: input.reference, options: { label_format: 'PDF' } } }, opts)
  const rate = pickRate(shipment.rates ?? [], input.carrier ?? 'any')
  if (!rate) throw new EasyPostError(0, 'NO_RATE', input.carrier === 'USPS' ? 'EasyPost offered no USPS rate for this parcel.' : 'EasyPost offered no rate for this parcel.')
  return { shipmentId: shipment.id, rate, rateCents: Math.round(Number(rate.rate) * 100), mode }
}

/** Buy the label a quote found. A production key needs external side effects on (fulfillment). */
export async function buyQuote(quote: Quote, opts: Opts = {}): Promise<Label> {
  const mode = easypostMode(opts.key)
  if (!mode) throw new EasyPostError(0, 'NO_KEY', 'EasyPost isn’t set up here (EASYPOST_API_KEY).')
  if (mode === 'production') assertExternalSideEffectAllowed('fulfillment')
  const bought = await call<{ id: string; tracking_code: string; postage_label?: { label_url?: string }; tracker?: { public_url?: string }; selected_rate?: Rate }>('POST', `/shipments/${encodeURIComponent(quote.shipmentId)}/buy`, { rate: { id: quote.rate.id } }, opts)
  const chosen = bought.selected_rate ?? quote.rate
  return {
    shipmentId: bought.id,
    tracking: bought.tracking_code,
    carrier: chosen.carrier,
    service: chosen.service,
    rateCents: Math.round(Number(chosen.rate) * 100),
    labelUrl: bought.postage_label?.label_url ?? '',
    trackerUrl: bought.tracker?.public_url ?? null,
    mode,
  }
}

/**
 * Buy a label from one of our addresses to another: a quote, then the purchase. A production key needs
 * external side effects on (fulfillment), checked before anything is asked of EasyPost.
 */
export async function buyLabel(input: { from: LabelAddress; to: LabelAddress; parcel: Parcel; carrier?: 'any' | 'USPS'; reference: string }, opts: Opts = {}): Promise<Label> {
  if (easypostMode(opts.key) === 'production') assertExternalSideEffectAllowed('fulfillment')
  return buyQuote(await quoteShipment(input, opts), opts)
}

/**
 * A return label: from the customer to the hub, with the hub's address written out from its record
 * (never EasyPost's default return address) and USPS only (returns go to a PO Box or
 * General Delivery). Refuses a placeholder or incomplete hub address, and any other carrier.
 */
export async function buyReturnLabel(
  input: { customer: LabelAddress; hub: { address?: StoredAddress | null; placeholder?: boolean | null }; parcel: Parcel; carrier?: string; reference: string },
  opts: Opts = {},
): Promise<Label> {
  if (input.carrier && input.carrier.toUpperCase() !== 'USPS') throw new EasyPostError(0, 'USPS_ONLY', 'Return labels are USPS only.')
  const to = labelAddress(input.hub.address, { placeholder: input.hub.placeholder })
  return buyLabel({ from: input.customer, to, parcel: input.parcel, carrier: 'USPS', reference: input.reference }, opts)
}

/** What a return label would cost, by the same rules as `buyReturnLabel`, without buying it. */
export async function quoteReturn(input: { customer: LabelAddress; hub: { address?: StoredAddress | null; placeholder?: boolean | null }; parcel: Parcel; reference: string }, opts: Opts = {}): Promise<Quote> {
  const to = labelAddress(input.hub.address, { placeholder: input.hub.placeholder })
  return quoteShipment({ from: input.customer, to, parcel: input.parcel, carrier: 'USPS', reference: input.reference }, opts)
}

export type RefundStatus = 'submitted' | 'refunded' | 'rejected' | 'not_applicable'

/**
 * Ask EasyPost to refund an unused label (USPS: within 30 days of creation and never scanned; the
 * money comes back to the EasyPost balance after at least 15 days, per its docs). Returns its status.
 */
export async function refundLabel(shipmentId: string, opts: Opts = {}): Promise<RefundStatus> {
  const r = await call<{ refund_status?: RefundStatus }>('POST', `/shipments/${encodeURIComponent(shipmentId)}/refund`, {}, opts)
  return r.refund_status ?? 'submitted'
}

/** USPS refund window for an unused label (EasyPost docs, checked 2026-11-09). */
export const USPS_REFUND_DAYS = 30

export { AddressError }
