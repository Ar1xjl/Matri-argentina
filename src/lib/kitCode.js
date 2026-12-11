// MatriSure kit QR codes (Rule 60, migration 0041). Mirrors the database's
// normalize_kit_code(): pulls FRESH-INSET-S-A-MATRI-SURE-NNNNNN out of
// whatever the camera/keyboard gave (bare code, or a URL containing it, in
// case manufacturing ends up printing a link). Returns null when there's no
// valid QR code in the text — e.g. an old card's manual tracking number.
export const KIT_CODE_PREFIX = 'FRESH-INSET-S-A-MATRI-SURE-'

export function normalizeKitCode(raw) {
  const match = String(raw || '').toUpperCase().match(/FRESH-INSET-S-A-MATRI-SURE-(\d{6})(?!\d)/)
  return match ? KIT_CODE_PREFIX + match[1] : null
}

// "FRESH-INSET-S-A-MATRI-SURE-000123" → 123
export function kitCodeNumber(code) {
  return code ? parseInt(code.slice(-6), 10) : null
}
