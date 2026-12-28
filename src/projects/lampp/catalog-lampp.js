/**
 * The product catalog of `dd-lampp`: the LAMP and WordPress workload. Its image runs Apache, PHP and MariaDB from
 * XAMPP; its own entry point (`runtime/server.js`) writes the virtual hosts, provisions the site repositories and
 * starts Apache. MariaDB is reached through its own binaries, never through a Node driver; Core backs it up with
 * `mariadb-dump` inside the MariaDB pod.
 * @module src/projects/lampp/catalog-lampp.js
 * @namespace LamppCatalog
 */

export default {
  schemaVersion: 1,
  displayName: 'LAMPP',
  runtime: 'lampp',
  entryPoints: ['src/projects/lampp/runtime/server.js'],
  runtimes: { lampp: 'runtime/lampp.js', wp: 'runtime/wp.js' },
  dynamicImports: [],
  // `role`: runtime (in the production image), build (image build only), test, operator (host CLI only).
  systemTools: [
    {
      name: 'xampp',
      role: 'runtime',
      artifact: 'xampp',
      path: '/opt/lampp',
      check: ['/opt/lampp/bin/httpd', '-v'],
      use: 'Apache httpd, PHP and the MariaDB server',
    },
    {
      name: 'mysql',
      role: 'runtime',
      path: '/opt/lampp/bin/mysql',
      check: ['/opt/lampp/bin/mysql', '--version'],
      use: 'the MariaDB client of the WordPress database setup',
    },
    {
      name: 'wp-cli',
      role: 'runtime',
      artifact: 'wp-cli',
      path: '/usr/local/bin/wp',
      check: ['/usr/local/bin/wp', '--version', '--allow-root'],
      use: 'the WordPress install of a fresh site',
    },
    {
      name: 'git',
      role: 'runtime',
      check: ['git', '--version'],
      use: 'the clone of a site repository at start, and the push of a fresh WordPress install',
    },
    {
      name: 'curl',
      role: 'runtime',
      check: ['curl', '--version'],
      use: 'the download of a pinned artifact on a host without the image copy',
    },
    { name: 'unzip', role: 'runtime', check: ['unzip', '-v'], use: 'the WordPress archive of a fresh site' },
  ],
  // The pinned downloads of the image build (`artifacts.json` of its context). `sha256` is the pin; `upstream` holds
  // the digest its publisher publishes, at `source`. The build checks both, and the published digest again where the
  // publisher serves it.
  artifacts: {
    files: {
      xampp: {
        file: 'xampp-linux-x64-8.2.12-0-installer.run',
        version: '8.2.12',
        url: 'https://sourceforge.net/projects/xampp/files/XAMPP%20Linux/8.2.12/xampp-linux-x64-8.2.12-0-installer.run/download',
        sha256: 'df0774e7a6d0d0754a5f0132015411234b5f953df2365b693d3758fc35a30374',
        upstream: {
          sha1: '75d5fe779d3495e5af6c877d48e6115d604c32b8',
          source: 'https://sourceforge.net/projects/xampp/files/XAMPP%20Linux/8.2.12/',
        },
      },
      'wp-cli': {
        file: 'wp-cli-2.12.0.phar',
        version: '2.12.0',
        url: 'https://github.com/wp-cli/wp-cli/releases/download/v2.12.0/wp-cli-2.12.0.phar',
        sha256: 'ce34ddd838f7351d6759068d09793f26755463b4a4610a5a5c0a97b68220d85c',
        upstream: {
          sha512:
            'be928f6b8ca1e8dfb9d2f4b75a13aa4aee0896f8a9a0a1c45cd5d2c98605e6172e6d014dda2e27f88c98befc16c040cbb2bd1bfa121510ea5cdf5f6a30fe8832',
          source: 'https://github.com/wp-cli/wp-cli/releases/download/v2.12.0/wp-cli-2.12.0.phar.sha512',
        },
      },
      wordpress: {
        file: 'wordpress-7.1.5.zip',
        version: '7.1.5',
        url: 'https://downloads.wordpress.org/release/wordpress-7.1.5.zip',
        sha256: 'cd44160a3fcce179fe170331132fcfc05e84e2f9284e2aad38df2aea6edaeab1',
        upstream: {
          sha1: 'd7d004a092a4e8f2b28dc8f4089a11fea9a38807',
          source: 'https://downloads.wordpress.org/release/wordpress-7.1.5.zip.sha1',
        },
      },
    },
    // The plugins of a fresh WordPress site, from the WordPress plugin directory. The image build checks each file
    // against the per-file SHA-256 the directory publishes. A `required` plugin that does not install and activate at
    // its pinned version stops the site; an optional one (`when` names its WordPress setting) logs a warning.
    // WordPress updates an installed plugin afterwards (auto-updates).
    wordpressPlugins: [
      {
        slug: 'wordfence',
        version: '9.2.0',
        sha256: 'cd4ee9cbac33c9cacb341003fb06c92514ec47b341d954ecaea764218eb39a1a',
        required: true,
      },
      {
        slug: 'all-in-one-wp-security-and-firewall',
        version: '5.5.1',
        sha256: 'ecf522c6675d1ce7468dec4ab916e37521623a9746572c86de67709bdf8c6b2f',
        required: true,
      },
      {
        slug: 'sucuri-scanner',
        version: '2.8.1',
        sha256: 'dea368f2aaaca4e9106f3396419b6d6ac4b03a7d944bce9e3d66e6ca1ddd5602',
        required: true,
      },
      {
        slug: 'cleantalk-spam-protect',
        version: '6.93',
        sha256: '270dfffd121e6357bb5b061f9fcfeb11fc4d7282c6e1e274a99943e39d55adb7',
        required: true,
      },
      {
        slug: 'wp-mail-smtp',
        version: '4.10.5',
        sha256: '5c8b2b07a7eda08b55ffaa1f1b685105d6a17a86f47cb597017896e828d4ce46',
        required: false,
        when: 'wpMailSmtp',
      },
    ],
  },
  buildTargets: ['runtime-image'],
  nodeVersion: '24.x',
  capabilities: {
    datastores: ['mariadb'],
    // The production image: the staged workload with XAMPP, WP-CLI and the pinned WordPress artifacts.
    build: {
      strategy: 'project-hook',
      image: 'underpost/lampp-workload',
      dockerfile: 'src/projects/lampp/image/Dockerfile.staged',
      sources: [],
    },
    // PHP answers slower than the default route timeout; a rollout of this workload sets up no cron job. A
    // development or test pod starts from the WordPress runtime image and builds its source at start.
    rollout: {
      baselineReplicas: 1,
      timeoutResponse: '10000ms',
      cronJobs: 'none',
      sourceRuntimeImage: 'underpost/wp:v4.5.0',
    },
  },
  // The base template drops what this product owns.
  templatePaths: ['/src/projects/lampp', '/test/lampp', '/.github/workflows/lampp-image.ci.yml'],
};
