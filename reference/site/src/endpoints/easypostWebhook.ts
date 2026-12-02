import type { Endpoint } from 'payload'

import { applyTrackerEvent } from '@/lib/kits/tracking'
import { applyRefundEvent } from '@/lib/kits/returns'
import { parseRefundEvent, parseTrackerEvent, verifyEasyPostSignature } from '@/lib/shipping/trackerWebhook'

/**
 * POST /api/easypost/webhook: EasyPost tracker updates. Fails closed: without
 * EASYPOST_WEBHOOK_SECRET nothing is accepted; an unsigned or wrongly signed body is refused (401).
 * A tracker we don't know is acknowledged (200, "unknown-tracker") so EasyPost doesn't retry it
 * forever, but nothing is recorded. Refund events update a label's refund (requested → refunded or
 * refused).
 */
export const easypostWebhook: Endpoint = {
  path: '/easypost/webhook',
  method: 'post',
  handler: async (req) => {
    const secret = process.env.EASYPOST_WEBHOOK_SECRET
    if (!secret) return Response.json({ error: 'Not configured' }, { status: 503 })
    const raw = (await req.text?.()) ?? ''
    if (!verifyEasyPostSignature(secret, raw, req.headers.get('x-hmac-signature'))) return Response.json({ error: 'Unauthorized' }, { status: 401 })
    const refund = parseRefundEvent(raw)
    if (refund) return Response.json({ result: await applyRefundEvent(req.payload, refund) })
    const ev = parseTrackerEvent(raw)
    if (!ev) return Response.json({ result: 'ignored' })
    const result = await applyTrackerEvent(req.payload, ev)
    return Response.json({ result })
  },
}
