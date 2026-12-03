import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

/**
 * 模板守卫：configs/clash.yaml 里有些约束是内核行为决定的，写错了配置照样能通过
 * `mihomo -t`，只会在 TUN/DNS 劫持打开后表现为「该走代理的站全打不开」。
 * 这里把这类约束钉死，避免改规则顺序 / 改 DNS 时又把这些坑踩回来。
 */

type RuleProvider = { behavior?: string; type?: string };
type Config = {
  dns?: {
    'enhanced-mode'?: string;
    'fake-ip-range'?: string;
    'fake-ip-range6'?: string;
    'respect-rules'?: boolean;
    'fallback-filter'?: { geosite?: string[] };
    ipv6?: boolean;
    listen?: string;
    'default-nameserver'?: string[];
    nameserver?: string[];
    fallback?: string[];
    'proxy-server-nameserver'?: string[];
    'nameserver-policy'?: Record<string, string | string[]>;
  };
  rules?: string[];
  'rule-providers'?: Record<string, RuleProvider>;
  [key: string]: unknown;
};

const config = parse(readFileSync(resolve(process.cwd(), 'configs/clash.yaml'), 'utf8')) as Config;
const rules = config.rules ?? [];
const providers = config['rule-providers'] ?? {};

/** 把 CIDR 摊成 [起, 止] 的整数区间，v4/v6 都能比。 */
function cidrRange(cidr: string): [bigint, bigint] {
  const [addr, bitsRaw] = cidr.split('/');
  const v6 = addr.includes(':');
  const width = v6 ? 128 : 32;
  const bits = Number(bitsRaw ?? width);
  const value = ipToBigInt(addr, v6);
  const mask = bits === 0 ? 0n : ((1n << BigInt(bits)) - 1n) << BigInt(width - bits);
  const start = value & mask;
  return [start, start | (~mask & ((1n << BigInt(width)) - 1n))];
}

function ipToBigInt(addr: string, v6: boolean): bigint {
  if (!v6) {
    return addr.split('.').reduce((acc, part) => (acc << 8n) + BigInt(Number(part)), 0n);
  }
  const [head, tail = ''] = addr.split('::');
  const headParts = head ? head.split(':') : [];
  const tailParts = tail ? tail.split(':') : [];
  const fill = 8 - headParts.length - tailParts.length;
  const parts = [...headParts, ...Array<string>(Math.max(fill, 0)).fill('0'), ...tailParts];
  return parts.reduce((acc, part) => (acc << 16n) + BigInt(Number.parseInt(part || '0', 16)), 0n);
}

function covers(outer: string, inner: string): boolean {
  const [outerStart, outerEnd] = cidrRange(outer);
  const [innerStart, innerEnd] = cidrRange(inner);
  return outerStart <= innerStart && outerEnd >= innerEnd;
}

/** 规则是不是按 IP 匹配的：这类规则在 fake-ip 下看到的是 fake IP，不是真实 IP。 */
function isIpRule(rule: string): boolean {
  const [kind, arg] = rule.split(',');
  if (kind === 'GEOIP' || kind === 'IP-CIDR' || kind === 'IP-CIDR6' || kind === 'IP-SUFFIX') {
    return true;
  }
  if (kind === 'RULE-SET') return providers[arg]?.behavior === 'ipcidr';
  return false;
}

/** 规则里的网段（只认 IP-CIDR / IP-CIDR6）。 */
function ruleCidr(rule: string): string | null {
  const [kind, arg] = rule.split(',');
  return kind === 'IP-CIDR' || kind === 'IP-CIDR6' ? arg : null;
}

function firstGuard(range: string, v6: boolean): number {
  return rules.findIndex((rule) => {
    const cidr = ruleCidr(rule);
    if (cidr === null || cidr.includes(':') !== v6) return false;
    return covers(cidr, range);
  });
}

/** 是否 IP 字面量端点：写域名就要靠 default-nameserver 的明文 53 起播。 */
function isIpEndpoint(server: string): boolean {
  const host = server
    .replace(/^\w+:\/\//, '')
    .split('/')[0]
    .replace(/^\[|\]$/g, '');
  const address = host.split(':')[0];
  return /^[0-9.]+$/.test(address) || address.includes(':');
}

describe('configs/clash.yaml 的 fake-ip 约束', () => {
  it('fake-ip 段必须先于所有罩不住它的 IP 规则被兜住', () => {
    expect(config.dns?.['enhanced-mode']).toBe('fake-ip');
    const fakeRange = config.dns?.['fake-ip-range'];
    expect(fakeRange).toBeTruthy();

    const guard = firstGuard(fakeRange as string, false);
    expect(guard, '缺少 fake-ip 兜底规则').toBeGreaterThanOrEqual(0);

    // 第一条「罩不住 fake-ip 段」的 IP 规则不能出现在兜底规则之前：
    // lancidr 含 198.18.0.0/15，抢在前面就会把 fake IP 判成内网直连。
    const firstOffender = rules.findIndex((rule) => isIpRule(rule) && ruleCidr(rule) === null);
    if (firstOffender !== -1) expect(guard).toBeLessThan(firstOffender);
  });

  it('配了 fake-ip-range6 就要有对应的 IP-CIDR6 兜底', () => {
    const fakeRange6 = config.dns?.['fake-ip-range6'];
    if (!fakeRange6) return;
    // lancidr 的 fc00::/7 同样会吃掉 fake IPv6，规则同上。
    expect(firstGuard(fakeRange6, true), '缺少 fake-ip IPv6 兜底规则').toBeGreaterThanOrEqual(0);
  });

  it('开了 fake-ip 却没配 fake-ip-range6 时，dns.ipv6 必须关掉', () => {
    if (config.dns?.['fake-ip-range6']) return;
    // mihomo 实测：fake-ip 下没有 v6 段时 AAAA 回空（上游有记录也丢），
    // 写 ipv6: true 只是让内核白查一遍上游。
    expect(config.dns?.ipv6).toBe(false);
  });

  it('域名规则排在 IP 规则之前', () => {
    const firstIp = rules.findIndex(isIpRule);
    const firstDomainSet = rules.findIndex((rule) => {
      const [kind, arg] = rule.split(',');
      return (
        (kind === 'RULE-SET' && providers[arg]?.behavior !== 'ipcidr') ||
        kind === 'GEOSITE' ||
        kind === 'DOMAIN-SUFFIX'
      );
    });
    expect(firstDomainSet).toBeGreaterThanOrEqual(0);
    expect(firstIp).toBeGreaterThan(firstDomainSet);
  });
});

describe('configs/clash.yaml 的 DNS 配置', () => {
  it('DNS 监听只绑回环，不把 fake-ip 解析器开到局域网', () => {
    expect(config.dns?.listen).toMatch(/^127\.0\.0\.1:\d+$/);
  });

  it('上游 DNS 一律写 IP 字面量，不走明文 53 起播', () => {
    const servers = [
      ...(config.dns?.['default-nameserver'] ?? []),
      ...(config.dns?.nameserver ?? []),
      ...(config.dns?.fallback ?? []),
      ...(config.dns?.['proxy-server-nameserver'] ?? []),
      ...Object.values(config.dns?.['nameserver-policy'] ?? {}).flat(),
    ];
    expect(servers.length).toBeGreaterThan(0);
    expect(servers.filter((server) => !isIpEndpoint(server))).toEqual([]);
  });

  it('default-nameserver 只留国内明文', () => {
    // 这一步只用来解析 DoH 的域名，境外 53 在国内基本被污染。
    expect(config.dns?.['default-nameserver']).toEqual(['223.5.5.5', '119.29.29.29']);
  });

  it('respect-rules 打开时必须配 proxy-server-nameserver', () => {
    if (!config.dns?.['respect-rules']) return;
    expect(config.dns?.['proxy-server-nameserver']?.length ?? 0).toBeGreaterThan(0);
  });
});

describe('configs/clash.yaml 与当前 mihomo 的兼容性', () => {
  it('不写内核已移除的 global-client-fingerprint', () => {
    // mihomo 1.19 起移除，只会让启动日志报 error，指纹要写在节点上。
    expect(config['global-client-fingerprint']).toBeUndefined();
  });

  it('不写全局 skip-cert-verify', () => {
    // 只在节点 / DNS 条目上有效，写在根上是空转，容易让人以为已经关了校验。
    expect(config['skip-cert-verify']).toBeUndefined();
  });

  it('不用已弃用的 fallback-filter.geosite', () => {
    expect(config.dns?.['fallback-filter']?.geosite).toBeUndefined();
  });
});

describe('configs/clash.yaml 的自洽性', () => {
  const groupNames = new Set(
    ((config['proxy-groups'] ?? []) as { name?: string }[]).map((g) => String(g.name)),
  );

  it('规则引用的规则集都已声明', () => {
    const missing = rules
      .filter((rule) => rule.startsWith('RULE-SET,'))
      .map((rule) => rule.split(',')[1])
      .filter((name) => !(name in providers));
    expect(missing).toEqual([]);
  });

  it('规则里的策略名都能对上策略组（DIRECT/REJECT 除外）', () => {
    const missing = rules
      .map((rule) => rule.split(',')[2])
      .filter((target) => Boolean(target))
      .filter((target) => !['DIRECT', 'REJECT', 'REJECT-DROP', 'PASS'].includes(target))
      .filter((target) => !groupNames.has(target));
    expect(missing).toEqual([]);
  });

  it('google 规则集必须排在 direct 之前', () => {
    // Loyalsoldier 的 direct.txt 把 ssl.gstatic.com / www.gstatic.com 列为国内直连，
    // 而 Google 登录页与 Gemini 的静态资源正是这些域名。排错顺序 → 页面能开但按钮/图标挂死。
    const google = rules.indexOf('RULE-SET,google,Google');
    const direct = rules.indexOf('RULE-SET,direct,DIRECT');
    expect(google).toBeGreaterThanOrEqual(0);
    if (direct !== -1) expect(google).toBeLessThan(direct);
    // google.list 里含 +.youtube.com，所以要排在流媒体之后，别把 YouTube 抢走
    expect(google).toBeGreaterThan(rules.indexOf('RULE-SET,youtube,流媒体'));
  });

  it('22 端口必须直连且排在最前面', () => {
    // 多数机场封 22 出站，走代理会在建连后被对端直接关掉
    // （kex_exchange_identification: Connection closed by remote host），
    // git over SSH / ssh 到服务器全挂。被任何前置规则抢走都会复发。
    expect(rules[0]).toBe('DST-PORT,22,DIRECT');
    expect(rules.filter((rule) => rule.startsWith('DST-PORT,22'))).toHaveLength(1);
  });
});
