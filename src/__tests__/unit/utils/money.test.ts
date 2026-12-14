import { describe, expect, it } from 'vitest'
import { amountsEqual, fromCents, sumAmounts, toCents } from '@/utils/money'

describe('money utilities', () => {
  it('round-trips decimal currency amounts through integer cents', () => {
    expect(fromCents(toCents(45.5))).toBe(45.5)
  })

  it('sums decimal amounts without floating-point drift', () => {
    expect(sumAmounts([0.1, 0.2])).toBe(0.3)
  })

  it('compares amounts by exact cents', () => {
    expect(amountsEqual(0.1 + 0.2, 0.3)).toBe(true)
    expect(amountsEqual(0.3, 0.31)).toBe(false)
  })
})
