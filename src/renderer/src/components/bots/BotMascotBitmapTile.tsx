// A mascot drawn from its bundled bitmap on a tile of its color, as mobile draws it. The SVG's blur
// filters cost new GPU programs at each size drawn, which desktop tiles and carousels avoid here.
import { useCallback, useState } from 'react'
import type React from 'react'
import { LoadingSpinner } from '@/components/ui/LoadingSpinner'
import { cn } from '@/lib/class-names'
import { useBotMascotTileLook, type BotOutfitArt, type BotPictureSize } from './bot-mascot-look'
import { observeMascotTileSizeCategory, type MascotTileSizeCategory } from './bot-mascot-look-scale'
import { markOutfitSheetError, useOutfitSheetReady } from './bot-mascot-look-sheet'
import type { BotOutfitSprite } from './bot-outfit-art'
import type { BotMascotId } from '../../../../shared/bot-avatar'
import type { BotAvatarOutfit } from '../../../../shared/bots/bot-avatar-outfit'
import {
  DEFAULT_BOT_AVATAR_COLOR,
  isDarkBotAvatarColor
} from '../../../../shared/bots/bot-avatar-color'

const BITMAPS = import.meta.glob<string>('../../../../shared/bot-mascots/*.webp', {
  query: '?url',
  import: 'default',
  eager: true
})

function bitmap(name: string): string | undefined {
  return BITMAPS[`../../../../shared/bot-mascots/${name}.webp`]
}

type ResolvedLook = { face: BotOutfitSprite | null; outfit: BotOutfitArt | null }

function lookUrls(look: ResolvedLook): string[] {
  const urls: string[] = []
  if (look.face) {
    urls.push(look.face.sheet)
  }
  if (look.outfit && !urls.includes(look.outfit.sprite.sheet)) {
    urls.push(look.outfit.sprite.sheet)
  }
  return urls
}

function lookSignature(look: ResolvedLook): string {
  const faceKey = look.face ? `${look.face.sheet}:${look.face.rect.join(',')}` : ''
  const outfitKey = look.outfit
    ? `${look.outfit.sprite.sheet}:${look.outfit.sprite.rect.join(',')}`
    : ''
  return `${faceKey}|${outfitKey}`
}

/** Over a picture being replaced by one still being made. */
export function BotPictureGeneratingVeil(): React.JSX.Element {
  return (
    <span className="absolute inset-0 flex items-center justify-center rounded-[inherit] bg-black/40 text-white">
      <LoadingSpinner className="size-1/2 max-h-4 max-w-4" />
    </span>
  )
}

/** Draws one sprite slice from an outfit WebP sheet filling its clipped parent box. */
function OutfitSprite({
  sprite,
  onLoad,
  onError
}: {
  sprite: BotOutfitSprite
  onLoad?: (event: React.SyntheticEvent<HTMLImageElement>) => void
  onError?: () => void
}): React.JSX.Element {
  const [sheetW, sheetH] = sprite.sheetSize
  const [sx, sy, sw, sh] = sprite.rect
  return (
    <img
      src={sprite.sheet}
      alt=""
      // Off the paint path: the mascot draws at once and its outfit joins when decoded.
      decoding="async"
      draggable={false}
      onLoad={onLoad}
      onError={onError}
      style={{
        width: `${(sheetW / sw) * 100}%`,
        height: `${(sheetH / sh) * 100}%`,
        transform: `translate(${-(sx / sheetW) * 100}%, ${-(sy / sheetH) * 100}%)`
      }}
      className="pointer-events-none block max-w-none"
    />
  )
}

// The art's place on the 128 px tile, as a share of the tile, so it fits any tile size.
export function OutfitArt({
  art,
  onLoad,
  onError
}: {
  art: BotOutfitArt
  onLoad?: (event: React.SyntheticEvent<HTMLImageElement>) => void
  onError?: () => void
}): React.JSX.Element {
  const [x, y, width, height] = art.at.map((v) => `${(v / 128) * 100}%`)
  return (
    <span
      style={{ left: x, top: y, width, height }}
      className="pointer-events-none absolute overflow-hidden"
    >
      <OutfitSprite sprite={art.sprite} onLoad={onLoad} onError={onError} />
    </span>
  )
}

function MascotLookLayers({
  look,
  hidden,
  onImageLoad,
  onImageError
}: {
  look: ResolvedLook
  hidden: boolean
  onImageLoad?: (url: string, event: React.SyntheticEvent<HTMLImageElement>) => void
  onImageError?: (url: string) => void
}): React.JSX.Element {
  return (
    <span className={cn('pointer-events-none absolute inset-0', hidden && 'opacity-0')}>
      {look.face ? (
        <span className="pointer-events-none absolute inset-0 overflow-hidden">
          <OutfitSprite
            sprite={look.face}
            onLoad={onImageLoad ? (event) => onImageLoad(look.face!.sheet, event) : undefined}
            onError={onImageError ? () => onImageError(look.face!.sheet) : undefined}
          />
        </span>
      ) : null}
      {look.outfit ? (
        <OutfitArt
          art={look.outfit}
          onLoad={
            onImageLoad ? (event) => onImageLoad(look.outfit!.sprite.sheet, event) : undefined
          }
          onError={onImageError ? () => onImageError(look.outfit!.sprite.sheet) : undefined}
        />
      ) : null}
    </span>
  )
}

export function BotMascotBitmapTile({
  ref,
  id,
  color,
  outfitKey,
  face,
  outfit,
  className,
  style,
  generating = false
}: {
  ref?: React.Ref<HTMLSpanElement>
  id: BotMascotId
  color: string | null | undefined
  /** Identifies which outfit `face`/`outfit` belong to so resolution upgrades retain the last
   *  complete rendered layers until the new sheet decodes, clearing immediately on identity change. */
  outfitKey?: BotAvatarOutfit | null
  /** The mascot an outfit redraws (the eyes looking down), baked like the bitmaps here. */
  face?: BotOutfitSprite | null
  /** Drawn over the mascot, apart from the tile so a new color never redraws it. */
  outfit?: BotOutfitArt | null
  className?: string
  style?: React.CSSProperties
  /** A new picture is being made: a light veil with a spinner, the current face still showing. */
  generating?: boolean
}): React.JSX.Element {
  const tile = color ?? DEFAULT_BOT_AVATAR_COLOR
  const rim = isDarkBotAvatarColor(tile) ? bitmap(`${id}-rim`) : undefined
  const retentionKey = outfitKey ? `${id}|${outfitKey}` : null
  const target: ResolvedLook | null =
    face || outfit ? { face: face ?? null, outfit: outfit ?? null } : null
  const targetSignature = target ? lookSignature(target) : null
  const targetUrls = target ? lookUrls(target) : []
  const firstSheet = targetUrls[0] ?? null
  const secondSheet = targetUrls[1] ?? null
  const firstReady = useOutfitSheetReady(firstSheet)
  const secondReady = useOutfitSheetReady(secondSheet)
  const targetSheetsReady = firstReady && secondReady

  const [displayState, setDisplayState] = useState<{
    painted: { signature: string; urls: readonly string[] } | null
    retained: { key: string; signature: string; look: ResolvedLook } | null
  }>({ painted: null, retained: null })

  const activeRetained =
    retentionKey && displayState.retained?.key === retentionKey ? displayState.retained : null
  const targetPainted = Boolean(
    target &&
    targetSignature &&
    targetSheetsReady &&
    displayState.painted?.signature === targetSignature &&
    targetUrls.every((url) => displayState.painted?.urls.includes(url))
  )

  // Show the decoded target atomically; otherwise keep the last complete resolution for this (mascot, outfit).
  const visible =
    targetPainted && target && targetSignature
      ? { signature: targetSignature, look: target }
      : activeRetained
        ? { signature: activeRetained.signature, look: activeRetained.look }
        : null
  const staging =
    !targetPainted &&
    target &&
    targetSignature &&
    targetSheetsReady &&
    visible?.signature !== targetSignature
      ? { signature: targetSignature, look: target }
      : null

  const renderedLayers = [
    ...(visible ? [{ ...visible, hidden: false }] : []),
    ...(staging ? [{ ...staging, hidden: true }] : [])
  ]
  const hideBase = Boolean(visible?.look.face)

  const handleStagingLoad = (
    sig: string,
    look: ResolvedLook,
    requiredUrls: readonly string[],
    url: string,
    event: React.SyntheticEvent<HTMLImageElement>
  ): void => {
    const img = event.currentTarget
    const commitPainted = (): void => {
      setDisplayState((prev) => {
        const nextUrls =
          prev.painted?.signature === sig
            ? prev.painted.urls.includes(url)
              ? prev.painted.urls
              : [...prev.painted.urls, url]
            : [url]
        const nextPainted =
          prev.painted?.signature === sig && nextUrls === prev.painted.urls
            ? prev.painted
            : { signature: sig, urls: nextUrls }
        const complete = requiredUrls.every((required) => nextUrls.includes(required))
        const nextRetained =
          complete && retentionKey
            ? prev.retained?.key === retentionKey && prev.retained.signature === sig
              ? prev.retained
              : { key: retentionKey, signature: sig, look }
            : prev.retained
        if (nextPainted === prev.painted && nextRetained === prev.retained) {
          return prev
        }
        return { painted: nextPainted, retained: nextRetained }
      })
    }
    if (typeof img.decode === 'function') {
      img.decode().then(commitPainted, () => markOutfitSheetError(url))
    } else {
      commitPainted()
    }
  }

  const handleLayerError = (sig: string, url: string): void => {
    markOutfitSheetError(url)
    setDisplayState((prev) => {
      const nextPainted = prev.painted?.signature === sig ? null : prev.painted
      const nextRetained = prev.retained?.signature === sig ? null : prev.retained
      if (nextPainted === prev.painted && nextRetained === prev.retained) {
        return prev
      }
      return { painted: nextPainted, retained: nextRetained }
    })
  }

  return (
    <span
      ref={ref}
      aria-hidden
      style={{ ...style, backgroundColor: tile }}
      className={cn('relative block shrink-0 overflow-hidden', className)}
    >
      {rim ? (
        <img
          src={rim}
          alt=""
          decoding="async"
          draggable={false}
          className="absolute inset-0 size-full"
        />
      ) : null}
      {!hideBase ? (
        <img
          src={bitmap(id)}
          alt=""
          decoding="async"
          draggable={false}
          className="absolute inset-0 size-full"
        />
      ) : null}
      {renderedLayers.map((layer) => (
        <MascotLookLayers
          key={layer.signature}
          look={layer.look}
          hidden={layer.hidden}
          onImageLoad={
            layer.hidden
              ? (url, event) =>
                  handleStagingLoad(layer.signature, layer.look, lookUrls(layer.look), url, event)
              : undefined
          }
          onImageError={(url) => handleLayerError(layer.signature, url)}
        />
      ))}
      {generating ? <BotPictureGeneratingVeil /> : null}
    </span>
  )
}

/** A mascot bitmap tile that resolves its own outfit layers and upgrades to the large bake when
 *  rendered device pixels exceed 96 px (Retina + zoom), deferring hidden/0×0 tiles until visible. */
export function DressedBotMascotTile({
  id,
  color,
  outfit,
  size = 'small',
  className,
  style,
  generating = false
}: {
  id: BotMascotId
  color: string | null | undefined
  outfit?: BotAvatarOutfit | null
  size?: BotPictureSize
  className?: string
  style?: React.CSSProperties
  generating?: boolean
}): React.JSX.Element {
  const needsMeasure = Boolean(outfit && size !== 'large')
  const [measuredCategory, setMeasuredCategory] = useState<MascotTileSizeCategory>(null)
  const attachTile = useCallback((node: HTMLSpanElement | null) => {
    if (!node) {
      return
    }
    const stop = observeMascotTileSizeCategory(node, setMeasuredCategory)
    return () => {
      stop()
      setMeasuredCategory(null)
    }
  }, [])
  const effectiveSize: BotPictureSize | null =
    size === 'large' ? 'large' : needsMeasure ? measuredCategory : 'small'
  const look = useBotMascotTileLook(id, outfit, effectiveSize)
  return (
    <BotMascotBitmapTile
      ref={needsMeasure ? attachTile : undefined}
      id={id}
      color={color}
      outfitKey={outfit ?? null}
      face={look.face}
      outfit={look.outfit}
      className={className}
      style={style}
      generating={generating}
    />
  )
}
