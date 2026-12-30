/**
 * The machine contract of the Underpost CLI: a versioned set of capabilities another program runs as a subprocess.
 *
 * `underpost contract --json` prints the contract: the CLI identity, the contract name and major, the descriptor of
 * each capability (its input and output JSON Schemas, whether it reads only, whether a repeat gives the same result,
 * what it needs, and its time bound) and the top-level commands. `underpost contract run <capability>` reads one
 * request on stdin (`{ schemaVersion, requestId, capability, input }`), or the input alone with `--input`, and prints
 * one envelope on stdout: `{ schemaVersion, requestId, ok: true, capability, data }` or `{ ..., ok: false, error:
 * { code, message } }`. Logs go to stderr. Exit code 0 is success, 1 a capability that failed, 2 a request refused
 * before any capability runs. The files of `contract/` are the schemas, and the only source of the input checks.
 *
 * A capability or an optional field adds to major 1; a removed or renamed capability, a field whose meaning or type
 * changes, or a new mutation of an existing capability is a new major.
 * @module packages/underpost-cli/src/cli/contract.js
 * @namespace UnderpostContract
 */

import fs from 'node:fs';
import nodePath from 'node:path';
import { redactSensitiveText, routeLogsToStderr } from '@underpostnet/runtime/logging';
import { exitWithParent } from '@underpostnet/runtime/process';
import { NAMESPACE_RESOURCES } from './namespace.js';
import { readEdgeContext, readEdgeHealth, readNodeConfigs, readNodeIdentity } from './wireguard.js';
import Underpost from '../index.js';

/** The format of every document the contract prints. */
const CONTRACT_SCHEMA_VERSION = 1;

/**
 * The name and major version of the contract, independent of the package version.
 * @constant {{name: string, major: number}}
 * @memberof UnderpostContract
 */
const CLI_CONTRACT = Object.freeze({ name: 'underpost-cli', major: 1 });

const SCHEMA_ROOT = nodePath.join(import.meta.dirname, 'contract');

/** A schema file of the contract, with each `$ref` of the form `<file>#/<key>` replaced by what it names. */
const schemaFile = (file) => {
  const resolve = (node) => {
    if (Array.isArray(node)) return node.map(resolve);
    if (!node || typeof node !== 'object') return node;
    if (typeof node.$ref === 'string') {
      const [target, pointer = ''] = node.$ref.split('#/');
      return pointer.split('/').reduce((value, key) => (key ? value[key] : value), schemaFile(target));
    }
    return Object.fromEntries(Object.entries(node).map(([key, value]) => [key, resolve(value)]));
  };
  return resolve(JSON.parse(fs.readFileSync(nodePath.join(SCHEMA_ROOT, file), 'utf8')));
};

/**
 * The problems of a value against a JSON Schema: the keywords the contract schemas use (`type`, `const`, `enum`,
 * `required`, `properties`, `additionalProperties`, `propertyNames`, `items`, `minItems`, `maxItems`, `minLength`,
 * `maxLength`, `minimum`, `pattern`).
 * @param {object} schema
 * @param {*} value
 * @param {string} [path]
 * @returns {string[]}
 * @memberof UnderpostContract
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
  if (actual === 'integer' && value < (schema.minimum ?? -Infinity))
    problems.push(`${path} is below ${schema.minimum}`);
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

/** An error of the request, refused before any capability runs. */
const inputError = (message) =>
  Object.assign(new Error(message), { code: 'ERR_UNDERPOST_INVALID_INPUT', refused: true });

/** One placement: the input of `cluster.placement`, checked against its schema already. */
const placementOf = ({ resource, member = '', service, env, dev, deployId, overrides = {} }) => {
  if (!Object.hasOwn(NAMESPACE_RESOURCES, resource)) throw inputError(`${resource} is not a placed resource`);
  const options = { ...overrides, ...(env ? { env } : {}), ...(dev ? { dev } : {}), ...(deployId ? { deployId } : {}) };
  const placement = Underpost.namespace.resolve({ resource, options });
  return {
    resource: placement.resource,
    environment: placement.environment,
    namespace: placement.namespace,
    serviceHost:
      service || placement.services?.[0]
        ? Underpost.namespace.serviceHost({ resource, member, ...(service ? { service } : {}), options })
        : '',
    clusterDomain: placement.clusterDomain,
    context: placement.context ?? '',
  };
};

/** A node identity as the contract carries it. */
const nodeOf = ({ nodeName = '', role = '', hubHost = '', peerId = '' } = {}) => ({ nodeName, role, hubHost, peerId });

/** The WireGuard edge of this host: see `contract/edge-state.json`. */
const edgeStateOf = ({ health = false } = {}) => {
  let context = null;
  let contextError = '';
  try {
    context = readEdgeContext();
  } catch (error) {
    contextError = error.message;
  }
  const link = health && context ? readEdgeHealth(context) : null;
  return {
    identity: nodeOf(readNodeIdentity()),
    nodes: readNodeConfigs().map(nodeOf),
    context: context && {
      ...nodeOf(context),
      interfaceName: `${context.interfaceName ?? ''}`,
      address: `${context.address ?? ''}`,
      peers: (context.peers ?? []).map(({ id = '', address = '' }) => ({ id: `${id}`, address: `${address}` })),
    },
    contextError,
    health: link && {
      ok: link.ok,
      role: link.role,
      serviceActive: link.serviceActive,
      peerId: link.peerId,
      handshakeAgeSeconds: link.handshakeAgeSeconds,
    },
  };
};

/** The Development Sandbox sessions of this host: see `contract/sandbox-state.json`. */
const sandboxStateOf = async ({ probe = false, endpoint, serving } = {}) => {
  const sessions = await Promise.all(
    Underpost.sandbox.sessions().map(async ({ sandboxId, pid, startedAt, descriptor = {}, forwards = [] }) => ({
      sandboxId,
      pid,
      startedAt,
      descriptor,
      forwards: probe
        ? await Promise.all(
            forwards.map(async (forward) => ({ ...forward, health: await Underpost.sandbox.probe(forward) })),
          )
        : forwards,
    })),
  );
  const served = serving ? Underpost.sandbox.serving(serving) : null;
  return {
    sessions,
    endpoint: endpoint ? Underpost.sandbox.endpoint(endpoint) : null,
    serving: served && { sandboxId: served.session.sandboxId, forward: served.forward.id },
  };
};

/**
 * The capabilities of the contract: the descriptor of each one comes from its schema file, and `run` from here.
 * @constant {Object<string, {description: string, readOnly: boolean, idempotent: boolean, requires: object,
 *   timeoutMs: number, input: object, output: object, run: Function}>}
 * @memberof UnderpostContract
 */
const CONTRACT_CAPABILITIES = Object.freeze(
  Object.fromEntries(
    [
      ['cluster-placement.json', placementOf],
      ['cluster-placements.json', ({ requests }) => ({ placements: requests.map(placementOf) })],
      ['edge-state.json', edgeStateOf],
      ['sandbox-state.json', sandboxStateOf],
    ].map(([file, run]) => {
      const { id, description, readOnly, idempotent, requires, timeoutMs, input, output } = schemaFile(file);
      return [id, Object.freeze({ description, readOnly, idempotent, requires, timeoutMs, input, output, run })];
    }),
  ),
);

/** The envelope of a result. */
const envelopeOf = (requestId, capability, result) => ({
  schemaVersion: CONTRACT_SCHEMA_VERSION,
  requestId: requestId ?? null,
  capability,
  ...result,
});

/** A failure envelope: a stable code and a message with no credential. */
const errorEnvelope = (requestId, capability, code, message) =>
  envelopeOf(requestId, capability, { ok: false, error: { code, message: redactSensitiveText(`${message ?? ''}`) } });

class UnderpostContract {
  static API = {
    /**
     * The contract document: the CLI identity, the contract name and major, the capability descriptors and the
     * top-level commands.
     * @param {{commands?: string[]}} [options] - The names of the top-level commands of this CLI.
     * @returns {object}
     * @memberof UnderpostContract
     */
    describe({ commands = [] } = {}) {
      return {
        schemaVersion: CONTRACT_SCHEMA_VERSION,
        cli: { name: 'underpost', version: Underpost.version.replace(/^v/, '') },
        contract: { ...CLI_CONTRACT },
        capabilities: Object.fromEntries(
          Object.keys(CONTRACT_CAPABILITIES)
            .sort()
            .map((id) => {
              const { run, ...descriptor } = CONTRACT_CAPABILITIES[id];
              return [id, descriptor];
            }),
        ),
        commands: [...commands].sort(),
      };
    },

    /**
     * Runs one capability: the request is checked first, so a refused request runs nothing.
     * @param {string} capability - The capability name.
     * @param {object} input - The parsed input.
     * @param {{major?: number, requestId?: string}} [options] - The contract major the caller supports.
     * @returns {Promise<{envelope: object, exitCode: number}>}
     * @memberof UnderpostContract
     */
    async run(capability, input = {}, { major = CLI_CONTRACT.major, requestId = null } = {}) {
      const refuse = (code, message) => ({
        envelope: errorEnvelope(requestId, capability, code, message),
        exitCode: 2,
      });
      if (Number(major) !== CLI_CONTRACT.major)
        return refuse(
          'ERR_UNDERPOST_CONTRACT_MAJOR',
          `contract major ${major} is not supported: this CLI serves ${CLI_CONTRACT.name} major ${CLI_CONTRACT.major}`,
        );
      const descriptor = Object.hasOwn(CONTRACT_CAPABILITIES, capability) ? CONTRACT_CAPABILITIES[capability] : null;
      if (!descriptor)
        return refuse('ERR_UNDERPOST_UNKNOWN_CAPABILITY', `${capability} is not a capability of this CLI`);
      const problems = schemaProblems(descriptor.input, input);
      if (problems.length) return refuse('ERR_UNDERPOST_INVALID_INPUT', problems.join('; '));
      try {
        return {
          envelope: envelopeOf(requestId, capability, { ok: true, data: await descriptor.run(input) }),
          exitCode: 0,
        };
      } catch (error) {
        if (error.refused) return refuse(error.code, error.message);
        return {
          envelope: errorEnvelope(
            requestId,
            capability,
            error.code ?? 'ERR_UNDERPOST_CAPABILITY_FAILED',
            error.message,
          ),
          exitCode: 1,
        };
      }
    },

    /**
     * The action of `underpost contract`: the contract document, as JSON with `--json`.
     * @param {{json?: boolean}} [options]
     * @param {string[]} [commands] - The names of the top-level commands of this CLI.
     * @memberof UnderpostContract
     */
    print(options = {}, commands = []) {
      const contract = UnderpostContract.API.describe({ commands });
      if (options.json) return process.stdout.write(`${JSON.stringify(contract)}\n`);
      console.log(`${contract.contract.name} major ${contract.contract.major} (underpost ${contract.cli.version})`);
      for (const [id, { description, readOnly }] of Object.entries(contract.capabilities))
        console.log(`  ${id}${readOnly ? '' : ' (changes state)'}  ${description}`);
    },

    /**
     * The action of `underpost contract run <capability>`: one envelope on stdout, and the exit code of the result.
     * The process ends when its caller ends.
     * @param {string} capability - The capability name.
     * @param {{input?: string, major?: string}} [options] - `input` is the input alone, for a person.
     * @memberof UnderpostContract
     */
    async runCommand(capability, options = {}) {
      routeLogsToStderr();
      const stopWatch = exitWithParent();
      let result;
      let requestId = null;
      try {
        let request;
        if (options.input !== undefined)
          request = { schemaVersion: CONTRACT_SCHEMA_VERSION, capability, input: JSON.parse(options.input) };
        else {
          const chunks = [];
          if (!process.stdin.isTTY) for await (const chunk of process.stdin) chunks.push(chunk);
          request = JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null');
        }
        if (typeof request?.requestId === 'string') requestId = request.requestId;
        const problems = schemaProblems(schemaFile('request.schema.json'), request, 'request');
        if (request?.capability !== undefined && request.capability !== capability)
          problems.push(`request.capability is ${request.capability}, not ${capability}`);
        result = problems.length
          ? {
              envelope: errorEnvelope(requestId, capability, 'ERR_UNDERPOST_INVALID_INPUT', problems.join('; ')),
              exitCode: 2,
            }
          : await UnderpostContract.API.run(capability, request.input, {
              major: options.major ?? CLI_CONTRACT.major,
              requestId,
            });
      } catch (error) {
        result = {
          envelope: errorEnvelope(requestId, capability, 'ERR_UNDERPOST_INVALID_INPUT', error.message),
          exitCode: 2,
        };
      }
      stopWatch();
      process.stdout.write(`${JSON.stringify(result.envelope)}\n`);
      process.exitCode = result.exitCode;
    },
  };
}

export { CLI_CONTRACT, CONTRACT_CAPABILITIES, CONTRACT_SCHEMA_VERSION, UnderpostContract, schemaFile, schemaProblems };
export default UnderpostContract;
