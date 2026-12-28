/**
 * The version of the Cyberia product: the version of the manifest at the root of the tree it ships in.
 * @module src/projects/cyberia/stack/product-version.js
 */

import fs from 'node:fs';

/** The version of the Cyberia product, as its image tags and its command print it: `v<semver>`. */
export const CYBERIA_VERSION = `v${JSON.parse(fs.readFileSync(new URL('../../../../package.json', import.meta.url), 'utf8')).version}`;
