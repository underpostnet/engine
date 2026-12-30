/**
 * The `static` command: the PWA Builder generates the page and serves its preview.
 * @module packages/underpost-cli/src/cli/static.js
 * @namespace UnderpostStatic
 */
import fs from 'fs-extra';
import path from 'path';
import { loggerFactory } from '@underpostnet/runtime/logging';
import {
  generateStaticPage,
  serveStaticPreview,
  staticOptionsFactory,
  writeStaticConfigTemplate,
} from '../server/build/pwa-builder.js';

const logger = loggerFactory(import.meta);

/**
 * @class UnderpostStatic
 * @description Static page generation and its preview, through the PWA Builder.
 * @memberof UnderpostStatic
 */
class UnderpostStatic {
  static API = {
    /**
     * Generates a static page (`@underpostnet/pwa-builder/static`), writes a configuration template, or serves a
     * preview of the output directory.
     * @param {import('@underpostnet/pwa-builder/static').StaticGenerationOptions & {generateConfig?: string|boolean,
     *   runSv?: string|boolean}} [input]
     * @returns {Promise<void>}
     * @memberof UnderpostStatic
     */
    async callback(input = {}) {
      if (input.generateConfig)
        return writeStaticConfigTemplate(
          typeof input.generateConfig === 'string' ? input.generateConfig : './static-config.json',
        );
      const options = staticOptionsFactory(input);
      if (options.page && !(await generateStaticPage(options))) return;
      if (options.runSv === undefined) return;
      const root =
        options.outputPath && options.outputPath !== '.'
          ? path.dirname(path.resolve(options.outputPath))
          : path.resolve('.');
      if (!fs.existsSync(root)) return logger.error(`Serve path does not exist: ${root}`);
      await serveStaticPreview({ root, port: typeof options.runSv === 'string' ? parseInt(options.runSv, 10) : 5000 });
    },
  };
}

export default UnderpostStatic;
