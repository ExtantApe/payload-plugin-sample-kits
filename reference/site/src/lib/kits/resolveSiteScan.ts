import { resolveScan, type ScanAnswer } from '@extantape/payload-plugin-scan'
import type { Payload, PayloadRequest } from 'payload'

import { masqueradeSign } from '@/lib/users/masqueradeSign'
import { personaMaySave } from '@/lib/users/testPersona'

/**
 * Scan counts each lookup by writing a row, and it writes without the caller's request, so the read-only guard can't see
 * a masquerade. Both ways in (the /k page and the JSON route) ask this first. A test persona on test may save.
 */
export async function scanRefused(payload: Payload, req: Partial<PayloadRequest>): Promise<boolean> {
  if (!req.user || !masqueradeSign(payload, req.headers)) return false
  return !(await personaMaySave(payload, req.headers, req.user))
}

/** `resolveScan`, refused with the quiet answer while masquerading: nothing looked up, nothing counted. */
export async function resolveSiteScan(payload: Payload, input: { kind: string; code: string; req: Partial<PayloadRequest> }): Promise<ScanAnswer> {
  if (await scanRefused(payload, input.req)) return { outcome: 'nothingHere' }
  return resolveScan(payload, input as Parameters<typeof resolveScan>[1])
}
