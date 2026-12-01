import { isIP } from 'node:net';
import { hmacHex } from '../crypto/tokens';

export const ADMIN_CLOCK = Symbol('ADMIN_CLOCK');

/** Injectable time source. All admin expiry decisions use it (tests move it). */
export interface AdminClock {
  now(): Date;
}

export const systemClock: AdminClock = { now: () => new Date() };

export function addSeconds(d: Date, seconds: number): Date {
  return new Date(d.getTime() + seconds * 1000);
}

/** Strict UTC with milliseconds, e.g. 2026-11-27T10:05:00.000Z. */
export function utc(d: Date): string {
  return d.toISOString();
}

function expandIpv6(ip: string): number[] | null {
  const [head, tail] = ip.split('::');
  if (ip.split('::').length > 2) return null;
  const h = head ? head.split(':') : [];
  const t = tail !== undefined && tail !== '' ? tail.split(':') : [];
  const fill = tail === undefined ? 0 : 8 - h.length - t.length;
  if (fill < 0) return null;
  const parts = [...h, ...Array(fill).fill('0'), ...t];
  if (parts.length !== 8) return null;
  const nums = parts.map((p) => parseInt(p, 16));
  return nums.some((n) => Number.isNaN(n) || n < 0 || n > 0xffff) ? null : nums;
}

/**
 * Network class of the BFF-attested client IP: IPv4 /24, IPv6 /48.
 * IPv4-mapped IPv6 addresses are treated as IPv4.
 */
export function ipNetworkClass(ip: string): { cls: string; label: string } | null {
  let v = ip.trim();
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(v);
  if (mapped) v = mapped[1];
  const kind = isIP(v);
  if (kind === 4) {
    const o = v.split('.');
    return { cls: `${o[0]}.${o[1]}.${o[2]}.0/24`, label: `${o[0]}.${o[1]}.x.x/24` };
  }
  if (kind === 6) {
    const n = expandIpv6(v.split('%')[0]);
    if (!n) return null;
    const hex = n.slice(0, 3).map((x) => x.toString(16));
    return { cls: `${hex.join(':')}::/48`, label: `${hex[0]}:${hex[1]}:x::/48` };
  }
  return null;
}

export function ipClassHash(secret: Buffer, ip: string): { hash: string; label: string } {
  const c = ipNetworkClass(ip);
  if (!c) throw new Error('invalid client ip');
  return { hash: hmacHex(secret, 'starfetch:admin:ip-class:v1', c.cls), label: c.label };
}
