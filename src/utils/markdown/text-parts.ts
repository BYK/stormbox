/** One block of the plain-text body; `originId` marks text owned by a tracked origin. */
export interface TextPart {
  text: string;
  originId?: string;
  isQuote?: boolean;
}

export function joinTextParts(
  parts: readonly TextPart[],
  originText: ReadonlyMap<string, string> = new Map(),
): string {
  return parts
    .map((part) => {
      const text = part.originId ? originText.get(part.originId) : undefined;
      return text === undefined ? part : { ...part, text };
    })
    .filter((part) => !part.originId || part.text !== '')
    .map((part) => part.text)
    .join('\n\n')
    .replace(/\n+$/u, '');
}

/** `parts` with the text of one tracked origin replaced, added above the quote, or removed. */
export function withOriginPart(
  parts: readonly TextPart[],
  originId: string,
  text: string | null,
): TextPart[] {
  const next = text === null ? [] : [{ text, originId }];
  const at = parts.findIndex((part) => part.originId === originId);
  if (at >= 0) return [...parts.slice(0, at), ...next, ...parts.slice(at + 1)];
  const quote = parts.findIndex((part) => part.isQuote);
  const before = quote >= 0 ? quote : parts.length;
  return [...parts.slice(0, before), ...next, ...parts.slice(before)];
}
