/**
 * The kickstart of a Rocky commissioning boot. It carries public values only: the node, the workflow, the signer line
 * of the authority, the volume id of the medium and the URL of the plan files on the controller. The root account of
 * the installer stays locked.
 * @module packages/underpost-cli/src/cli/kickstart.js
 * @namespace UnderpostKickStart
 */

import fs from 'fs-extra';
import path from 'path';
import { fileURLToPath } from 'url';
import { underpostASCII } from '@underpostnet/runtime/logging';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/** The values of a commissioning boot, as `/run/underpost/env` names them. The signed plan holds the rest. */
const KICKSTART_ENVIRONMENT = Object.freeze({
  nodeId: 'NODE_ID',
  workflowId: 'WORKFLOW_ID',
  authoritySigner: 'AUTHORITY_SIGNER',
  mediumLabel: 'MEDIUM_LABEL',
  planBaseUrl: 'PLAN_BASE_URL',
});

const SAFE_VALUE = /^[A-Za-z0-9 ._:/@+=,"-]*$/;

/** Why the values of a commissioning boot cannot go into a kickstart; empty when they can. */
const kickstartEnvironmentProblems = (values) => {
  const problems = Object.keys(KICKSTART_ENVIRONMENT)
    .filter((key) => !`${values[key] ?? ''}`.length || !SAFE_VALUE.test(`${values[key]}`))
    .map((key) => `${key} is empty or holds a character the kickstart does not carry`);
  if (!/^authority namespaces="underpost-commissioning" \S+ \S+$/.test(`${values.authoritySigner}`))
    problems.push('authoritySigner is not the commissioning signer line of the authority');
  if (!/^[A-Z0-9_-]{1,32}$/.test(`${values.mediumLabel}`)) problems.push('mediumLabel is no ISO 9660 volume id');
  if (!/^http:\/\/[0-9.]+:[0-9]{1,5}\/[a-z0-9.-]+$/.test(`${values.planBaseUrl}`))
    problems.push('planBaseUrl is no http://<controller>:<port>/<node> URL');
  return problems;
};

/** The text of the commissioning library as the kickstart writes it to `/run/underpost/lib.sh`. */
const kickstartLibrary = () =>
  `${fs.readFileSync(path.resolve(__dirname, '../../scripts/rocky-commission-lib.sh'), 'utf8').trimEnd()}\n`;

class UnderpostKickStart {
  static API = {
    /**
     * @method kickstartHeader
     * @description The commands of the kickstart: text mode, the static management address on the NIC of its MAC
     * and a locked root account.
     * @param {{lang?: string, keyboard?: string, timezone?: string, network: {macAddress: string, address: string,
     *   netmask: string, gateway: string, dnsServers: string[]}}} options
     * @memberof UnderpostKickStart
     * @returns {string}
     */
    kickstartHeader: ({ lang = 'en_US.UTF-8', keyboard = 'us', timezone = 'UTC', network }) =>
      [
        '# Rocky Linux 9: the commissioning environment of Underpost',
        'cmdline',
        'eula --agreed',
        `keyboard --vckeymap=${keyboard} --xlayouts='${keyboard}'`,
        `lang ${lang}`,
        `network --bootproto=static --device=${network.macAddress} --ip=${network.address} ` +
          `--netmask=${network.netmask} --gateway=${network.gateway} --nameserver=${network.dnsServers.join(',')} ` +
          '--activate --onboot=yes',
        `timezone ${timezone} --utc`,
        'rootpw --lock',
        'firstboot --disable',
        'skipx',
      ].join('\n'),

    /**
     * @method kickstartEnvironment
     * @description The text of `/run/underpost/env`: one shell assignment for each value of a commissioning boot.
     * @param {object} values - {@link KICKSTART_ENVIRONMENT} keys.
     * @memberof UnderpostKickStart
     * @returns {string}
     */
    kickstartEnvironment: (values) => {
      const problems = kickstartEnvironmentProblems(values);
      if (problems.length) throw new Error(`[kickstart] ${problems.join('; ')}`);
      return Object.entries(KICKSTART_ENVIRONMENT)
        .map(([key, name]) => `${name}='${values[key]}'`)
        .join('\n');
    },

    /**
     * @method kickstartFactory
     * @description The kickstart of a commissioning boot: the header, then a `%pre` that writes the banner, the
     * environment and the commissioning library and runs `packages/underpost-cli/scripts/rocky-kickstart.sh`.
     * @param {object} options - `lang`, `keyboard`, `timezone`, `network` and the {@link KICKSTART_ENVIRONMENT}
     *   values.
     * @memberof UnderpostKickStart
     * @returns {string} The ks.cfg source.
     */
    kickstartFactory: ({ lang, keyboard, timezone, network, ...values }) => {
      const read = (name) => fs.readFileSync(path.resolve(__dirname, '../../scripts', name), 'utf8');
      const library = kickstartLibrary();
      if (/^UNDERPOST_(ENV|LIB)$/m.test(library)) throw new Error('[kickstart] the library holds a heredoc delimiter');
      return [
        UnderpostKickStart.API.kickstartHeader({ lang, keyboard, timezone, network }),
        '',
        '%pre --interpreter=/bin/bash --log=/tmp/ks-pre.log --erroronfail',
        'mkdir -p -m 700 /run/underpost',
        "cat > /run/underpost/banner << 'UNDERPOST_BANNER'",
        underpostASCII().trim(),
        'UNDERPOST_BANNER',
        "cat > /run/underpost/env << 'UNDERPOST_ENV'",
        UnderpostKickStart.API.kickstartEnvironment(values),
        'UNDERPOST_ENV',
        "cat > /run/underpost/lib.sh << 'UNDERPOST_LIB'",
        library.trimEnd(),
        'UNDERPOST_LIB',
        read('rocky-kickstart.sh').trimEnd(),
        '%end',
        '',
      ].join('\n');
    },
  };
}

export default UnderpostKickStart;
export { KICKSTART_ENVIRONMENT, kickstartEnvironmentProblems, kickstartLibrary };
