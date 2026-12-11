import { configToSchema } from '@payloadcms/graphql'
import { createRequire } from 'node:module'
import { createLocalReq, handleEndpoints, type Payload } from 'payload'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { safeHttpUrl, validateHttpUrl } from '../src/index.js'
import { safeHttpUrl as clientSafeHttpUrl } from '../src/client/index.js'
import { packOrderPage, returnsPage, type ServerResult } from '../src/server/index.js'
import { fakeShipping, reqAs } from '../src/testing.js'
import { person, startPayload, stopMongo, type Harness } from './harness.js'

// The stored label links (`labelUrl` on return labels and on an order's outbound labels): only http and https
// web addresses are written or read back, whichever way a write comes in. Made-up people and orders on site A.

// The copy of graphql that builds Payload's schema (Node loads it as CommonJS; an import here would load a second one).
const { graphql } = createRequire(import.meta.url)('graphql') as typeof import('graphql')

type Person = Awaited<ReturnType<typeof person>>
type Doc = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any
let h: Harness
let payload: Payload
let staff: Person, admin: Person, buyer: Person

const UNSAFE = [
  'javascript:alert(1)',
  'JaVaScRiPt:alert(1)',
  'data:text/html,<p>made-up</p>',
  'DATA:application/pdf;base64,aGk=',
  'vbscript:msgbox(1)',
  '//elsewhere.example/label.pdf',
  '  \tjavascript:alert(1)',
  '\u0001javascript:alert(1)',
  '\u0000https://labels.example.test/a.pdf',
  // The URL parser drops tabs and newlines, so these would otherwise pass as https://labels.example.test.
  'https://labels.exa\tmple.test/a.pdf',
  'https://labels.example.test/\njavascript:',
  'https://user:pass@elsewhere.example/label.pdf',
  'https://user@elsewhere.example',
  'https://@elsewhere.example',
  'https://labels.example.test@elsewhere.example/',
  'ftp://labels.example.test/a.pdf',
  'https:labels.example.test',
  'https:///labels.example.test',
  'https://\\elsewhere.example',
  'labels.example.test/a.pdf',
  '/relative/label.pdf',
]
const GOOD = 'https://labels.example.test/made-up.pdf'

let n = 0
/** A kit order; with `kitLines: false`, an order without kit lines, where Payload's admin condition hides the kit fields. */
const newOrder = async (outbound: Doc[] = [], { kitLines = true } = {}) =>
  String((await payload.create({ collection: 'orders', data: { tenant: 'A', ref: `made-up-${++n}`, customer: buyer.id, ...(kitLines ? { kitLines: [{ kind: 'count', quantity: 1 }] } : {}), kitFulfillment: { status: 'to-pack', outboundLabels: outbound } } as never })).id)
const newLabel = async (order: string, labelUrl: unknown = GOOD) =>
  (await payload.create({ collection: 'return-labels', data: { tenant: 'A', order, box: 1, kind: 'box', status: 'active', tracking: `9400${String(++n).padStart(12, '0')}`, labelUrl } as never })) as unknown as Doc
/** The stored document, straight from the database, with no read hooks. */
const raw = async (collection: 'orders' | 'return-labels', id: string) => (await payload.db.findOne({ collection, where: { id: { equals: id } } })) as Doc
const countLabels = async () => (await payload.count({ collection: 'return-labels' })).totalDocs
/** Written straight to the database, skipping Payload's validation: how a value saved before the check looks. */
const storeRaw = (collection: 'orders' | 'return-labels', id: string, data: Doc) => payload.db.updateOne({ collection, id, data } as never)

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
const ok = <T,>(r: ServerResult<T>) => {
  expect(r.ok, JSON.stringify(r)).toBe(true)
  return (r as { ok: true; data: T }).data
}

beforeAll(async () => {
  h = await startPayload((o) => ({ ...o, adapters: { shipping: fakeShipping().adapter } }))
  payload = h.payload
  staff = await person(payload, 'A', 'staff')
  admin = await person(payload, 'A', 'admin')
  buyer = await person(payload, 'A')
}, 120_000)

afterAll(async () => {
  await payload?.destroy()
  await stopMongo()
})

describe('safeHttpUrl', () => {
  it('keeps plain http and https addresses, in any case, trimmed', () => {
    expect(safeHttpUrl(GOOD)).toBe(GOOD)
    expect(safeHttpUrl('http://labels.example.test/a.pdf?sig=abc#page=1')).toBe('http://labels.example.test/a.pdf?sig=abc#page=1')
    expect(safeHttpUrl('HTTPS://Labels.Example.test/A.pdf')).toBe('HTTPS://Labels.Example.test/A.pdf')
    expect(safeHttpUrl(` ${GOOD}\n`)).toBe(GOOD)
    expect(safeHttpUrl('https://labels.example.test/files/@scope/label.pdf')).toBe('https://labels.example.test/files/@scope/label.pdf')
    // Whitespace only is empty, as the field trims it.
    for (const empty of ['', null, undefined, '  \t ']) expect(validateHttpUrl(empty)).toBe(true)
    // The same check for the client components.
    expect(clientSafeHttpUrl).toBe(safeHttpUrl)
  })

  it.each(UNSAFE)('refuses %j', (value) => {
    expect(safeHttpUrl(value)).toBeNull()
    expect(validateHttpUrl(value)).toMatch(/https:\/\//)
  })

  it('refuses anything that is not a string', () => {
    for (const v of [42, {}, [GOOD], true]) expect(safeHttpUrl(v)).toBeNull()
  })
})

describe('writing a label link through the Local API', () => {
  it('checks both fields in the admin form too: each has the same validate', () => {
    // Every `labelUrl` field anywhere in a collection's fields, rows and groups included.
    const find = (fields: Doc[]): Doc[] => fields.flatMap((f) => [...(f.name === 'labelUrl' ? [f] : []), ...(f.fields ? find(f.fields) : [])])
    const fields = [...find(payload.collections['return-labels']!.config.fields as Doc[]), ...find(payload.collections.orders!.config.fields as Doc[])]
    expect(fields).toHaveLength(2)
    for (const f of fields) expect(f.validate).toBe(validateHttpUrl)
  })

  it('stores a normal https link on a return label and an outbound label, trimmed', async () => {
    const order = await newOrder([{ box: 1, tracking: '9400111122223333', labelUrl: `  ${GOOD} ` }])
    expect((await raw('orders', order)).kitFulfillment.outboundLabels[0].labelUrl).toBe(GOOD)
    const label = await newLabel(order, ` ${GOOD}\t`)
    expect((await raw('return-labels', String(label.id))).labelUrl).toBe(GOOD)
  })

  it.each(UNSAFE)('refuses %j on a return label, created or updated, writing nothing', async (labelUrl) => {
    const order = await newOrder()
    const before = await countLabels()
    await expect(newLabel(order, labelUrl)).rejects.toThrow(/label ?url/i)
    expect(await countLabels()).toBe(before)
    const label = await newLabel(order)
    await expect(payload.update({ collection: 'return-labels', id: label.id, data: { labelUrl } as never })).rejects.toThrow(/label ?url/i)
    expect((await raw('return-labels', String(label.id))).labelUrl).toBe(GOOD)
  })

  it('refuses a bulk update of return labels and changes no row', async () => {
    const order = await newOrder()
    const a = await newLabel(order)
    const b = await newLabel(order)
    const res = await payload.update({ collection: 'return-labels', where: { order: { equals: order } }, data: { labelUrl: 'javascript:alert(1)' } as never })
    expect(res.docs).toHaveLength(0)
    expect(res.errors).toHaveLength(2)
    for (const l of [a, b]) expect((await raw('return-labels', String(l.id))).labelUrl).toBe(GOOD)
  })

  it('refuses an unsafe link on an order’s outbound labels, created or updated, writing nothing', async () => {
    for (const labelUrl of ['javascript:alert(1)', '//elsewhere.example', 'https://user:pass@elsewhere.example', '\u0001data:text/html,hi']) {
      await expect(newOrder([{ box: 1, labelUrl }])).rejects.toThrow(/label ?url/i)
      // Payload skips `validate` where an admin condition hides the field; the save hook still refuses it.
      await expect(newOrder([{ box: 1, labelUrl }], { kitLines: false })).rejects.toThrow(/label ?url/i)
    }
    const order = await newOrder([{ box: 1, tracking: '9400111122224444', labelUrl: GOOD }])
    const kitFulfillment = (await raw('orders', order)).kitFulfillment
    await expect(payload.update({ collection: 'orders', id: order, data: { kitFulfillment: { ...kitFulfillment, outboundLabels: [{ box: 1, labelUrl: 'VBSCRIPT:msgbox(1)' }] } } as never })).rejects.toThrow(/label ?url/i)
    await expect(payload.update({ collection: 'orders', where: { id: { equals: order } }, data: { kitFulfillment: { ...kitFulfillment, outboundLabels: [{ box: 1, labelUrl: 'javascript:alert(1)' }] } } as never })).resolves.toMatchObject({ docs: [], errors: [expect.anything()] })
    expect((await raw('orders', order)).kitFulfillment.outboundLabels[0].labelUrl).toBe(GOOD)
  })
})

describe('writing a label link from outside', () => {
  it('refuses REST writes: return labels can’t be created or changed, and an order’s outbound labels are read-only', async () => {
    const order = await newOrder([{ box: 1, tracking: '9400111122225555', labelUrl: GOOD }])
    const label = await newLabel(order)
    const before = await countLabels()
    for (const u of [staff, admin]) {
      expect((await rest(u, 'POST', '/return-labels', { tenant: 'A', order, kind: 'box', labelUrl: 'javascript:alert(1)' })).status).toBe(403)
      expect((await rest(u, 'PATCH', `/return-labels/${label.id}`, { labelUrl: 'javascript:alert(1)' })).status).toBe(403)
      expect((await rest(u, 'PATCH', `/return-labels?where[order][equals]=${order}`, { labelUrl: 'javascript:alert(1)' })).status).toBe(403)
      await rest(u, 'PATCH', `/orders/${order}`, { kitFulfillment: { outboundLabels: [{ box: 1, labelUrl: 'javascript:alert(1)' }] } })
    }
    expect(await countLabels()).toBe(before)
    expect((await raw('return-labels', String(label.id))).labelUrl).toBe(GOOD)
    expect((await raw('orders', order)).kitFulfillment.outboundLabels[0].labelUrl).toBe(GOOD)
  })

  it('refuses GraphQL writes the same way', async () => {
    const order = await newOrder([{ box: 1, tracking: '9400111122226666', labelUrl: GOOD }])
    const label = await newLabel(order)
    const before = await countLabels()
    const made = await gql(admin, 'mutation($o: String!) { createReturnLabel(data: { order: $o, labelUrl: "javascript:alert(1)" }) { id } }', { o: order })
    expect(made.errors?.length).toBeGreaterThan(0)
    const changed = await gql(admin, 'mutation($id: String!) { updateReturnLabel(id: $id, data: { labelUrl: "javascript:alert(1)" }) { id } }', { id: String(label.id) })
    expect(changed.errors?.length).toBeGreaterThan(0)
    await gql(admin, 'mutation($id: String!) { updateOrder(id: $id, data: { kitFulfillment: { outboundLabels: [{ box: 1, labelUrl: "javascript:alert(1)" }] } }) { id } }', { id: order })
    expect(await countLabels()).toBe(before)
    expect((await raw('return-labels', String(label.id))).labelUrl).toBe(GOOD)
    expect((await raw('orders', order)).kitFulfillment.outboundLabels[0].labelUrl).toBe(GOOD)
  })
})

describe('reading a label link stored before the check', () => {
  it('reads an unsafe stored link as empty everywhere it is returned, and keeps a safe one', async () => {
    const order = await newOrder([{ box: 1, tracking: '9400111122227777', labelUrl: GOOD }, { box: 2, tracking: '9400111122228888', labelUrl: GOOD }])
    const bad = await newLabel(order)
    const good = await newLabel(order)
    await storeRaw('return-labels', String(bad.id), { labelUrl: 'javascript:alert(1)' })
    const outbound = (await raw('orders', order)).kitFulfillment.outboundLabels as Doc[]
    await storeRaw('orders', order, { kitFulfillment: { ...(await raw('orders', order)).kitFulfillment, outboundLabels: [{ ...outbound[0], labelUrl: 'https://user:pass@elsewhere.example' }, outbound[1]] } })
    expect((await raw('return-labels', String(bad.id))).labelUrl).toBe('javascript:alert(1)')
    // The Local API.
    expect(((await payload.findByID({ collection: 'return-labels', id: bad.id })) as Doc).labelUrl).toBeNull()
    expect(((await payload.findByID({ collection: 'return-labels', id: good.id })) as Doc).labelUrl).toBe(GOOD)
    const o = (await payload.findByID({ collection: 'orders', id: order })) as Doc
    expect(o.kitFulfillment.outboundLabels.map((l: Doc) => l.labelUrl)).toEqual([null, GOOD])
    // REST, as kit staff.
    expect((await rest(staff, 'GET', `/return-labels/${bad.id}`)).body.labelUrl).toBeNull()
    expect((await rest(staff, 'GET', `/orders/${order}`)).body.kitFulfillment.outboundLabels[0].labelUrl).toBeNull()
    // GraphQL.
    const g = await gql(staff, 'query($id: String!) { ReturnLabel(id: $id) { labelUrl } }', { id: String(bad.id) })
    expect((g.data as Doc).ReturnLabel.labelUrl).toBeNull()
    // The packing page's server function.
    const page = ok(await packOrderPage(await reqAs(payload, staff as never), { order }))
    expect(page.outbound.map((l) => l.labelUrl)).toEqual(['', GOOD])
    expect(page.returns.find((l) => l.id === String(bad.id))?.labelUrl).toBe('')
    expect(page.returns.find((l) => l.id === String(good.id))?.labelUrl).toBe(GOOD)
    expect(page.returns).toHaveLength(2)
    expect(JSON.stringify(ok(await returnsPage(await reqAs(payload, staff as never))))).not.toMatch(/javascript|user:pass/)
  })

  it('still lets the plugin save an order holding an unsafe old link, and clears it', async () => {
    const order = await newOrder([{ box: 1, tracking: '9400111122229999', labelUrl: GOOD }])
    const kf = (await raw('orders', order)).kitFulfillment
    await storeRaw('orders', order, { kitFulfillment: { ...kf, outboundLabels: [{ ...kf.outboundLabels[0], labelUrl: 'data:text/html,hi' }] } })
    // What the plugin's own saves do: read the order, change a part, write it back.
    const fresh = (await payload.findByID({ collection: 'orders', id: order, depth: 0 })) as Doc
    await payload.update({ collection: 'orders', id: order, data: { kitFulfillment: { ...fresh.kitFulfillment, status: 'packed' } } as never })
    const after = await raw('orders', order)
    expect(after.kitFulfillment.status).toBe('packed')
    expect(after.kitFulfillment.outboundLabels[0].labelUrl).toBeFalsy()
  })
})

describe('safeHttpUrl refuses backslashes and invisible characters', () => {
  // Before the fix, the refused table fails where the check returns the address instead of null.
  const refused: Array<[string, string]> = [
    ['backslash in the path', 'https://site.example/a\\b'],
    ['backslash in the query', 'https://site.example/?q=a\\b'],
    ['backslash in the fragment', 'https://site.example/#a\\b'],
    ['backslash in the authority', 'https://site.example\\@other.example'],
    ['backslash right after the scheme', 'https://\\site.example'],
    ...['202A', '202B', '202C', '202D', '202E', '2066', '2067', '2068', '2069', '200B', '200C', '200D', '2060', '00AD', '034F', '061C', '180E', 'E0061', 'E0000', 'FEFF'].map(
      (cp): [string, string] => [`U+${cp}`, `https://site.example/a${String.fromCodePoint(parseInt(cp, 16))}b`],
    ),
    ['BOM before the scheme', '﻿https://site.example'],
    // Host-only rules (security review, 2026-12-11): a browser and another parser read these as different hosts.
    ...['FE0F', '3164', 'E0100', '180B', '115F', 'FFA0', '17B4', '2800', '0338'].map(
      (cp): [string, string] => [`U+${cp} in the host`, `https://evil${String.fromCodePoint(parseInt(cp, 16))}.example`],
    ),
    ...['\uFF1B', '\uFE54', '\u037E', '\uFF07', '\uFF02', '\uFF40', '\uFF5B', '\uFF5D', '\u29F5', '\u2216', '\u2571', '\u29F8'].map(
      (c): [string, string] => [`U+${c.codePointAt(0)!.toString(16).toUpperCase()} in the host`, `https://good.example${c}evil.example`],
    ),
    ...['%2E', '%E3%80%82', '%E2%80%8B', '%C2%AD', '%65', ';', "'", '{', '`', '。', '．', '｡', '∕', '⁄'].map(
      (piece): [string, string] => [`${JSON.stringify(piece)} in the host`, `https://good.example${piece}evil.example`],
    ),
  ]
  it.each(refused)('refuses %s', (_label, value) => {
    expect(safeHttpUrl(value)).toBeNull()
  })

  it.each([
    ['an internationalized host', 'https://café.example'],
    ['an accented letter in the path', 'https://site.example/café'],
    ['an emoji in the query', 'https://site.example/?q=🦎'],
    ['a percent-encoded backslash', 'https://site.example/a%5Cb'],
    ['percent-encoding and a semicolon outside the host', 'https://site.example/a%20b;c?q=%65#x'],
    ['a port and a hyphenated host', 'https://my-site.example:8443/path'],
    ['a fullwidth Latin host', 'https://\uFF45\uFF58\uFF41\uFF4D\uFF50\uFF4C\uFF45.org/path'],
    ['an IPv6 literal with a port', 'http://[::1]:8080/'],
    ['an ordinary query and fragment', 'https://site.example/a?q=1#details'],
  ])('keeps %s as typed', (_label, value) => {
    expect(safeHttpUrl(value)).toBe(value)
  })
})
