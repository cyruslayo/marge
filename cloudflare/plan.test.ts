import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { hoursSetting } from './serverHours';

/** What the $5 Workers Paid plan includes each month, for the whole account. */
const PLAN = { memoryGiBHours: 25, diskGBHours: 200, storageGB: 10 };
/** Room for deploys, the payment reserve, backups and other projects. */
const SHARE = 0.9;

/** Cloudflare's named sizes that a Marge server could use. It refuses custom ones under 1 vCPU. */
const SIZES: Record<string, { memoryGiB: number; diskGB: number }> = {
  basic: { memoryGiB: 1, diskGB: 4 },
  'standard-1': { memoryGiB: 4, diskGB: 8 },
};

interface Environment {
  vars: { SERVER_HOURS_PER_MONTH: string; STORAGE_LIMIT_GB: string };
  containers: Array<{
    instance_type: string;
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
    const memory = total((env, hours) => SIZES[env.containers[0].instance_type].memoryGiB * hours);
    const disk = total((env, hours) => SIZES[env.containers[0].instance_type].diskGB * hours);
    expect(memory).toBeLessThanOrEqual(PLAN.memoryGiBHours * SHARE);
    expect(disk).toBeLessThanOrEqual(PLAN.diskGBHours * SHARE);
  });

  it('keeps stored files under the allowance, together', () => {
    expect(total((env) => Number(env.vars.STORAGE_LIMIT_GB))).toBeLessThanOrEqual(
      PLAN.storageGB * SHARE
    );
  });

  it('uses a server size Cloudflare accepts and Marge fits in', () => {
    for (const env of environments) {
      expect(Object.keys(SIZES)).toContain(env.containers[0].instance_type);
    }
  });
});
