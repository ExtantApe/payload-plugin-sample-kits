import { configToSchema } from '@payloadcms/graphql'
import { createRequire } from 'node:module'
import { createLocalReq, handleEndpoints, type Payload } from 'payload'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { person, startPayload, stopMongo, type Harness } from './harness.js'

// Writes through the API stay on the request's site: a new record goes on the person's own site, and an update
// never moves a record to another site, on every plugin collection with a site field and every write path. Server
// code that overrides access still sets the site it means. Made-up people and records on made-up sites A and B.

// The harness's GraphQL comes from the copy of graphql that builds Payload's schema (see labelUrl.test.ts).
const { graphql } = createRequire(import.meta.url)('graphql') as typeof import('graphql')

type Person = Awaited<ReturnType<typeof person>>
type Doc = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any
type Slug = 'kit-lots' | 'kits' | 'box-types' | 'hubs' | 'labs' | 'lab-batches'
let h: Harness
let payload: Payload
let staffA: Person, adminA: Person, maintA: Person, staffB: Person, nowhere: Person
let lotA = '', labA = ''
let lots = 600000

const api = (u: Person | null) => ({ overrideAccess: false as const, user: u ? ({ ...u, collection: 'users' } as never) : undefined })
/** The stored document, straight from the database. */
const raw = async (collection: Slug, id: string) => (await payload.db.findOne({ collection, where: { id: { equals: id } } })) as Doc | null
const onSite = async (collection: Slug, site: string) => (await payload.count({ collection, where: { tenant: { equals: site } } })).totalDocs

/** A write that must change nothing: refused outright, or (a bulk update) every document reported as an error. */
async function refused(write: Promise<unknown>) {
  const result = await write.then(
    (r) => r as Doc,
    () => 'refused' as const,
  )
  if (result === 'refused') return
  expect(result.docs ?? [], 'the write went through').toHaveLength(0)
}

/** The data for a made-up record of each kind; `seed` writes one on a site as server code. */
const made: Record<Exclude<Slug, 'lab-batches'>, () => Doc> = {
  'kit-lots': () => ({ lotNumber: String(++lots), expiresOn: '2099-01-01' }),
  kits: () => ({ code: `515151${String(++lots).slice(-6)}`, lot: lotA }),
  'box-types': () => ({ name: 'Made-up Box', kitsPerBox: 4 }),
  hubs: () => ({ name: 'Made-up Hub' }),
  labs: () => ({ name: 'Made-up Lab' }),
}
/** Who may write each collection: kit staff for lots and kits, admins for the set-up records. */
const ownerOf = (slug: Slug) => (slug === 'kit-lots' || slug === 'kits' || slug === 'lab-batches' ? staffA : adminA)
const seed = async (slug: Exclude<Slug, 'lab-batches'>, site = 'A') => String((await payload.create({ collection: slug, data: { ...made[slug](), tenant: site } as never })).id)

const tokens = new Map<string, string>()
async function rest(u: Person, method: string, path: string, body?: Doc) {
  if (!tokens.has(u.id)) tokens.set(u.id, (await payload.login({ collection: 'users', data: { email: u.email, password: u.password } })).token!)
  const headers = new Headers({ Authorization: `JWT ${tokens.get(u.id)}` })
  if (body) headers.set('Content-Type', 'application/json')
  const request = new Request(`http://localhost/api${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined })
  const res = await handleEndpoints({ config: Promise.resolve(payload.config), payloadInstanceCacheKey: h.key, request } as never)
  return { status: res.status, body: (await res.json()) as Doc }
}
async function gql(u: Person, source: string, variableValues: Doc = {}) {
  const { schema } = configToSchema(payload.config)
  const req = await createLocalReq({ user: { ...u, collection: 'users' } as never }, payload)
  return graphql({ schema, source, variableValues, contextValue: { req, headers: new Headers() } })
}

beforeAll(async () => {
  h = await startPayload()
  payload = h.payload
  staffA = await person(payload, 'A', 'staff')
  adminA = await person(payload, 'A', 'admin')
  maintA = await person(payload, 'A', 'maintainer')
  staffB = await person(payload, 'B', 'staff')
  nowhere = await person(payload, '', 'admin')
  lotA = String((await payload.create({ collection: 'kit-lots', data: { tenant: 'A', lotNumber: '515151', expiresOn: '2099-01-01' } as never })).id)
  labA = await seed('labs')
}, 120_000)

afterAll(async () => {
  await payload?.destroy()
  await stopMongo()
})

const SLUGS = ['kit-lots', 'kits', 'box-types', 'hubs', 'labs'] as const

describe('new records through the API go on the person’s own site', () => {
  it('refuses a record naming another site, for staff, admins and maintainers, and writes nothing there', async () => {
    for (const slug of SLUGS) {
      for (const who of slug === 'kit-lots' || slug === 'kits' ? [staffA, adminA, maintA] : [adminA, maintA]) {
        const before = await onSite(slug, 'B')
        await expect(payload.create({ collection: slug, data: { ...made[slug](), tenant: 'B' } as never, ...api(who) }), `${slug}`).rejects.toThrow()
        expect(await onSite(slug, 'B'), slug).toBe(before)
      }
    }
  })

  it('takes a record naming the person’s own site, or none (stamped with it)', async () => {
    for (const slug of SLUGS) {
      const who = ownerOf(slug)
      expect((await payload.create({ collection: slug, data: { ...made[slug](), tenant: 'A' } as never, ...api(who) })).tenant, slug).toBe('A')
      expect((await payload.create({ collection: slug, data: made[slug]() as never, ...api(who) })).tenant, slug).toBe('A')
    }
  })

  it('refuses a person with no site, even with the right role', async () => {
    const before = await payload.count({ collection: 'hubs' })
    await expect(payload.create({ collection: 'hubs', data: made.hubs() as never, ...api(nowhere) })).rejects.toThrow()
    await expect(payload.create({ collection: 'hubs', data: { ...made.hubs(), tenant: 'A' } as never, ...api(nowhere) })).rejects.toThrow()
    expect((await payload.count({ collection: 'hubs' })).totalDocs).toBe(before.totalDocs)
  })

  it('refuses a duplicate sent to another site, and keeps a plain duplicate on the source’s site', async () => {
    const id = await seed('labs')
    const before = await onSite('labs', 'B')
    await expect(payload.duplicate({ collection: 'labs', id, data: { tenant: 'B' } as never, ...api(adminA) } as never)).rejects.toThrow()
    expect(await onSite('labs', 'B')).toBe(before)
    expect(((await payload.duplicate({ collection: 'labs', id, ...api(adminA) } as never)) as Doc).tenant).toBe('A')
  })

  it('refuses another site through REST and GraphQL', async () => {
    const before = await onSite('hubs', 'B')
    expect((await rest(adminA, 'POST', '/hubs', { ...made.hubs(), tenant: 'B' })).status).toBe(403)
    expect((await rest(staffA, 'POST', '/kit-lots', { ...made['kit-lots'](), tenant: 'B' })).status).toBe(403)
    const g = await gql(adminA, 'mutation { createHub(data: { name: "Made-up Hub", tenant: "B" }) { id } }')
    expect(g.errors?.length ?? 0).toBeGreaterThan(0)
    expect(await onSite('hubs', 'B')).toBe(before)
    expect(await onSite('kit-lots', 'B')).toBe(0)
  })
})

describe('an update through the API never moves a record to another site', () => {
  it('refuses a new site on every collection, one by one, and the record stays put', async () => {
    for (const slug of SLUGS) {
      const id = await seed(slug)
      for (const site of ['B', null, '']) {
        await expect(payload.update({ collection: slug, id, data: { tenant: site } as never, ...api(ownerOf(slug)) }), `${slug} to ${site}`).rejects.toThrow()
        expect((await raw(slug, id))?.tenant, slug).toBe('A')
      }
      // The same site, sent back as the admin form does, is fine.
      await payload.update({ collection: slug, id, data: { tenant: 'A' } as never, ...api(ownerOf(slug)) })
      expect((await raw(slug, id))?.tenant, slug).toBe('A')
    }
  })

  it('refuses a new site on a lab batch', async () => {
    const batch = String((await payload.create({ collection: 'lab-batches', data: { tenant: 'A', lab: labA, number: 1, size: 24 } as never })).id)
    await expect(payload.update({ collection: 'lab-batches', id: batch, data: { tenant: 'B' } as never, ...api(staffA) })).rejects.toThrow()
    expect((await raw('lab-batches', batch))?.tenant).toBe('A')
  })

  it('refuses a new site in a bulk update, leaving every record where it was', async () => {
    const ids = [await seed('hubs'), await seed('hubs')]
    await refused(payload.update({ collection: 'hubs', where: { id: { in: ids } }, data: { tenant: 'B' } as never, ...api(adminA) }))
    await refused(payload.update({ collection: 'kit-lots', where: { tenant: { equals: 'A' } }, data: { tenant: 'B' } as never, ...api(staffA) }))
    for (const id of ids) expect((await raw('hubs', id))?.tenant).toBe('A')
    expect(await onSite('kit-lots', 'B')).toBe(0)
  })

  it('refuses a new site through REST and GraphQL', async () => {
    const id = await seed('hubs')
    expect((await rest(adminA, 'PATCH', `/hubs/${id}`, { tenant: 'B' })).status).toBe(403)
    const lot = await seed('kit-lots')
    const bulk = await rest(staffA, 'PATCH', `/kit-lots?where[id][equals]=${lot}`, { tenant: 'B' })
    expect(bulk.body.docs ?? []).toHaveLength(0)
    const g = await gql(adminA, 'mutation($id: String!) { updateHub(id: $id, data: { tenant: "B" }) { id } }', { id })
    expect(g.errors?.length ?? 0).toBeGreaterThan(0)
    expect((await raw('hubs', id))?.tenant).toBe('A')
    expect((await raw('kit-lots', lot))?.tenant).toBe('A')
  })

  it('still lets a person edit their own site’s records, and still keeps other sites’ records from them', async () => {
    const id = await seed('hubs')
    expect((await payload.update({ collection: 'hubs', id, data: { name: 'Made-up Hub, renamed' } as never, ...api(adminA) })).name).toBe('Made-up Hub, renamed')
    const other = await seed('kit-lots', 'B')
    await expect(payload.update({ collection: 'kit-lots', id: other, data: { tenant: 'A' } as never, ...api(staffA) })).rejects.toThrow()
    await expect(payload.update({ collection: 'kit-lots', id: other, data: { notes: 'made-up' } as never, ...api(staffB) })).resolves.toBeDefined()
    expect((await raw('kit-lots', other))?.tenant).toBe('B')
  })
})

describe('a blank or odd site value', () => {
  it('stamps a blank one with the person’s site', async () => {
    for (const slug of SLUGS) {
      expect((await payload.create({ collection: slug, data: { ...made[slug](), tenant: '' } as never, ...api(ownerOf(slug)) })).tenant, slug).toBe('A')
    }
  })

  it('refuses one that isn’t a single id, on create and update', async () => {
    const before = await payload.count({ collection: 'hubs' })
    const id = await seed('hubs')
    for (const tenant of [['B'], ['A', 'B'], { value: 'B' }]) {
      await expect(payload.create({ collection: 'hubs', data: { ...made.hubs(), tenant } as never, ...api(adminA) })).rejects.toThrow()
      await expect(payload.update({ collection: 'hubs', id, data: { tenant } as never, ...api(adminA) })).rejects.toThrow()
    }
    expect((await raw('hubs', id))?.tenant).toBe('A')
    expect((await payload.count({ collection: 'hubs' })).totalDocs).toBe(before.totalDocs + 1)
  })
})

describe('server code that overrides access is unchanged', () => {
  it('stays unchanged when it passes on a signed-in REST request', async () => {
    const id = await seed('hubs', 'B')
    const req = await createLocalReq({ user: { ...adminA, collection: 'users' } as never }, payload)
    req.payloadAPI = 'REST'
    await payload.update({ collection: 'hubs', id, data: { tenant: 'A' } as never, req })
    expect((await raw('hubs', id))?.tenant).toBe('A')
    const made_ = (await payload.create({ collection: 'hubs', data: { ...made.hubs(), tenant: 'B' } as never, req })) as Doc
    expect(made_.tenant).toBe('B')
  })

  it('creates a record on any site and moves one between sites, with or without a person on the request', async () => {
    const id = await seed('hubs', 'B')
    expect((await raw('hubs', id))?.tenant).toBe('B')
    await payload.update({ collection: 'hubs', id, data: { tenant: 'A' } as never })
    expect((await raw('hubs', id))?.tenant).toBe('A')
    await payload.update({ collection: 'hubs', id, data: { tenant: 'B' } as never, overrideAccess: true, user: { ...adminA, collection: 'users' } as never })
    expect((await raw('hubs', id))?.tenant).toBe('B')
    const lot = (await payload.create({ collection: 'kit-lots', data: { ...made['kit-lots'](), tenant: 'B' } as never, overrideAccess: true, user: { ...staffA, collection: 'users' } as never })) as Doc
    expect(lot.tenant).toBe('B')
  })
})

describe('a single-site install, with no scope', () => {
  it('lets staff and admins create and edit records as before', async () => {
    const single = await startPayload((o) => ({ ...o, scope: undefined }))
    try {
      const staff = await person(single.payload, 'A', 'staff')
      const admin = await person(single.payload, 'A', 'admin')
      const as = (u: Person) => ({ overrideAccess: false as const, user: { ...u, collection: 'users' } as never })
      const lot = (await single.payload.create({ collection: 'kit-lots', data: { lotNumber: '525252', expiresOn: '2099-01-01' } as never, ...as(staff) })) as Doc
      expect((await single.payload.update({ collection: 'kit-lots', id: lot.id, data: { notes: 'made-up' } as never, ...as(staff) })).notes).toBe('made-up')
      const hub = (await single.payload.create({ collection: 'hubs', data: { name: 'Made-up Hub' } as never, ...as(admin) })) as Doc
      expect((await single.payload.update({ collection: 'hubs', id: hub.id, data: { name: 'Made-up Hub 2' } as never, ...as(admin) })).name).toBe('Made-up Hub 2')
    } finally {
      await single.payload.destroy()
    }
  })
})

describe('restoring a version', () => {
  it('can’t move a record to another site, even after a host hook reads the collection on the same request', async () => {
    const versioned = await startPayload((o) => o, {
      plugins: [
        (config) => ({
          ...config,
          collections: (config.collections ?? []).map((c) =>
            c.slug === 'hubs'
              ? {
                  ...c,
                  versions: true,
                  hooks: { ...c.hooks, beforeValidate: [...(c.hooks?.beforeValidate ?? []), async ({ data, req }) => (await req.payload.find({ collection: 'hubs', limit: 1, req }), data)] },
                }
              : c,
          ),
        }),
      ],
    })
    const p = versioned.payload
    const admin = await person(p, 'A', 'admin')
    const hub = await p.create({ collection: 'hubs', data: { name: 'Made-up Hub', tenant: 'B' } as never })
    await p.update({ collection: 'hubs', id: hub.id, data: { tenant: 'A' } as never })
    const { docs } = await p.findVersions({ collection: 'hubs', where: { 'version.tenant': { equals: 'B' } } })
    await expect(p.restoreVersion({ collection: 'hubs', id: docs[0]!.id, ...api(admin) } as never)).rejects.toThrow()
    expect(((await p.findByID({ collection: 'hubs', id: hub.id })) as unknown as Doc).tenant).toBe('A')
    await p.destroy()
  })
})
