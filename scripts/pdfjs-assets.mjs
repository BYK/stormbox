import { createReadStream, readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

const root = dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json'));
const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

/** Character maps, fonts, colour profiles, and image decoders PDF.js fetches by name. */
const DIRECTORIES = ['cmaps', 'iccs', 'standard_fonts', 'wasm'];

/**
 * Serve the PDF.js data files under a versioned path, outside `assets/` so
 * the offline precache leaves them out.
 */
export function pdfjsAssetsPlugin() {
  const base = `pdfjs/${version}/`;
  const files = new Map(DIRECTORIES.flatMap((directory) =>
    readdirSync(join(root, directory)).map((name) => [
      `${base}${directory}/${name}`,
      join(root, directory, name),
    ])));
  return {
    name: 'stormbox-pdfjs-assets',
    config: () => ({ define: { __PDFJS_ASSETS__: JSON.stringify(`/${base}`) } }),
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        const file = files.get(String(request.url).split('?')[0].slice(1));
        if (!file) {
          next();
          return;
        }
        response.setHeader('Content-Type', file.endsWith('.wasm')
          ? 'application/wasm'
          : file.endsWith('.js') ? 'text/javascript' : 'application/octet-stream');
        createReadStream(file).pipe(response);
      });
    },
    generateBundle() {
      for (const [fileName, file] of files) {
        this.emitFile({ type: 'asset', fileName, source: readFileSync(file) });
      }
    },
  };
}
