/**
 * @module deploy-monitor.test
 * @description End-to-end test of the two-phase deployment readiness contract
 * between the in-pod runtime (`start.js` / `runtime-status.js`) and the CD-runner
 * monitor (`Underpost.monitor.monitorReadyRunner`), exercised as real OS
 * processes coordinating through the shared host configuration store and a real HTTP
 * internal status endpoint.
 *
 * Contract under test:
 *
 *   - The in-pod runtime publishes only `container-status` (Phase 2) and serves
 *     it over `GET /_internal/status`. It never propagates an exit code.
 *
 *   - monitorReadyRunner (CD runner) confirms BOTH phases before exiting 0:
 *       Phase 1 — Kubernetes pod `Ready` condition (kubectl get pod -o json).
 *       Phase 2 — runtime `running-deployment` read over HTTP via
 *                 `kubectl port-forward` to the internal endpoint.
 *     It throws (→ exit 1) on explicit runtime `error`, and returns (→ exit 0)
 *     only once both phases are satisfied.
 *
 * The cluster surface is supplied by fake `sudo`/`kubectl` binaries on PATH:
 *   - `get pods` / `get pod -o json` report one pod whose Ready condition is
 *     driven by FAKE_POD_READY.
 *   - `port-forward` is a no-op sleep; the monitor's HTTP GET reaches a REAL
 *     internal status server bound in this test process (localPort == port),
 *     which reads the same env file the runtime writes.
 *
 * The env file is redirected under a temp `npm_config_prefix`, so the test
 * needs no cluster, no root, and never touches the machine's global install.
 *
 * Uses 'chai' for assertions.
 */

import { expect } from 'chai';
import fs from 'fs-extra';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import Underpost from '../../../../packages/underpost-cli/src/index.js';
import { shellExec } from '../../../../packages/underpost-cli/src/server/runtime/process.js';
import { containerStateLocation } from '@underpostnet/runtime/state';
import { startInternalStatusServer, stopInternalStatusServer } from '@underpostnet/runtime/status';
import { authorizeTestProcess } from '../../support/authorized-process.js';

authorizeTestProcess();

const node = process.execPath;
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');

const DEPLOY_ID = 'dd-test';
const ENV = 'production';
const TRAFFIC = 'green';
const POD_NAME = `${DEPLOY_ID}-${ENV}-${TRAFFIC}-pod`;
const RUNNING_STATUS = `${DEPLOY_ID}-${ENV}-running-deployment`;
const INIT_STATUS = `${DEPLOY_ID}-${ENV}-initializing-deployment`;
const BUILD_STATUS = `${DEPLOY_ID}-${ENV}-build-deployment`;

const INTERNAL_PORT = 39517; // internal status endpoint (real server bound here)
const CLOSED_PORT = 39518; // no server — used to force a transport failure

describe('Deploy monitor — two-phase state machine (e2e, real HTTP transport)', { timeout: 60000 }, () => {
  let prevPrefix;
  let tmpPrefix;
  let fakeBinDir;
  let stateFile;
  let monitorScriptPath;

  beforeAll(() => {
    prevPrefix = process.env.npm_config_prefix;
    tmpPrefix = fs.mkdtempSync(path.join(os.tmpdir(), 'underpost-e2e-'));
    process.env.npm_config_prefix = tmpPrefix;

    Underpost.state.set('container-status', 'init');
    Underpost.state.set('start-container-status', '');
    stateFile = containerStateLocation().path;

    process.env.UNDERPOST_INTERNAL_PORT = String(INTERNAL_PORT);
    startInternalStatusServer(INTERNAL_PORT);

    fakeBinDir = path.join(tmpPrefix, 'fakebin');
    fs.ensureDirSync(fakeBinDir);

    const sudoPath = path.join(fakeBinDir, 'sudo');
    fs.writeFileSync(
      sudoPath,
      `#!/usr/bin/env bash
while [[ "$1" == -* || "$1" == "--" ]]; do shift; done
exec "$@"
`,
    );

    const kubectlPath = path.join(fakeBinDir, 'kubectl');
    fs.writeFileSync(
      kubectlPath,
      `#!/usr/bin/env bash
verb="$1"; kind="$2"
if [[ "$verb" == "get" && "$kind" == "pods" ]]; then
  printf 'NAME   READY   STATUS   RESTARTS   AGE\\n'
  printf '%s   1/1   %s   0   1m\\n' "$POD_NAME" "\${FAKE_POD_STATUS:-Running}"
  exit 0
fi
if [[ "$verb" == "logs" ]]; then
  [[ -z "$FAKE_POD_LOG" ]] || printf '%s\\n' "$FAKE_POD_LOG"
  exit 0
fi
if [[ "$verb" == "get" && "$kind" == "pod" ]]; then
  printf '{"spec":{"nodeName":"worker-1"},"status":{"conditions":[{"type":"PodReadyToStartContainers","status":"%s"},{"type":"Ready","status":"%s"}]}}\\n' "\${FAKE_SANDBOX_READY:-True}" "\${FAKE_POD_READY:-True}"
  exit 0
fi
if [[ "$verb" == "get" && "$kind" == "events" ]]; then
  printf '{"items":[{"count":%s,"lastTimestamp":"2026-11-12T00:00:00Z","message":"no CNI configuration file in /etc/cni/net.d/"}]}\\n' "\${FAKE_SANDBOX_FAILURES:-0}"
  exit 0
fi
if [[ "$verb" == "port-forward" ]]; then
  sleep 30
  exit 0
fi
if [[ "$verb" == "exec" ]]; then
  if [[ -n "$FAKE_EXEC_REFUSAL" ]]; then
    printf '%s\\ncommand terminated with exit code 3\\n' "$FAKE_EXEC_REFUSAL" >&2
    exit 3
  fi
  grep -E '^container-status=' "$UNDERPOST_STATE_FILE" 2>/dev/null | tail -n1 | sed -E 's/^container-status=//'
  exit 0
fi
exit 0
`,
    );
    fs.chmodSync(sudoPath, 0o755);
    fs.chmodSync(kubectlPath, 0o755);

    monitorScriptPath = path.join(tmpPrefix, 'monitor-ready.mjs');
    fs.writeFileSync(
      monitorScriptPath,
      `import Underpost from ${JSON.stringify(pathToFileURL(path.join(repoRoot, 'packages/underpost-cli/src/index.js')).href)};
const options = {};
if (process.env.MON_READY_GATE) options.readyGate = process.env.MON_READY_GATE;
if (process.env.MON_TRANSPORT) options.statusTransport = process.env.MON_TRANSPORT;
try {
  await Underpost.monitor.monitorReadyRunner(${JSON.stringify(DEPLOY_ID)}, ${JSON.stringify(ENV)}, ${JSON.stringify(
    TRAFFIC,
  )}, [], 'default', options);
  process.exit(0);
} catch (error) {
  console.log(error.message);
  process.exit(1);
}
`,
    );
  });

  afterAll(async () => {
    await stopInternalStatusServer();
    delete process.env.UNDERPOST_INTERNAL_PORT;
    if (prevPrefix === undefined) delete process.env.npm_config_prefix;
    else process.env.npm_config_prefix = prevPrefix;
    fs.removeSync(tmpPrefix);
  });

  beforeEach(() => {
    // Deploy in flight: app not yet reporting running.
    Underpost.state.set('container-status', INIT_STATUS);
    // start-container-status is unset (empty) — the readinessProbe
    // sees 503 until the start pipeline completes and stamps this key.
    Underpost.state.set('start-container-status', '');
  });

  let monitorOutput = '';
  const spawnMonitor = (overrides = {}) =>
    new Promise((resolve) => {
      const envVars = {
        PATH: `${fakeBinDir}:${process.env.PATH}`,
        UNDERPOST_STATE_FILE: stateFile,
        POD_NAME,
        npm_config_prefix: tmpPrefix,
        UNDERPOST_INTERNAL_PORT: String(INTERNAL_PORT),
        UNDERPOST_PF_LOCAL_PORT: String(INTERNAL_PORT),
        UNDERPOST_MONITOR_DELAY_MS: '100',
        UNDERPOST_MONITOR_MAX_ITERATIONS: '60',
        UNDERPOST_PF_ATTEMPTS: '3',
        FAKE_POD_READY: 'True',
        ...overrides,
      };
      const prefix = Object.entries(envVars)
        .map(([k, v]) => `${k}="${v}"`)
        .join(' ');
      shellExec(`${prefix} ${node} ${monitorScriptPath}`, {
        async: true,
        silent: true,
        disableLog: true,
        callback: (code, stdout) => {
          monitorOutput = `${stdout}`;
          resolve(code);
        },
      });
    });

  it('sandbox failure: a node whose CNI is down fails the pod with its node and cause', async () => {
    const code = await spawnMonitor({
      FAKE_SANDBOX_READY: 'False',
      FAKE_POD_READY: 'False',
      FAKE_SANDBOX_FAILURES: '6',
    });
    expect(code).to.equal(1);
    expect(monitorOutput).to.include(`Pod ${POD_NAME} cannot start on node worker-1: 6 sandbox failures`);
    expect(monitorOutput).to.include('no CNI configuration file');
  });

  it('pod failure: the error names the last log lines of the pod', async () => {
    const code = await spawnMonitor({ FAKE_POD_STATUS: 'Error', FAKE_POD_LOG: 'config: INSTANCE_CODE required' });
    expect(code).to.equal(1);
    expect(monitorOutput).to.include(`Pod ${POD_NAME} has error pod status: Error`);
    expect(monitorOutput).to.include(`The last 20 log lines of ${POD_NAME}:\nconfig: INSTANCE_CODE required`);
  });

  it('sandbox retries under the limit keep the monitor waiting', async () => {
    const code = await spawnMonitor({
      FAKE_SANDBOX_READY: 'False',
      FAKE_POD_READY: 'False',
      FAKE_SANDBOX_FAILURES: '5',
      UNDERPOST_MONITOR_MAX_ITERATIONS: '5',
    });
    expect(code).to.equal(1);
    expect(monitorOutput).not.to.include('cannot start');
  });

  it('success (default exec transport): both phases satisfied → monitor exits 0', async () => {
    Underpost.state.set('container-status', RUNNING_STATUS);
    // start-container-status not needed for monitor (reads container-status);
    // this test exercises the default exec transport path.
    const code = await spawnMonitor({ FAKE_POD_READY: 'True' });
    expect(code).to.equal(0);
  });

  it('success (opt-in http transport): both phases satisfied → monitor exits 0', async () => {
    Underpost.state.set('container-status', RUNNING_STATUS);
    Underpost.state.set('start-container-status', RUNNING_STATUS);
    const code = await spawnMonitor({ FAKE_POD_READY: 'True', MON_TRANSPORT: 'http' });
    expect(code).to.equal(0);
  });

  it('runtime failure: container-status=error → monitor exits 1', async () => {
    const monitorExit = spawnMonitor({ FAKE_POD_READY: 'True' });
    Underpost.state.set('container-status', 'error');
    expect(await monitorExit).to.equal(1);
  });

  it('readiness mismatch: runtime running but pod not Ready → never succeeds (exits 1)', async () => {
    // Phase 2 satisfied, Phase 1 not: success requires BOTH, so it must time out.
    Underpost.state.set('container-status', RUNNING_STATUS);
    // start-container-status is NOT set — the readinessProbe would fail,
    // but the monitor only checks container-status via exec/http transport.
    const code = await spawnMonitor({ FAKE_POD_READY: 'False', UNDERPOST_MONITOR_MAX_ITERATIONS: '4' });
    expect(code).to.equal(1);
  });

  it('transport failure (http): endpoint unreachable is never success (exits 1)', async () => {
    Underpost.state.set('container-status', RUNNING_STATUS);
    const code = await spawnMonitor({
      MON_TRANSPORT: 'http',
      UNDERPOST_INTERNAL_PORT: String(CLOSED_PORT),
      UNDERPOST_PF_LOCAL_PORT: String(CLOSED_PORT),
      UNDERPOST_MONITOR_MAX_ITERATIONS: '3',
    });
    expect(code).to.equal(1);
  });

  it('refused read: the monitor names the reason of the pod and never reads a status from it', async () => {
    Underpost.state.set('container-status', RUNNING_STATUS);
    const code = await spawnMonitor({
      FAKE_EXEC_REFUSAL: '[auth] state is not authorized: state.read',
      UNDERPOST_MONITOR_MAX_ITERATIONS: '2',
    });
    expect(code).to.equal(1);
    expect(monitorOutput).to.include('transport:[auth] state is not authorized: state.read (exit 3)');
    expect(monitorOutput).to.not.include('runtime_ready');
  });

  it('empty read: a pod that recorded no status yet is booting, not failed', async () => {
    Underpost.state.set('container-status', '');
    const code = await spawnMonitor({ UNDERPOST_MONITOR_MAX_ITERATIONS: '2' });
    expect(code).to.equal(1);
    expect(monitorOutput).to.include('transport:empty_status');
    expect(monitorOutput).to.include('timeout');
  });

  it('timeout: runtime stuck initializing → monitor exits 1', async () => {
    Underpost.state.set('container-status', INIT_STATUS);
    // start-container-status remains unset — readinessProbe returns 503
    // (correct, since the runtime is still initializing).
    const code = await spawnMonitor({ FAKE_POD_READY: 'True', UNDERPOST_MONITOR_MAX_ITERATIONS: '4' });
    expect(code).to.equal(1);
  });

  it('regression: advanced pod whose runtime status falls back → monitor exits 1', async () => {
    // Pod advances past build, then its reported status regresses (pod restart);
    // the monitor must treat this as a failure rather than wait it out.
    Underpost.state.set('container-status', INIT_STATUS);
    const monitorExit = spawnMonitor({ FAKE_POD_READY: 'False', UNDERPOST_MONITOR_MAX_ITERATIONS: '120' });
    await new Promise((r) => setTimeout(r, 1500));
    Underpost.state.set('container-status', BUILD_STATUS);
    expect(await monitorExit).to.equal(1);
  });

  it('readinessProbe: start-container-status set → returns 200 (probe passes)', async () => {
    Underpost.state.set('start-container-status', RUNNING_STATUS);
    const res = await fetch(`http://127.0.0.1:${INTERNAL_PORT}/_internal/ready`);
    expect(res.status).to.equal(200);
    const body = await res.json();
    expect(body.status).to.equal('running-deployment');
  });

  it('readinessProbe: start-container-status unset → returns 503 (probe fails)', async () => {
    // Unset from beforeEach re-stamp; clear it.
    Underpost.state.set('start-container-status', '');
    const res = await fetch(`http://127.0.0.1:${INTERNAL_PORT}/_internal/ready`);
    expect(res.status).to.equal(503);
  });

  // Custom instances (cyberia-*) gate on K8s Ready and read status via exec;
  // their runtime never stamps `running-deployment` (stays `initializing`).
  it('instance (kubernetes gate + exec): K8s Ready with initializing status → exits 0', async () => {
    Underpost.state.set('container-status', INIT_STATUS);
    const code = await spawnMonitor({ FAKE_POD_READY: 'True', MON_READY_GATE: 'kubernetes', MON_TRANSPORT: 'exec' });
    expect(code).to.equal(0);
  });

  it('instance (kubernetes gate + exec): container-status=error → exits 1', async () => {
    const monitorExit = spawnMonitor({ FAKE_POD_READY: 'True', MON_READY_GATE: 'kubernetes', MON_TRANSPORT: 'exec' });
    Underpost.state.set('container-status', 'error');
    expect(await monitorExit).to.equal(1);
  });
});
