import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { cn } from 'ui'

import imageNumbers from './halftone-images.json'
import styles from './SignInLayout.module.css'
import { BASE_PATH } from '@/lib/constants'

const IMAGE_COUNT = imageNumbers.length
const FOCAL_POSITIONS =
  'right,left,center,right,right,right,left,left,right,left,right,right,right,right,center,right,right,left,right,left,left,right,right,left,right,left,right,left,right,left,center,left,right,right,left,right,left,right,center,right,right,left,left,right,left,right,left,right,center,left,center,right,left,right,left,right,left,center,right,left,right,left,right,left,right,left,center,right,center,left,right,center,right,left,left,center,center,right,center,left'.split(
    ','
  )
const HOLD_MS = 8000
const FADE_MS = 2400
const EMPTY_IMAGE = 'data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs='
const imageUrl = (index: number) =>
  `${BASE_PATH}/img/openstead/halftones/${String(imageNumbers[index]).padStart(2, '0')}.webp`
const imageSrcSet = (index: number) => {
  const base = imageUrl(index).replace('.webp', '')
  return `${base}-1280.webp 1280w, ${base}-1920.webp 1920w, ${base}.webp 3840w`
}
const IMAGE_SIZES = '(min-aspect-ratio: 32/9) 50vw, 178vh'

function subscribeToMotion(callback: () => void) {
  const desktop = window.matchMedia('(min-width: 1280px)')
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)')
  desktop.addEventListener('change', callback)
  reducedMotion.addEventListener('change', callback)
  document.addEventListener('visibilitychange', callback)
  return () => {
    desktop.removeEventListener('change', callback)
    reducedMotion.removeEventListener('change', callback)
    document.removeEventListener('visibilitychange', callback)
  }
}

function canAnimate() {
  return (
    window.matchMedia('(min-width: 1280px)').matches &&
    !window.matchMedia('(prefers-reduced-motion: reduce)').matches &&
    !document.hidden
  )
}

export function HalftoneBackground() {
  const isAnimating = useSyncExternalStore(subscribeToMotion, canAnimate, () => false)
  const sequence = useRef(0)
  const [slides, setSlides] = useState<{
    images: readonly [number | null, number | null]
    active: number
  }>({ images: [0, null], active: 0 })

  useEffect(() => {
    if (!isAnimating) return
    let isCancelled = false
    let timer: ReturnType<typeof setTimeout>
    let pendingImage: HTMLImageElement | undefined

    async function prepareNext() {
      for (let attempt = 0; attempt < IMAGE_COUNT; attempt++) {
        const next = (sequence.current + attempt + 1) % IMAGE_COUNT
        const image = new Image()
        pendingImage = image
        image.decoding = 'async'
        image.fetchPriority = 'low'
        image.sizes = IMAGE_SIZES
        image.srcset = imageSrcSet(next)
        image.src = imageUrl(next)
        try {
          await image.decode()
        } catch {
          if (isCancelled) return
          continue
        }
        if (isCancelled) return
        timer = setTimeout(() => {
          sequence.current = next
          setSlides((previous) => {
            const active = 1 - previous.active
            const images: [number | null, number | null] = [...previous.images]
            images[active] = next
            return { images, active }
          })
          // Keep the decoded incoming image alive until the crossfade has finished.
          timer = setTimeout(() => {
            pendingImage = undefined
            void prepareNext()
          }, FADE_MS)
        }, HOLD_MS)
        return
      }
    }

    void prepareNext()
    return () => {
      isCancelled = true
      clearTimeout(timer)
      if (pendingImage) pendingImage.src = EMPTY_IMAGE
    }
  }, [isAnimating])

  return (
    <aside
      className={cn('relative hidden flex-1 overflow-hidden xl:flex', styles.backdrop)}
      aria-hidden="true"
      data-moving={isAnimating}
    >
      {slides.images.map((index, slot) => (
        <picture key={slot} className={cn(styles.slide, slot === slides.active && styles.active)}>
          {index !== null && (
            <source media="(min-width: 1280px)" srcSet={imageSrcSet(index)} sizes={IMAGE_SIZES} />
          )}
          <img
            src={EMPTY_IMAGE}
            alt=""
            width={3840}
            height={2160}
            decoding="async"
            fetchPriority={slot === 0 && index === 0 ? 'high' : 'low'}
            className={styles.halftone}
            style={{
              objectPosition: index === null ? 'center' : FOCAL_POSITIONS[imageNumbers[index] - 1],
            }}
          />
        </picture>
      ))}
    </aside>
  )
}
