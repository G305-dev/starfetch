/**
 * THE AUTHORIZED STAFF DIRECTORY RESOLVER.
 *
 * ===========================================================================
 * WHY THIS EXISTS (Round 5, item 4)
 * ===========================================================================
 * David's rule for audit actors is two-part:
 *
 *   STAFF + actorStaffId → resolve the UUID against the authorized staff
 *                          directory; if unresolvable OR NOT AUTHORIZED,
 *                          label "Staff (identity unavailable)".
 *
 * Round 4 implemented only the second half. `actor.ts` correctly refused to invent a
 * name, and `ActorCell` passed `resolvedStaffName: null` with a comment saying "that
 * resolution is never performed here". So EVERY staff actor rendered as
 * "Staff (identity unavailable)" — even for a viewer holding `staff.read`, for whom a
 * name was legitimately obtainable. The label was not a lie, but it was needlessly
 * uninformative, and the brief explicitly asks for the resolution to happen when the
 * viewer is entitled to it.
 *
 * The missing piece is not a label — it is a LOOKUP, and it must be one the backend
 * authorizes. This module performs it against the existing `staffList` A2 operation
 * (`GET /staff`, permission `staff.read`), which is already in the closed 30-operation
 * route map. No new endpoint, no new permission, no direct backend call.
 *
 * ===========================================================================
 * THREE RULES IT WILL NOT BREAK
 * ===========================================================================
 *  1. **It never guesses.** A lookup that fails for ANY reason — 403, 404, network,
 *     malformed body, a name field that is absent — resolves to `null`, which the label
 *     turns into "Staff (identity unavailable)". There is no fallback name, no
 *     `staffDisplayName`, and no use of `targetId`.
 *
 *  2. **It asks only when the viewer can be answered** (Round 6, item 4). The viewer's
 *     permission list is supplied by the caller, which gets it from the same session that
 *     authorized the page. A viewer without `staff.read` produces ZERO directory requests:
 *     no call is made, and `authorized: false` is returned without the backend ever being
 *     asked. The 403 path remains as a backstop for a session whose permissions are
 *     stale, and is still not retried.
 *
 *  3. **A name is only ever attached to a STAFF row.** The kind check happens in
 *     `actor.ts`, which discards a supplied name for SYSTEM/CLI/BFF/unknown. This module
 *     resolves ids; it does not decide kinds.
 */

import { readPage } from "./a3-client";

/** One directory entry, as much as the resolver is willing to trust. */
export type StaffDirectoryEntry = {
  readonly staffId: string;
  readonly displayName: string;
};

/**
 * The result of one resolution attempt.
 *
 * `authorized: false` is sticky and is surfaced so the caller can stop asking. It is
 * deliberately distinct from "authorized but this id was not found", which is a real
 * answer about a specific row.
 */
export type DirectoryResolution = {
  /** staffId → display name, for the ids that resolved. */
  readonly names: ReadonlyMap<string, string>;
  /** False when the viewer may not read the directory at all. */
  readonly authorized: boolean;
  /** True when a lookup was attempted and refused for permissions. */
  readonly denied: boolean;
};

const EMPTY: DirectoryResolution = { names: new Map(), authorized: true, denied: false };

/**
 * The permission `GET /staff` requires. Named once, compared exactly.
 *
 * It is the existing A2 permission — no new one is introduced — and it is the same string
 * the sidebar uses to decide whether to show the Staff section.
 */
const STAFF_READ_PERMISSION = "staff.read";

/** A UUID, so a junk value never becomes a lookup path. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Pull the two fields the resolver needs out of one directory row.
 *
 * The A2 staff list row is not typed in this module because it is untrusted input: the
 * whole point is that a malformed row must yield NO name rather than a wrong one. A row
 * missing either field is skipped, not patched with a placeholder.
 */
function readEntry(row: unknown): StaffDirectoryEntry | null {
  if (!row || typeof row !== "object" || Array.isArray(row)) return null;
  const r = row as Record<string, unknown>;

  /*
   * The identifier may arrive as `staffId` or `id` depending on the read. Both are
   * accepted ONLY because both name the same staff member in this operation's own
   * contract; neither is ever confused with `actorStaffId` semantics, because the value
   * is required to be a UUID and is matched back against the caller's id.
   */
  const rawId = typeof r.staffId === "string" ? r.staffId : typeof r.id === "string" ? r.id : null;
  if (!rawId || !UUID.test(rawId.trim())) return null;

  /*
   * `displayName` ONLY. Not `name`, not `fullName`, not `email` — a resolver that accepts
   * several spellings will eventually accept one that means something else, and an email
   * address rendered as a display name is a privacy mistake as well as a wrong label.
   * A directory row that does not carry `displayName` does not resolve.
   */
  const rawName = typeof r.displayName === "string" ? r.displayName.trim() : "";
  if (!rawName) return null;

  return { staffId: rawId.trim().toLowerCase(), displayName: rawName };
}

/**
 * Resolve staff ids against the authorized directory.
 *
 * `requestedIds` is what the page is about to render. Nothing is fetched when it is
 * empty, so an audit page whose rows carry no staff actors makes no directory call at
 * all — the fix must not turn every page view into a staff-list query.
 *
 * A 403 is treated as a definite "not authorized" and stops the resolution; any other
 * failure yields no names for that attempt but does not claim a permission denial, so a
 * transient network fault is not remembered as a denial.
 */
export async function resolveStaffNames(
  requestedIds: readonly string[],
  options: {
    signal?: AbortSignal;
    limit?: number;
    /**
     * The viewer's permissions, from the session that authorized the page.
     *
     * ── WHY THIS IS OPTIONAL, AND WHAT OMITTING IT MEANS (Round 6, item 4) ──
     *
     * The brief requires the permission to be checked BEFORE names are resolved. A
     * required parameter would push the decision onto every caller and would break the
     * existing suites that resolve names without a session; more importantly, an omitted
     * list is indistinguishable from an empty one at the permission check, and the safe
     * reading of "I was told nothing" is "do not ask".
     *
     * So: omitted → the check cannot pass → no request is made. That is a deliberate
     * change of default. Round 5 would have called `/staff` and discovered the answer from
     * a 403; the brief says an unauthorized viewer generates zero directory requests, and
     * a caller that does not state a permission is in exactly that position.
     *
     * Callers that legitimately hold `staff.read` pass `viewerPermissions` and get the
     * Round 5 behaviour unchanged.
     */
    viewerPermissions?: readonly string[];
  } = {},
): Promise<DirectoryResolution> {
  /*
   * THE PRECHECK, before a single byte is prepared for the wire.
   *
   * `authorized: false` with `denied: false` is a fourth outcome, distinct from the 403
   * path: we know the viewer may not read the directory, and we know it without asking.
   * `denied` stays reserved for an actual refusal, so a caller cannot report "the backend
   * refused you" when the backend was never called.
   */
  if (!Array.isArray(options.viewerPermissions) || !options.viewerPermissions.includes(STAFF_READ_PERMISSION)) {
    return { names: new Map(), authorized: false, denied: false };
  }

  const wanted = new Set(
    requestedIds.filter((id): id is string => typeof id === "string" && UUID.test(id.trim())).map((id) => id.trim().toLowerCase()),
  );
  if (wanted.size === 0) return EMPTY;

  /*
   * Paging stops at `limit` pages. An audit page with a large set of distinct actors
   * could otherwise page the whole staff directory one request at a time; two pages of
   * 100 is 200 staff members, which covers every realistic deployment and bounds the
   * work. Unresolved ids degrade to "Staff (identity unavailable)", which is correct.
   */
  const maxPages = options.limit ?? 2;
  const pageSize = 100;

  const names = new Map<string, string>();
  let page = 1;

  while (page <= maxPages && names.size < wanted.size) {
    let read: Awaited<ReturnType<typeof readPage<unknown>>>;
    try {
      read = await readPage<unknown>("/staff", { page: String(page), pageSize: String(pageSize) }, options.signal);
    } catch (thrown) {
      const status = (thrown as { view?: { httpStatus?: number } })?.view?.httpStatus;
      if (status === 403) {
        /*
         * The viewer may not read staff records. That is a PERMISSION fact, and it is
         * exactly the case David's rule covers with "Staff (identity unavailable)".
         * Stop asking: the answer will not change for this session.
         */
        return { names, authorized: false, denied: true };
      }
      // Any other failure: no names this time, but do not record a denial.
      return { names, authorized: true, denied: false };
    }

    for (const row of read.items) {
      const entry = readEntry(row);
      if (!entry) continue;
      if (wanted.has(entry.staffId)) names.set(entry.staffId, entry.displayName);
    }

    if (read.items.length < pageSize) break;
    page += 1;
  }

  return { names, authorized: true, denied: false };
}
