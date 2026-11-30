export const MAIL_SEARCH_QUERY_LIMIT = 512;
export const MAIL_SEARCH_PAGE_SIZE = 60;

export function mailSearchTerms(query: string): string[] {
  if (typeof query !== 'string' || query.length > MAIL_SEARCH_QUERY_LIMIT) {
    throw new Error(`Mail search accepts up to ${MAIL_SEARCH_QUERY_LIMIT} characters.`);
  }
  return [...query.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)]
    .map((match) => (match[1] ?? match[2] ?? match[3]).trim()).filter(Boolean);
}
