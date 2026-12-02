'use client'

import { Camera } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'

import { buttonClass } from '@/components/Page'
import { useT } from '@/i18n/client'

/**
 * The one scanning screen, reused for receiving stock, packing and
 * activation: continuous camera reading of Code 128 (the tubes) and QR (our slips and labels), a
 * beep and a buzz, a big result in words (never colour alone), a running count, undo, and typed
 * entry. Scans that can't reach the server wait and are sent again when the connection is back.
 *
 * Browsers with a native BarcodeDetector use it (Chrome, Android); others (Safari on iPhone) load
 * the ZXing WebAssembly reader from this site's /vendor folder, never from a CDN.
 */

export type ScanResult = { ok: boolean; message: string }
type Entry = ScanResult & { id: number; code: string; pending?: boolean }
type Detector = { detect: (source: HTMLVideoElement) => Promise<{ rawValue: string }[]> }

const REPEAT_MS = 2500

async function makeDetector(): Promise<Detector> {
  const formats = ['code_128', 'qr_code']
  const Native = (globalThis as { BarcodeDetector?: { new (o: { formats: string[] }): Detector; getSupportedFormats?: () => Promise<string[]> } }).BarcodeDetector
  if (Native?.getSupportedFormats) {
    const supported = await Native.getSupportedFormats().catch(() => [] as string[])
    if (formats.every((f) => supported.includes(f))) return new Native({ formats })
  }
  const mod = await import('barcode-detector/ponyfill')
  mod.prepareZXingModule({
    overrides: { locateFile: (path: string, prefix: string) => (path.endsWith('.wasm') ? '/vendor/zxing_reader.wasm' : prefix + path) },
  })
  return new mod.BarcodeDetector({ formats: formats as never }) as unknown as Detector
}

function feedback(ok: boolean, sound: boolean) {
  try {
    navigator.vibrate?.(ok ? 60 : [80, 60, 80])
  } catch {}
  if (!sound) return
  try {
    const AC = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext
    const ctx = new AC()
    const osc = ctx.createOscillator()
    const gain = ctx.createGain()
    osc.frequency.value = ok ? 1046 : 220
    gain.gain.value = 0.08
    osc.connect(gain).connect(ctx.destination)
    osc.start()
    osc.stop(ctx.currentTime + (ok ? 0.09 : 0.3))
    osc.onended = () => void ctx.close()
  } catch {}
}

export function Scanner({
  onScan,
  onUndo,
  inputLabel,
  inputHelp,
  headingLevel = 2,
}: {
  onScan: (code: string) => Promise<ScanResult>
  onUndo?: (code: string) => Promise<ScanResult | null>
  inputLabel?: string
  inputHelp?: string
  /** Level of the "Scanned" heading, to fit the page's outline. */
  headingLevel?: 2 | 3 | 4
}) {
  const { t } = useT()
  const video = useRef<HTMLVideoElement>(null)
  const stream = useRef<MediaStream | null>(null)
  const seen = useRef(new Map<string, number>())
  const queue = useRef<Promise<void>>(Promise.resolve())
  const nextId = useRef(1)
  const [camera, setCamera] = useState<'off' | 'loading' | 'on' | 'blocked'>('off')
  const [entries, setEntries] = useState<Entry[]>([])
  const [sound, setSound] = useState(true)
  const [typed, setTyped] = useState('')
  const soundRef = useRef(sound)
  useEffect(() => {
    soundRef.current = sound
  }, [sound])

  const submit = useCallback(
    (code: string) => {
      const id = nextId.current++
      queue.current = queue.current.then(async () => {
        let result: ScanResult
        try {
          result = await onScan(code)
        } catch {
          // Offline or the server didn't answer: keep it and try again when the connection is back.
          setEntries((e) => [{ id, code, ok: false, pending: true, message: t('kits.scan.waiting', { code }) }, ...e].slice(0, 100))
          return
        }
        feedback(result.ok, soundRef.current)
        setEntries((e) => [{ id, code, ...result }, ...e.filter((x) => x.id !== id)].slice(0, 100))
      })
    },
    [onScan, t],
  )

  // Send waiting scans again when the browser is back online, and every 10 seconds.
  useEffect(() => {
    const retry = () =>
      setEntries((list) => {
        const waiting = list.filter((x) => x.pending)
        if (!waiting.length) return list
        waiting.forEach((w) => submit(w.code))
        return list.filter((x) => !x.pending)
      })
    window.addEventListener('online', retry)
    const timer = window.setInterval(retry, 10_000)
    return () => {
      window.removeEventListener('online', retry)
      window.clearInterval(timer)
    }
  }, [submit])

  const stop = useCallback(() => {
    stream.current?.getTracks().forEach((track) => track.stop())
    stream.current = null
    setCamera('off')
  }, [])

  const start = useCallback(async () => {
    setCamera('loading')
    try {
      const media = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false })
      stream.current = media
      const el = video.current!
      el.srcObject = media
      await el.play()
      const detector = await makeDetector()
      setCamera('on')
      const tick = async () => {
        if (!stream.current) return
        try {
          if (el.readyState >= 2) {
            for (const { rawValue } of await detector.detect(el)) {
              const now = Date.now()
              if ((seen.current.get(rawValue) ?? 0) > now - REPEAT_MS) continue
              seen.current.set(rawValue, now)
              submit(rawValue)
            }
          }
        } catch {}
        window.setTimeout(tick, 200)
      }
      void tick()
    } catch {
      stop()
      setCamera('blocked')
    }
  }, [stop, submit])

  // Let the camera go when the screen closes.
  useEffect(() => stop, [stop])

  const Heading = `h${headingLevel}` as const
  const latest = entries[0]
  const done = entries.filter((e) => e.ok).length
  const bad = entries.filter((e) => !e.ok).length

  return (
    <div className="max-w-xl">
      {/* The main action first, full width on a phone so it's easy to reach one-handed. */}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-3">
        {camera === 'on' || camera === 'loading' ? (
          <button type="button" onClick={stop} className={buttonClass('secondary', 'min-h-12 w-full text-base sm:w-auto')}>
            {t('kits.scan.stopCamera')}
          </button>
        ) : (
          <button type="button" onClick={() => void start()} className={buttonClass('primary', 'min-h-12 w-full text-base sm:w-auto')}>
            <Camera aria-hidden className="size-5" />
            {t('kits.scan.startCamera')}
          </button>
        )}
        <label className="flex min-h-11 items-center gap-2 text-sm">
          <input type="checkbox" checked={sound} onChange={(e) => setSound(e.target.checked)} className="size-5" />
          {t('kits.scan.sound')}
        </label>
      </div>
      <div className={camera === 'on' || camera === 'loading' ? 'mt-3' : 'hidden'}>
        <video ref={video} muted playsInline aria-label={t('kits.scan.viewport')} className="aspect-[4/3] w-full rounded-lg bg-black object-cover" />
        <p role="status" className="mt-2 text-sm text-muted-foreground">
          {camera === 'loading' ? t('kits.scan.cameraLoading') : t('kits.scan.cameraHelp')}
        </p>
      </div>
      {camera === 'blocked' && (
        <p role="alert" className="mt-3 text-sm text-destructive">
          {t('kits.scan.cameraBlocked')}
        </p>
      )}

      <form
        className="mt-4"
        onSubmit={(e) => {
          e.preventDefault()
          const code = typed.trim()
          if (code) submit(code)
          setTyped('')
        }}
      >
        <label htmlFor="kit-code" className="text-sm font-medium">
          {inputLabel ?? t('kits.scan.typeCode')}
        </label>
        <div className="mt-1 flex gap-2">
          <input
            id="kit-code"
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
            inputMode="numeric"
            autoComplete="off"
            aria-describedby="kit-code-help"
            className="min-h-11 w-full min-w-0 rounded-md border border-input bg-background px-3 py-2 font-mono text-base"
          />
          <button type="submit" className={buttonClass('secondary', 'min-h-11 shrink-0')}>
            {t('kits.scan.add')}
          </button>
        </div>
        <p id="kit-code-help" className="mt-1 text-xs text-muted-foreground">
          {inputHelp ?? t('kits.scan.typeHelp')}
        </p>
      </form>

      <div aria-live="polite" aria-atomic="true" className="mt-4">
        {/* Keyed by the scan, so the same message twice in a row (two kits that both fail the same way) is a
            new node and is read again. */}
        {latest && (
          <p
            key={latest.id}
            className={`rounded-lg border-2 p-4 text-lg font-semibold ${latest.ok ? 'border-status-good-mark bg-status-good-fill text-status-good' : 'border-status-alert-mark bg-status-alert-fill text-status-alert'}`}
          >
            <span aria-hidden="true">{latest.ok ? '✓ ' : '! '}</span>
            <span className="sr-only">{`${latest.ok ? t('kits.scan.resultOk') : t('kits.scan.resultProblem')} `}</span>
            {latest.message}
          </p>
        )}
      </div>

      <div className="mt-4 flex flex-wrap items-center justify-between gap-2">
        <Heading className="text-base font-semibold">
          {t('kits.scan.results')} <span className="font-normal text-muted-foreground">({t('kits.scan.count', { ok: done, bad })})</span>
        </Heading>
        {onUndo && done > 0 && (
          <button
            type="button"
            className={buttonClass('secondary')}
            onClick={async () => {
              const last = entries.find((x) => x.ok && x.code)
              if (!last) return
              const r = await onUndo(last.code)
              if (!r) return
              feedback(r.ok, soundRef.current)
              setEntries((e) => {
                const i = e.findIndex((x) => x.id === last.id)
                const rest = i >= 0 ? [...e.slice(0, i), ...e.slice(i + 1)] : e
                return [{ id: nextId.current++, code: '', ...r }, ...rest]
              })
            }}
          >
            {t('kits.scan.undo')}
          </button>
        )}
      </div>
      {entries.length === 0 ? (
        <p className="mt-1 text-sm text-muted-foreground">{t('kits.scan.noneYet')}</p>
      ) : (
        <ol className="mt-2 divide-y divide-border rounded-md border border-border text-sm">
          {entries.slice(1, 30).map((e) => (
            <li key={e.id} className="flex gap-2 p-2">
              <span aria-hidden="true" className={e.ok ? 'text-status-good' : 'text-destructive'}>
                {e.ok ? '✓' : '!'}
              </span>
              <span>
                <span className="sr-only">{`${e.ok ? t('kits.scan.resultOk') : t('kits.scan.resultProblem')} `}</span>
                {e.message}
              </span>
            </li>
          ))}
        </ol>
      )}
    </div>
  )
}
