/** One block of the plain-text body; `originId` marks text owned by a tracked origin. */
export interface TextPart {
  text: string;
  originId?: string;
}

export function joinTextParts(
  parts: readonly TextPart[],
  originText: ReadonlyMap<string, string> = new Map(),
): string {
  return parts
    .map((part) => (part.originId ? originText.get(part.originId) : undefined) ?? part.text)
    .join('\n\n')
    .replace(/\n+$/u, '');
}
