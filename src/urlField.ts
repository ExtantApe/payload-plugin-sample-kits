import { ValidationError, type FieldHook, type TextField } from 'payload'

import { httpUrlMessage, safeHttpUrl, validateHttpUrl } from './url.js'

const empty = (v: unknown) => v === null || v === undefined || v === ''

/** Before validation: trims surrounding whitespace, so what's stored is what was checked. */
const trim: FieldHook = ({ value }) => (typeof value === 'string' ? value.trim() : value)

/**
 * Before saving, whatever skipped `validate` (Payload skips it where an admin condition hides the field): a new
 * value that isn't a safe web address is refused. A value already stored is left for the read hook to hide.
 */
const guard: FieldHook = ({ value, previousValue, path, collection, req }) => {
  if (empty(value) || value === previousValue || safeHttpUrl(value) !== null) return value
  throw new ValidationError({ collection: collection?.slug, errors: [{ message: httpUrlMessage, path: (path ?? []).join('.') }], req }, req.t)
}

/** On read: only a safe web address comes back; anything else stored earlier reads as null. */
const read: FieldHook = ({ value }) => (empty(value) ? value : safeHttpUrl(value))

/** A text field that only holds an http or https web address. */
export const urlField = (name: string, extra: { admin?: TextField['admin'] } = {}): TextField => ({
  ...extra,
  name,
  type: 'text',
  validate: validateHttpUrl,
  hooks: { beforeValidate: [trim], beforeChange: [guard], afterRead: [read] },
})
