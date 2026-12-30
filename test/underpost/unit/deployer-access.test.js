import { describe, it, expect } from 'vitest';
import {
  DEPLOYER_ACCOUNTS,
  admissionPolicy,
  admissionProbes,
  canIChecks,
  deployerRole,
  matrixProblems,
  permissionMatrix,
  stagingAuditPolicy,
} from '../../../packages/underpost-cli/src/server/release/deployer-access.js';

const NS = 'dd-cyberia-production';
const DEPLOYER = `system:serviceaccount:${NS}:${DEPLOYER_ACCOUNTS.deploy}`;
const RECOVERY = `system:serviceaccount:${NS}:${DEPLOYER_ACCOUNTS.recover}`;

/** One audit event of a call. */
const event = ({ user = DEPLOYER, agent = 'underpost-deployer/deploy', verb = 'get', code = 200, ...ref }) =>
  JSON.stringify({
    kind: 'Event',
    stage: 'ResponseComplete',
    user: { username: user },
    userAgent: `${agent} kubectl/v1.31`,
    verb,
    objectRef: { apiGroup: '', namespace: NS, ...ref },
    responseStatus: { code },
  });

/** The audit log of a clean staging deploy and recover. */
const CLEAN = [
  event({ resource: 'deployments', apiGroup: 'apps', verb: 'get', code: 404 }),
  event({ resource: 'deployments', apiGroup: 'apps', verb: 'create', code: 201 }),
  event({ resource: 'deployments', apiGroup: 'apps', verb: 'patch' }),
  event({ resource: 'deployments', apiGroup: 'apps', verb: 'get' }),
  event({ resource: 'secrets', name: 'dd-cyberia-env', verb: 'get' }),
  event({ resource: 'services', verb: 'patch' }),
  event({
    user: RECOVERY,
    agent: 'underpost-deployer/recover',
    resource: 'deployments',
    apiGroup: 'apps',
    verb: 'patch',
  }),
  event({ user: 'system:serviceaccount:kube-system:replicaset-controller', resource: 'pods', verb: 'create' }),
  JSON.stringify({ kind: 'Event', stage: 'ResponseStarted', user: { username: DEPLOYER }, verb: 'watch' }),
].join('\n');

describe('the deployer permission matrix', () => {
  it('keeps the metadata of every request and no body', () => {
    expect(stagingAuditPolicy()).toEqual({
      apiVersion: 'audit.k8s.io/v1',
      kind: 'Policy',
      omitStages: ['RequestReceived'],
      rules: [{ level: 'Metadata' }],
    });
  });

  it('holds the calls of the deployer identities only, one entry per call shape, with counts and outcomes', () => {
    const matrix = permissionMatrix({ audit: CLEAN, namespace: NS });
    expect(matrix.unlabeled).toBe(0);
    expect(matrix.entries).toHaveLength(6);
    expect(matrix.entries).toContainEqual({
      identity: 'deploy',
      stage: 'deploy',
      group: 'apps',
      resource: 'deployments',
      subresource: '',
      namespace: NS,
      verb: 'get',
      name: '',
      count: 2,
      outcomes: [404, 200],
    });
    expect(matrix.entries.find(({ resource }) => resource === 'secrets')).toMatchObject({ name: 'dd-cyberia-env' });
    expect(matrixProblems(matrix, NS)).toEqual([]);
  });

  it('refuses each access the deployer never holds and each call it cannot account for', () => {
    const cases = [
      [{ resource: 'secrets', verb: 'list' }, 'lists Secrets'],
      [{ resource: 'secrets', name: 'x', verb: 'create' }, 'creates a Secret: RBAC binds no name to create'],
      [{ resource: 'rolebindings', apiGroup: 'rbac.authorization.k8s.io', verb: 'create' }, 'changes RBAC'],
      [{ resource: 'serviceaccounts', subresource: 'token', verb: 'create' }, 'requests a token'],
      [{ resource: 'serviceaccounts', verb: 'patch' }, 'changes a ServiceAccount'],
      [{ resource: 'pods', subresource: 'exec', verb: 'create' }, 'enters a pod'],
      [
        { resource: 'nodes', namespace: '', verb: 'patch' },
        'needs cluster scope: give it a separate reviewed identity',
      ],
      [
        { resource: 'validatingadmissionpolicies', apiGroup: 'admissionregistration.k8s.io', namespace: '' },
        'changes admission control',
      ],
      [{ resource: 'services', namespace: 'kube-system' }, `in kube-system, not ${NS}`],
      [{ resource: 'services', code: 403 }, 'denied on staging'],
      [{ resource: 'services', user: RECOVERY }, 'the deploy stage runs as recover'],
    ];
    for (const [call, problem] of cases) {
      const problems = matrixProblems(permissionMatrix({ audit: event(call), namespace: NS }), NS);
      expect(
        problems.some((text) => text.endsWith(problem)),
        `${problem}: ${problems.join('; ')}`,
      ).toBe(true);
    }
    const unlabeled = permissionMatrix({ audit: event({ resource: 'services', agent: 'kubectl' }), namespace: NS });
    expect(matrixProblems(unlabeled, NS)).toEqual(['1 deployer calls carry no underpost-deployer/<stage> user agent']);
    expect(matrixProblems(permissionMatrix({ audit: '', namespace: NS }), NS)).toEqual([
      'the audit log holds no deployer call',
    ]);
  });
});

describe('the deployer Role', () => {
  it('grants each stage exactly its observed calls, Secrets by name, bound to its own ServiceAccount', () => {
    const matrix = permissionMatrix({ audit: CLEAN, namespace: NS });
    const deploy = deployerRole(matrix, { namespace: NS, identity: 'deploy' });
    expect(deploy.role.rules).toEqual([
      { apiGroups: [''], resources: ['secrets'], verbs: ['get'], resourceNames: ['dd-cyberia-env'] },
      { apiGroups: [''], resources: ['services'], verbs: ['patch'] },
      { apiGroups: ['apps'], resources: ['deployments'], verbs: ['create', 'get', 'patch'] },
    ]);
    expect(deploy.roleBinding.subjects).toEqual([
      { kind: 'ServiceAccount', name: 'private-release-deployer', namespace: NS },
    ]);
    const recover = deployerRole(matrix, { namespace: NS, identity: 'recover' });
    expect(recover.role.metadata.name).toBe('private-release-recovery');
    expect(recover.role.rules).toEqual([{ apiGroups: ['apps'], resources: ['deployments'], verbs: ['patch'] }]);
  });

  it('checks each granted call as yes and each refused access as no', () => {
    const access = deployerRole(permissionMatrix({ audit: CLEAN, namespace: NS }), {
      namespace: NS,
      identity: 'deploy',
    });
    const checks = canIChecks(access, { namespace: NS, identity: 'deploy' });
    const as = ['--as', DEPLOYER];
    expect(checks).toContainEqual({
      args: ['auth', 'can-i', 'get', 'secrets/dd-cyberia-env', '-n', NS, ...as],
      expect: 'yes',
    });
    expect(checks).toContainEqual({
      args: ['auth', 'can-i', 'create', 'deployments.apps', '-n', NS, ...as],
      expect: 'yes',
    });
    for (const denied of [
      ['list', 'secrets', '-n', NS],
      ['get', 'secrets', '-n', 'kube-system'],
      ['create', 'rolebindings.rbac.authorization.k8s.io', '-n', NS],
      ['create', 'serviceaccounts/default', '-n', NS, '--subresource', 'token'],
      ['patch', 'nodes', '--all-namespaces'],
      ['create', 'namespaces', '--all-namespaces'],
      ['delete', 'validatingadmissionpolicies.admissionregistration.k8s.io', '--all-namespaces'],
      ['create', 'pods', '-n', NS, '--subresource', 'exec'],
    ])
      expect(checks).toContainEqual({ args: ['auth', 'can-i', ...denied, ...as], expect: 'no' });
    expect(checks.filter(({ expect: answer }) => answer === 'yes')).toHaveLength(5);
  });
});

describe('the admission policy of the deployment namespace', () => {
  it('binds to the namespace, denies, and names the allowed ServiceAccounts and Secrets only', () => {
    const { policy, binding } = admissionPolicy({
      namespace: NS,
      serviceAccounts: ['default', "x'] || true"],
      secrets: ['dd-cyberia-env'],
    });
    expect(policy.spec.failurePolicy).toBe('Fail');
    expect(binding.spec).toEqual({
      policyName: policy.metadata.name,
      validationActions: ['Deny'],
      matchResources: { namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': NS } } },
    });
    const expressions = policy.spec.validations.map(({ expression }) => expression).join('\n');
    expect(expressions).toContain("in ['default', 'xtrue']");
    expect(expressions).toContain("v.secret.secretName in ['dd-cyberia-env']");
    expect(expressions).toContain("c.image.matches('@sha256:[0-9a-f]{64}$')");
    for (const field of [
      'hostNetwork',
      'hostPID',
      'hostIPC',
      'hostPath',
      'privileged',
      'capabilities.add',
      'volumeDevices',
    ])
      expect(expressions, field).toContain(field);
  });

  it('probes one admitted pod and one denied pod per refused field', () => {
    const probes = admissionProbes({ namespace: NS, serviceAccounts: ['default'] });
    expect(probes.map(({ name, expect: answer }) => `${name}:${answer}`)).toEqual([
      'allowed:admit',
      'tag-image:deny',
      'service-account:deny',
      'secret-volume:deny',
      'secret-env:deny',
      'host-path:deny',
      'host-network:deny',
      'host-pid:deny',
      'host-ipc:deny',
      'privileged:deny',
      'capability:deny',
    ]);
    expect(probes[0].pod.spec).toMatchObject({ serviceAccountName: 'default', automountServiceAccountToken: false });
    expect(probes[0].pod.spec.containers[0].image).toMatch(/@sha256:0{64}$/);
  });
});
