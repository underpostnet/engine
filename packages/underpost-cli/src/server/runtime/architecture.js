/**
 * The CPU architectures of the fleet. A node document, an OCI platform and a Kubernetes node name them the same way.
 * @module packages/underpost-cli/src/server/runtime/architecture.js
 * @namespace Architecture
 */

/** Each architecture with the name that `uname -m` and the Rocky repositories give it. */
const ARCHITECTURES = Object.freeze({ amd64: 'x86_64', arm64: 'aarch64' });

/**
 * The architecture of this host.
 * @returns {string} A key of {@link ARCHITECTURES}, else the name that Node gives it.
 * @memberof Architecture
 */
const hostArchitecture = () => (process.arch === 'x64' ? 'amd64' : process.arch);

export { ARCHITECTURES, hostArchitecture };
