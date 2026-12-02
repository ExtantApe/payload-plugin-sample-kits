import { describe, expect, it } from 'vitest'

import { buyLabel, buyReturnLabel, EasyPostError, easypostMode, pickRate, verifyAddress } from '@/lib/shipping/easypost'
import { labelAddress } from '@/lib/shipping/address'

/** The EasyPost client against a fake EasyPost: no network, no real key, made-up addresses only. */
const TEST_KEY = 'test_madeupkey'
const LIVE_KEY = 'live_madeupkey'
const town = { city: 'Sampletown', state: 'AR', postalCode: '72999' }
const customer = labelAddress({ kind: 'street', name: 'Made-up Keeper', line1: '1 Test Rd', ...town })
const hub = { address: { kind: 'general-delivery' as const, name: 'MADE-UP PERSON', company: 'Example Org', ...town, postalCode: '72999-9999' }, placeholder: false }
const rates = [
  { id: 'r1', carrier: 'UPS', service: 'Ground', rate: '5.10' },
  { id: 'r2', carrier: 'USPS', service: 'Priority', rate: '9.00' },
  { id: 'r3', carrier: 'USPS', service: 'GroundAdvantage', rate: '6.20' },
]

function fakeEasyPost(over: Partial<Record<string, unknown>> = {}) {
  const calls: { url: string; body: Record<string, unknown>; auth: string | null }[] = []
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const body = init.body ? JSON.parse(String(init.body)) : {}
    calls.push({ url, body, auth: new Headers(init.headers).get('Authorization') })
    const path = url.replace('https://example.org/v2', '')
    const reply = over[path] ?? (path === '/shipments' ? { id: 'shp_1', rates } : path === '/shipments/shp_1/buy' ? { id: 'shp_1', tracking_code: '9400100000000000000077', postage_label: { label_url: 'https://example.org/label.pdf' }, tracker: { public_url: 'https://example.org/t' }, selected_rate: rates.find((r) => r.id === body.rate?.id) } : {})
    const status = (reply as { _status?: number })._status ?? 200
    return new Response(JSON.stringify(reply), { status })
  }) as unknown as typeof fetch
  return { calls, fetchImpl }
}

describe('EasyPost (fake)', () => {
  it('tells test keys from live ones, and needs a key', async () => {
    expect(easypostMode(TEST_KEY)).toBe('test')
    expect(easypostMode(LIVE_KEY)).toBe('production')
    expect(easypostMode('')).toBeNull()
    await expect(buyLabel({ from: customer, to: customer, parcel: { weightOz: 4 }, reference: 'x' }, { key: '' })).rejects.toMatchObject({ code: 'NO_KEY' })
  })

  it('prefers USPS Ground Advantage, and keeps to USPS when it must', () => {
    expect(pickRate(rates, 'any')?.id).toBe('r3')
    expect(pickRate(rates.filter((r) => r.id !== 'r3'), 'any')?.id).toBe('r1')
    expect(pickRate(rates.filter((r) => r.id !== 'r3'), 'USPS')?.id).toBe('r2')
    expect(pickRate([rates[0]!], 'USPS')).toBeNull()
  })

  it('reports EasyPost’s verification words as they are', async () => {
    const { fetchImpl, calls } = fakeEasyPost({ '/addresses': { street1: 'GENERAL DELIVERY', zip: '72999-9999', verifications: { delivery: { success: false, errors: [{ code: 'E.ADDRESS.NOT_FOUND', message: 'Address not found' }] } } } })
    const v = await verifyAddress(labelAddress(hub.address), { key: TEST_KEY, fetchImpl })
    expect(v).toEqual({ ok: false, errors: ['E.ADDRESS.NOT_FOUND: Address not found'], corrected: null })
    expect(calls[0]!.body).toMatchObject({ address: { street1: 'GENERAL DELIVERY', zip: '72999-9999', name: 'MADE-UP PERSON', company: 'C/O Example Org', verify: true } })
    expect(calls[0]!.auth).toBe(`Basic ${Buffer.from(`${TEST_KEY}:`).toString('base64')}`)
  })

  it('sends a return to the hub’s own address by USPS, never a default, and refuses other carriers', async () => {
    const { fetchImpl, calls } = fakeEasyPost()
    const label = await buyReturnLabel({ customer, hub, parcel: { weightOz: 3 }, reference: 'kit-123' }, { key: TEST_KEY, fetchImpl })
    expect(label).toMatchObject({ tracking: '9400100000000000000077', carrier: 'USPS', service: 'GroundAdvantage', rateCents: 620, mode: 'test' })
    const sent = calls[0]!.body as { shipment: { to_address: Record<string, unknown>; from_address: Record<string, unknown> } }
    expect(sent.shipment.to_address).toMatchObject({ name: 'MADE-UP PERSON', company: 'C/O Example Org', street1: 'GENERAL DELIVERY', zip: '72999-9999' })
    expect(sent.shipment.from_address).toMatchObject({ street1: '1 Test Rd' })
    await expect(buyReturnLabel({ customer, hub, parcel: { weightOz: 3 }, carrier: 'UPS', reference: 'x' }, { key: TEST_KEY, fetchImpl })).rejects.toMatchObject({ code: 'USPS_ONLY' })
    // Only UPS offered: no USPS rate, no label.
    const onlyUps = fakeEasyPost({ '/shipments': { id: 'shp_1', rates: [rates[0]] } })
    await expect(buyReturnLabel({ customer, hub, parcel: { weightOz: 3 }, reference: 'x' }, { key: TEST_KEY, fetchImpl: onlyUps.fetchImpl })).rejects.toMatchObject({ code: 'NO_RATE' })
  })

  it('refuses a placeholder or incomplete hub before calling EasyPost', async () => {
    const { fetchImpl, calls } = fakeEasyPost()
    await expect(buyReturnLabel({ customer, hub: { ...hub, placeholder: true }, parcel: { weightOz: 3 }, reference: 'x' }, { key: TEST_KEY, fetchImpl })).rejects.toThrow(/placeholder/)
    await expect(buyReturnLabel({ customer, hub: { address: { ...hub.address, name: '' } }, parcel: { weightOz: 3 }, reference: 'x' }, { key: TEST_KEY, fetchImpl })).rejects.toThrow(/name/)
    expect(calls).toHaveLength(0)
  })

  it('won’t buy real postage while external side effects are off', async () => {
    const { fetchImpl, calls } = fakeEasyPost()
    await expect(buyLabel({ from: customer, to: customer, parcel: { weightOz: 4 }, reference: 'x' }, { key: LIVE_KEY, fetchImpl })).rejects.toThrow(/fulfillment/)
    expect(calls).toHaveLength(0)
  })

  it('passes EasyPost’s refusals through', async () => {
    const { fetchImpl } = fakeEasyPost({ '/shipments': { _status: 422, error: { code: 'SHIPMENT.INVALID_PARAMS', message: 'Made-up refusal', errors: [{ field: 'parcel', message: 'bad' }] } } })
    const error = await buyLabel({ from: customer, to: customer, parcel: { weightOz: 4 }, reference: 'x' }, { key: TEST_KEY, fetchImpl }).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(EasyPostError)
    expect(error).toMatchObject({ status: 422, code: 'SHIPMENT.INVALID_PARAMS', message: 'Made-up refusal' })
  })
})

describe('EasyPost calls that hang', () => {
  const hanging = (async (_url: string, init: RequestInit) =>
    new Promise((_resolve, reject) => init.signal?.addEventListener('abort', () => reject(init.signal!.reason)))) as unknown as typeof fetch

  it('give up after the timeout with a plain error, and say a purchase may have gone through', async () => {
    await expect(buyLabel({ from: customer, to: customer, parcel: { weightOz: 4 }, reference: 'x' }, { key: TEST_KEY, fetchImpl: hanging, timeoutMs: 50 })).rejects.toMatchObject({ code: 'TIMEOUT', message: expect.stringMatching(/Nothing was bought/) })
    let n = 0
    const quoteThenHang = (async (url: string, init: RequestInit) => (n++ === 0 ? fakeEasyPost().fetchImpl(url, init) : hanging(url, init))) as unknown as typeof fetch
    await expect(buyLabel({ from: customer, to: customer, parcel: { weightOz: 4 }, reference: 'x' }, { key: TEST_KEY, fetchImpl: quoteThenHang, timeoutMs: 50 })).rejects.toMatchObject({ code: 'TIMEOUT', message: expect.stringMatching(/may have been bought anyway/) })
  })
})
