import { describe, expect, it } from 'vitest'

import { billableLb, BOX_LADDER, parcelFor, uspsNotes } from '@/lib/kits/boxLadder'
import { cleanShippingTiers, shippingFor } from '@/lib/kits/pricing'
import { runRateStudy, STUDY_DESTINATIONS, studyReport, suggestTiers, twoKitsAnswer } from '@/lib/kits/rateStudy'
import { type BoxTypeDoc, candidates, planShipment, type Pricer } from '@/lib/kits/shipmentPlan'
import { labelAddress } from '@/lib/shipping/address'
import { buyQuote, quoteReturn, quoteShipment } from '@/lib/shipping/easypost'
import { fakeEasyPost, fakePrices, fakeZone } from '@/lib/shipping/fakeEasyPost'

/** Boxes, rates and shipping tiers, against a fake EasyPost. Made-up data only. */
const KEY = 'test_madeupkey'
const from = labelAddress({ kind: 'street', name: 'Made-up Sender', line1: '1 Example Way', city: 'Sampletown', state: 'AZ', postalCode: '85999' })
const near = labelAddress({ kind: 'street', name: 'Made-up Keeper', line1: '2 Test Rd', city: 'Sampletown', state: 'AZ', postalCode: '85998' })
const hub = { address: { kind: 'general-delivery' as const, name: 'MADE-UP PERSON', city: 'Wrenfield', state: 'KS', postalCode: '66999-9999' }, placeholder: false }
const ladder: BoxTypeDoc[] = BOX_LADDER.map((b) => ({ id: `b${b.kits}`, name: b.name, kitsPerBox: b.kits, emptyWeightOz: b.emptyWeightOz, outsideLength: b.outside[0], outsideWidth: b.outside[1], outsideHeight: b.outside[2] }))

/** A pricer from a table: per box type, outbound and return in cents, the same at any fill. */
const table =
  (cents: Record<string, [number, number]>): Pricer =>
  async (box) => ({ outboundCents: cents[box.id]![0], returnCents: cents[box.id]![1] })

describe('box ladder and USPS rules', () => {
  it('has a box just bigger than any order up to 96 kits', () => {
    for (let n = 1; n <= 96; n++) expect(BOX_LADDER.some((b) => b.kits >= n)).toBe(true)
  })

  it('says what USPS charges extra for, from Kitting’s table', () => {
    const notes = (kits: number) => uspsNotes(parcelFor({ outside: BOX_LADDER.find((b) => b.kits === kits)!.outside, emptyWeightOz: 0 }, kits)!).notes.join('; ')
    expect(notes(16)).toBe('')
    expect(notes(24)).toMatch(/over 1 cubic foot: dimensional weight/)
    expect(notes(48)).toMatch(/over 2 cubic feet: nonstandard fee/)
    expect(notes(96)).toMatch(/over 22 in long: nonstandard fee/)
    expect(uspsNotes({ lengthIn: 40, widthIn: 30, heightIn: 20, weightOz: 10 }).mailable).toBe(false)
    expect(uspsNotes({ lengthIn: 6, widthIn: 6, heightIn: 2, weightOz: 71 * 16 }).mailable).toBe(false)
  })

  it('charges dimensional weight only past one cubic foot', () => {
    expect(billableLb({ lengthIn: 12, widthIn: 12, heightIn: 12, weightOz: 16 })).toBe(1)
    expect(billableLb({ lengthIn: 13, widthIn: 13, heightIn: 13, weightOz: 16 })).toBe(Math.ceil((13 * 13 * 13) / 139))
  })
})

describe('the fake EasyPost', () => {
  it('rates by distance and size, and marks every rate as made up', async () => {
    expect(fakeZone('85999', '85998')).toBe(1)
    expect(fakeZone('85999', '00501')).toBe(8)
    const small = fakePrices({ lengthIn: 6, widthIn: 6, heightIn: 2, weightOz: 5 }, 4)
    expect(fakePrices({ lengthIn: 6, widthIn: 6, heightIn: 2, weightOz: 5 }, 8).ground).toBeGreaterThan(small.ground)
    expect(fakePrices({ lengthIn: 24, widthIn: 18, heightIn: 16, weightOz: 400 }, 4).ground).toBeGreaterThan(fakePrices({ lengthIn: 18, widthIn: 12, heightIn: 16, weightOz: 200 }, 4).ground)
    const { fetchImpl, calls } = fakeEasyPost()
    const q = await quoteShipment({ from, to: near, parcel: { weightOz: 5, lengthIn: 6, widthIn: 6, heightIn: 2 }, reference: 'x' }, { key: KEY, fetchImpl })
    expect(q).toMatchObject({ mode: 'test', rate: { carrier: 'USPS', service: 'GroundAdvantage', fake: true } })
    expect(calls[0]!.body).toMatchObject({ shipment: { parcel: { weight: 5, length: 6, width: 6, height: 2 } } })
  })

  it('quotes without buying, then buys exactly the quoted rate', async () => {
    const { fetchImpl, calls } = fakeEasyPost()
    const q = await quoteReturn({ customer: near, hub, parcel: { weightOz: 9 }, reference: 'r' }, { key: KEY, fetchImpl })
    expect(calls.map((c) => c.path)).toEqual(['/shipments'])
    expect(calls[0]!.body).toMatchObject({ shipment: { to_address: { street1: 'GENERAL DELIVERY', zip: '66999-9999' } } })
    const label = await buyQuote(q, { key: KEY, fetchImpl })
    expect(calls[1]).toMatchObject({ path: `/shipments/${q.shipmentId}/buy`, body: { rate: { id: q.rate.id } } })
    expect(label).toMatchObject({ rateCents: q.rateCents, carrier: 'USPS', mode: 'test' })
  })

  it('won’t buy real postage while external side effects are off', async () => {
    const { fetchImpl, calls } = fakeEasyPost()
    const q = await quoteShipment({ from, to: near, parcel: { weightOz: 5 }, reference: 'x' }, { key: KEY, fetchImpl })
    await expect(buyQuote(q, { key: 'live_madeuplive', fetchImpl })).rejects.toThrow()
    expect(calls.map((c) => c.path)).toEqual(['/shipments'])
  })
})

describe('planning boxes by what labels cost', () => {
  it('prices only the boxes that could be used', () => {
    expect(candidates(5, ladder).map((b) => b.kitsPerBox)).toEqual([1, 2, 4, 6, 9])
    expect(candidates(1, ladder).map((b) => b.kitsPerBox)).toEqual([1, 2])
  })

  it('counts one return label per box: two kits share a box when that’s cheaper, and don’t when it isn’t', async () => {
    const together = await planShipment(2, ladder.slice(0, 2), table({ b1: [500, 500], b2: [700, 700] }))
    expect(together).toMatchObject({ priced: true, totalCents: 1_400, boxes: [{ boxType: 'b2', kits: 2, outboundCents: 700, returnCents: 700 }] })
    const apart = await planShipment(2, ladder.slice(0, 2), table({ b1: [300, 300], b2: [800, 800] }))
    expect(apart).toMatchObject({ totalCents: 1_200, boxes: [{ boxType: 'b1' }, { boxType: 'b1' }] })
  })

  it('prices return labels only for kits going back by post', async () => {
    const plan = await planShipment(2, ladder.slice(0, 2), table({ b1: [300, 300], b2: [800, 800] }), 0)
    expect(plan).toMatchObject({ totalCents: 600, boxes: [{ returnCents: 0 }, { returnCents: 0 }] })
    const one = await planShipment(2, ladder.slice(0, 2), table({ b1: [300, 300], b2: [800, 800] }), 1)
    expect(one!.boxes.map((b) => b.returnCents)).toEqual([300, 0])
  })

  it('never gets stuck one kit over a box size: 37 kits go in one box when that’s cheapest', async () => {
    const price: Pricer = async (box) => ({ outboundCents: 900 + box.kitsPerBox * 20, returnCents: 900 + box.kitsPerBox * 20 })
    const plan = await planShipment(37, ladder, price)
    expect(plan!.boxes.map((b) => [b.boxType, b.kits])).toEqual([['b48', 37]])
  })

  it('weighs a part-full last box as packed, and asks for its own price', async () => {
    const asked: number[] = []
    const price: Pricer = async (box, parcel, kits) => {
      asked.push(kits)
      return { outboundCents: Math.round(parcel.weightOz * 10), returnCents: 100 }
    }
    const plan = await planShipment(13, ladder.filter((b) => [4, 12].includes(b.kitsPerBox)), price)
    expect(plan!.boxes.map((b) => b.kits)).toEqual([12, 1])
    expect(asked).toContain(1)
    expect(plan!.boxes[1]!.parcel!.weightOz).toBeLessThan(plan!.boxes[0]!.parcel!.weightOz)
  })

  it('falls back to the snuggest fit, unpriced, when no box has an outside size', async () => {
    const bare = ladder.map((b) => ({ ...b, outsideLength: null }))
    const plan = await planShipment(13, bare, async () => {
      throw new Error('not asked')
    })
    expect(plan).toMatchObject({ priced: false, totalCents: null })
    expect(plan!.boxes.map((b) => b.kits).reduce((a, b) => a + b)).toBe(13)
  })

  it('plans with the fake EasyPost end to end', async () => {
    const { fetchImpl } = fakeEasyPost()
    const price: Pricer = async (_box, parcel) => {
      const out = await quoteShipment({ from, to: near, parcel, reference: 'p' }, { key: KEY, fetchImpl })
      const back = await quoteReturn({ customer: near, hub, parcel, reference: 'p' }, { key: KEY, fetchImpl })
      return { outboundCents: out.rateCents, returnCents: back.rateCents }
    }
    const plan = await planShipment(5, ladder, price)
    expect(plan!.priced).toBe(true)
    expect(plan!.boxes.reduce((s, b) => s + b.kits, 0)).toBe(5)
    expect(plan!.totalCents).toBe(plan!.boxes.reduce((s, b) => s + b.outboundCents! + b.returnCents!, 0))
  })
})

describe('flat shipping by kit count', () => {
  const tiers = [
    { minQuantity: 5, shippingCents: 1_200, returnCents: 500 },
    { minQuantity: 1, shippingCents: 900, returnCents: 400 },
  ]

  it('charges the tier for the order’s size, with its return part', () => {
    expect(shippingFor(1, tiers)).toEqual({ shipping: 900, returnPart: 400 })
    expect(shippingFor(4, tiers)).toEqual({ shipping: 900, returnPart: 400 })
    expect(shippingFor(5, tiers)).toEqual({ shipping: 1_200, returnPart: 500 })
  })

  it('ignores tiers that don’t start at one kit, and never lets the return part exceed the whole', () => {
    expect(cleanShippingTiers([{ minQuantity: 2, shippingCents: 900, returnCents: 0 }])).toEqual([])
    expect(cleanShippingTiers([{ minQuantity: 1, shippingCents: 500, returnCents: 900 }])).toEqual([{ minQuantity: 1, shippingCents: 500, returnCents: 500 }])
    expect(cleanShippingTiers([{ minQuantity: 1, shippingCents: -1, returnCents: 0 }])).toEqual([])
  })

  it('is included in the kit price until tiers are set', () => {
    const before = process.env.KIT_SHIPPING_CENTS
    delete process.env.KIT_SHIPPING_CENTS
    try {
      expect(shippingFor(3, [])).toEqual({ shipping: 0, returnPart: 0 })
      expect(shippingFor(3, null)).toEqual({ shipping: 0, returnPart: 0 })
    } finally {
      if (before !== undefined) process.env.KIT_SHIPPING_CENTS = before
    }
  })
})

describe('the rate study', () => {
  const sender = from
  const types = ladder.filter((b) => b.kitsPerBox <= 4)

  it('quotes only, suggests tiers per price-tier range, and keeps Alaska and Hawaii apart', async () => {
    const { fetchImpl, calls } = fakeEasyPost()
    const r = await runRateStudy({ sender, returnHub: hub, types, counts: [1, 2, 4, 5], opts: { key: KEY, fetchImpl } })
    expect(calls.every((c) => c.path === '/shipments')).toBe(true)
    expect(r).toMatchObject({ fake: true, mode: 'test' })
    expect(fakeZone('85004', '99501')).toBe(8)
    const tiers = suggestTiers(r.rows)
    expect(tiers.slice(0, 2).map((t) => [t.minQuantity, t.upTo])).toEqual([
      [1, 4],
      [5, 9],
    ])
    const main = r.rows.filter((x) => x.kits <= 4 && !x.remote).map((x) => x.plan.totalCents!)
    expect(tiers[0]!.shippingCents).toBe(Math.ceil(Math.max(...main) / 50) * 50)
    expect(tiers[0]!.shippingCents % 50).toBe(0)
    expect(tiers[0]!.returnCents).toBeLessThanOrEqual(tiers[0]!.shippingCents)
    expect(tiers[0]!.remoteCents).toBeGreaterThan(0)
    expect(twoKitsAnswer(r.rows)).toHaveLength(STUDY_DESTINATIONS.length)
  })

  it('writes a report that says when prices are made up, and never names the sender or the hub', async () => {
    const { fetchImpl } = fakeEasyPost()
    const r = await runRateStudy({ sender, returnHub: hub, types, counts: [1, 2], opts: { key: KEY, fetchImpl } })
    const md = studyReport(r, types, '2026-11-10')
    expect(md).toMatch(/Made-up prices/)
    expect(md).toMatch(/Two kits: one box or two\?/)
    for (const word of ['Sampletown', 'Wrenfield', 'MADE-UP PERSON', '85999', '66999']) expect(md).not.toContain(word)
  })
})
