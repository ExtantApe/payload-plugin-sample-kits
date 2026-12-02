import { parcelFor, type ParcelSize } from './boxLadder'
import { planBoxes, type BoxOption, type PackingPlan } from './packing'

/**
 * Which boxes an order ships in, by what the labels cost. Every kit is
 * in its own kit box; kit boxes go in outer boxes. Each outer box needs an outbound label and, for kits going
 * back by post, one prepaid return label (one per box, decided 2026-11-02 and 2026-11-09), so a box costs both.
 * That answers "one box of 2 kits with 1 return, or 2 boxes with 2 returns?" from real rates, per order.
 *
 * Box types without an outside size can't be rated; if none can, the snuggest fit is used (`priced: false`).
 */

export type BoxTypeDoc = { id: string; name: string; kitsPerBox: number; emptyWeightOz?: number | null; outsideLength?: number | null; outsideWidth?: number | null; outsideHeight?: number | null; active?: boolean | null }

export type BoxPrice = { outboundCents: number; returnCents: number }
/** Prices one box of a type holding some kits: EasyPost quotes in real use, the fake in tests. */
export type Pricer = (box: BoxTypeDoc, parcel: ParcelSize, kits: number) => Promise<BoxPrice>

export type PlannedShipmentBox = { box: number; boxType: string; name: string; kits: number; parcel: ParcelSize | null; outboundCents: number | null; returnCents: number | null }
export type ShipmentPlan = { boxes: PlannedShipmentBox[]; totalCents: number | null; priced: boolean; emptySlots: number }

export const outside = (b: BoxTypeDoc): [number, number, number] | null => (b.outsideLength && b.outsideWidth && b.outsideHeight ? [b.outsideLength, b.outsideWidth, b.outsideHeight] : null)

/**
 * The box types worth pricing for `kits` kits: every one that holds fewer (they combine), and the two
 * smallest that hold them all (one box just bigger than the order, and the next in case it rates cheaper).
 */
export function candidates(kits: number, types: BoxTypeDoc[]): BoxTypeDoc[] {
  const usable = types.filter((t) => t.active !== false && Number.isInteger(t.kitsPerBox) && t.kitsPerBox > 0)
  const smaller = usable.filter((t) => t.kitsPerBox < kits)
  const bigger = usable.filter((t) => t.kitsPerBox >= kits).sort((a, b) => a.kitsPerBox - b.kitsPerBox).slice(0, 2)
  return [...smaller, ...bigger]
}

/**
 * Plan an order's boxes. `returns` is how many of its kits go back by post (kits handed in at an event need no
 * return label); return labels are priced on the boxes that carry them, first boxes first.
 */
export async function planShipment(kits: number, types: BoxTypeDoc[], price: Pricer, returns = kits): Promise<ShipmentPlan | null> {
  const n = Math.floor(kits)
  if (n <= 0) return { boxes: [], totalCents: 0, priced: true, emptySlots: 0 }
  const pool = candidates(n, types)
  const rated = pool.filter((t) => outside(t))
  const options: BoxOption[] = []
  const quotes = new Map<string, BoxPrice>()
  for (const t of rated) {
    // Priced full (the heaviest it gets), or holding the whole order when that's fewer.
    const fill = Math.min(t.kitsPerBox, n)
    const p = await price(t, parcelFor({ outside: outside(t), emptyWeightOz: t.emptyWeightOz }, fill)!, fill)
    quotes.set(t.id, p)
    options.push({ id: t.id, name: t.name, kitsPerBox: t.kitsPerBox, emptyWeightOz: t.emptyWeightOz ?? null, cost: p.outboundCents + (returns > 0 ? p.returnCents : 0) })
  }
  const priced = options.length > 0
  const plan: PackingPlan | null = priced ? planBoxes(n, options) : planBoxes(n, pool.map((t) => ({ id: t.id, name: t.name, kitsPerBox: t.kitsPerBox, emptyWeightOz: t.emptyWeightOz ?? null })))
  if (!plan) return null
  // Each box priced as it will really be packed (a part-full last box weighs less).
  let mailBack = Math.max(0, Math.min(returns, n))
  const boxes: PlannedShipmentBox[] = []
  let total = 0
  for (const [i, b] of plan.boxes.entries()) {
    const t = pool.find((x) => x.id === b.boxType)!
    const parcel = parcelFor({ outside: outside(t), emptyWeightOz: t.emptyWeightOz }, b.kits)
    let outboundCents: number | null = null
    let returnCents: number | null = null
    if (priced && parcel) {
      const p = b.kits === Math.min(t.kitsPerBox, n) ? quotes.get(t.id)! : await price(t, parcel, b.kits)
      outboundCents = p.outboundCents
      returnCents = mailBack > 0 ? p.returnCents : 0
      total += outboundCents + returnCents
    }
    mailBack -= b.kits
    boxes.push({ box: i + 1, boxType: b.boxType, name: b.name, kits: b.kits, parcel, outboundCents, returnCents })
  }
  return { boxes, totalCents: priced ? total : null, priced, emptySlots: plan.emptySlots }
}
