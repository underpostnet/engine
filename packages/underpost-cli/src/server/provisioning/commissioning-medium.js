/**
 * The boot media of a plan. Both carry the session token of the plan, which never crosses the network.
 * - The iPXE boot (the default): a small iPXE ISO with a one-time boot signing certificate and an embedded script. It
 *   loads the kernel, the initramfs, the kickstart and the check of the installer image from the controller over HTTP,
 *   and boots only images the authority signed for this plan. The installer image must have the SHA-256 the
 *   script names. HTTP is transport only.
 * - The commissioning medium: the pinned Rocky boot ISO of the plan, remastered by `mkksiso` with the kickstart of the
 *   plan and the plan directory under `/underpost`.
 * Before a build, the release key of the plan must sign the `CHECKSUM` that holds the digest of the boot ISO; after
 * it, the medium must hold the files and boot entries of the plan.
 * @module packages/underpost-cli/src/server/provisioning/commissioning-medium.js
 * @namespace CommissioningMedium
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';
import { fileURLToPath } from 'node:url';
import { runCommandSync } from '@underpostnet/runtime/process';
import { runForegroundTask } from '../runtime/managed-process.js';
import { bulkScratch, removeScratch } from '../runtime/scratch.js';
import { PLAN_ARTIFACTS, PLAN_FILES } from './commissioning-plan.js';

/** The ISO 9660 volume id of a commissioning medium: the kickstart mounts the medium by it. */
const MEDIUM_LABEL = 'UNDERPOST-COMMISSIONING';

/** The pinned iPXE source of the iPXE boot: v2.0.0. */
const IPXE_SOURCE = Object.freeze({
  repository: 'https://github.com/ipxe/ipxe.git',
  tag: 'v2.0.0',
  commit: '12798ec29aa8a64d8675c4378b99f5fe28447afb',
});

/** The iPXE ISO of each machine architecture, and the prefix of its compiler on a host of another architecture. */
const IPXE_BUILDS = Object.freeze({
  x86_64: Object.freeze({ target: 'bin-x86_64-efi/ipxe.iso', cross: 'x86_64-linux-gnu-' }),
  aarch64: Object.freeze({ target: 'bin-arm64-efi/ipxe.iso', cross: 'aarch64-linux-gnu-' }),
});

/** The memory of the iPXE build: a link step needs `baseBytes`, and each parallel job adds `jobBytes`. */
const IPXE_MEMORY = Object.freeze({ baseBytes: 192 * 1024 * 1024, jobBytes: 32 * 1024 * 1024 });

/** The iPXE boot files of a plan directory, in its `boot` directory: the manifest, the signatures and the check. */
const BOOT_DIRECTORY = 'boot';
const BOOT_FILES = Object.freeze([
  'boot.json',
  'vmlinuz.sig',
  'initrd.img.sig',
  'ks.cfg.sig',
  'stage2-check.sh',
  'stage2-check.sh.sig',
]);

/** The boot images of the Rocky boot ISO. */
const ISO_IMAGES = Object.freeze({
  vmlinuz: '/images/pxeboot/vmlinuz',
  'initrd.img': '/images/pxeboot/initrd.img',
  'install.img': '/images/install.img',
});

/** The place of the installer image check in the initramfs: dracut sources it before the image runs. */
const STAGE2_HOOK = '/usr/lib/dracut/hooks/pre-pivot/90-underpost-stage2.sh';

const scriptsRoot = nodePath.resolve(nodePath.dirname(fileURLToPath(import.meta.url)), '../../../scripts');

/** The files of a plan directory the medium carries under `/underpost`. The kickstart goes to its root. */
const MEDIUM_FILES = Object.freeze([
  PLAN_FILES.plan,
  PLAN_FILES.signature,
  PLAN_ARTIFACTS.library,
  PLAN_ARTIFACTS.system,
  PLAN_ARTIFACTS.commission,
  PLAN_ARTIFACTS.console,
]);

const refusal = (message) => Object.assign(new Error(`[commissioning] ${message}`), { expected: true });

const quiet = { silentOnError: true, disableLog: true };

/** Downloads one HTTPS URL to a file. With `progress` curl shows its progress on the terminal. */
const download = ({ url, file, run = runCommandSync, timeoutMs = 5 * 60 * 1000, progress = false }) => {
  const result = run('curl', ['--proto', '=https', '--tlsv1.2', progress ? '-f#L' : '-fsSL', '-o', file, url], {
    silentOnError: true,
    disableLog: !progress,
    inherit: progress,
    timeoutMs,
  });
  if (result.code !== 0) throw refusal(`curl did not download ${url}: ${`${result.stderr}`.trim() || result.code}`);
  return file;
};

/** The `CHECKSUM` file and its detached signature in the directory of a Rocky boot ISO URL. */
const checksumUrlsOf = (url) => {
  const base = url.slice(0, url.lastIndexOf('/') + 1);
  return { checksum: `${base}CHECKSUM`, signature: `${base}CHECKSUM.asc` };
};

/**
 * Verifies that the release key of the plan signed the `CHECKSUM` of the boot ISO directory, and that the signed
 * file names the digest of the plan for the boot ISO.
 * @param {{os: object, workDir: string, run?: Function, fetch?: Function}} params - `os`: the os section of the spec;
 *   `fetch`: {@link download}.
 * @returns {{checksum: string, signature: string, signer: string, signedOn: string}}
 * @memberof CommissioningMedium
 */
const verifyBootIsoChecksum = ({ os: release, workDir, run = runCommandSync, fetch = download }) => {
  const urls = checksumUrlsOf(release.bootIso.url);
  const files = {
    key: fetch({ url: release.gpgKey.url, file: nodePath.join(workDir, 'release.key'), run }),
    checksum: fetch({ url: urls.checksum, file: nodePath.join(workDir, 'CHECKSUM'), run }),
    signature: fetch({ url: urls.signature, file: nodePath.join(workDir, 'CHECKSUM.asc'), run }),
  };
  const home = nodePath.join(workDir, 'gnupg');
  fs.mkdirSync(home, { mode: 0o700 });
  // An agent would outlive the command and hold the directory.
  const gpg = (args) => run('gpg', ['--batch', '--no-tty', '--no-autostart', '--homedir', home, ...args], quiet);
  if (gpg(['--import', files.key]).code !== 0) throw refusal(`${release.gpgKey.url} holds no OpenPGP key`);
  const verified = gpg(['--status-fd', '1', '--verify', files.signature, files.checksum]);
  const valid = /^\[GNUPG:\] VALIDSIG ([0-9A-F]{40}) ([0-9-]+) .* ([0-9A-F]{40})$/m.exec(`${verified.stdout ?? ''}`);
  if (verified.code !== 0 || !valid) throw refusal(`${urls.signature} is no valid signature of ${urls.checksum}`);
  if (valid[3] !== release.gpgKey.fingerprint)
    throw refusal(`${urls.checksum} is signed by ${valid[3]}, not by the release key ${release.gpgKey.fingerprint}`);
  const name = release.bootIso.url.slice(release.bootIso.url.lastIndexOf('/') + 1);
  const listed = fs
    .readFileSync(files.checksum, 'utf8')
    .split('\n')
    .map((line) => /^SHA256 \((.+)\) = ([0-9a-f]{64})$/.exec(line.trim()))
    .filter((match) => match?.[1] === name)
    .map((match) => match[2]);
  if (!listed.length) throw refusal(`the signed ${urls.checksum} names no ${name}`);
  if (listed.some((digest) => digest !== release.bootIso.sha256))
    throw refusal(`the signed ${urls.checksum} gives ${name} another SHA-256 than the plan`);
  return { checksum: urls.checksum, signature: urls.signature, signer: valid[3], signedOn: valid[2] };
};

/** The SHA-256 of a file, read in 4 MiB blocks. */
const fileDigest = (file) => {
  const hash = crypto.createHash('sha256');
  const buffer = Buffer.alloc(4 * 1024 * 1024);
  const descriptor = fs.openSync(file, 'r');
  try {
    for (let read; (read = fs.readSync(descriptor, buffer, 0, buffer.length, null)) > 0;)
      hash.update(buffer.subarray(0, read));
  } finally {
    fs.closeSync(descriptor);
  }
  return hash.digest('hex');
};

/**
 * The arguments of `mkksiso`. Older lorax takes the kickstart as the first operand; newer lorax takes `--ks`.
 * @param {{kickstart: string, add: string, cmdline: string, input: string, output: string, positional?: boolean}}
 *   params - `cmdline`: the kernel arguments the medium adds.
 * @returns {string[]}
 * @memberof CommissioningMedium
 */
const mkksisoArgv = ({ kickstart, add, cmdline, input, output, positional = false }) =>
  positional
    ? ['-a', add, '-c', cmdline, '-V', MEDIUM_LABEL, kickstart, input, output]
    : ['--ks', kickstart, '-a', add, '-c', cmdline, '-V', MEDIUM_LABEL, input, output];

/**
 * Downloads a pinned file once into a cache directory over HTTPS, and keeps it only when its SHA-256 is the pin.
 * @param {{url: string, sha256: string, cacheDir: string, extension: string, run?: Function, fetch?: Function}}
 *   params - `extension`: the extension of the cached file.
 * @returns {string} The file.
 * @memberof CommissioningMedium
 */
const fetchPinned = ({ url, sha256, cacheDir, extension, run = runCommandSync, fetch = download }) => {
  const file = nodePath.join(cacheDir, `${sha256}.${extension}`);
  if (fs.existsSync(file) && fileDigest(file) === sha256) return file;
  fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
  const staged = `${file}.${process.pid}.part`;
  try {
    fetch({ url, file: staged, run, timeoutMs: 60 * 60 * 1000, progress: Boolean(process.stderr.isTTY) });
    const digest = fileDigest(staged);
    if (digest !== sha256) throw refusal(`${url} has SHA-256 ${digest}, not ${sha256}`);
    fs.renameSync(staged, file);
    return file;
  } finally {
    fs.rmSync(staged, { force: true });
  }
};

/**
 * The boot ISO of a plan, from {@link fetchPinned}.
 * @param {{bootIso: {url: string, sha256: string}, cacheDir: string, run?: Function, fetch?: Function}} params
 * @returns {string} The file.
 * @memberof CommissioningMedium
 */
const fetchBootIso = ({ bootIso, cacheDir, ...rest }) =>
  fetchPinned({ url: bootIso.url, sha256: bootIso.sha256, cacheDir, extension: 'iso', ...rest });

/**
 * Why a built medium does not boot the plan; empty when it does. It reads the medium with `xorriso`: the volume id,
 * the kickstart and plan files against the plan directory, the UEFI boot image and the boot entries of the kickstart.
 * @param {{file: string, directory: string, workDir: string, token?: string, run?: Function}} params - `token`: the
 *   session token every boot entry must carry.
 * @returns {string[]}
 * @memberof CommissioningMedium
 */
const mediumProblems = ({ file, directory, workDir, token = '', run = runCommandSync }) => {
  const xorriso = (args) => run('xorriso', ['-abort_on', 'FAILURE', '-indev', file, ...args], quiet);
  const problems = [];
  const info = xorriso(['-pvd_info']);
  const volume = /^Volume Id\s*:\s*(\S+)/m.exec(`${info.stdout ?? ''}${info.stderr ?? ''}`)?.[1] ?? '';
  if (volume !== MEDIUM_LABEL) problems.push(`the volume id is '${volume || 'none'}', not ${MEDIUM_LABEL}`);
  const boot = xorriso(['-report_el_torito', 'plain']);
  if (!/El Torito boot img\s*:\s*\d+\s+UEFI/.test(`${boot.stdout ?? ''}${boot.stderr ?? ''}`))
    problems.push('the medium has no UEFI El Torito boot image');
  const area = xorriso(['-report_system_area', 'plain']);
  if (
    !/^MBR partition\s*:\s*\d+\s+0x[0-9a-f]{2}\s+0xef\b|^GPT type GUID\s*:\s*\d+\s+28732ac11ff8d211ba4b00a0c93ec93b/im.test(
      `${area.stdout ?? ''}${area.stderr ?? ''}`,
    )
  )
    problems.push('the medium has no EFI system partition: a USB boot finds no UEFI loader');
  const extracted = nodePath.join(workDir, 'medium');
  fs.mkdirSync(extracted, { mode: 0o700 });
  const wanted = [
    ['/ks.cfg', PLAN_ARTIFACTS.kickstart],
    ...MEDIUM_FILES.filter((name) => fs.existsSync(nodePath.join(directory, name))).map((name) => [
      `/underpost/${name}`,
      name,
    ]),
  ];
  for (const [inside, name] of wanted) {
    const target = nodePath.join(extracted, name);
    if (xorriso(['-osirrox', 'on', '-extract', inside, target]).code !== 0 || !fs.existsSync(target))
      problems.push(`the medium holds no ${inside}`);
    else if (fileDigest(target) !== fileDigest(nodePath.join(directory, name)))
      problems.push(`${inside} of the medium is not ${name} of the plan directory`);
  }
  const grub = nodePath.join(extracted, 'grub.cfg');
  if (xorriso(['-osirrox', 'on', '-extract', '/EFI/BOOT/grub.cfg', grub]).code !== 0 || !fs.existsSync(grub))
    problems.push('the medium holds no /EFI/BOOT/grub.cfg');
  else {
    const entries = fs
      .readFileSync(grub, 'utf8')
      .split('\n')
      .filter((line) => /^\s*linux(efi)?\s/.test(line));
    const kickstart = `inst.ks=hd:LABEL=${MEDIUM_LABEL}:/ks.cfg`;
    if (!entries.length || !entries.every((line) => line.includes(kickstart) && line.includes(`LABEL=${MEDIUM_LABEL}`)))
      problems.push(`a UEFI boot entry of the medium does not boot ${kickstart}`);
    if (token && !entries.every((line) => line.includes(`underpost.token=${token}`)))
      problems.push('a UEFI boot entry of the medium carries no session token of the plan');
  }
  return problems;
};

/**
 * Builds the commissioning medium of a verified plan directory.
 * @param {{directory: string, plan: object, bootIsoFile: string, token: string, output: string, run?: Function,
 *   fetch?: Function}} params - `token`: the session token of the plan; `fetch`: {@link download}, for the release
 *   key and the signed `CHECKSUM`.
 * @returns {{file: string, sha256: string, size: number, label: string, planId: string, bootIso: object}}
 * @memberof CommissioningMedium
 */
const buildCommissioningMedium = ({
  directory,
  plan,
  bootIsoFile,
  token,
  output,
  run = runCommandSync,
  fetch = download,
}) => {
  if (fileDigest(bootIsoFile) !== plan.spec.os.bootIso.sha256)
    throw refusal(`${bootIsoFile} is not the boot ISO of the plan`);
  if (fs.existsSync(output)) throw refusal(`${output} exists: build a medium into a new file`);
  const help = run('mkksiso', ['--help'], { silentOnError: true, disableLog: true });
  const usage = `${help.stdout ?? ''}${help.stderr ?? ''}`;
  if (!/usage/i.test(usage))
    throw refusal('mkksiso is missing on this authority host: install it as root with dnf -y install lorax');
  const scratch = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-medium-'));
  let checksum;
  try {
    const checks = nodePath.join(scratch, 'checks');
    fs.mkdirSync(checks, { mode: 0o700 });
    checksum = verifyBootIsoChecksum({ os: plan.spec.os, workDir: checks, run, fetch });
    const add = nodePath.join(scratch, 'underpost');
    fs.mkdirSync(add, { mode: 0o700 });
    for (const name of MEDIUM_FILES)
      if (fs.existsSync(nodePath.join(directory, name)))
        fs.copyFileSync(nodePath.join(directory, name), nodePath.join(add, name));
    const argv = mkksisoArgv({
      kickstart: nodePath.join(directory, PLAN_ARTIFACTS.kickstart),
      add,
      cmdline: `underpost.token=${token}`,
      input: bootIsoFile,
      output,
      positional: !/--ks\b/.test(usage),
    });
    const result = run('mkksiso', argv, { silentOnError: true, disableLog: true, timeoutMs: 30 * 60 * 1000 });
    if (result.code !== 0) throw refusal(`mkksiso exited ${result.code}: ${`${result.stderr}`.trim().slice(-500)}`);
    const verify = nodePath.join(scratch, 'verify');
    fs.mkdirSync(verify, { mode: 0o700 });
    const problems = mediumProblems({ file: output, directory, workDir: verify, token, run });
    if (problems.length) {
      fs.rmSync(output, { force: true });
      throw refusal(`the built medium does not boot the plan: ${problems.join('; ')}`);
    }
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
  fs.chmodSync(output, 0o600);
  return {
    file: output,
    sha256: fileDigest(output),
    size: fs.statSync(output).size,
    label: MEDIUM_LABEL,
    planId: plan.planId,
    bootIso: { url: plan.spec.os.bootIso.url, sha256: plan.spec.os.bootIso.sha256, ...checksum },
  };
};

/** Extracts files of an ISO with `xorriso`: `files` maps a target path to a path inside the ISO. */
const extractFromIso = ({ file, files, run = runCommandSync }) => {
  for (const [target, inside] of Object.entries(files)) {
    const result = run(
      'xorriso',
      ['-abort_on', 'FAILURE', '-osirrox', 'on', '-indev', file, '-extract', inside, target],
      {
        ...quiet,
        timeoutMs: 10 * 60 * 1000,
      },
    );
    if (result.code !== 0 || !fs.existsSync(target)) throw refusal(`${file} holds no ${inside}`);
  }
};

/** The SHA-256 of one file of an ISO, read from `xorriso` without a copy on disk. */
const isoFileDigest = ({ file, inside, run = runCommandSync }) => {
  const result = run(
    'xorriso',
    [
      '-abort_on',
      'FAILURE',
      '-osirrox',
      'on',
      '-indev',
      file,
      '-concat',
      'pipe',
      '+',
      '/usr/bin/sha256sum',
      '+',
      inside,
    ],
    { ...quiet, timeoutMs: 10 * 60 * 1000 },
  );
  const digest = /^([0-9a-f]{64}) /m.exec(`${result.stdout ?? ''}`)?.[1];
  if (result.code !== 0 || !digest)
    throw refusal(`xorriso did not read ${inside} of ${file}: ${`${result.stderr}`.trim().split('\n').slice(-2)[0]}`);
  return digest;
};

/** The SHA-256 of the DER form of a PEM certificate: the fingerprint iPXE keeps of a trusted root. */
const certificateDigest = (file) =>
  crypto
    .createHash('sha256')
    .update(new crypto.X509Certificate(fs.readFileSync(file)).raw)
    .digest();

/**
 * The boot signer of one boot medium: a one-time RSA key and its self-signed X.509 code-signing certificate, made in
 * `directory`. The iPXE ISO trusts this certificate alone, so nothing needs the key after the build: its directory
 * goes with it. An SSH key cannot take its place: iPXE verifies no Ed25519 signature.
 * @param {{directory: string, run?: Function}} params
 * @returns {{certificate: string, keyId: string, sign: (file: string, signature: string) => void}} `keyId`: the
 *   SHA-256 of the certificate.
 * @memberof CommissioningMedium
 */
const bootSignerOf = ({ directory, run = runCommandSync }) => {
  const key = nodePath.join(directory, 'boot-signing.key');
  const certificate = nodePath.join(directory, 'boot-signing.crt');
  fs.writeFileSync(key, '', { mode: 0o600, flag: 'wx' });
  const made = run(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:3072',
      '-nodes',
      '-sha256',
      '-days',
      '3650',
      '-subj',
      '/CN=Underpost commissioning boot signing',
      '-addext',
      'basicConstraints=critical,CA:TRUE',
      '-addext',
      'keyUsage=critical,digitalSignature,keyCertSign',
      '-addext',
      'extendedKeyUsage=codeSigning',
      '-keyout',
      key,
      '-out',
      certificate,
    ],
    quiet,
  );
  if (made.code !== 0) throw refusal(`openssl made no boot signing key: ${`${made.stderr}`.trim()}`);
  return {
    certificate,
    keyId: certificateDigest(certificate).toString('hex'),
    sign: (file, signature) => {
      const args = ['cms', '-sign', '-binary', '-noattr', '-md', 'sha256', '-in', file, '-signer', certificate];
      const result = run('openssl', [...args, '-inkey', key, '-outform', 'DER', '-out', signature], quiet);
      if (result.code !== 0) throw refusal(`openssl did not sign ${file}: ${`${result.stderr}`.trim()}`);
    },
  };
};

/**
 * Why a detached CMS signature is not a signature of a file by the boot signing certificate; empty when it is.
 * @param {{file: string, signature: string, certificate: string, run?: Function}} params
 * @returns {string[]}
 * @memberof CommissioningMedium
 */
const bootSignatureProblems = ({ file, signature, certificate, run = runCommandSync }) => {
  const args = ['cms', '-verify', '-binary', '-inform', 'DER', '-in', signature, '-content', file];
  const result = run('openssl', [...args, '-CAfile', certificate, '-purpose', 'any', '-out', '/dev/null'], quiet);
  return result.code === 0
    ? []
    : [`${nodePath.basename(signature)} is no signature of ${nodePath.basename(file)} by the boot certificate`];
};

/** The NICs the iPXE script checks for the management MAC. */
const IPXE_NICS = Object.freeze(Array.from({ length: 8 }, (_, index) => `net${index}`));

/**
 * The kernel arguments of a static management address, as dracut reads them: `ifname` names the NIC of the MAC
 * `bootnet`, and `ip` gives it the address, the gateway and the netmask with no DHCP.
 * @param {{hostname: string, network: {macAddress: string, address: string, netmask: string, gateway: string,
 *   dnsServers: string[]}}} params
 * @returns {string[]}
 * @memberof CommissioningMedium
 */
const staticKernelArgsOf = ({ hostname, network }) => [
  `ifname=bootnet:${network.macAddress}`,
  `ip=${network.address}::${network.gateway}:${network.netmask}:${hostname}:bootnet:none`,
  ...network.dnsServers.map((server) => `nameserver=${server}`),
];

/**
 * The script iPXE runs from the boot medium: it opens the NIC of the management MAC with the reserved address, then
 * takes each boot image from the controller, verified against the boot signing certificate before it is used. It
 * needs no DHCP. A machine without that MAC shows the MAC of each NIC it has. Only the medium holds the kernel
 * arguments of the session: the plan id, the session token and the SHA-256 of the installer image.
 * @param {{base: string, nodeId: string, planId: string, token: string, stage2Sha256: string, network: object}}
 *   params - `base`: the URL of the boot files of the plan on the controller; `network`: the management network of
 *   the spec.
 * @returns {string}
 * @memberof CommissioningMedium
 */
const ipxeScriptOf = ({ base, nodeId, planId, token, stage2Sha256, network }) => {
  const args = [
    'initrd=initrd.magic',
    'inst.ks=file:/ks.cfg',
    `inst.stage2=${base}/stage2`,
    'inst.text',
    ...staticKernelArgsOf({ hostname: nodeId, network }),
    'rd.neednet=1',
    'rd.lvm=0',
    'rd.md=0',
    'rd.dm=0',
    'rd.luks=0',
    `underpost.plan=${planId}`,
    `underpost.token=${token}`,
    `underpost.stage2=${stage2Sha256}`,
  ].join(' ');
  return [
    '#!ipxe',
    ':start',
    `echo underpost: commissioning boot of ${nodeId}, plan ${planId}, NIC ${network.macAddress}`,
    'set nic none',
    ...IPXE_NICS.map((nic) => `iseq \${${nic}/mac} ${network.macAddress} && set nic ${nic} ||`),
    'iseq ${nic} none && goto nonic ||',
    'ifclose',
    `set \${nic}/ip ${network.address}`,
    `set \${nic}/netmask ${network.netmask}`,
    `set \${nic}/gateway ${network.gateway}`,
    'ifopen ${nic} || goto retry',
    'imgtrust --permanent',
    'imgfree',
    `kernel --name vmlinuz ${base}/vmlinuz ${args} || goto retry`,
    `imgverify vmlinuz ${base}/vmlinuz.sig || goto refused`,
    `initrd --name initrd ${base}/initrd.img || goto retry`,
    `imgverify initrd ${base}/initrd.img.sig || goto refused`,
    `initrd --name ks ${base}/ks.cfg /ks.cfg mode=0644 || goto retry`,
    `imgverify ks ${base}/ks.cfg.sig || goto refused`,
    `initrd --name stage2 ${base}/stage2-check.sh ${STAGE2_HOOK} mode=0755 || goto retry`,
    `imgverify stage2 ${base}/stage2-check.sh.sig || goto refused`,
    'boot || goto refused',
    ':retry',
    'echo underpost: the controller does not answer: the next try is in 10 seconds',
    'sleep 10',
    'goto start',
    ':nonic',
    `echo underpost: this machine has no NIC ${network.macAddress}, the MAC of the plan. It has:`,
    ...IPXE_NICS.map((nic) => `isset \${${nic}/mac} && echo underpost: ${nic} \${${nic}/mac} on \${${nic}/bustype} ||`),
    'isset ${net0/mac} || echo underpost: no NIC that iPXE can use',
    `echo underpost: use the medium of this machine, or correct the MAC of ${nodeId} and build a new medium`,
    'sleep 60',
    'exit 1',
    ':refused',
    'echo underpost: a boot image has no valid signature of the authority: the boot stops',
    'sleep 60',
    'exit 1',
    '',
  ].join('\n');
};

/**
 * Builds the iPXE ISO of a boot script from the pinned iPXE source in `sourceDir`, with image trust and the boot
 * signing certificate as its only trusted root. The build shows its output and stays inside the budget of a
 * background task. It refuses a source at another commit, and an ISO without `imgverify`, the certificate or the
 * script.
 * @param {{sourceDir: string, script: string, certificate: string, logPath: string, architecture: string,
 *   hostArchitecture?: string, run?: Function, build?: Function}} params - `script`: the file; `logPath`: keeps the
 *   output; `architecture`: of the machine, as `uname -m` prints it; `build`: {@link runForegroundTask}.
 * @returns {Promise<string>} The built ISO in the source tree.
 * @memberof CommissioningMedium
 */
const buildIpxeIso = async ({
  sourceDir,
  script,
  certificate,
  logPath,
  architecture,
  hostArchitecture = os.machine(),
  run = runCommandSync,
  build = runForegroundTask,
}) => {
  const timeoutMs = 10 * 60 * 1000;
  const { target, cross } = IPXE_BUILDS[architecture];
  const prefix = architecture === hostArchitecture ? '' : cross;
  if (prefix && run(`${prefix}gcc`, ['--version'], quiet).code !== 0)
    throw refusal(
      `${prefix}gcc is missing on this authority host: install it as root with dnf -y install gcc-${prefix.slice(0, -1)}`,
    );
  const git = (args) => run('git', ['-C', sourceDir, ...args], { ...quiet, timeoutMs });
  if (!fs.existsSync(nodePath.join(sourceDir, '.git'))) {
    fs.mkdirSync(nodePath.dirname(sourceDir), { recursive: true, mode: 0o700 });
    const cloned = run(
      'git',
      ['clone', '--quiet', '--depth', '1', '--branch', IPXE_SOURCE.tag, IPXE_SOURCE.repository, sourceDir],
      { ...quiet, timeoutMs },
    );
    if (cloned.code !== 0) throw refusal(`git did not clone ${IPXE_SOURCE.repository}: ${`${cloned.stderr}`.trim()}`);
  }
  if (`${git(['rev-parse', 'HEAD']).stdout}`.trim() !== IPXE_SOURCE.commit) {
    const tag = `refs/tags/${IPXE_SOURCE.tag}`;
    git(['fetch', '--quiet', '--depth', '1', 'origin', `${tag}:${tag}`]);
    git(['checkout', '--quiet', '--force', '--detach', IPXE_SOURCE.commit]);
  }
  if (`${git(['rev-parse', 'HEAD']).stdout}`.trim() !== IPXE_SOURCE.commit)
    throw refusal(`${sourceDir} is not at iPXE ${IPXE_SOURCE.tag} (${IPXE_SOURCE.commit})`);
  if (`${git(['status', '--porcelain', '--untracked-files=no']).stdout}`.trim())
    throw refusal(`${sourceDir} holds changes to the iPXE source: remove the directory to clone it again`);
  const src = nodePath.join(sourceDir, 'src');
  fs.writeFileSync(nodePath.join(src, 'config/local/general.h'), '#define IMAGE_TRUST_CMD\n#define SLEEP_CMD\n');
  try {
    await build({
      name: 'ipxe-build',
      profile: 'standard',
      requiredBytes: IPXE_MEMORY.baseBytes,
      command: 'make',
      args: ({ threads, memoryBytes }) => {
        const jobs = Math.floor((memoryBytes - IPXE_MEMORY.baseBytes) / IPXE_MEMORY.jobBytes);
        return [
          `-j${Math.max(1, Math.min(threads, jobs))}`,
          target,
          `EMBED=${script}`,
          `TRUST=${certificate}`,
          ...(prefix ? [`CROSS_COMPILE=${prefix}`] : []),
        ];
      },
      cwd: src,
      timeoutMs: 30 * 60 * 1000,
      logPath,
    });
  } catch (error) {
    // A killed compiler can leave a truncated object that make takes as built.
    fs.rmSync(nodePath.join(src, nodePath.dirname(target)), { recursive: true, force: true });
    throw error;
  }
  // The EFI image of the ISO is not compressed: its commands, its trusted roots and its script read as bytes.
  const iso = fs.readFileSync(nodePath.join(src, target));
  if (!iso.includes('imgverify')) throw refusal('the iPXE ISO has no imgverify command');
  if (!iso.includes(certificateDigest(certificate)))
    throw refusal('the iPXE ISO does not trust the boot signing certificate');
  if (!iso.includes(fs.readFileSync(script))) throw refusal('the iPXE ISO does not hold the boot script of the plan');
  return nodePath.join(src, target);
};

/**
 * Builds the iPXE boot of a verified plan directory: it signs the kernel, the initramfs, the kickstart and the
 * installer image check into `boot/` of the plan directory, and builds the iPXE ISO with the session of the plan.
 * @param {{directory: string, plan: object, bootIsoFile: string, token: string, sourceDir: string, output: string,
 *   logPath: string, log?: (step: string) => void, run?: Function, fetch?: Function, build?: Function}} params -
 *   `sourceDir`: the iPXE checkout; `log`: takes each step as it starts; `fetch`: {@link download}; `logPath` and
 *   `build`: of {@link buildIpxeIso}.
 * @returns {Promise<object>} The ISO: file, SHA-256, size, plan, trust fingerprint, iPXE source and boot ISO evidence.
 * @memberof CommissioningMedium
 */
const buildIpxeBoot = async ({
  directory,
  plan,
  bootIsoFile,
  token,
  sourceDir,
  output,
  logPath,
  log = () => {},
  run = runCommandSync,
  fetch = download,
  build = runForegroundTask,
}) => {
  const { architecture } = plan.spec.os;
  if (!Object.hasOwn(IPXE_BUILDS, architecture)) throw refusal(`no iPXE boot is built for ${architecture} machines`);
  if (fs.existsSync(output)) throw refusal(`${output} exists: build a boot medium into a new file`);
  const boot = nodePath.join(directory, BOOT_DIRECTORY);
  if (fs.existsSync(boot)) throw refusal(`${boot} exists: a plan has one boot medium`);
  log('verify the boot ISO');
  if (fileDigest(bootIsoFile) !== plan.spec.os.bootIso.sha256)
    throw refusal(`${bootIsoFile} is not the boot ISO of the plan`);
  const scratch = bulkScratch('ipxe');
  try {
    const checks = nodePath.join(scratch, 'checks');
    fs.mkdirSync(checks, { mode: 0o700 });
    const checksum = verifyBootIsoChecksum({ os: plan.spec.os, workDir: checks, run, fetch });
    log('sign the boot files');
    const images = Object.fromEntries(['vmlinuz', 'initrd.img'].map((name) => [name, nodePath.join(scratch, name)]));
    extractFromIso({
      file: bootIsoFile,
      files: Object.fromEntries(Object.entries(images).map(([name, file]) => [file, ISO_IMAGES[name]])),
      run,
    });
    fs.mkdirSync(boot, { mode: 0o755 });
    const hook = nodePath.join(boot, 'stage2-check.sh');
    fs.copyFileSync(nodePath.join(scriptsRoot, 'rocky-stage2-check.sh'), hook);
    const signed = { ...images, 'ks.cfg': nodePath.join(directory, PLAN_ARTIFACTS.kickstart), 'stage2-check.sh': hook };
    const signer = bootSignerOf({ directory: scratch, run });
    for (const [name, file] of Object.entries(signed)) signer.sign(file, nodePath.join(boot, `${name}.sig`));
    const digests = {
      ...Object.fromEntries(Object.entries(images).map(([name, file]) => [name, fileDigest(file)])),
      'install.img': isoFileDigest({ file: bootIsoFile, inside: ISO_IMAGES['install.img'], run }),
    };
    const manifest = { planId: plan.planId, images: digests, keyId: signer.keyId, ipxe: IPXE_SOURCE };
    fs.writeFileSync(nodePath.join(boot, 'boot.json'), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o644 });
    const script = nodePath.join(scratch, `underpost-${plan.planId}.ipxe`);
    fs.writeFileSync(
      script,
      ipxeScriptOf({
        base: `${plan.controller.bootUrl}/${plan.planId}`,
        nodeId: plan.nodeId,
        planId: plan.planId,
        token,
        stage2Sha256: digests['install.img'],
        network: plan.spec.network,
      }),
      { mode: 0o600 },
    );
    log(`build iPXE ${IPXE_SOURCE.tag}; the log is ${logPath}`);
    const { certificate } = signer;
    fs.copyFileSync(await buildIpxeIso({ sourceDir, script, certificate, logPath, architecture, run, build }), output);
    fs.chmodSync(output, 0o600);
    return {
      file: output,
      sha256: fileDigest(output),
      size: fs.statSync(output).size,
      planId: plan.planId,
      keyId: signer.keyId,
      ipxe: IPXE_SOURCE,
      images: digests,
      bootIso: { url: plan.spec.os.bootIso.url, sha256: plan.spec.os.bootIso.sha256, ...checksum },
    };
  } catch (error) {
    fs.rmSync(boot, { recursive: true, force: true });
    throw error;
  } finally {
    removeScratch(scratch);
  }
};

/**
 * Stages the iPXE boot files of a plan on the controller under `<httpRoot>/<node>/<plan>`: the boot images from its
 * own copy of the boot ISO of the plan, checked against the manifest of the authority, the plan files and the boot
 * signatures. It refuses a plan without an iPXE boot.
 * @param {{directory: string, plan: object, bootIsoFile: string, httpRoot: string, run?: Function}} params
 * @returns {string} The directory of the staged files.
 * @memberof CommissioningMedium
 */
const stageIpxeBoot = ({ directory, plan, bootIsoFile, httpRoot, run = runCommandSync }) => {
  const boot = nodePath.join(directory, BOOT_DIRECTORY);
  const missing = BOOT_FILES.filter((name) => !fs.existsSync(nodePath.join(boot, name)));
  if (missing.length) throw refusal(`the plan has no iPXE boot: ${missing.join(', ')} are missing`);
  const manifest = JSON.parse(fs.readFileSync(nodePath.join(boot, 'boot.json'), 'utf8'));
  if (manifest.planId !== plan.planId) throw refusal('the iPXE boot is of another plan');
  if (fileDigest(bootIsoFile) !== plan.spec.os.bootIso.sha256)
    throw refusal(`${bootIsoFile} is not the boot ISO of the plan`);
  const target = nodePath.join(httpRoot, plan.nodeId, plan.planId);
  fs.rmSync(target, { recursive: true, force: true });
  fs.mkdirSync(nodePath.join(target, 'stage2', 'images'), { recursive: true, mode: 0o755 });
  const files = {
    vmlinuz: nodePath.join(target, 'vmlinuz'),
    'initrd.img': nodePath.join(target, 'initrd.img'),
    'install.img': nodePath.join(target, 'stage2', 'images', 'install.img'),
  };
  extractFromIso({
    file: bootIsoFile,
    files: Object.fromEntries(Object.entries(files).map(([name, file]) => [file, ISO_IMAGES[name]])),
    run,
  });
  for (const [name, file] of Object.entries(files))
    if (fileDigest(file) !== manifest.images[name]) throw refusal(`${name} of the boot ISO is not ${name} of the plan`);
  const served = [
    PLAN_FILES.plan,
    PLAN_FILES.signature,
    PLAN_ARTIFACTS.kickstart,
    PLAN_ARTIFACTS.system,
    PLAN_ARTIFACTS.commission,
    PLAN_ARTIFACTS.console,
  ];
  for (const name of served)
    if (fs.existsSync(nodePath.join(directory, name)))
      fs.copyFileSync(nodePath.join(directory, name), nodePath.join(target, name));
  for (const name of BOOT_FILES.filter((file) => file !== 'boot.json'))
    fs.copyFileSync(nodePath.join(boot, name), nodePath.join(target, name));
  return target;
};

export {
  BOOT_DIRECTORY,
  BOOT_FILES,
  IPXE_SOURCE,
  MEDIUM_FILES,
  MEDIUM_LABEL,
  STAGE2_HOOK,
  bootSignatureProblems,
  bootSignerOf,
  buildCommissioningMedium,
  buildIpxeBoot,
  buildIpxeIso,
  checksumUrlsOf,
  fetchBootIso,
  fetchPinned,
  fileDigest,
  ipxeScriptOf,
  staticKernelArgsOf,
  mediumProblems,
  mkksisoArgv,
  stageIpxeBoot,
  verifyBootIsoChecksum,
};
