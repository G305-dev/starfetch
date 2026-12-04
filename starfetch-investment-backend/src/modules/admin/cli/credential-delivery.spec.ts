import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AdminCliError } from './admin-cli.operations';
import {
  closeAll,
  createPrivateFile,
  discard,
  Exec,
  icaclsPrincipals,
  invitationUrl,
  invitationUrlBase,
  PlatformInfo,
  samePrincipal,
  writeSecret,
} from './credential-delivery';

const TOKEN = 'A'.repeat(21) + '_-' + 'b'.repeat(20); // 43 chars
const posix = (): PlatformInfo => ({ platform: 'linux', exec: () => '', uid: process.getuid!() });
const code = (fn: () => unknown): string => {
  try {
    fn();
  } catch (e) {
    return e instanceof AdminCliError ? e.code : `RAW:${(e as NodeJS.ErrnoException).code ?? (e as Error).message}`;
  }
  return 'NO_THROW';
};

describe('invitationUrlBase / invitationUrl', () => {
  it('accepts the admin invitation page and builds the complete fragment URL', () => {
    const base = invitationUrlBase('https://admin.starfetch.ng/admin/invitation', 'production');
    expect(base).toBe('https://admin.starfetch.ng/admin/invitation');
    expect(invitationUrl(base, TOKEN)).toBe(`https://admin.starfetch.ng/admin/invitation#invitation=${TOKEN}`);
  });

  it.each([
    [undefined, 'production'],
    ['', 'production'],
    ['admin.starfetch.ng/admin/invitation', 'production'],
    ['http://admin.starfetch.ng/admin/invitation', 'production'],
    ['http://localhost:3001/admin/invitation', 'production'],
    ['https://admin.starfetch.ng/admin/invitation?x=1', 'production'],
    ['https://admin.starfetch.ng/admin/invitation#invitation=', 'production'],
    ['https://user:pw@admin.starfetch.ng/admin/invitation', 'production'],
    ['https://admin.starfetch.ng/admin/reset', 'production'],
    ['https://admin.starfetch.ng/', 'production'],
    ['javascript:alert(1)//admin/invitation', 'development'],
  ])('rejects %p (NODE_ENV=%p)', (raw, env) => {
    expect(code(() => invitationUrlBase(raw, env))).toBe('INVITATION_URL_BASE_INVALID');
  });

  it('allows http://localhost only outside production', () => {
    expect(invitationUrlBase('http://localhost:3001/admin/invitation', 'development')).toBe('http://localhost:3001/admin/invitation');
  });

  it('refuses tokens of the wrong shape', () => {
    expect(code(() => invitationUrl('https://a/admin/invitation', 'short'))).toBe('INTERNAL');
    expect(code(() => invitationUrl('https://a/admin/invitation', `${TOKEN.slice(1)}=`))).toBe('INTERNAL');
  });
});

describe('icaclsPrincipals / samePrincipal', () => {
  const path = 'C:\\Users\\ops\\sf-out\\link.txt';
  it('parses icacls output (first line carries the path; summary lines ignored)', () => {
    const out = `${path} CORP\\ops:(F)\r\n                              BUILTIN\\Administrators:(I)(F)\r\n                              NT AUTHORITY\\SYSTEM:(I)(F)\r\n\r\nSuccessfully processed 1 files; Failed processing 0 files\r\n`;
    expect(icaclsPrincipals(out, path)).toEqual(['CORP\\ops', 'BUILTIN\\Administrators', 'NT AUTHORITY\\SYSTEM']);
  });
  it('matches the path case-insensitively and handles a single owner entry', () => {
    expect(icaclsPrincipals(`${path.toLowerCase()} CORP\\ops:(F)\nSuccessfully processed 1 files`, path)).toEqual(['CORP\\ops']);
  });
  it('domain-qualified entries must match exactly; bare entries must equal the user name', () => {
    expect(samePrincipal('corp\\OPS', 'CORP\\ops')).toBe(true);
    expect(samePrincipal('ops', 'CORP\\ops')).toBe(true);
    expect(samePrincipal('OTHER\\ops', 'CORP\\ops')).toBe(false);
    expect(samePrincipal('Everyone', 'CORP\\ops')).toBe(false);
  });
});

describe('createPrivateFile / writeSecret (POSIX)', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(process.env.SF_SCRATCH_DIR ?? tmpdir(), 'sf-cred-'));
    chmodSync(dir, 0o700);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('creates an exclusive 0600 file, writes and fsyncs the secret', () => {
    const f = createPrivateFile(join(dir, 'link.txt'), posix());
    writeSecret(f, `https://a/admin/invitation#invitation=${TOKEN}\n`);
    closeAll([f]);
    expect(statSync(f.path).mode & 0o777).toBe(0o600);
    expect(readFileSync(f.path, 'utf8')).toContain(TOKEN);
  });

  it('refuses a directory with group/other access and creates nothing', () => {
    chmodSync(dir, 0o750);
    expect(code(() => createPrivateFile(join(dir, 'link.txt'), posix()))).toBe('OUTPUT_DIR_NOT_PRIVATE');
    expect(existsSync(join(dir, 'link.txt'))).toBe(false);
  });

  it('refuses a directory owned by another uid', () => {
    expect(code(() => createPrivateFile(join(dir, 'link.txt'), { ...posix(), uid: posix().uid + 1 }))).toBe('OUTPUT_DIR_NOT_PRIVATE');
  });

  it('never overwrites an existing file', () => {
    writeFileSync(join(dir, 'pin.txt'), 'old', { mode: 0o600 });
    expect(code(() => createPrivateFile(join(dir, 'pin.txt'), posix()))).toBe('OUTPUT_FILE_EXISTS');
    expect(readFileSync(join(dir, 'pin.txt'), 'utf8')).toBe('old');
  });

  it('short write → WRITE_FAILED; ENOSPC propagates; discard removes the partial files', () => {
    const a = createPrivateFile(join(dir, 'a.txt'), posix());
    const b = createPrivateFile(join(dir, 'b.txt'), posix());
    let calls = 0;
    const shortWrite = ((_fd: number, _b: Buffer, _o: number, len: number) => (++calls === 1 ? Math.min(3, len) : 0)) as never;
    expect(code(() => writeSecret(a, 'secret-value', shortWrite))).toBe('WRITE_FAILED');
    const enospc = (() => {
      throw Object.assign(new Error('no space'), { code: 'ENOSPC' });
    }) as never;
    expect(code(() => writeSecret(b, 'secret-value', enospc))).toBe('RAW:ENOSPC');
    discard([a, b]);
    discard([a, b]); // idempotent, never throws
    expect(existsSync(a.path) || existsSync(b.path)).toBe(false);
  });
});

describe('createPrivateFile (Windows path, mocked icacls)', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(process.env.SF_SCRATCH_DIR ?? tmpdir(), 'sf-cred-win-'));
    chmodSync(dir, 0o755); // POSIX mode is irrelevant on win32: only the ACL counts
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const win = (aclAfter: string | Error, calls: string[][] = []): PlatformInfo => {
    const exec: Exec = (file, args) => {
      calls.push([file, ...args]);
      if (args.length === 1) {
        if (aclAfter instanceof Error) throw aclAfter;
        return `${args[0]} ${aclAfter}\nSuccessfully processed 1 files; Failed processing 0 files`;
      }
      return 'processed file\nSuccessfully processed 1 files';
    };
    return { platform: 'win32', exec, uid: -1, windowsPrincipal: 'CORP\\ops' };
  };

  it('removes inheritance, grants only the operator, re-reads the ACL, then keeps the file', () => {
    const calls: string[][] = [];
    const f = createPrivateFile(join(dir, 'link.txt'), win('CORP\\ops:(F)', calls));
    closeAll([f]);
    expect(calls[0]).toEqual(['icacls', f.path, '/inheritance:r', '/grant:r', 'CORP\\ops:(F)']);
    expect(calls[1]).toEqual(['icacls', f.path]);
    expect(existsSync(f.path)).toBe(true);
  });

  it.each([
    ['CORP\\ops:(F)\n   BUILTIN\\Users:(RX)'],
    ['OTHER\\ops:(F)'],
    ['Everyone:(R)'],
    [''],
  ])('refuses and deletes the file when the ACL still lists %p', (acl) => {
    expect(code(() => createPrivateFile(join(dir, 'link.txt'), win(acl)))).toBe('ACL_FAILED');
    expect(existsSync(join(dir, 'link.txt'))).toBe(false);
  });

  it('icacls failure → ACL_FAILED, file removed', () => {
    expect(code(() => createPrivateFile(join(dir, 'pin.txt'), win(new Error('icacls not found'))))).toBe('ACL_FAILED');
    expect(existsSync(join(dir, 'pin.txt'))).toBe(false);
  });

  it('unknown Windows user → ACL_FAILED', () => {
    expect(code(() => createPrivateFile(join(dir, 'pin.txt'), { ...win('x'), windowsPrincipal: undefined }))).toBe('ACL_FAILED');
    expect(existsSync(join(dir, 'pin.txt'))).toBe(false);
  });
});
