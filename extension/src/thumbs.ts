// Image previews for file pushes (docs/protocol.md §4: file.thumb).
import { THUMB_MAX, THUMB_SIDE, b64encode } from "../../spec/crypto.ts";

/** Images bigger than this aren't decoded for a preview (memory). */
const MAX_SOURCE = 60 * 1024 * 1024;

/**
 * A small JPEG of `file` as base64, or undefined when it isn't an image the browser can decode.
 * Shrinks the size and quality until it fits THUMB_MAX. Works in pages and in the service worker.
 */
export async function makeThumb(file: Blob): Promise<string | undefined> {
  if (!file.type.startsWith("image/") || file.size > MAX_SOURCE || typeof OffscreenCanvas === "undefined") return;
  let bmp: ImageBitmap;
  try { bmp = await createImageBitmap(file); } catch { return; }
  try {
    for (const [side, quality] of [[THUMB_SIDE, 0.72], [THUMB_SIDE, 0.5], [240, 0.5], [160, 0.5]] as const) {
      const scale = Math.min(1, side / Math.max(bmp.width, bmp.height));
      const w = Math.max(1, Math.round(bmp.width * scale)), h = Math.max(1, Math.round(bmp.height * scale));
      const canvas = new OffscreenCanvas(w, h);
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      ctx.fillStyle = "#fff"; // JPEG has no transparency
      ctx.fillRect(0, 0, w, h);
      ctx.drawImage(bmp, 0, 0, w, h);
      const blob = await canvas.convertToBlob({ type: "image/jpeg", quality });
      if (blob.size <= THUMB_MAX) return b64encode(new Uint8Array(await blob.arrayBuffer()));
    }
  } catch {
    return;
  } finally {
    bmp.close();
  }
}

/** A data: URL for a received preview, after checking it really is a small JPEG. */
export function thumbUrl(thumb: string | undefined): string | undefined {
  if (!thumb || thumb.length > Math.ceil(THUMB_MAX / 3) * 4 || !/^\/9j\/[A-Za-z0-9+/]+=*$/.test(thumb)) return;
  return `data:image/jpeg;base64,${thumb}`;
}
