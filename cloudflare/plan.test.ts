import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { hoursSetting } from './serverHours';

/** What the $5 Workers Paid plan includes each month, for the whole account. */
const PLAN = { memoryGiBHours: 25, diskGBHours: 200, storageGB: 10 };
/** Room for deploys, the payment reserve, backups and other projects. */
const SHARE = 0.9;

interface Environment {
  vars: { SERVER_HOURS_PER_MONTH: string; STORAGE_LIMIT_GB: string };
  containers: Array<{
    instance_type: { vcpu: number; memory_mib: number; disk_mb: number };
    max_instances: number;
  }>;
}

const config = JSON.parse(
  readFileSync('wrangler.jsonc', 'utf8').replace(/^\s*\/\/.*$/gm, '')
) as Environment & { env: Record<string, Environment> };
const environments = [config, ...Object.values(config.env)];

function total(use: (env: Environment, hours: number) => number): number {
  return environments.reduce(
    (sum, env) => sum + use(env, hoursSetting(env.vars.SERVER_HOURS_PER_MONTH)),
    0
  );
}

describe('the settings in wrangler.jsonc stay inside the $5 plan', () => {
  it('sets limits for every environment and runs one server in each', () => {
    for (const env of environments) {
      expect(Number(env.vars.SERVER_HOURS_PER_MONTH)).toBeGreaterThan(0);
      expect(Number(env.vars.STORAGE_LIMIT_GB)).toBeGreaterThan(0);
      expect(env.containers.map((container) => container.max_instances)).toEqual([1]);
    }
  });

  it('keeps server memory and disk under the allowance, together', () => {
    const memory = total((env, hours) => (env.containers[0].instance_type.memory_mib / 1024) * hours);
    const disk = total((env, hours) => (env.containers[0].instance_type.disk_mb / 1000) * hours);
    expect(memory).toBeLessThanOrEqual(PLAN.memoryGiBHours * SHARE);
    expect(disk).toBeLessThanOrEqual(PLAN.diskGBHours * SHARE);
  });

  it('keeps stored files under the allowance, together', () => {
    expect(total((env) => Number(env.vars.STORAGE_LIMIT_GB))).toBeLessThanOrEqual(
      PLAN.storageGB * SHARE
    );
  });

  it('gives each vCPU the 3 GiB of memory Cloudflare asks for', () => {
    for (const env of environments) {
      const { vcpu, memory_mib } = env.containers[0].instance_type;
      expect(memory_mib / 1024 / vcpu).toBeGreaterThanOrEqual(3);
    }
  });
});
