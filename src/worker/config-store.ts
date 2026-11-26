import { CONFIG_TEMPLATE } from '../generated/config';
import type { ConfigSummary } from '../shared/schema';
import type { Bindings } from './env';
import { generateId, generateToken } from './ids';
import { hasProviderMarker } from './inject';
import { validateConfig } from './validate';

// 保持对外导出，测试与调用方仍从 config-store 取

const BASE_ID = 'base';

export interface LoadedBase {
  yaml: string;
  updatedAt: number | null;
  /** D1 里还没有，读的是构建期模板 */
  seeded: boolean;
}

export interface ConfigRecord extends ConfigSummary {
  yaml: string;
}

export { generateId, generateToken };

function requireDb(env: Bindings): D1Database {
  if (!env.DB) throw new Error('未绑定 D1（env.DB）');
  return env.DB;
}

/* ---------------- 基础配置 ---------------- */

export async function loadBase(env: Bindings): Promise<LoadedBase> {
  const row = await requireDb(env)
    .prepare('SELECT yaml, updated_at FROM base_config WHERE id = ?')
    .bind(BASE_ID)
    .first<{ yaml: string; updated_at: number }>();

  if (row?.yaml) return { yaml: row.yaml, updatedAt: row.updated_at, seeded: false };
  return { yaml: CONFIG_TEMPLATE, updatedAt: null, seeded: true };
}

export type WriteResult =
  | { ok: true; updatedAt: number }
  | { ok: false; reason: 'conflict' | 'missing' };

export async function saveBase(
  env: Bindings,
  yaml: string,
  expectedUpdatedAt?: number | null,
): Promise<WriteResult> {
  const db = requireDb(env);
  const updatedAt =
    typeof expectedUpdatedAt === 'number'
      ? Math.max(Date.now(), expectedUpdatedAt + 1)
      : Date.now();

  if (expectedUpdatedAt === undefined) {
    await db
      .prepare(
        `INSERT INTO base_config (id, yaml, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET yaml = excluded.yaml, updated_at = excluded.updated_at`,
      )
      .bind(BASE_ID, yaml, updatedAt)
      .run();
    return { ok: true, updatedAt };
  }

  if (expectedUpdatedAt === null) {
    const result = await db
      .prepare(
        'INSERT INTO base_config (id, yaml, updated_at) VALUES (?, ?, ?) ON CONFLICT(id) DO NOTHING',
      )
      .bind(BASE_ID, yaml, updatedAt)
      .run();
    return (result.meta.changes ?? 0) > 0
      ? { ok: true, updatedAt }
      : { ok: false, reason: 'conflict' };
  }

  const result = await db
    .prepare('UPDATE base_config SET yaml = ?, updated_at = ? WHERE id = ? AND updated_at = ?')
    .bind(yaml, updatedAt, BASE_ID, expectedUpdatedAt)
    .run();
  return (result.meta.changes ?? 0) > 0
    ? { ok: true, updatedAt }
    : { ok: false, reason: 'conflict' };
}

/** 恢复出厂：删掉 D1 那一行，读接口重新回落构建期模板。 */
export async function resetBase(env: Bindings): Promise<void> {
  await requireDb(env).prepare('DELETE FROM base_config WHERE id = ?').bind(BASE_ID).run();
}

/* ---------------- 配置 ---------------- */

interface ConfigRow {
  id: string;
  name: string;
  yaml: string;
  token: string;
  pool_id: string | null;
  created_at: number;
  updated_at: number;
}

function toRecord(row: ConfigRow): ConfigRecord {
  return {
    id: row.id,
    name: row.name,
    yaml: row.yaml,
    token: row.token,
    poolId: row.pool_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export async function listConfigs(env: Bindings): Promise<ConfigSummary[]> {
  const { results } = await requireDb(env)
    .prepare(
      'SELECT id, name, token, pool_id, created_at, updated_at FROM configs ORDER BY created_at ASC, id ASC',
    )
    .all<Omit<ConfigRow, 'yaml'>>();

  return (results ?? []).map((row) => ({
    id: row.id,
    name: row.name,
    token: row.token,
    poolId: row.pool_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }));
}

export async function getConfig(env: Bindings, id: string): Promise<ConfigRecord | null> {
  const row = await requireDb(env)
    .prepare(
      'SELECT id, name, yaml, token, pool_id, created_at, updated_at FROM configs WHERE id = ?',
    )
    .bind(id)
    .first<ConfigRow>();

  return row ? toRecord(row) : null;
}

export async function countConfigs(env: Bindings): Promise<number> {
  const row = await requireDb(env)
    .prepare('SELECT COUNT(*) AS n FROM configs')
    .first<{ n: number }>();
  return row?.n ?? 0;
}

/** 新建：以当前基础配置为快照，之后与基础配置无关。 */
export async function createConfig(env: Bindings, name?: string): Promise<ConfigRecord> {
  const base = await loadBase(env);
  const db = requireDb(env);
  const now = Date.now();
  const finalName = name?.trim() || `配置 ${(await countConfigs(env)) + 1}`;

  for (let attempt = 0; attempt < 5; attempt += 1) {
    const id = generateId();
    const token = generateToken();
    const clash = await db.prepare('SELECT 1 AS hit FROM configs WHERE id = ?').bind(id).first();
    if (clash) continue;

    await db
      .prepare(
        'INSERT INTO configs (id, name, yaml, token, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .bind(id, finalName, base.yaml, token, now, now)
      .run();

    return {
      id,
      name: finalName,
      yaml: base.yaml,
      token,
      poolId: null,
      createdAt: now,
      updatedAt: now,
    };
  }

  throw new Error('生成配置 ID 失败，请重试');
}

export async function updateConfig(
  env: Bindings,
  id: string,
  patch: { yaml?: string; name?: string; poolId?: string | null },
  expectedUpdatedAt?: number | null,
): Promise<WriteResult> {
  const current = await getConfig(env, id);
  if (!current) return { ok: false, reason: 'missing' };

  const updatedAt = Math.max(Date.now(), current.updatedAt + 1);
  const poolId = patch.poolId === undefined ? current.poolId : patch.poolId;
  const expected = expectedUpdatedAt === undefined ? current.updatedAt : expectedUpdatedAt;
  const result = await requireDb(env)
    .prepare(
      'UPDATE configs SET yaml = ?, name = ?, pool_id = ?, updated_at = ? WHERE id = ? AND updated_at = ?',
    )
    .bind(
      patch.yaml ?? current.yaml,
      patch.name?.trim() || current.name,
      poolId,
      updatedAt,
      id,
      expected,
    )
    .run();

  if ((result.meta.changes ?? 0) === 0) {
    return { ok: false, reason: 'conflict' };
  }
  return { ok: true, updatedAt };
}

export async function deleteConfig(env: Bindings, id: string): Promise<boolean> {
  const result = await requireDb(env).prepare('DELETE FROM configs WHERE id = ?').bind(id).run();
  return (result.meta.changes ?? 0) > 0;
}

export async function regenerateToken(env: Bindings, id: string): Promise<string | null> {
  const token = generateToken();
  const result = await requireDb(env)
    .prepare('UPDATE configs SET token = ? WHERE id = ?')
    .bind(token, id)
    .run();
  return (result.meta.changes ?? 0) > 0 ? token : null;
}

/* ---------------- 同步默认配置 ---------------- */

/**
 * 把当前基础配置整段写回某份已有配置：token、名称、节点来源都不动，
 * 所以客户端里的订阅链接不需要重新导入。
 */
export type PullBaseResult =
  | {
      ok: true;
      config: ConfigRecord;
      notices: string[];
      unchanged: boolean;
      baseSeeded: boolean;
    }
  | { ok: false; reason: 'missing' | 'conflict' | 'invalid-base'; error?: string };

export async function pullBaseIntoConfig(
  env: Bindings,
  id: string,
  expectedUpdatedAt?: number | null,
): Promise<PullBaseResult> {
  const current = await getConfig(env, id);
  if (!current) return { ok: false, reason: 'missing' };

  const base = await loadBase(env);
  const checked = validateConfig(base.yaml);
  if (!checked.ok) {
    return { ok: false, reason: 'invalid-base', error: `默认配置不是合法 YAML：${checked.error}` };
  }
  // 这份 YAML 会被整段替换，没有标记就等于把订阅的节点注入弄没，必须先拦住。
  if (!hasProviderMarker(base.yaml)) {
    return {
      ok: false,
      reason: 'invalid-base',
      error: '默认配置缺少 # __PROXY_PROVIDERS__ 标记，套用后这份订阅会没有节点。请先在基础配置里补回该标记。',
    };
  }

  if (current.yaml === base.yaml) {
    return { ok: true, config: current, notices: [], unchanged: true, baseSeeded: base.seeded };
  }

  const written = await updateConfig(env, id, { yaml: base.yaml }, expectedUpdatedAt);
  if (!written.ok) return { ok: false, reason: written.reason };

  const updated = await getConfig(env, id);
  if (!updated) return { ok: false, reason: 'missing' };

  return {
    ok: true,
    config: updated,
    notices: checked.notices,
    unchanged: false,
    baseSeeded: base.seeded,
  };
}

/** 删除节点池前检查：有多少份配置正拿它当节点来源。 */
export async function countConfigsUsingPool(env: Bindings, poolId: string): Promise<number> {
  const row = await requireDb(env)
    .prepare('SELECT COUNT(*) AS n FROM configs WHERE pool_id = ?')
    .bind(poolId)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

/** 订阅侧鉴权：这个 token 是否属于某一份配置。 */
export async function tokenExists(env: Bindings, token: string): Promise<boolean> {
  if (!token) return false;
  const row = await requireDb(env)
    .prepare('SELECT 1 AS hit FROM configs WHERE token = ? LIMIT 1')
    .bind(token)
    .first();
  return Boolean(row);
}
