/**
 * Secure out-of-band credential files for the operator CLI (A2-04, corrected for Windows in A2-14).
 *
 * Rules (both platforms):
 *  - The two credentials (invitation link, enrolment PIN) go to two DIFFERENT new files in a PRIVATE directory.
 *  - Files are created exclusively (`wx`: never overwrite, never follow an existing name) BEFORE any database change.
 *  - Access is restricted to the current user BEFORE any secret byte is written, and verified after.
 *      POSIX:   the directory must be owned by the user with no group/other access (chmod 700); the file is 0600 and
 *               its mode is re-checked with fstat.
 *      Windows: Node's `mode` only toggles the read-only attribute and does NOT restrict access. The CLI therefore
 *               runs `icacls` to remove inherited permissions and grant only the current user, then re-reads the
 *               ACL and refuses to continue if any other principal still has access.
 *  - Secrets are written and fsync'ed INSIDE the issuing database transaction; any failure rolls the issuance back,
 *    so a ticket is never consumed without both files being complete (see issueProvisionedCredentials).
 *  - Nothing secret is printed, logged, audited or passed on the command line.
 */
import { execFileSync } from 'node:child_process';
import { closeSync, fstatSync, fsyncSync, lstatSync, openSync, realpathSync, unlinkSync, writeSync } from 'node:fs';
import { userInfo } from 'node:os';
import { basename, dirname, resolve } from 'node:path';
import { AdminCliError } from './admin-cli.operations';

export type Exec = (file: string, args: string[]) => string;
const defaultExec: Exec = (file, args) => execFileSync(file, args, { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });

export interface PlatformInfo {
  platform: NodeJS.Platform;
  exec: Exec;
  uid: number;
  /** Windows principal as icacls prints it, e.g. "CORP\\jdoe" or "LAPTOP-1\\ops". */
  windowsPrincipal?: string;
}

export function currentPlatform(): PlatformInfo {
  const u = userInfo();
  const domain = process.env.USERDOMAIN;
  return { platform: process.platform, exec: defaultExec, uid: u.uid, windowsPrincipal: domain ? `${domain}\\${u.username}` : u.username };
}

/** A created, still-empty, access-restricted output file. */
export interface PrivateFile {
  path: string;
  fd: number;
}

/**
 * The link file holds the COMPLETE invitation URL: `<ADMIN_INVITATION_URL_BASE>#invitation=<token>`.
 * The base must be the admin portal's invitation page (https, no query, no fragment, no credentials), e.g.
 * https://admin.starfetch.ng/admin/invitation. The token travels in the URL FRAGMENT, which browsers never send
 * to a server (the frontend reads `#invitation=` and strips it from the address bar).
 */
export function invitationUrlBase(raw: string | undefined, nodeEnv: string | undefined): string {
  let u: URL;
  try {
    u = new URL(String(raw ?? ''));
  } catch {
    throw new AdminCliError('INVITATION_URL_BASE_INVALID', 'ADMIN_INVITATION_URL_BASE must be the absolute URL of the admin invitation page (or use --token-file for token-only output).');
  }
  const local = u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1') && nodeEnv !== 'production';
  if ((u.protocol !== 'https:' && !local) || u.username || u.password || u.search || u.hash || !u.pathname.endsWith('/admin/invitation')) {
    throw new AdminCliError('INVITATION_URL_BASE_INVALID', 'ADMIN_INVITATION_URL_BASE must be https://<admin host>/admin/invitation (no query, fragment or credentials).');
  }
  return `${u.origin}${u.pathname}`;
}

export function invitationUrl(base: string, token: string): string {
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw new AdminCliError('INTERNAL', 'Unexpected invitation token shape.');
  return `${base}#invitation=${token}`;
}

function assertPrivateDirectoryPosix(dir: string, uid: number): void {
  const st = lstatSync(dir);
  if (!st.isDirectory() || st.isSymbolicLink()) throw new AdminCliError('OUTPUT_DIR_NOT_PRIVATE', `${dir} is not a directory.`);
  if (st.uid !== uid || (st.mode & 0o077) !== 0) {
    throw new AdminCliError('OUTPUT_DIR_NOT_PRIVATE', `The output directory must be owned by you with no group/other access (chmod 700): ${dir}`);
  }
}

/** Parses `icacls <path>` output into principals that hold any access. */
export function icaclsPrincipals(output: string, path: string): string[] {
  const lines = output.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const out: string[] = [];
  for (let line of lines) {
    if (/^Successfully processed|^Failed processing/i.test(line)) continue;
    if (line.toLowerCase().startsWith(path.toLowerCase())) line = line.slice(path.length).trim();
    const m = /^(.+?):(\([A-Z,]+\))+/.exec(line);
    if (m) out.push(m[1].trim());
  }
  return out;
}

/**
 * True when an ACL entry names the current user. A domain-qualified entry must match exactly (case-insensitive);
 * a bare entry (icacls omits the domain for some local accounts) must equal the user name. `OTHER\\jdoe` never
 * matches `CORP\\jdoe`.
 */
export function samePrincipal(entry: string, principal: string): boolean {
  const e = entry.trim().toLowerCase();
  const p = principal.trim().toLowerCase();
  if (e === p) return true;
  return !e.includes('\\') && e === (p.split('\\').pop() ?? '');
}

function restrictWindows(path: string, p: PlatformInfo): void {
  const principal = p.windowsPrincipal;
  if (!principal) throw new AdminCliError('ACL_FAILED', 'Cannot determine the current Windows user.');
  try {
    p.exec('icacls', [path, '/inheritance:r', '/grant:r', `${principal}:(F)`]);
    const principals = icaclsPrincipals(p.exec('icacls', [path]), path);
    if (principals.length === 0 || principals.some((x) => !samePrincipal(x, principal))) {
      throw new AdminCliError('ACL_FAILED', `Access to ${path} could not be restricted to ${principal} (found: ${principals.join(', ') || 'none'}).`);
    }
  } catch (e) {
    if (e instanceof AdminCliError) throw e;
    throw new AdminCliError('ACL_FAILED', `icacls failed for ${path}; nothing was issued.`);
  }
}

/** Creates an empty, exclusive, owner-only file. Throws (and removes what it created) on any failure. */
export function createPrivateFile(rawPath: string, p: PlatformInfo = currentPlatform()): PrivateFile {
  const path = resolve(rawPath);
  const dir = realpathSync(dirname(path));
  const full = resolve(dir, basename(path));
  if (p.platform !== 'win32') assertPrivateDirectoryPosix(dir, p.uid);
  let fd: number;
  try {
    fd = openSync(full, 'wx', 0o600);
  } catch (e) {
    throw new AdminCliError('OUTPUT_FILE_EXISTS', `Cannot create ${full} (it must not exist yet): ${(e as NodeJS.ErrnoException).code ?? 'error'}`);
  }
  try {
    if (p.platform === 'win32') restrictWindows(full, p);
    else if ((fstatSync(fd).mode & 0o077) !== 0) throw new AdminCliError('OUTPUT_FILE_NOT_PRIVATE', `${full} is accessible to other users.`);
  } catch (e) {
    closeSync(fd);
    unlinkSync(full);
    throw e;
  }
  return { path: full, fd };
}

/** Writes and flushes the secret. Throws on short writes / disk errors (ENOSPC, EIO). */
export function writeSecret(f: PrivateFile, content: string, write: typeof writeSync = writeSync): void {
  const buf = Buffer.from(content, 'utf8');
  let off = 0;
  while (off < buf.length) {
    const n = write(f.fd, buf, off, buf.length - off);
    if (n <= 0) throw new AdminCliError('WRITE_FAILED', `Short write to ${f.path}.`);
    off += n;
  }
  fsyncSync(f.fd);
}

/** Closes and removes the files (used on every failure path). Never throws. */
export function discard(files: PrivateFile[]): void {
  for (const f of files) {
    try {
      closeSync(f.fd);
    } catch {
      /* already closed */
    }
    try {
      unlinkSync(f.path);
    } catch {
      /* already gone */
    }
  }
}

export function closeAll(files: PrivateFile[]): void {
  for (const f of files) closeSync(f.fd);
}

/**
 * Claims BOTH output files before anything is issued (private directory, exclusive create, owner-only access).
 * If the second file cannot be claimed, the first is removed again.
 */
export function claimCredentialFiles(firstPath: string, pinPath: string, p: PlatformInfo = currentPlatform()): [PrivateFile, PrivateFile] {
  const files: PrivateFile[] = [];
  try {
    files.push(createPrivateFile(firstPath, p));
    if (files[0].path === resolve(realpathSync(dirname(resolve(pinPath))), basename(pinPath))) {
      throw new AdminCliError('INVALID_ARGUMENT', 'The link/token file and the PIN file must be different files.');
    }
    files.push(createPrivateFile(pinPath, p));
  } catch (e) {
    discard(files);
    throw e;
  }
  return [files[0], files[1]];
}

/**
 * The `deliver` callback for issue/reissue: file 1 receives the COMPLETE invitation URL (or, with `base === null`,
 * the bare token: `--token-file`), file 2 the enrolment PIN. Each is written in full and fsync'ed; a short write or
 * disk error throws, which rolls the issuing transaction back.
 */
export function credentialFileDeliverer(
  files: [PrivateFile, PrivateFile],
  base: string | null,
  write: typeof writeSync = writeSync,
): (c: { invitation: { invitationToken: string; enrolmentPin: string } }) => void {
  return (c) => {
    writeSecret(files[0], `${base ? invitationUrl(base, c.invitation.invitationToken) : c.invitation.invitationToken}\n`, write);
    writeSecret(files[1], `${c.invitation.enrolmentPin}\n`, write);
  };
}
