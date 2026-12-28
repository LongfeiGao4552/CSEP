import { useLayoutEffect, useState } from 'react'

export function useResponsiveSidebar(minWidth: number) {
  const [collapsed, setCollapsed] = useState(() => typeof window !== 'undefined' && window.innerWidth < minWidth)

  useLayoutEffect(() => {
    const media = window.matchMedia(`(min-width: ${minWidth}px)`)
    const sync = () => setCollapsed(!media.matches)
    media.addEventListener('change', sync)
    return () => media.removeEventListener('change', sync)
  }, [minWidth])

  return [collapsed, setCollapsed] as const
}
