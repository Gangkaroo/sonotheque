export function preferredScrollBehavior(): ScrollBehavior {
  return window.matchMedia?.('(prefers-reduced-motion: no-preference)').matches ? 'smooth' : 'instant'
}
