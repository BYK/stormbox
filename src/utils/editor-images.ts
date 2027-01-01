import { isInlineRasterType, MAX_INLINE_RASTER_BYTES } from './raster-images';

/** Files a paste or drop hands an editor, and what became of each one. */
export interface PastedEditorFile {
  file: File;
  kind: 'inline' | 'attachment';
}

export const INLINE_IMAGE_STYLE = 'max-width:100%;height:auto;';

export function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') resolve(reader.result);
      else reject(new Error('Pasted file did not produce a data URL'));
    };
    reader.onerror = () => reject(reader.error ?? new Error('Pasted file could not be read'));
    reader.readAsDataURL(file);
  });
}

export async function decodeRaster(file: File, dataUrl: string): Promise<boolean> {
  if (typeof globalThis.createImageBitmap === 'function') {
    try {
      const bitmap = await globalThis.createImageBitmap(file);
      bitmap.close();
      return true;
    } catch {
      return false;
    }
  }
  return new Promise((resolve) => {
    const image = new Image();
    image.onload = () => resolve(true);
    image.onerror = () => resolve(false);
    image.src = dataUrl;
  });
}

/** A data URL for an image that can go inline, or null when the file must attach. */
export async function inlineRasterDataUrl(file: File): Promise<string | null> {
  if (!isInlineRasterType(file.type) || file.size > MAX_INLINE_RASTER_BYTES) return null;
  try {
    const dataUrl = await readFileAsDataUrl(file);
    return await decodeRaster(file, dataUrl) ? dataUrl : null;
  } catch {
    return null;
  }
}

export function transferFiles(transfer: DataTransfer | null): File[] {
  const itemFiles = transfer?.items
    ? Array.from(transfer.items)
      .filter((item) => item.kind === 'file')
      .map((item) => item.getAsFile())
      .filter((file): file is File => file !== null)
    : [];
  return itemFiles.length > 0 ? itemFiles : Array.from(transfer?.files ?? []);
}
