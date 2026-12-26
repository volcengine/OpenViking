export function parseDelimitedValues(value: string): string[] {
  return value
    .split(/[\n,]/)
    .map((item) => item.trim())
    .filter(Boolean)
}

export function parseOptionalNumber(value: string): number | undefined {
  const trimmed = value.trim()
  if (!trimmed) return undefined
  return Number(trimmed)
}

const BYTES_PER_GIGABYTE = 1024 * 1024 * 1024

export function parseGigabytesToBytes(value: string): number | undefined {
  const gigabytes = parseOptionalNumber(value)
  if (gigabytes === undefined || !Number.isFinite(gigabytes) || gigabytes <= 0) {
    return undefined
  }
  return Math.round(gigabytes * BYTES_PER_GIGABYTE)
}

export function parseResourceTags(value: string): string[] {
  return Array.from(new Set(parseDelimitedValues(value)))
}
