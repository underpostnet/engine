/**
 * A systemd service of this host that a workflow owns with all its files. An unchanged service restarts nothing, and its
 * removal leaves no file.
 * @module packages/underpost-cli/src/server/provisioning/host-service.js
 * @namespace HostService
 */

import fs from 'node:fs';
import nodePath from 'node:path';

const requiredOf =
  ({ run, refusal }) =>
  (command, args) => {
    const { code, stderr } = run(command, args, { silentOnError: true, disableLog: true });
    if (code !== 0) throw refusal(`${[command, ...args].join(' ')} exited ${code}: ${`${stderr}`.trim().slice(-300)}`);
  };

/**
 * Writes the files of a service that are not current, then enables it and starts it. A changed file restarts it.
 * @param {{name: string, files: Record<string, {text: string, mode?: number}>, run: Function, refusal: Function}} params -
 *   `files`: by path, the units included; `refusal`: makes the error of the caller.
 * @returns {boolean} True when a file changed.
 * @memberof HostService
 */
const convergeHostService = ({ name, files, run, refusal }) => {
  const required = requiredOf({ run, refusal });
  const stale = Object.entries(files).filter(
    ([file, { text }]) => !fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== text,
  );
  for (const [file, { text, mode = 0o644 }] of stale) {
    fs.mkdirSync(nodePath.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    fs.chmodSync(file, mode);
  }
  if (stale.length) required('systemctl', ['daemon-reload']);
  required('systemctl', ['enable', name]);
  required('systemctl', [stale.length ? 'restart' : 'start', name]);
  return stale.length > 0;
};

/**
 * Stops a service and removes its files. It does nothing when the unit is absent.
 * @param {{name: string, unit: string, files: string[], run: Function, refusal: Function}} params
 * @returns {void}
 * @memberof HostService
 */
const removeHostService = ({ name, unit, files, run, refusal }) => {
  if (!fs.existsSync(unit)) return;
  const required = requiredOf({ run, refusal });
  required('systemctl', ['disable', '--now', name]);
  for (const file of files) fs.rmSync(file, { force: true });
  required('systemctl', ['daemon-reload']);
};

export { convergeHostService, removeHostService };
