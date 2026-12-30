// The hardware of a live node: what its `hardware` diagnostic prints, and what MAAS shows after the report.

/** The output of the `hardware` diagnostic of a cluster node: its disk, a loop device, and a pod interface. */
const hardwareTextOf = ({ macAddress, address }) =>
  [
    'os Rocky Linux',
    'release 9.9',
    'kernel x86_64',
    'cpus 4',
    'cpu Intel(R) Core(TM) i5 CPU @ 2.50GHz',
    'cpu-khz 3100000',
    'memory 8589934592',
    'sys_vendor HP',
    'product_name HP ENVY',
    'product_version ',
    'product_serial ',
    'product_uuid ',
    `disks ${JSON.stringify({
      blockdevices: [
        { name: 'loop0', size: 4096, model: null, serial: null, rota: false, rm: false, ro: true, type: 'loop' },
        {
          name: 'sda',
          size: 500107862016,
          model: 'HGST',
          serial: 'S1',
          rota: true,
          rm: false,
          ro: false,
          type: 'disk',
        },
      ],
    })}`,
    `links ${JSON.stringify([
      { ifname: 'lo', address: '00:00:00:00:00:00', addr_info: [{ local: '127.0.0.1', prefixlen: 8 }] },
      { ifname: 'eno1', address: macAddress, addr_info: [{ local: address, prefixlen: 24 }] },
      { ifname: 'vxlan.calico', address: '66:00:5e:00:53:01', addr_info: [{ local: '10.244.0.1', prefixlen: 32 }] },
    ])}`,
    '',
  ].join('\n');

/** What MAAS shows of a machine after a hardware report. */
const machineOfReport = ({ environment, resources, networks }) => ({
  cpu_count: resources.cpu.total,
  memory: resources.memory.total / 1024 ** 2,
  osystem: environment.os_name.toLowerCase(),
  distro_series: environment.os_version,
  ip_addresses: Object.values(networks).flatMap(({ addresses }) => addresses.map(({ address }) => address)),
  physicalblockdevice_set: resources.storage.disks.map(({ id: name, serial, size }) => ({ name, serial, size })),
});

export { hardwareTextOf, machineOfReport };
