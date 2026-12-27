import { describe, it, expect } from 'vitest'
import {
  toScreenCoords,
  toStoredCoords,
  toScreenSize,
  hexToRgb,
} from './coordinates'

describe('toScreenCoords', () => {
  it('scales stored coords by zoom', () => {
    expect(toScreenCoords(100, 150, 2)).toEqual({ x: 200, y: 300 })
  })
  it('returns same value at zoom=1', () => {
    expect(toScreenCoords(100, 150, 1)).toEqual({ x: 100, y: 150 })
  })
})

describe('toStoredCoords', () => {
  it('divides screen coords by zoom', () => {
    expect(toStoredCoords(200, 300, 2)).toEqual({ x: 100, y: 150 })
  })
})

describe('toScreenSize', () => {
  it('scales dimensions by zoom', () => {
    expect(toScreenSize(50, 30, 2)).toEqual({ width: 100, height: 60 })
  })
})

describe('hexToRgb', () => {
  it('converts red', () => {
    expect(hexToRgb('#ff0000')).toEqual([1, 0, 0])
  })
  it('converts black', () => {
    expect(hexToRgb('#000000')).toEqual([0, 0, 0])
  })
  it('converts white', () => {
    expect(hexToRgb('#ffffff')).toEqual([1, 1, 1])
  })
  it('converts mid-gray', () => {
    const [r] = hexToRgb('#888888')
    expect(r).toBeCloseTo(0.533, 2)
  })
})
