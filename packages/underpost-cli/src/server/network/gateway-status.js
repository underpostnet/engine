/**
 * The data plane report of the Gateway API: the Gateways, their listeners, the policies and routes that the controller
 * rejected, the workloads behind the routes, the host listeners, and an HTTPS probe of each hostname. A probe that
 * fails is compared with the same request to its backend, without Envoy. It reads only.
 * @module packages/underpost-cli/src/server/network/gateway-status.js
 * @namespace GatewayStatus
 */

import { setTimeout as delay } from 'node:timers/promises';
import { loggerFactory } from '@underpostnet/runtime/logging';
import { shellExec } from '../runtime/process.js';
import { UNDERPOST_GATEWAY } from './underpost-gateway.js';
import Underpost from '../../index.js';

const logger = loggerFactory(import.meta);

/**
 * Waits for the Gateways to be Programmed, then reports the data plane and probes each hostname.
 * @param {object} [params]
 * @param {string[]} [params.hosts] - The hostnames to probe; every HTTPRoute hostname of the namespace when empty.
 * @param {object} [params.options] - The namespace options of the caller.
 * @returns {Promise<{programmed: boolean, servesHttps: boolean, dataPlane: string, services: string,
 *   hostListeners: string, probes: object[]}>}
 * @memberof GatewayStatus
 */
const inspectGateway = async ({ hosts: requested = [], options = {} } = {}) => {
  const namespace = Underpost.namespace.of('workloads', { options });
  const platform = Underpost.namespace.of('platform', { options });
  const dataPlaneNamespace = Underpost.namespace.of('envoyGateway', { options });
  const capture = (cmd) => shellExec(cmd, { stdout: true, silent: true, silentOnError: true })?.trim?.() || '';
  const captureAsRoot = (cmd) =>
    shellExec(cmd, {
      stdout: true,
      silent: true,
      silentOnError: true,
      privileged: 'reads the listeners, namespaces and firewall of the host',
    })?.trim?.() || '';

  const programmed = shellExec(`kubectl wait --for=condition=Programmed --timeout=180s gateway --all -n ${namespace}`, {
    silentOnError: true,
  });
  if (programmed?.code !== 0)
    logger.warn(
      '[gateway-status] Gateways are not Programmed. The listeners are not being served; ' +
        `check 'kubectl describe gateway -n ${namespace}' and the controller logs in ${dataPlaneNamespace}.`,
    );
  shellExec(`kubectl get gateway -n ${namespace} -o wide`, { silentOnError: true });

  // Per-listener truth. A Gateway reports Programmed while individual
  // listeners are rejected, so the aggregate condition hides exactly the
  // case where some hostnames serve and others do not. Prints each
  // listener's attached route count and any failing condition with its
  // reason — an unresolved TLS secret or a rejected listener names itself.
  const listenerStatus = capture(
    `kubectl get gateway -n ${namespace} -o jsonpath=` +
      `'{range .items[*]}{.metadata.name}{"  "}` +
      `{range .status.listeners[*]}{.name}=routes:{.attachedRoutes}` +
      `{range .conditions[?(@.status=="False")]}{" "}{.type}/{.reason}{end}{"  "}{end}{"\\n"}{end}'`,
  );
  logger.info('[gateway-status] Listeners (name=routes + failing conditions)\n' + (listenerStatus || '(none)'));

  // Envoy Gateway policies attach to a Gateway but configure the merged
  // listener, so two of them competing for the same listener is resolved by
  // rejecting one — and the rejection is recorded here, not on the Gateway.
  const policyStatus = capture(
    `kubectl get clienttrafficpolicy -n ${namespace} -o jsonpath=` +
      `'{range .items[*]}{.metadata.name}{range .status.ancestors[*]}` +
      `{range .conditions[?(@.status=="False")]}{"  "}{.type}/{.reason}: {.message}{end}{end}{"\\n"}{end}'`,
  );
  logger.info(
    '[gateway-status] ClientTrafficPolicies (failing conditions)\n' +
      (policyStatus
        .split('\n')
        .filter((line) => line.includes('  '))
        .join('\n') || '(none — all policies accepted)'),
  );

  // Envoy Gateway policies that fail to translate are not visible on the
  // Gateway or the route: the resource is admitted, its status carries the
  // rejection, and the xDS snapshot it belonged to can go with it — which
  // reads downstream as every hostname answering route_not_found.
  const backendPolicyStatus = capture(
    `kubectl get backendtrafficpolicy -n ${namespace} -o jsonpath=` +
      `'{range .items[*]}{.metadata.name}{range .status.ancestors[*]}` +
      `{range .conditions[?(@.status=="False")]}{"  "}{.type}/{.reason}: {.message}{end}{end}{"\n"}{end}' ` +
      `2>/dev/null`,
  );
  logger.info(
    '[gateway-status] BackendTrafficPolicies (failing conditions)\n' +
      (backendPolicyStatus
        .split('\n')
        .filter((line) => line.includes('  '))
        .join('\n') || '(none — all policies accepted)'),
  );

  // Route-level conditions. A rule that references something unresolvable
  // can cost the whole route, and then every path on that hostname answers
  // with a bare gateway 404 while the Gateway and its listeners stay green.
  const routeStatus = capture(
    `kubectl get httproute -n ${namespace} -o jsonpath=` +
      `'{range .items[*]}{.metadata.name}{range .status.parents[*]}` +
      `{range .conditions[?(@.status=="False")]}{"  "}{.type}/{.reason}: {.message}{end}{end}{"\\n"}{end}'`,
  )
    .split('\n')
    .filter((line) => line.includes('  '));
  logger.info(
    '[gateway-status] HTTPRoutes (failing conditions)\n' + (routeStatus.join('\n') || '(none — all routes accepted)'),
  );

  // The workloads the routes point at. A status code that moves between runs
  // (500 here, 404 there) is the application's, not the gateway's, and the
  // gateway config cannot explain it — restarts and unready containers can.
  const backends = capture(
    `kubectl get pods -n ${namespace} -o custom-columns=` +
      `'NAME:.metadata.name,READY:.status.containerStatuses[*].ready,RESTARTS:.status.containerStatuses[*].restartCount,STATUS:.status.phase'`,
  );
  logger.info('[gateway-status] Workloads behind the routes\n' + (backends || '(none)'));

  // A Programmed Gateway only means Envoy was provisioned — not that it is
  // reachable from this machine. Which of the two is false decides the fix,
  // so report the pod's network mode and container ports, the service type
  // and node ports, and what the host is actually listening on.
  const dataPlane = capture(
    `kubectl get pods -n ${dataPlaneNamespace} -o custom-columns=` +
      `'NAME:.metadata.name,HOST_NETWORK:.spec.hostNetwork,PORTS:.spec.containers[*].ports[*].containerPort'`,
  );
  const services = capture(
    `kubectl get svc -n ${dataPlaneNamespace} -o custom-columns=` +
      `'NAME:.metadata.name,TYPE:.spec.type,PORTS:.spec.ports[*].port,NODEPORTS:.spec.ports[*].nodePort,TARGETS:.spec.ports[*].targetPort'`,
  );
  logger.info('[gateway-status] Data plane\n' + dataPlane + '\n\n' + services);

  // Envoy creates its listener sockets only once the control plane has
  // pushed a config with routes attached, which lands a little after the
  // pod reports Ready. Polling that window is the difference between
  // "connection refused" and a working gateway, so wait for the socket
  // rather than sampling it once.
  const listenerFilter = `grep -E ':(80|443|10080|10443) '`;
  let hostListeners = '';
  for (let attempt = 0; attempt < 30; attempt++) {
    hostListeners = captureAsRoot(`ss -lntupH 2>/dev/null | ${listenerFilter}`);
    if (/:443\s/.test(hostListeners)) break;
    await delay(2000);
  }
  const servesHttps = /:443\s/.test(hostListeners);
  logger.info('[gateway-status] Host listeners on 80/443/10080/10443\n' + (hostListeners || '(none)'));

  if (!servesHttps) {
    logger.warn(
      '[gateway-status] Nothing is listening on this host port 443, so a browser reaching the ' +
        'hostnames through /etc/hosts gets "connection refused". Compare the two tables above: ' +
        'HOST_NETWORK=false means the pod is on the pod network (only the ClusterIP/NodePort is ' +
        'reachable); HOST_NETWORK=true with PORTS 10080/10443 means the privileged-port remap is ' +
        'still active. Until it is resolved, forward the merged service to expose it locally:\n' +
        `  kubectl port-forward -n ${dataPlaneNamespace} svc/<envoy-service> 443:443 80:80 --address 127.0.0.1`,
    );
    return { programmed: programmed?.code === 0, servesHttps, dataPlane, services, hostListeners, probes: [] };
  }

  // An open socket still is not proof the hostname routes anywhere. Probe
  // each Gateway hostname exactly as the browser would — through /etc/hosts,
  // validating the certificate against the trust store `packages/underpost-cli/scripts/ssl.sh`
  // populated — so the workflow ends on an observed response, not an
  // inference. Each host is probed twice: over loopback, and pinned to the
  // node IP. The two answers separate a loopback-specific block from a data
  // plane that is not reachable at all.
  const nodeIp = capture(
    `kubectl get node -o jsonpath='{.items[0].status.addresses[?(@.type=="InternalIP")].address}'`,
  );
  // The `server` header is reported alongside the status because the code
  // alone cannot say who produced it: `500 (envoy)` is a gateway or upstream
  // failure, while `500` from the workload's own server is an application
  // error, and the two lead to completely different fixes.
  const probeUrl = (url, resolveArgs = '') => {
    const raw = capture(
      `curl -sS -o /dev/null -D - -w 'HTTP_CODE=%{http_code}' --max-time 10 ${resolveArgs}${url} 2>&1 | tr -d '\\r'`,
    );
    const status = /HTTP_CODE=([0-9]{3})/.exec(raw)?.[1];
    if (!status) return raw.split('\n').find((line) => line.startsWith('curl:')) || 'no-response';
    const server = /^server:\s*(.+)$/im.exec(raw)?.[1]?.trim();
    return server ? `${status} (${server})` : status;
  };
  const probe = (host, resolveTo) =>
    probeUrl(`https://${host}`, resolveTo ? `--resolve ${host}:443:${resolveTo} ` : '');
  // Port 80 is the same Envoy process, same host, same listener set — only
  // the port differs. It separates "this gateway is unreachable" from
  // "something specifically rejects 443".
  const probeHttp = (host) => probeUrl(`http://${host}`);
  // curl writes `000` when it never got a response, so a bare three-digit
  // match would read a failed connection as success.
  const answered = (status) => /^[1-5][0-9]{2}\b/.test(status);
  // The routes, not the listeners, are where the hostnames live: a
  // consolidated Gateway serves every hostname from one hostname-less
  // listener and picks the certificate by SNI, so reading the listeners
  // would leave nothing to probe.
  const hosts = [
    ...new Set(
      (requested.length
        ? requested
        : capture(`kubectl get httproute -n ${namespace} -o jsonpath='{.items[*].spec.hostnames[*]}'`).split(/\s+/)
      )
        .map((host) => host.trim())
        .filter(Boolean),
    ),
  ];
  const probes = hosts.map((host) => ({
    host,
    http: probeHttp(host),
    loopback: probe(host),
    ...(nodeIp ? { nodeIp: probe(host, nodeIp) } : {}),
  }));
  logger.info('[gateway-status] HTTPS probe', { nodeIp: nodeIp || '(unknown)', probes });

  // A gateway answer alone cannot say whether the gateway or the workload
  // produced the code: Envoy relays an upstream response unchanged. So when
  // a hostname fails, ask its backend the *same* question from inside the
  // cluster, bypassing Envoy.
  //
  // Same question is the whole point: these workloads route by virtual host,
  // so a probe carrying `Host: <service-name>` exercises a different branch
  // than the browser did and its answer means nothing. Each probe therefore
  // replays the route it came from — the Gateway hostname, the rule path,
  // and the rewrite the rule would have applied — against the rule's own
  // backend. Only then do the two columns compare.
  const failing = probes.filter((entry) => /^[45]/.test(entry.loopback) || /^[45]/.test(entry.http));
  if (failing.length > 0) {
    const routes = JSON.parse(capture(`kubectl get httproute -n ${namespace} -o json`) || '{"items":[]}').items.filter(
      (route) => failing.some((entry) => route.spec?.hostnames?.includes(entry.host)),
    );
    // Exec into the static utility rather than spawning a probe pod: it is
    // installed with the gateway stack in the platform namespace, and its
    // BusyBox shell already carries wget — no image pull, no pod churn.
    const probePod = capture(
      `kubectl get pods -n ${platform} -l app=${UNDERPOST_GATEWAY.name} -o jsonpath='{.items[0].metadata.name}'`,
    );
    if (!probePod || routes.length === 0) {
      logger.warn(
        '[gateway-status] Cannot probe backends directly: ' +
          (probePod ? 'no HTTPRoute matched a failing hostname' : `no ${UNDERPOST_GATEWAY.name} pod in ${platform}`),
      );
    } else {
      const backendProbes = [];
      for (const route of routes) {
        const host = route.spec.hostnames[0];
        for (const rule of route.spec.rules || []) {
          const backend = (rule.backendRefs || [])[0];
          if (!backend) continue;
          const match = rule.matches?.[0]?.path?.value || '/';
          const rewrite = (rule.filters || []).find((filter) => filter.type === 'URLRewrite')?.urlRewrite?.path;
          const target =
            rewrite?.type === 'ReplaceFullPath'
              ? rewrite.replaceFullPath
              : rewrite?.type === 'ReplacePrefixMatch'
                ? rewrite.replacePrefixMatch
                : match;
          const upstream = Underpost.namespace.serviceFqdn({
            service: backend.name,
            namespace: backend.namespace || namespace,
            port: backend.port,
            options,
          });
          const raw = capture(
            `kubectl exec -n ${platform} ${probePod} -- wget -S -O /dev/null -T 5 ` +
              `--header 'Host: ${host}' http://${upstream}${target} 2>&1 || true`,
          );
          const code = /HTTP\/[0-9.]+\s+([0-9]{3})/.exec(raw)?.[1];
          const failure = raw.split('\n').find((line) => line.includes('wget:'));
          backendProbes.push({
            request: `${host}${match}`,
            backend: `${backend.name}:${backend.port}${target}`,
            direct: code || failure?.trim() || 'no-response',
            gateway: failing.find((entry) => entry.host === host)?.http,
          });
        }
      }
      logger.info('[gateway-status] Backend probe (same Host and path, bypassing Envoy)', { backendProbes });
      // Only the rule the browser actually hit is comparable, so judge on
      // the root rule rather than on every rule of the route.
      // The gateway answer carries the `server` header (`502 (nginx)`), the
      // direct one is the bare code: compared as strings, every relayed status
      // read as a routing fault, and the data plane log was dumped on a healthy
      // edge whose only problem was an absent workload.
      const statusCode = (answer) => /^([0-9]{3})/.exec(`${answer ?? ''}`)?.[1];
      const rootProbes = backendProbes.filter((entry) => entry.request.endsWith('/'));
      const appFault = rootProbes.filter(
        (entry) => statusCode(entry.direct) && statusCode(entry.direct) === statusCode(entry.gateway),
      );
      const gatewayFault = rootProbes.filter(
        (entry) => statusCode(entry.direct) && statusCode(entry.direct) !== statusCode(entry.gateway),
      );
      if (gatewayFault.length > 0) {
        logger.warn(
          '[gateway-status] These backends answer differently without Envoy in the path, so the gateway is ' +
            'not relaying the workload response — the routing layer is the fault:\n  ' +
            gatewayFault
              .map((entry) => `${entry.request} -> backend ${entry.direct}, gateway ${entry.gateway}`)
              .join('\n  '),
        );
        // The access log is the only artifact that says *why*. Its
        // response_flags column separates an Envoy local reply (NR no route,
        // UF upstream connect failure, UH no healthy upstream, DPE protocol
        // error) from a relayed upstream status, which no amount of probing
        // from outside can distinguish.
        // Selector, not owning-gateway labels: under `mergeGateways` the data
        // plane belongs to the GatewayClass, so per-Gateway labels are absent
        // and a selector built from them silently matches nothing.
        const dataPlaneLog = capture(
          `kubectl logs -n ${dataPlaneNamespace} ` +
            `-l app.kubernetes.io/name=envoy,app.kubernetes.io/component=proxy ` +
            `-c envoy --tail=60 --prefix 2>/dev/null | tail -60`,
        );
        logger.info(
          '[gateway-status] Data plane access log (response_flags names the reason)\n' +
            (dataPlaneLog || `(none — check: kubectl get pods -n ${dataPlaneNamespace} --show-labels)`),
        );
        // A translation the control plane rejected after admitting the
        // resource surfaces only here, never on the object's own status.
        const controlPlaneLog = capture(
          `kubectl logs -n ${dataPlaneNamespace} deployment/envoy-gateway --tail=40 2>/dev/null ` +
            `| grep -Ei 'error|warn|reject|invalid' | tail -20`,
        );
        logger.info('[gateway-status] Control plane errors\n' + (controlPlaneLog || '(none in the last 40 lines)'));
      }
      if (appFault.length > 0)
        logger.warn(
          '[gateway-status] These backends return the same code without Envoy in the path, so the gateway is ' +
            'relaying an application response — the routing layer is not the fault:\n  ' +
            appFault.map((entry) => `${entry.request} -> ${entry.direct}`).join('\n  ') +
            `\n  Read the workload log: kubectl logs -n ${namespace} <pod>`,
        );
    }
  }

  const unreachable = probes.filter((entry) => !answered(entry.loopback));
  if (unreachable.length > 0) {
    // Narrow it here rather than leaving the operator with a bare refusal.
    // A socket bound on 0.0.0.0 that resets a loopback connection is either
    // not in this network namespace, or something is rejecting the packet.
    const listenerPid = /pid=(\d+)/.exec(hostListeners)?.[1];
    const hostNetns = captureAsRoot(`readlink /proc/1/ns/net`);
    const listenerNetns = listenerPid ? captureAsRoot(`readlink /proc/${listenerPid}/ns/net`) : '';
    // Anything that can answer a SYN with ICMP port-unreachable, from either
    // rule engine. firewalld on RHEL 9 keeps its rules in its own `inet
    // firewalld` nftables table, which `iptables-save` cannot see at all —
    // grepping only iptables hides half the packet path.
    const rejectRules = captureAsRoot(
      `iptables-save 2>/dev/null | grep -E '(REJECT|DROP)' | grep -E '(dport|dpt:) ?(443|https)\\b' | head -20`,
    );
    const nftRules = captureAsRoot(
      `nft list ruleset 2>/dev/null | grep -nE '(dport|ports) .*(443|https)|reject' | head -20`,
    );
    // A hostPort claim outranks any process listening on the node: the CNI
    // plugin DNATs the port to the claiming pod first, so the packet never
    // reaches the gateway. This is the one failure that leaves every other
    // signal green.
    const hostPortHijack = captureAsRoot(
      `nft list ruleset 2>/dev/null | grep -E 'dport (80|443)\\b.*dnat to' | head -5`,
    );
    const hostPortClaims = capture(
      `kubectl get daemonset,deployment -A ` +
        `-o jsonpath='{range .items[*]}{.metadata.namespace}/{.metadata.name}={.spec.template.spec.containers[*].ports[*].hostPort}{"\\n"}{end}'`,
    )
      .split('\n')
      .filter((line) => /=.*\b(80|443)\b/.test(line));
    logger.warn(`[gateway-status] ${unreachable.length}/${probes.length} hostnames did not answer over HTTPS`, {
      listenerPid: listenerPid || '(unknown)',
      hostNetns: hostNetns || '(unknown)',
      listenerNetns: listenerNetns || '(unknown)',
      sameNetworkNamespace: !!hostNetns && hostNetns === listenerNetns,
      nodeIpReachable: probes.some((entry) => answered(entry.nodeIp)),
      endpointlessServices: capture(
        `kubectl get svc -A -o jsonpath=` + `'{range .items[*]}{.metadata.namespace}/{.metadata.name} {end}'`,
      )
        .split(/\s+/)
        .filter(Boolean)
        .filter((ref) => {
          const [ns, name] = ref.split('/');
          return !capture(
            `kubectl get endpointslice -n ${ns} -l kubernetes.io/service-name=${name} ` +
              `-o jsonpath='{.items[*].endpoints[*].addresses[*]}'`,
          ).trim();
        }),
      httpReachable: probes.some((entry) => answered(entry.http)),
      hostPortHijack: hostPortHijack || '(none)',
      hostPortClaims: hostPortClaims.length > 0 ? hostPortClaims : '(none)',
      rejectRules: rejectRules || '(none matching 443 in iptables)',
      nftRules: nftRules || '(none matching 443 in nftables)',
    });
    logger.warn(
      '[gateway-status] Read it as: hostPortHijack non-empty → another workload reserved host port ' +
        '80/443 and the CNI DNATs those ports to it before the gateway can see them; hostPortClaims ' +
        'names the owner, and only one ingress stack can hold them. httpReachable=true → the same Envoy ' +
        'answers on 80, so only 443 is rejected. sameNetworkNamespace=false → the listener is not on ' +
        'this host despite hostNetwork. endpointlessServices naming a Service that publishes 80/443 → ' +
        'kube-proxy REJECTs those ports on its behalf; delete it.',
    );
  }

  return { programmed: programmed?.code === 0, servesHttps, dataPlane, services, hostListeners, probes };
};

export { inspectGateway };
