import { describe, expect, it } from 'vitest'
import { moment } from './format'

describe('moment', () => {
  // Built from local parts, so the test reads the same on any machine's clock.
  const now = new Date(2026, 11, 2, 15, 0).getTime()
  it('says only the time for today, names yesterday, and drops the year until it differs', () => {
    expect(moment(new Date(2026, 11, 2, 2, 33).getTime(), now)).toBe('2:33 AM')
    expect(moment(new Date(2026, 11, 1, 23, 59).getTime(), now)).toBe('Yesterday, 11:59 PM')
    expect(moment(new Date(2026, 10, 22, 6, 0).getTime(), now)).toBe('Nov 22, 6:00 AM')
    expect(moment(new Date(2025, 9, 12, 12, 38).getTime(), now)).toBe('Oct 12, 2025')
  })
  it('leaves what is not an instant as it was written', () => {
    expect(moment('never', now)).toBe('never')
  })
})
