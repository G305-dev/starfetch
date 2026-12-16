"use client";

/**
 * VIEWER PERMISSIONS — the client-side copy of what the server already established.
 *
 * ===========================================================================
 * WHY THIS EXISTS (Round 6, item 4)
 * ===========================================================================
 *
 * The audit table resolves a staff actor id to a display name by reading
 * `GET /staff`, which the backend gates on `staff.read`. Round 5's resolver learned
 * whether the viewer held that permission the only way it could: by making the call and
 * reading the 403.
 *
 * That is one request too many. It is not a security problem — the backend refuses, and
 * the resolver degrades correctly — but it is a design problem, and the brief names it:
 * the viewer's EXISTING staff-directory permission must be checked BEFORE actor names are
 * resolved, and an unauthorized viewer must generate ZERO directory requests.
 *
 * There is nothing to invent here. `ProtectedPage` has already called `getSession()`, and
 * the session it used carries `permissions`. This module simply hands that list to the
 * client components underneath, so they can decide not to ask.
 *
 * ===========================================================================
 * WHAT THIS IS NOT
 * ===========================================================================
 *
 * It is NOT an authorization decision. It cannot be: a value rendered into the page is a
 * value the browser can edit. Every request it suppresses would have been refused by the
 * backend anyway, and every request it permits is still checked there. Its only job is to
 * avoid sending a request whose answer is already known — the same relationship the
 * sidebar has with `visibleNav`.
 *
 * It is also NOT a new permission source. `permissions` is the array the session endpoint
 * returned, passed through unmodified.
 */

import { createContext, useContext, useMemo, type ReactNode } from "react";

/**
 * The permissions the viewer holds, as the session endpoint reported them.
 *
 * The default is an EMPTY list, not "unknown". A component mounted outside the provider is
 * then in the same position as a viewer holding nothing: it will not ask for a directory
 * read it cannot justify. Treating unknown as "allowed" would reintroduce the very request
 * this module exists to prevent.
 */
const ViewerPermissionsContext = createContext<readonly string[]>([]);

const ViewerActor=createContext("");
export function useViewerActor(){return useContext(ViewerActor);}
export function ViewerPermissionsProvider({
  staffId="",
  permissions,
  children,
}: {
  staffId?: string;
  permissions: readonly string[];
  children: ReactNode;
}) {
  /*
   * Sorted and de-duplicated once, so a consumer's dependency array is stable across
   * renders — an unsorted list from a fresh session object would change identity on every
   * render and re-run the effects that read it.
   */
  const value = useMemo(
    () => Array.from(new Set(permissions.map((p) => p.trim()).filter(Boolean))).sort(),
    // The joined form is the identity of the set; the array itself may be reallocated.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [permissions.join(",")],
  );

  return <ViewerActor.Provider value={staffId}><ViewerPermissionsContext.Provider value={value}>{children}</ViewerPermissionsContext.Provider></ViewerActor.Provider>;
}

/** Every permission the viewer holds. Empty outside the provider — see the note above. */
export function useViewerPermissions(): readonly string[] {
  return useContext(ViewerPermissionsContext);
}

/**
 * Does the viewer hold `permission`?
 *
 * An exact match on the permission string. No prefix matching, no wildcards, no case
 * folding: the backend's permission strings are opaque identifiers, and this module must
 * not guess at a hierarchy the contract does not define.
 */
export function useHasPermission(permission: string): boolean {
  const permissions = useViewerPermissions();
  return permissions.includes(permission);
}
