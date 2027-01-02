import { useEffect } from 'react'
import { holdFullSpeed } from '../services/backgroundWork'

/** Keep the app at full speed, covered or minimised, while `busy`. */
export function useFullSpeed(busy: boolean): void {
  useEffect(() => (busy ? holdFullSpeed() : undefined), [busy])
}
