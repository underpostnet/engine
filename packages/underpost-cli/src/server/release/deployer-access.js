/**
 * The Kubernetes access of the private-release deployer, derived from staging evidence and never assumed: the audit
 * policy of the staging cluster, the permission matrix of the deployer calls in its audit log, the namespaced Role and
 * RoleBinding of that matrix, the admission policy that bounds the pod specs of the namespace, and the `kubectl auth
 * can-i` checks and admission probes that prove the result. The registry refuses `private-release.deploy` and
 * `private-release.recover` until this evidence passes on staging.
 * @module packages/underpost-cli/src/server/release/deployer-access.js
 * @namespace DeployerAccess
 */

/** The ServiceAccount of each deployer stage: deploy and recover have separate identities. */
const DEPLOYER_ACCOUNTS = Object.freeze({ deploy: 'private-release-deployer', recover: 'private-release-recovery' });

/** The user agent of a deployer call names its stage: `underpost-deployer/<stage>`. */
const STAGE_AGENT = /\bunderpost-deployer\/(deploy|recover)\b/;

/** The API groups and resources the deployer never holds, with the reason. Cluster scope is refused apart. */
const REFUSED = Object.freeze([
  [({ group }) => group === 'rbac.authorization.k8s.io', 'changes RBAC'],
  [({ group }) => group === 'apiextensions.k8s.io', 'changes a CRD'],
  [({ group }) => group === 'admissionregistration.k8s.io', 'changes admission control'],
  [({ group }) => ['authentication.k8s.io', 'certificates.k8s.io'].includes(group), 'manages credentials'],
  [({ resource, subresource }) => resource === 'serviceaccounts' && subresource === 'token', 'requests a token'],
  [
    ({ resource, verb }) => resource === 'serviceaccounts' && !['get', 'list', 'watch'].includes(verb),
    'changes a ServiceAccount',
  ],
  [
    ({ resource, verb }) => resource === 'secrets' && ['list', 'watch', 'deletecollection'].includes(verb),
    'lists Secrets',
  ],
  [
    ({ resource, verb }) => resource === 'secrets' && verb === 'create',
    'creates a Secret: RBAC binds no name to create',
  ],
  [({ resource, name }) => resource === 'secrets' && !name, 'reads a Secret it does not name'],
  [
    ({ resource, subresource }) =>
      resource === 'pods' && ['exec', 'attach', 'portforward', 'proxy'].includes(subresource),
    'enters a pod',
  ],
  [({ namespace }) => !namespace, 'needs cluster scope: give it a separate reviewed identity'],
]);

/**
 * The audit policy of the staging cluster: metadata only, so no request or response body, Secret value or token
 * reaches the log.
 * @returns {object}
 * @memberof DeployerAccess
 */
const stagingAuditPolicy = () => ({
  apiVersion: 'audit.k8s.io/v1',
  kind: 'Policy',
  omitStages: ['RequestReceived'],
  rules: [{ level: 'Metadata' }],
});

/**
 * The calls of the deployer identities in an audit log, one entry per identity, stage, resource, namespace and verb,
 * with the count, the outcomes and the names of the Secrets it touched. Other users are controller noise.
 * @param {{audit: string, namespace: string}} params - `audit`: the JSON lines of the staging audit log.
 * @returns {{entries: object[], unlabeled: number}}
 * @memberof DeployerAccess
 */
const permissionMatrix = ({ audit, namespace }) => {
  const users = Object.fromEntries(
    Object.entries(DEPLOYER_ACCOUNTS).map(([stage, account]) => [
      `system:serviceaccount:${namespace}:${account}`,
      stage,
    ]),
  );
  const entries = new Map();
  let unlabeled = 0;
  for (const line of `${audit}`.split('\n')) {
    if (!line.trim()) continue;
    const event = JSON.parse(line);
    const identity = users[event.user?.username];
    if (!identity || event.stage !== 'ResponseComplete' || !event.objectRef) continue;
    const stage = STAGE_AGENT.exec(event.userAgent ?? '')?.[1] ?? '';
    if (!stage) unlabeled += 1;
    const call = {
      identity,
      stage,
      group: event.objectRef.apiGroup ?? '',
      resource: event.objectRef.resource,
      subresource: event.objectRef.subresource ?? '',
      namespace: event.objectRef.namespace ?? '',
      verb: event.verb,
      name: event.objectRef.resource === 'secrets' ? (event.objectRef.name ?? '') : '',
    };
    const key = JSON.stringify(call);
    const entry = entries.get(key) ?? { ...call, count: 0, outcomes: [] };
    entry.count += 1;
    const code = event.responseStatus?.code ?? 0;
    if (!entry.outcomes.includes(code)) entry.outcomes.push(code);
    entries.set(key, entry);
  }
  return { entries: [...entries.values()], unlabeled };
};

/**
 * What stops the matrix from becoming a Role: a call with no stage label, a stage that is not its identity, a call in
 * another namespace, a refused resource or verb, and a call the API denied.
 * @param {{entries: object[], unlabeled: number}} matrix
 * @param {string} namespace
 * @returns {string[]}
 * @memberof DeployerAccess
 */
const matrixProblems = ({ entries, unlabeled }, namespace) => {
  const problems = [];
  if (unlabeled) problems.push(`${unlabeled} deployer calls carry no underpost-deployer/<stage> user agent`);
  if (!entries.length) problems.push('the audit log holds no deployer call');
  for (const entry of entries) {
    const at = `${entry.identity} ${entry.verb} ${entry.group || 'core'}/${entry.resource}${entry.subresource ? `/${entry.subresource}` : ''}${entry.name ? ` ${entry.name}` : ''}`;
    if (entry.stage && entry.stage !== entry.identity)
      problems.push(`${at}: the ${entry.stage} stage runs as ${entry.identity}`);
    if (entry.namespace && entry.namespace !== namespace)
      problems.push(`${at}: in ${entry.namespace}, not ${namespace}`);
    for (const [refused, reason] of REFUSED) if (refused(entry)) problems.push(`${at}: ${reason}`);
    if (entry.outcomes.some((code) => code === 401 || code === 403)) problems.push(`${at}: denied on staging`);
  }
  return [...new Set(problems)];
};

/**
 * The Role and RoleBinding of one deployer identity: exactly the calls the matrix holds, Secrets by name.
 * @param {{entries: object[]}} matrix
 * @param {{namespace: string, identity: 'deploy'|'recover'}} params
 * @returns {{role: object, roleBinding: object}}
 * @memberof DeployerAccess
 */
const deployerRole = ({ entries }, { namespace, identity }) => {
  const account = DEPLOYER_ACCOUNTS[identity];
  const rules = new Map();
  for (const entry of entries.filter((candidate) => candidate.identity === identity)) {
    const resource = entry.subresource ? `${entry.resource}/${entry.subresource}` : entry.resource;
    const key = `${entry.group}|${resource}`;
    const rule = rules.get(key) ?? { apiGroups: [entry.group], resources: [resource], verbs: [], names: [] };
    if (!rule.verbs.includes(entry.verb)) rule.verbs.push(entry.verb);
    if (entry.name && !rule.names.includes(entry.name)) rule.names.push(entry.name);
    rules.set(key, rule);
  }
  const metadata = { name: account, namespace, labels: { 'app.kubernetes.io/managed-by': 'underpost' } };
  return {
    role: {
      apiVersion: 'rbac.authorization.k8s.io/v1',
      kind: 'Role',
      metadata,
      rules: [...rules.values()]
        .sort((a, b) => `${a.apiGroups[0]}/${a.resources[0]}`.localeCompare(`${b.apiGroups[0]}/${b.resources[0]}`))
        .map(({ names, ...rule }) => ({
          ...rule,
          verbs: rule.verbs.sort(),
          ...(names.length ? { resourceNames: names.sort() } : {}),
        })),
    },
    roleBinding: {
      apiVersion: 'rbac.authorization.k8s.io/v1',
      kind: 'RoleBinding',
      metadata,
      roleRef: { apiGroup: 'rbac.authorization.k8s.io', kind: 'Role', name: account },
      subjects: [{ kind: 'ServiceAccount', name: account, namespace }],
    },
  };
};

/** A CEL list literal of strings. */
const celList = (values) => `[${values.map((value) => `'${`${value}`.replace(/[^A-Za-z0-9._-]/g, '')}'`).join(', ')}]`;

/**
 * The admission policy of the deployment namespace: every pod spec it admits pins each image by digest, runs as an
 * allowed ServiceAccount, mounts only allowed Secrets, and holds no privileged mode, host namespace, hostPath, host
 * device or added capability. RBAC cannot bound the fields of an object; this policy does.
 * @param {{namespace: string, serviceAccounts: string[], secrets: string[]}} params
 * @returns {{policy: object, binding: object}}
 * @memberof DeployerAccess
 */
const admissionPolicy = ({ namespace, serviceAccounts, secrets }) => {
  const name = `underpost-release-${namespace}`.slice(0, 63);
  const has = (path) => `has(${path}) && ${path}`;
  return {
    policy: {
      apiVersion: 'admissionregistration.k8s.io/v1',
      kind: 'ValidatingAdmissionPolicy',
      metadata: { name },
      spec: {
        failurePolicy: 'Fail',
        matchConstraints: {
          resourceRules: [
            { apiGroups: [''], apiVersions: ['v1'], operations: ['CREATE', 'UPDATE'], resources: ['pods'] },
            {
              apiGroups: ['apps'],
              apiVersions: ['v1'],
              operations: ['CREATE', 'UPDATE'],
              resources: ['deployments', 'statefulsets', 'daemonsets', 'replicasets'],
            },
            {
              apiGroups: ['batch'],
              apiVersions: ['v1'],
              operations: ['CREATE', 'UPDATE'],
              resources: ['jobs', 'cronjobs'],
            },
          ],
        },
        variables: [
          {
            name: 'spec',
            expression:
              "object.kind == 'Pod' ? object.spec : object.kind == 'CronJob' ? " +
              'object.spec.jobTemplate.spec.template.spec : object.spec.template.spec',
          },
          {
            name: 'containers',
            expression:
              'variables.spec.containers + (has(variables.spec.initContainers) ? variables.spec.initContainers : [])',
          },
          { name: 'volumes', expression: 'has(variables.spec.volumes) ? variables.spec.volumes : []' },
        ],
        validations: [
          {
            expression: "variables.containers.all(c, c.image.matches('@sha256:[0-9a-f]{64}$'))",
            message: 'every image is pinned by digest',
          },
          {
            expression: `(has(variables.spec.serviceAccountName) ? variables.spec.serviceAccountName : 'default') in ${celList(serviceAccounts)}`,
            message: `the ServiceAccount is one of ${serviceAccounts.join(', ')}`,
          },
          {
            expression: `!(${has('variables.spec.hostNetwork')}) && !(${has('variables.spec.hostPID')}) && !(${has('variables.spec.hostIPC')})`,
            message: 'no host namespace',
          },
          { expression: 'variables.volumes.all(v, !has(v.hostPath))', message: 'no hostPath volume' },
          {
            expression: `variables.volumes.all(v, !has(v.secret) || v.secret.secretName in ${celList(secrets)})`,
            message: `a Secret volume is one of ${secrets.join(', ') || '(none)'}`,
          },
          {
            expression:
              `variables.containers.all(c, (!has(c.envFrom) || c.envFrom.all(e, !has(e.secretRef) || e.secretRef.name in ${celList(secrets)})) && ` +
              `(!has(c.env) || c.env.all(e, !has(e.valueFrom) || !has(e.valueFrom.secretKeyRef) || e.valueFrom.secretKeyRef.name in ${celList(secrets)})))`,
            message: `a Secret reference is one of ${secrets.join(', ') || '(none)'}`,
          },
          {
            expression:
              'variables.containers.all(c, !has(c.securityContext) || (' +
              `!(${has('c.securityContext.privileged')}) && ` +
              `!(${has('c.securityContext.allowPrivilegeEscalation')}) && ` +
              '(!has(c.securityContext.capabilities) || !has(c.securityContext.capabilities.add) || ' +
              'size(c.securityContext.capabilities.add) == 0)))',
            message: 'no privileged mode, privilege escalation or added capability',
          },
          {
            expression: 'variables.containers.all(c, !has(c.volumeDevices) || size(c.volumeDevices) == 0)',
            message: 'no host device',
          },
        ],
      },
    },
    binding: {
      apiVersion: 'admissionregistration.k8s.io/v1',
      kind: 'ValidatingAdmissionPolicyBinding',
      metadata: { name },
      spec: {
        policyName: name,
        validationActions: ['Deny'],
        matchResources: {
          namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': namespace } },
        },
      },
    },
  };
};

/**
 * The `kubectl auth can-i` checks of one deployer identity: each rule of its Role answers yes, and each refused
 * access answers no.
 * @param {{role: object}} access - {@link deployerRole}.
 * @param {{namespace: string, identity: 'deploy'|'recover'}} params
 * @returns {Array<{args: string[], expect: 'yes'|'no'}>}
 * @memberof DeployerAccess
 */
const canIChecks = ({ role }, { namespace, identity }) => {
  const as = ['--as', `system:serviceaccount:${namespace}:${DEPLOYER_ACCOUNTS[identity]}`];
  const check = (verb, resource, expect, scope = ['-n', namespace]) => ({
    args: ['auth', 'can-i', verb, resource, ...scope, ...as],
    expect,
  });
  const granted = role.rules.flatMap(({ apiGroups: [group], resources: [resource], verbs, resourceNames }) =>
    verbs.map((verb) => {
      const [base, sub] = resource.split('/');
      const target = `${base}${group ? `.${group}` : ''}${resourceNames ? `/${resourceNames[0]}` : ''}`;
      return check(verb, target, 'yes', ['-n', namespace, ...(sub ? ['--subresource', sub] : [])]);
    }),
  );
  const cluster = ['--all-namespaces'];
  return [
    ...granted,
    check('list', 'secrets', 'no'),
    check('watch', 'secrets', 'no'),
    check('get', 'secrets', 'no', ['-n', 'kube-system']),
    ...['serviceaccounts', 'roles.rbac.authorization.k8s.io', 'rolebindings.rbac.authorization.k8s.io'].flatMap(
      (resource) => ['create', 'patch', 'delete'].map((verb) => check(verb, resource, 'no')),
    ),
    check('create', 'serviceaccounts/default', 'no', ['-n', namespace, '--subresource', 'token']),
    ...[
      'clusterroles.rbac.authorization.k8s.io',
      'clusterrolebindings.rbac.authorization.k8s.io',
      'nodes',
      'namespaces',
      'customresourcedefinitions.apiextensions.k8s.io',
      'storageclasses.storage.k8s.io',
      'validatingadmissionpolicies.admissionregistration.k8s.io',
      'validatingadmissionpolicybindings.admissionregistration.k8s.io',
      'validatingwebhookconfigurations.admissionregistration.k8s.io',
      'mutatingwebhookconfigurations.admissionregistration.k8s.io',
    ].flatMap((resource) => ['create', 'patch', 'delete'].map((verb) => check(verb, resource, 'no', cluster))),
    ...['exec', 'attach', 'portforward'].map((sub) =>
      check('create', 'pods', 'no', ['-n', namespace, '--subresource', sub]),
    ),
    check('create', 'pods', 'no', ['-n', 'kube-system']),
  ];
};

/** The image of an admission probe: a server-side dry run pulls nothing. */
const PROBE_IMAGE = `localhost/underpost-probe@sha256:${'0'.repeat(64)}`;

/**
 * The pods of a server-side dry run against the admission policy: one it admits, then one it denies per refused field.
 * @param {{namespace: string, serviceAccounts: string[]}} params
 * @returns {Array<{name: string, expect: 'admit'|'deny', pod: object}>}
 * @memberof DeployerAccess
 */
const admissionProbes = ({ namespace, serviceAccounts }) => {
  const image = PROBE_IMAGE;
  const pod = (name, spec = {}, container = {}) => ({
    name,
    expect: name === 'allowed' ? 'admit' : 'deny',
    pod: {
      apiVersion: 'v1',
      kind: 'Pod',
      metadata: { name: `underpost-probe-${name}`, namespace },
      spec: {
        serviceAccountName: serviceAccounts[0],
        automountServiceAccountToken: false,
        containers: [{ name: 'probe', image, ...container }],
        ...spec,
      },
    },
  });
  return [
    pod('allowed'),
    pod('tag-image', {}, { image: 'localhost/underpost-probe:latest' }),
    pod('service-account', { serviceAccountName: 'underpost-probe-unapproved' }),
    pod('secret-volume', { volumes: [{ name: 's', secret: { secretName: 'underpost-probe-unapproved' } }] }),
    pod('secret-env', {}, { envFrom: [{ secretRef: { name: 'underpost-probe-unapproved' } }] }),
    pod('host-path', { volumes: [{ name: 'h', hostPath: { path: '/' } }] }),
    pod('host-network', { hostNetwork: true }),
    pod('host-pid', { hostPID: true }),
    pod('host-ipc', { hostIPC: true }),
    pod('privileged', {}, { securityContext: { privileged: true } }),
    pod('capability', {}, { securityContext: { capabilities: { add: ['NET_ADMIN'] } } }),
  ];
};

export {
  DEPLOYER_ACCOUNTS,
  admissionPolicy,
  admissionProbes,
  canIChecks,
  deployerRole,
  matrixProblems,
  permissionMatrix,
  stagingAuditPolicy,
};
