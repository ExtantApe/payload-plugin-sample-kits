'use client'

import { useConfig, useDocumentInfo } from '@payloadcms/ui'
import React, { useCallback, useEffect, useId, useState } from 'react'

import { Autocomplete } from '@/components/Autocomplete'

type Kit = { id: string; code: string; status: string; returnInPerson: string | null }
type Label = { id: string; box: number | null; kind: string; tracking: string; status: string; refund: string | null; state: string | null; createdAt: string; refundableUntil: string }

const STATE_WORDS: Record<string, string> = { requested: 'Refund requested', refunded: 'Refunded', refused: 'Refund refused', 'too-late': 'Too late to refund (over 30 days)', failed: 'Refund failed (try again)' }
const day = (iso: string) => new Date(iso).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })

/**
 * Return labels on the order screen: each label and its refund status, never
 * hiding a failure, and "Cancel return labels" for kits coming back in person, all or the ticked ones.
 */
export function ReturnLabelsPanel() {
  const { id } = useDocumentInfo()
  const { config } = useConfig()
  const base = `${config.serverURL}${config.routes.api}/kit-orders/${id}`
  const [data, setData] = useState<{ kits: Kit[]; labels: Label[] } | null>(null)
  const [ticked, setTicked] = useState<Set<string>>(new Set())
  const [where, setWhere] = useState('')
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null)
  const whereId = useId()
  const [places, setPlaces] = useState<string[]>([])
  const load = useCallback(async () => {
    const res = await fetch(`${base}/return-labels`, { credentials: 'include' })
    if (res.ok) setData(await res.json())
  }, [base])
  useEffect(() => {
    if (id) void load()
  }, [id, load])
  // Suggestions for "where": the site's hubs, then places used before. Anything new can still be typed.
  useEffect(() => {
    const api = `${config.serverURL}${config.routes.api}`
    const names = (url: string, key: 'name' | 'returnInPerson') =>
      fetch(url, { credentials: 'include' })
        .then((r) => (r.ok ? (r.json() as Promise<{ docs: Record<string, string | null>[] }>) : { docs: [] }))
        .then(({ docs }) => docs.map((d) => d[key]?.trim()).filter((n): n is string => Boolean(n)))
        .catch(() => [] as string[])
    void Promise.all([
      names(`${api}/hubs?depth=0&limit=100&select[name]=true`, 'name'),
      names(`${api}/kits?depth=0&limit=100&sort=-updatedAt&select[returnInPerson]=true&where[returnInPerson][exists]=true`, 'returnInPerson'),
    ]).then(([hubs, used]) => setPlaces([...new Set([...hubs, ...used.sort((a, b) => a.localeCompare(b))])]))
  }, [config.serverURL, config.routes.api])
  if (!id || !data || (!data.labels.length && !data.kits.length)) return null
  const open = data.kits.filter((k) => !k.returnInPerson)
  const cancel = async (kits: string[] | 'all') => {
    setBusy(true)
    setMessage(null)
    const res = await fetch(`${base}/cancel-return-labels`, { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kits, where }) })
    const body = (await res.json().catch(() => null)) as { error?: string; results?: { tracking: string; result: string }[] } | null
    setBusy(false)
    if (!res.ok) return setMessage({ ok: false, text: body?.error ?? 'That didn’t work.' })
    const r = body?.results ?? []
    setMessage({ ok: true, text: r.length ? r.map((x) => `${x.tracking}: ${STATE_WORDS[x.result] ?? x.result}`).join('; ') : 'Marked. No label could be cancelled: the kits still going back by post need them.' })
    setTicked(new Set())
    await load()
  }
  return (
    <fieldset style={{ border: '1px solid var(--theme-elevation-150)', borderRadius: 4, padding: 'calc(var(--base) * 0.75)', margin: '0 0 var(--base)' }}>
      <legend style={{ padding: '0 4px' }}>{'Return labels'}</legend>
      {data.labels.length ? (
        <table style={{ width: '100%', borderCollapse: 'collapse', marginBottom: 'var(--base)' }}>
          <thead>
            <tr>
              {['Label', 'Tracking', 'Made', 'Status', 'Refund'].map((h) => (
                <th key={h} scope="col" style={{ textAlign: 'start', padding: '4px 8px 4px 0' }}>
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {data.labels.map((l) => (
              <tr key={l.id}>
                <td style={{ padding: '4px 8px 4px 0' }}>{l.kind === 'box' ? `Box ${l.box ?? '?'}` : 'Extra'}</td>
                <td style={{ padding: '4px 8px 4px 0', fontFamily: 'monospace' }}>{l.tracking}</td>
                <td style={{ padding: '4px 8px 4px 0' }}>{day(l.createdAt)}</td>
                <td style={{ padding: '4px 8px 4px 0' }}>{l.status}</td>
                <td style={{ padding: '4px 8px 4px 0', color: l.state === 'refused' || l.state === 'failed' ? 'var(--theme-error-500)' : undefined }}>
                  {l.state ? `${STATE_WORDS[l.state]}${l.state === 'refused' || l.state === 'failed' ? ` (${l.refund})` : ''}` : l.status === 'active' ? `Refundable until ${day(l.refundableUntil)}` : '–'}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <p>{'No return labels on this order yet.'}</p>
      )}
      {open.length > 0 && (
        <>
          <p style={{ marginTop: 0 }}>{'Kits coming back in person (an event or a hub): tick them, or cancel for all. Labels the order no longer needs are refunded, if USPS still allows it (unscanned, within 30 days).'}</p>
          <ul style={{ listStyle: 'none', padding: 0, margin: '0 0 var(--base)', display: 'flex', flexWrap: 'wrap', gap: 12 }}>
            {open.map((k) => (
              <li key={k.id}>
                <label style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                  <input type="checkbox" checked={ticked.has(k.id)} onChange={(e) => setTicked((s) => { const n = new Set(s); if (e.target.checked) n.add(k.id); else n.delete(k.id); return n })} />
                  <span style={{ fontFamily: 'monospace' }}>{k.code}</span>
                </label>
              </li>
            ))}
          </ul>
          <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'flex-end' }}>
            <label htmlFor={whereId} style={{ display: 'flex', flexDirection: 'column', gap: 4, flex: '1 1 240px' }}>
              {'Where they come back (event or hub)'}
              {/* The shared suggestion box and matcher: "lakeside hub" finds "Lake-side Hub". */}
              <Autocomplete className="co-ac__input" id={whereId} type="text" maxLength={200} value={where} onChange={setWhere} options={places.map((value) => ({ value }))} minChars={0} />
            </label>
            <button type="button" className="btn btn--style-secondary btn--size-medium" style={{ margin: 0 }} disabled={busy || !where.trim() || !ticked.size} onClick={() => cancel([...ticked])}>
              {'Cancel labels for ticked kits'}
            </button>
            <button type="button" className="btn btn--style-secondary btn--size-medium" style={{ margin: 0 }} disabled={busy || !where.trim()} onClick={() => cancel('all')}>
              {'Cancel for all kits'}
            </button>
          </div>
        </>
      )}
      {data.kits.some((k) => k.returnInPerson) && <p style={{ marginBottom: 0 }}>{`Coming back in person: ${data.kits.filter((k) => k.returnInPerson).map((k) => `${k.code} (${k.returnInPerson})`).join(', ')}`}</p>}
      {message && (
        <p role={message.ok ? 'status' : 'alert'} style={{ marginBottom: 0, color: message.ok ? undefined : 'var(--theme-error-500)' }}>
          {message.text}
        </p>
      )}
    </fieldset>
  )
}
