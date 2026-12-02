import { createHash, randomInt, timingSafeEqual } from 'node:crypto'

/**
 * Kit codes and activation secrets.
 *
 * A kit's code is the number preprinted on the tube's barcode (12 digits, e.g. 123456000115);
 * its first digits are the lot number. Codes are predictable, so a code alone never activates a
 * kit: activation also needs the kit's one-time secret, printed on the order slip and stored only as
 * a hash (architecture.md: "kit activation by a separate hashed one-time secret").
 */

/** What a scanner or a person typed, as a kit code; null if it can't be one. Spaces and dashes are fine. */
export function normalizeKitCode(input: string | null | undefined): string | null {
  const raw = String(input ?? '').trim()
  // Our own QR codes carry a link (…/settings/tests/activate?kit=CODE#…); a scan of one still finds the kit.
  const fromLink = /[?&]kit=(\d[\d\s-]*)/.exec(raw)?.[1]
  const digits = (fromLink ?? raw).replace(/[\s-]/g, '')
  return /^\d{8,20}$/.test(digits) ? digits : null
}

/** A lot number: the code prefix, digits only (owner: kit ID prefix = lot). */
export function normalizeLotNumber(input: string | null | undefined): string | null {
  const digits = String(input ?? '').replace(/[\s-]/g, '')
  return /^\d{3,12}$/.test(digits) ? digits : null
}

/** The lot whose number starts the code; the longest match wins when lot numbers nest. */
export function lotForCode<T extends { lotNumber: string }>(code: string, lots: T[]): T | null {
  return lots.filter((l) => code.startsWith(l.lotNumber) && code.length > l.lotNumber.length).sort((a, b) => b.lotNumber.length - a.lotNumber.length)[0] ?? null
}

/**
 * Codes for a run of preprinted serials in one lot: lot 123456, serials 115..118, width 6 →
 * 123456000115 … 123456000118. Width is the number of serial digits after the lot number.
 */
export function codesInRange(lotNumber: string, from: number, to: number, width: number): string[] {
  if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to < from) throw new Error('Check the first and last serial numbers.')
  if (!Number.isInteger(width) || width < 1 || width > 12) throw new Error('Check the number of serial digits.')
  if (String(to).length > width) throw new Error(`The last serial has more than ${width} digits.`)
  const out: string[] = []
  for (let n = from; n <= to; n++) out.push(`${lotNumber}${String(n).padStart(width, '0')}`)
  return out
}

/**
 * Tracking numbers as typed: one per line or separated by commas. Spaces inside a number are kept
 * together (USPS prints them in groups: 9400 1000 …), so splitting on spaces would break them.
 */
export function parseTracking(input: string | null | undefined): string[] {
  return String(input ?? '')
    .split(/[\n,;]+/)
    .map((t) => t.replace(/\s/g, '').toUpperCase())
    .filter(Boolean)
}

/** Carrier tracking links live with the shipment notices (`src/lib/shipping/notices.ts`). */
export { trackingLink } from '@/lib/shipping/notices'

/** No 0/O, 1/I/L or U: easy to read off paper and to type (as handoff codes). */
const ALPHABET = '23456789ABCDEFGHJKMNPQRSTVWXYZ'
const SECRET_LENGTH = 10

export function newSecret(): string {
  let s = ''
  for (let i = 0; i < SECRET_LENGTH; i++) s += ALPHABET[randomInt(ALPHABET.length)]
  return `${s.slice(0, 5)}-${s.slice(5)}`
}

export function normalizeSecret(input: string | null | undefined): string | null {
  const raw = String(input ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '')
  if (raw.length !== SECRET_LENGTH || [...raw].some((c) => !ALPHABET.includes(c))) return null
  return raw
}

/** The secret's hash is bound to the kit code, so a secret from one slip can't open another kit. */
export const hashSecret = (code: string, normalizedSecret: string) =>
  createHash('sha256').update(`${process.env.PAYLOAD_SECRET ?? ''}|kit|${code}|${normalizedSecret}`).digest('hex')

export function secretMatches(code: string, secret: string, storedHash: string | null | undefined): boolean {
  const normalized = normalizeSecret(secret)
  if (!normalized || !storedHash || storedHash.length !== 64) return false
  return timingSafeEqual(Buffer.from(hashSecret(code, normalized), 'hex'), Buffer.from(storedHash, 'hex'))
}

/** The link in the order slip's QR code. The secret is in the fragment, which browsers never send to a server. */
export const activationLink = (origin: string, code: string, secret: string) =>
  `${origin.replace(/\/$/, '')}/settings/tests/activate?kit=${code}#s=${secret}`
