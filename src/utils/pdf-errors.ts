/** What to tell the reader when PDF.js rejects a file. */
export function pdfErrorMessage(error: unknown): string {
  return (error as Error)?.name === 'PasswordException'
    ? 'This PDF is password protected. Download it to open it in another app.'
    : 'This PDF could not be displayed. Download it to open it in another app.';
}
