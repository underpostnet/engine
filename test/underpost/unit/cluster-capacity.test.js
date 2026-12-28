// `underpost cluster --info-capacity`: the allocatable CPU and memory of one node, from one read.

import { afterEach, describe, expect, it, vi } from 'vitest';
import Underpost from '../../../packages/underpost-cli/src/index.js';
import { shellHarness } from '../../support/shell-harness.js';
import { authorizeTestProcess } from '../support/authorized-process.js';

authorizeTestProcess();

const DESCRIBE = `Capacity:
  cpu:                16
  ephemeral-storage:  498876Mi
  memory:             15406724Ki
  pods:               110
Allocatable:
  cpu:                16
  ephemeral-storage:  470791Mi
  memory:             15304324Ki
  pods:               110
`;

describe('cluster --info-capacity', () => {
  let harness;
  afterEach(() => {
    harness.restore();
    vi.restoreAllMocks();
  });

  it('prints the allocatable CPU and memory of the named node, and changes nothing', async () => {
    harness = shellHarness([{ match: 'kubectl describe node worker-a', stdout: DESCRIBE }]);
    const table = vi.spyOn(console, 'table').mockImplementation(() => {});
    await Underpost.cluster.init('', { infoCapacity: true, nodeName: 'worker-a' });
    expect(table).toHaveBeenCalledWith({
      cpu: { value: 16000, unit: 'm' },
      memory: { value: 15304324, unit: 'Ki' },
    });
    expect(harness.calls).toHaveLength(1);
    expect(harness.calls[0]).toMatch(/^kubectl describe node worker-a /);
  });
});
