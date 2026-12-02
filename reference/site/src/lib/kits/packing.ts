/**
 * The packing plan: which boxes to use for N kits. Box types carry how
 * many kits fit (owner: predetermined). Until postage rates are available (EasyPost, step 6), the
 * cheapest plan is estimated as the fewest empty slots (a stand-in for box size, which drives
 * postage), then the fewest boxes, then the lightest empty boxes: 13 kits go in a 12 and a 4, not
 * one 48. When rates arrive, `cost` can be given per box type and wins over all of these.
 */
export type BoxOption = { id: string; name: string; kitsPerBox: number; emptyWeightOz?: number | null; cost?: number | null }
export type PlannedBox = { boxType: string; name: string; kits: number }
export type PackingPlan = { boxes: PlannedBox[]; capacity: number; emptySlots: number }

type Score = [number, number, number, number]
const better = (a: Score, b: Score) => {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i]! < b[i]!
  return false
}

export function planBoxes(kits: number, options: BoxOption[]): PackingPlan | null {
  const n = Math.floor(kits)
  const usable = options.filter((o) => Number.isInteger(o.kitsPerBox) && o.kitsPerBox > 0)
  if (n <= 0) return { boxes: [], capacity: 0, emptySlots: 0 }
  if (!usable.length || n > 10_000) return null
  // best[k]: the best set of boxes holding at least k kits. Score: cost, capacity (empty slots), boxes, weight.
  const best: { score: Score; pick: number; prev: number }[] = [{ score: [0, 0, 0, 0], pick: -1, prev: -1 }]
  for (let k = 1; k <= n; k++) {
    let choice: { score: Score; pick: number; prev: number } | null = null
    usable.forEach((o, i) => {
      const prev = Math.max(0, k - o.kitsPerBox)
      const p = best[prev]!.score
      const score: Score = [p[0] + (o.cost ?? 0), p[1] + o.kitsPerBox, p[2] + 1, p[3] + (o.emptyWeightOz ?? 0)]
      if (!choice || better(score, choice.score)) choice = { score, pick: i, prev }
    })
    best.push(choice!)
  }
  const counts = new Map<number, number>()
  for (let k = n; k > 0; k = best[k]!.prev) counts.set(best[k]!.pick, (counts.get(best[k]!.pick) ?? 0) + 1)
  // Fill the biggest boxes first, so the last box is the part-full one.
  const boxes: PlannedBox[] = []
  let left = n
  for (const [i, count] of [...counts].sort((a, b) => usable[b[0]]!.kitsPerBox - usable[a[0]]!.kitsPerBox)) {
    const o = usable[i]!
    for (let c = 0; c < count; c++) {
      const kitsHere = Math.min(o.kitsPerBox, left)
      left -= kitsHere
      boxes.push({ boxType: o.id, name: o.name, kits: kitsHere })
    }
  }
  const capacity = boxes.reduce((s, b) => s + (usable.find((o) => o.id === b.boxType)?.kitsPerBox ?? 0), 0)
  return { boxes, capacity, emptySlots: capacity - n }
}
