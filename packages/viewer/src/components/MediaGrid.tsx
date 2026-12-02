import { useState, type ReactNode } from 'react';
import { Lightbox, type LightboxItem, type LightboxMeta } from './Lightbox';

interface MediaItem {
  src: string;
  thumb?: string;
  caption?: ReactNode;
  meta?: LightboxMeta;
}

interface MediaGridProps {
  items: MediaItem[];
  maxVisible?: number;
  className?: string;
}

/**
 * One tile. When the thumbnail fails it tries the full picture; when that fails too (the
 * picture was not saved and the original address is unreachable, e.g. offline) it shows a
 * placeholder instead of a broken image.
 */
function Tile({ item }: { item: MediaItem }) {
  const first = item.thumb || item.src;
  const [src, setSrc] = useState(first);
  const [failed, setFailed] = useState(false);
  if (failed) {
    return (
      <div className="w-full h-full flex flex-col items-center justify-center text-[hsl(var(--muted-foreground))] text-xs gap-1 px-1 text-center">
        <span className="text-lg opacity-60">🖼️</span>
        <span>未下载</span>
      </div>
    );
  }
  return (
    <img
      src={src}
      alt=""
      className="w-full h-full object-cover"
      loading="lazy"
      onError={() => {
        if (src !== item.src && item.src) setSrc(item.src);
        else setFailed(true);
      }}
    />
  );
}

export function MediaGrid({ items, maxVisible = 9, className = '' }: MediaGridProps) {
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null);

  if (!items.length) return null;

  const visible = items.slice(0, maxVisible);
  const overflow = items.length - maxVisible;

  const cols = items.length === 1 ? 'grid-cols-1 max-w-sm'
    : items.length <= 4 ? 'grid-cols-2 max-w-xs'
    : 'grid-cols-3 max-w-sm';

  const lightboxItems: LightboxItem[] = items.map((m) => ({
    src: m.src,
    thumb: m.thumb,
    caption: m.caption,
    meta: m.meta,
  }));

  return (
    <>
      <div className={`grid ${cols} gap-1.5 ${className}`}>
        {visible.map((item, i) => (
          <button
            key={`${i}:${item.thumb || item.src}`}
            onClick={() => setLightboxIndex(i)}
            className="relative aspect-square overflow-hidden rounded-md bg-[hsl(var(--muted))] hover:opacity-90 transition"
          >
            <Tile item={item} />
            {i === maxVisible - 1 && overflow > 0 && (
              <div className="absolute inset-0 bg-black/50 flex items-center justify-center text-white font-medium text-lg">
                +{overflow}
              </div>
            )}
          </button>
        ))}
      </div>

      {lightboxIndex !== null && (
        <Lightbox
          items={lightboxItems}
          startIndex={lightboxIndex}
          onClose={() => setLightboxIndex(null)}
        />
      )}
    </>
  );
}
