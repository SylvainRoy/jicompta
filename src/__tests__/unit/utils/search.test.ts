import { describe, it, expect } from 'vitest'
import { normalizeForSearch, matchesSearch, compareNames } from '@/utils/search'

describe('normalizeForSearch', () => {
  it('strips common French accents', () => {
    expect(normalizeForSearch('é è ê ë à â î ï ô ö ù û ü ç')).toBe('e e e e a a i i o o u u u c')
  })

  it('strips accents from uppercase letters', () => {
    expect(normalizeForSearch('É À Ç')).toBe('e a c')
  })

  it('lowercases the result', () => {
    expect(normalizeForSearch('ABC')).toBe('abc')
  })

  it('maps œ/Œ to oe and æ to ae', () => {
    expect(normalizeForSearch('œ Œ æ')).toBe('oe oe ae')
  })

  it('handles null and undefined', () => {
    expect(normalizeForSearch(null)).toBe('')
    expect(normalizeForSearch(undefined)).toBe('')
  })
})

describe('matchesSearch', () => {
  it('matches "Céline" for unaccented query "Celine"', () => {
    expect(matchesSearch('Celine', 'Céline Kessler')).toBe(true)
  })

  it('matches "Celine" for accented query "céline"', () => {
    expect(matchesSearch('céline', 'Celine Kessler')).toBe(true)
  })

  it('is case-insensitive in both directions', () => {
    expect(matchesSearch('CELINE', 'céline')).toBe(true)
  })

  it('matches "François" for query "francois"', () => {
    expect(matchesSearch('francois', 'François')).toBe(true)
  })

  it('matches "Œuvre" for query "oeuvre"', () => {
    expect(matchesSearch('oeuvre', 'Œuvre')).toBe(true)
  })

  it('returns true for empty or whitespace query', () => {
    expect(matchesSearch('', 'anything')).toBe(true)
    expect(matchesSearch('   ', 'anything')).toBe(true)
  })

  it('ignores null and undefined fields', () => {
    expect(matchesSearch('celine', null, undefined, 'Céline Kessler')).toBe(true)
    expect(matchesSearch('celine', null, undefined)).toBe(false)
  })

  it('returns false when no field matches', () => {
    expect(matchesSearch('celine', 'Dupont SARL', 'dupont@example.fr')).toBe(false)
  })
})
describe('compareNames', () => {
  it('treats accents and case as equal', () => {
    expect(compareNames('Céline', 'celine')).toBe(0)
  })

  it('sorts alphabetically ignoring accents and case', () => {
    const sorted = ['Fabre', 'Élodie', 'dupont', 'Céline', 'Bernard'].sort(compareNames)
    expect(sorted).toEqual(['Bernard', 'Céline', 'dupont', 'Élodie', 'Fabre'])
  })

  it('compares numbers naturally', () => {
    expect(compareNames('Cours 2', 'Cours 10')).toBeLessThan(0)
  })

  it('treats null and undefined as empty strings', () => {
    expect(compareNames(null, '')).toBe(0)
    expect(compareNames(undefined, 'Alice')).toBeLessThan(0)
    expect(compareNames('Alice', null)).toBeGreaterThan(0)
  })
})
