import { describe, expect, it } from 'vitest';
import type { Bindings } from '@/worker/env';
import { getConfig, pullBaseIntoConfig, resetBase, saveBase } from '@/worker/config-store';
import { TestD1 } from './db';

const TEMPLATE_LIKE = [
  'mode: rule',
  'proxy-providers:',
  '  # __PROXY_PROVIDERS__',
  'proxy-groups:',
  '  - name: 默认线路',
  '    use: [__PROVIDER_NAMES__]',
  '',
].join('\n');

const OLD_CONFIG = ['mode: rule', 'proxy-providers:', '  # __PROXY_PROVIDERS__', ''].join('\n');

/** SQLite 里字符串只能用单引号，内部单引号翻倍。 */
const quote = (value: string) => `'${value.replace(/'/g, "''")}'`;

function setup(options: { base?: string | null; configYaml?: string } = {}): Bindings {
  const db = new TestD1();
  db.exec(`
    INSERT INTO configs (id, name, yaml, token, pool_id, created_at, updated_at)
    VALUES ('cfg1', 'MacBook', ${quote(options.configYaml ?? OLD_CONFIG)}, 'tok1', NULL, 1, 1)
  `);
  if (options.base !== null) {
    db.exec(
      `INSERT INTO base_config (id, yaml, updated_at) VALUES ('base', ${quote(options.base ?? TEMPLATE_LIKE)}, 10)`,
    );
  }
  return { DB: db as unknown as D1Database };
}

describe('pullBaseIntoConfig', () => {
  it('把基础配置整段写回，token / 名字 / 节点来源都不动', async () => {
    const env = setup();
    const result = await pullBaseIntoConfig(env, 'cfg1');

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.unchanged).toBe(false);
    expect(result.baseSeeded).toBe(false);
    expect(result.config.yaml).toBe(TEMPLATE_LIKE);
    expect(result.config.token).toBe('tok1');
    expect(result.config.name).toBe('MacBook');
  });

  it('内容已经一致时返回 unchanged，并且不写库', async () => {
    const env = setup({ configYaml: TEMPLATE_LIKE });
    const result = await pullBaseIntoConfig(env, 'cfg1');

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.unchanged).toBe(true);
    expect(result.config.updatedAt).toBe(1);
  });

  it('基础配置只存在于构建期模板时也能套用，并标记 baseSeeded', async () => {
    const env = setup({ base: null });
    const result = await pullBaseIntoConfig(env, 'cfg1');

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.baseSeeded).toBe(true);
    expect(result.config.yaml).toContain('# __PROXY_PROVIDERS__');
  });

  it('基础配置缺少注入标记时拒绝套用', async () => {
    const env = setup({ base: 'mode: rule\nrules: []\n' });
    const result = await pullBaseIntoConfig(env, 'cfg1');

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('invalid-base');
    expect(result.error).toContain('__PROXY_PROVIDERS__');
    // 拒绝之后原配置不能被动过
    const current = await getConfig(env, 'cfg1');
    expect(current?.yaml).toBe(OLD_CONFIG);
  });

  it('并发版本对不上时返回 conflict', async () => {
    const env = setup();
    const result = await pullBaseIntoConfig(env, 'cfg1', 999);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('conflict');
  });

  it('基础配置里的 YAML 非法时报错而不是写坏配置', async () => {
    const env = setup({ base: 'a: [1, 2\n' });
    const result = await pullBaseIntoConfig(env, 'cfg1');

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('invalid-base');
  });

  it('配置不存在时返回 missing', async () => {
    const env = setup();
    const result = await pullBaseIntoConfig(env, 'nope');
    expect(result).toEqual({ ok: false, reason: 'missing' });
  });

  it('改过基础配置后再同步，能拿到新内容（这就是要解决的场景）', async () => {
    const env = setup({ configYaml: TEMPLATE_LIKE });
    await saveBase(env, `${TEMPLATE_LIKE}\n# 新加的一行\n`);
    const result = await pullBaseIntoConfig(env, 'cfg1');

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.config.yaml).toContain('# 新加的一行');
    expect(result.config.token).toBe('tok1');
  });

  it('恢复出厂后同步，回落到构建期模板', async () => {
    const env = setup({ configYaml: TEMPLATE_LIKE });
    await saveBase(env, `${TEMPLATE_LIKE}\n# 临时改动\n`);
    await resetBase(env);
    const result = await pullBaseIntoConfig(env, 'cfg1');

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.baseSeeded).toBe(true);
    expect(result.config.yaml).not.toContain('# 临时改动');
  });
});
