import { useEffect, useRef } from 'react';
import { Batch } from '../render/batch';
import type { BlockSkin } from '../render/theme';

// Reuse one WebGL context across all settings previews and banners. Browsers
// may evict the live game context if each row opens its own.
let preview: { canvas: HTMLCanvasElement; batch: Batch } | undefined;

export function BlockRow({ skin, colours, unit = 30 }: { skin: BlockSkin; colours: readonly string[]; unit?: number }) {
  const ref = useRef<HTMLImageElement>(null);
  const key = colours.join(',');
  useEffect(() => {
    const image = ref.current;
    if (!image) return;
    if (!preview) {
      const canvas = document.createElement('canvas');
      if (!canvas.getContext('webgl2', { depth: false, antialias: false })) return;
      preview = { canvas, batch: new Batch(canvas) };
    }
    const { canvas, batch } = preview;
    const palette = key.split(',');
    const size = Math.round(unit * Math.min(3, window.devicePixelRatio || 1));
    canvas.width = size * palette.length;
    canvas.height = size;
    batch.begin();
    batch.frame(size, 1, 0, 0, 0);
    palette.forEach((base, slot) => batch.block(slot + 0.5, 0.5, 1, 1, base, skin, slot));
    batch.flush();
    image.src = canvas.toDataURL();
  }, [skin, key, unit]);
  return (
    <img
      ref={ref}
      className="block-row"
      alt=""
      width={unit * colours.length}
      height={unit}
      style={{ maxWidth: '100%', height: 'auto' }}
    />
  );
}
