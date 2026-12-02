import { resolveScan } from '@extantape/payload-plugin-scan'
import crypto from 'node:crypto'
import { getPayload, type Payload } from 'payload'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import config from '@/payload.config'
import type { Tenant, User } from '@/payload-types'
import { activationLink } from '@/lib/kits/codes'
import { resolveSiteScan } from '@/lib/kits/resolveSiteScan'
import { isKitScanPath } from '@/lib/kits/scanLinkPath'
import { isPrivatePath } from '@/lib/seo/indexing'

/** The kit scan link, /k/<code> (src/lib/kits/scanKind.ts), on two made-up sites. */
let payload: Payload
const run = `sl${Date.now().toString(36)}`
const ctx = { disableRevalidate: true }
const digits = String(Date.now()).slice(-8)
const code = (n: number) => `${digits}${String(n).padStart(4, '0')}`
const WAITING = code(1)
const ACTIVATED = code(2)
const RETURNED = code(3)
const ELSEWHERE = code(4)
const MADE_UP = code(9)

let a: Tenant
let b: Tenant
const people: Record<string, User> = {}
const kits: Record<string, string> = {}

const hostOf = (site: Tenant) => `${site.slug}.localhost`
const scan = (who: User | null, value: string, site: Tenant = a) =>
  resolveScan(payload, {
    kind: 'k',
    code: value,
    req: { user: who ? { ...who, collection: 'users' } : null, headers: new Headers({ host: hostOf(site) }), payload } as never,
  })

beforeAll(async () => {
  payload = await getPayload({ config })
  const db = payload.db as unknown as { collections: Record<string, { ensureIndexes: () => Promise<void> }> }
  await Promise.all(['kits', 'scan-attempts'].map((c) => db.collections[c]!.ensureIndexes()))
  const site = (name: string) =>
    payload.create({ collection: 'tenants', data: { name: `${name}-${run}`, slug: `${name}-${run}`, generateSlug: false, status: 'active', domains: [{ domain: `${name}-${run}.localhost`, canonical: true }] }, context: ctx }) as Promise<Tenant>
  a = await site('sla')
  b = await site('slb')
  const user = async (key: string, data: Record<string, unknown>) => {
    people[key] = (await payload.create({ collection: 'users', data: { email: `${key}-${run}@example.org`, name: `${key} ${run}`, password: `pw-${run}-${key}-long`, status: 'active', ...data } as never, context: ctx })) as User
  }
  await user('staffA', { tenants: [{ tenant: a.id, roles: ['logistics'] }] })
  await user('staffB', { tenants: [{ tenant: b.id, roles: ['logistics'] }] })
  await user('buyer', { tenants: [{ tenant: a.id, roles: ['member'] }] })
  await user('activator', { tenants: [{ tenant: a.id, roles: ['member'] }] })
  await user('stranger', { tenants: [{ tenant: a.id, roles: ['member'] }] })
  // Made directly in the database: this suite is about who may open a kit, not about how kits are made.
  const kit = async (value: string, site: Tenant, data: Record<string, unknown>) => {
    const made = (await payload.db.create({ collection: 'kits', data: { tenant: site.id, code: value, test: 'cyt-b', ...data } })) as { id: string }
    kits[value] = String(made.id)
  }
  await kit(WAITING, a, { status: 'shipped', buyer: people.buyer!.id })
  await kit(ACTIVATED, a, { status: 'activated', buyer: people.buyer!.id, activatedBy: people.activator!.id })
  await kit(RETURNED, a, { status: 'returned', buyer: people.buyer!.id, activatedBy: people.activator!.id })
  await kit(ELSEWHERE, b, { status: 'shipped' })
}, 180_000)

// Scan's rate limit counts per person; each case starts clean.
beforeEach(async () => {
  await payload.db.deleteMany({ collection: 'scan-attempts' as never, where: { id: { exists: true } } })
})

afterAll(async () => {
  await payload.db.deleteMany({ collection: 'kits', where: { id: { in: Object.values(kits) } } })
  await payload.db.deleteMany({ collection: 'scan-attempts' as never, where: { id: { exists: true } } })
  await payload.db.collections.users!.deleteMany({ name: { $regex: run } } as never)
  await payload.db.collections.tenants!.deleteMany({ slug: { $regex: run } } as never)
})

describe('signed out', () => {
  it('answers a real code, a made-up one and a bad one alike', async () => {
    for (const value of [WAITING, MADE_UP, 'abc']) expect(await scan(null, value)).toEqual({ outcome: 'signIn' })
  })
})

describe('no claim to the code', () => {
  it('gets the same answer for a real code, another site’s code and a made-up one', async () => {
    for (const value of [WAITING, ACTIVATED, ELSEWHERE, MADE_UP, 'abc']) expect(await scan(people.stranger!, value)).toEqual({ outcome: 'nothingHere' })
  })

  it('includes a buyer on another site’s address, and an account that isn’t active', async () => {
    expect(await scan(people.buyer!, WAITING, b)).toEqual({ outcome: 'nothingHere' })
    for (const who of ['buyer', 'staffA']) expect(await scan({ ...people[who]!, status: 'suspended' } as User, WAITING)).toEqual({ outcome: 'nothingHere' })
  })
})

describe('kit staff', () => {
  it('of the code’s site reach the record', async () => {
    expect(await scan(people.staffA!, WAITING)).toEqual({ outcome: 'to', to: `/admin/collections/kits/${kits[WAITING]}` })
    expect(await scan(people.staffB!, ELSEWHERE, b)).toEqual({ outcome: 'to', to: `/admin/collections/kits/${kits[ELSEWHERE]}` })
  })

  it('of another site get the same “Not found” as for a made-up code', async () => {
    for (const value of [WAITING, MADE_UP]) expect(await scan(people.staffB!, value, a)).toEqual({ outcome: 'notFound' })
    expect(await scan(people.staffA!, ELSEWHERE, b)).toEqual({ outcome: 'notFound' })
    expect(await scan(people.staffA!, ELSEWHERE, a)).toEqual({ outcome: 'notFound' })
  })
})

describe('the buyer and the activator', () => {
  it('land in the wizard while the kit waits, and on their kit page after', async () => {
    expect(await scan(people.buyer!, WAITING)).toEqual({ outcome: 'to', to: `/settings/tests/activate?kit=${WAITING}` })
    expect(await scan(people.activator!, ACTIVATED)).toEqual({ outcome: 'to', to: `/settings/tests/activate?resume=${ACTIVATED}` })
    expect(await scan(people.buyer!, ACTIVATED)).toEqual({ outcome: 'to', to: `/settings/tests/kits/${ACTIVATED}` })
    for (const who of ['buyer', 'activator']) expect(await scan(people[who]!, RETURNED)).toEqual({ outcome: 'to', to: `/settings/tests/kits/${RETURNED}` })
  })

  it('never carries a secret: the answer is built from the code alone', async () => {
    const answer = await scan(people.buyer!, WAITING)
    expect(JSON.stringify(answer)).not.toContain('#')
    // The printed slip still opens the wizard directly.
    expect(activationLink('https://example.org', WAITING, 'SECRET0000')).toContain('/settings/tests/activate?kit=')
  })
})

describe('around the link', () => {
  it('stops answering past the rate limit', async () => {
    for (let i = 0; i < 30; i++) await scan(people.buyer!, WAITING)
    expect(await scan(people.buyer!, WAITING)).toEqual({ outcome: 'nothingHere' })
  })

  it('lets nobody read or write the counter through the API', async () => {
    for (const user of [people.staffA!, null]) {
      const as = { overrideAccess: false as const, user: user as never }
      await expect(payload.find({ collection: 'scan-attempts' as never, ...as })).rejects.toThrow()
      await expect(payload.create({ collection: 'scan-attempts' as never, data: { keyHash: 'x', at: new Date().toISOString() } as never, ...as })).rejects.toThrow()
    }
  })

  it('keeps the scan page out of search and visit counts', () => {
    expect(isPrivatePath(`/k/${WAITING}`)).toBe(true)
  })

  it('treats only a scan link as one to return to from the browser', () => {
    for (const path of [`/k/${WAITING}`, `/en/k/${WAITING}`, `/zh-TW/k/${WAITING}`]) expect(isKitScanPath(path)).toBe(true)
    for (const path of ['/', '/k/abc', `/k/${WAITING}?x=1`, `/k/${WAITING}/more`, `//k/${WAITING}`, `https://other.example.org/k/${WAITING}`, undefined]) expect(isKitScanPath(path)).toBe(false)
  })
})

describe('while masquerading', () => {
  /** A genuine masquerade state cookie, signed with the site's secret, as the masq plugin writes it. Made-up ids. */
  const asMasquerader = (value: string) => {
    const body = Buffer.from(JSON.stringify({ by: 'a'.repeat(24), as: 'b'.repeat(24), at: Date.now(), until: Date.now() + 3_600_000 })).toString('base64url')
    const cookie = `payload-masq=${body}.${crypto.createHmac('sha256', payload.secret).update(`masq:${body}`).digest('base64url')}`
    return { user: { ...people.buyer!, collection: 'users' }, headers: new Headers({ host: hostOf(a), cookie }), payload, routeParams: { kind: 'k', code: value } } as never
  }
  const counted = async () => (await payload.count({ collection: 'scan-attempts' as never, overrideAccess: true })).totalDocs

  it('the page answers “Nothing here” and counts nothing', async () => {
    expect(await resolveSiteScan(payload, { kind: 'k', code: WAITING, req: asMasquerader(WAITING) })).toEqual({ outcome: 'nothingHere' })
    expect(await counted()).toBe(0)
  })

  it('the JSON route does the same, and still answers anyone else', async () => {
    const route = payload.config.endpoints.find((e) => e.path === '/scan/:kind/:code')!
    const refused = await route.handler(asMasquerader(WAITING))
    expect(await refused.json()).toEqual({ nothingHere: true })
    expect(refused.headers.get('Cache-Control')).toBe('no-store')
    expect(await counted()).toBe(0)
    const own = { user: { ...people.buyer!, collection: 'users' }, headers: new Headers({ host: hostOf(a) }), payload, routeParams: { kind: 'k', code: WAITING } } as never
    expect(await (await route.handler(own)).json()).toEqual({ to: `/settings/tests/activate?kit=${WAITING}` })
    expect(await counted()).toBe(1)
  })
})
