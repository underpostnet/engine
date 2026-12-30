/**
 * The JSON Schema subset of the CLI: one reader that resolves `$ref` between the schema files of one directory, and
 * one checker of a value against a schema.
 * @module packages/underpost-cli/src/server/runtime/json-schema.js
 * @namespace JsonSchema
 */

import fs from 'node:fs';
import nodePath from 'node:path';

/**
 * A schema file of `root`, with each `$ref` replaced by what it names: `<file>#/<pointer>` in another file of `root`,
 * `#/<pointer>` in the same file.
 * @param {string} root - The directory of the schema files.
 * @param {string} file - A file name in `root`.
 * @returns {object}
 * @memberof JsonSchema
 */
const readSchema = (root, file) => {
  const document = JSON.parse(fs.readFileSync(nodePath.join(root, file), 'utf8'));
  const pointed = (base, pointer) => pointer.split('/').reduce((value, key) => (key ? value[key] : value), base);
  const resolve = (node) => {
    if (Array.isArray(node)) return node.map(resolve);
    if (!node || typeof node !== 'object') return node;
    if (typeof node.$ref === 'string') {
      const [target, pointer = ''] = node.$ref.split('#/');
      return target ? pointed(readSchema(root, target), pointer) : resolve(pointed(document, pointer));
    }
    return Object.fromEntries(Object.entries(node).map(([key, value]) => [key, resolve(value)]));
  };
  return resolve(document);
};

/**
 * The problems of a value against a JSON Schema: the keywords `type`, `const`, `enum`, `required`, `properties`,
 * `additionalProperties`, `propertyNames`, `items`, `minItems`, `maxItems`, `minLength`, `maxLength`, `minimum`,
 * `maximum` and `pattern`.
 * @param {object} schema
 * @param {*} value
 * @param {string} [path]
 * @returns {string[]}
 * @memberof JsonSchema
 */
const schemaProblems = (schema, value, path = 'input') => {
  const typeOf = (item) =>
    Array.isArray(item) ? 'array' : item === null ? 'null' : Number.isInteger(item) ? 'integer' : typeof item;
  const types = [schema.type ?? []].flat();
  const actual = typeOf(value);
  if (types.length && !types.some((type) => type === actual || (type === 'number' && actual === 'integer')))
    return [`${path} is not ${types.join(' or ')}`];
  if (Object.hasOwn(schema, 'const') && value !== schema.const) return [`${path} is not ${schema.const}`];
  if (schema.enum && !schema.enum.includes(value)) return [`${path} is not one of ${schema.enum.join(', ')}`];
  const problems = [];
  if (actual === 'string') {
    if (value.length < (schema.minLength ?? 0)) problems.push(`${path} is shorter than ${schema.minLength}`);
    if (value.length > (schema.maxLength ?? Infinity)) problems.push(`${path} is longer than ${schema.maxLength}`);
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) problems.push(`${path} does not match its pattern`);
  }
  if (actual === 'integer' || actual === 'number') {
    if (value < (schema.minimum ?? -Infinity)) problems.push(`${path} is below ${schema.minimum}`);
    if (value > (schema.maximum ?? Infinity)) problems.push(`${path} is above ${schema.maximum}`);
  }
  if (actual === 'array') {
    if (value.length < (schema.minItems ?? 0)) problems.push(`${path} has fewer than ${schema.minItems} items`);
    if (value.length > (schema.maxItems ?? Infinity)) problems.push(`${path} has more than ${schema.maxItems} items`);
    if (schema.items)
      value.forEach((item, index) => problems.push(...schemaProblems(schema.items, item, `${path}[${index}]`)));
  }
  if (actual === 'object') {
    for (const key of schema.required ?? []) if (value[key] === undefined) problems.push(`${path}.${key} is required`);
    for (const [key, item] of Object.entries(value)) {
      if (schema.propertyNames && schemaProblems(schema.propertyNames, key).length)
        problems.push(`${path}.${key} is not an accepted name`);
      else if (schema.properties?.[key])
        problems.push(...schemaProblems(schema.properties[key], item, `${path}.${key}`));
      else if (schema.additionalProperties === false) problems.push(`${path}.${key} is not accepted`);
      else if (typeof schema.additionalProperties === 'object')
        problems.push(...schemaProblems(schema.additionalProperties, item, `${path}.${key}`));
    }
  }
  return problems;
};

export { readSchema, schemaProblems };
