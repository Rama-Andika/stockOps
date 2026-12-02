/** Decimal number utilities (DB qty = decimal(10,2) / decimal(22,2)). */

/** Round to 2 decimals, safe from floating-point errors. */
export function dec2(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100
}

export function sumDec2(values: readonly number[]): number {
  return dec2(values.reduce((acc, value) => acc + dec2(value), 0))
}

const EPSILON = 1e-9

export function gtDec2(a: number, b: number): boolean {
  return dec2(a) - dec2(b) > EPSILON
}

export function clampNonNegative(value: number): number {
  return value < 0 ? 0 : value
}
