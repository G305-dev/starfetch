/**
 * SESSION GROUPING — what a session row actually IS, without inferring it.
 *
 * ===========================================================================
 * THE DEFECT (Round 2, §8.2)
 * ===========================================================================
 * `PersonalSecurityLive.tsx` rendered a card titled **"Active sessions"** and listed
 * `sessions` in whatever order the backend returned them — ended sessions included.
 * Two things were wrong:
 *
 *   1. **The heading lied.** The endpoint is session HISTORY
 *      (`GET /auth/sessions`); `endedAt` is non-null for anything that has ended. A
 *      page headed "Active sessions" that lists a signed-out session from last week
 *      misrepresents the security posture, and an operator checking "where am I signed
 *      in?" would be told there are more live sessions than there are.
 *
 *   2. **"Active" was INFERRED, not read.** The status cell said `Active` whenever
 *      `endedAt` was absent (`if (!entry.endedAt) return { text: "Active" ... }`).
 *      Absence of an end timestamp is not evidence of liveness: a session can be
 *      expired, revoked, or ended for a reason the caller did not model, and the
 *      backend distinguishes those with `endReason`. Inferring "active" from a null is
 *      the same mistake as inferring permission from a record's status, which §6
 *      corrects elsewhere in this round.
 *
 * ===========================================================================
 * THE MODEL
 * ===========================================================================
 * Every row is classified from the fields the backend supplies into one of six
 * groups, and an unmodelled combination is reported as UNKNOWN rather than rounded to
 * a comfortable one:
 *
 *   CURRENT   `current === true` — the session serving this request. Exactly one row
 *             should carry it; if more than one does, the page says so rather than
 *             picking one.
 *   ACTIVE    not current, and the backend reports it live. This requires POSITIVE
 *             evidence: `endedAt` absent AND `endReason` absent. If either is present
 *             the session has ended, whatever the other says.
 *   EXPIRED   `endReason` is IDLE_TIMEOUT or ABSOLUTE_TIMEOUT.
 *   REVOKED   `endReason` is REVOKED.
 *   ENDED     any other `endReason`, or `endedAt` present with no reason.
 *   UNKNOWN   a combination the contract does not define — e.g. `current === true` with
 *             an `endedAt`. Shown, labelled, and never counted as active.
 *
 * Nothing here decides whether a session is REVOCABLE or who may revoke it; that is
 * the backend's answer and this phase adds no session-management UI.
 */

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** The fields of `SessionHistoryEntry` this module reads. */
export type SessionLike = {
  current: boolean;
  createdAt: string;
  endedAt: string | null;
  endReason: string | null;
  ipClass?: string;
  userAgentFamily?: string;
};

export type SessionGroup = "CURRENT" | "ACTIVE" | "EXPIRED" | "REVOKED" | "ENDED" | "UNKNOWN";

export type ClassifiedSession = {
  readonly group: SessionGroup;
  /** The label to render in the outcome column. */
  readonly label: string;
  /** The tone the shared `StatusPill` understands. */
  readonly tone: "positive" | "neutral" | "caution" | "warning";
  /**
   * Whether the session is (or is not) still usable. `null` for UNKNOWN: the page
   * says it does not know rather than guessing either way.
   */
  readonly live: boolean | null;
  /** A sentence explaining the classification, for the row's title attribute. */
  readonly explanation: string;
};

/**
 * The end reasons the contract defines, and how each is presented.
 *
 * `RECOVERY_RESTRICTED` is kept separate from a plain revocation because it is a
 * security event the operator should recognise, not a routine sign-out.
 */
const END_REASON_PRESENTATION: Readonly<Record<string, { group: SessionGroup; label: string; tone: "caution" | "neutral" | "warning"; explanation: string }>> = {
  LOGOUT: { group: "ENDED", label: "Signed out", tone: "neutral", explanation: "You signed out of this session." },
  IDLE_TIMEOUT: { group: "EXPIRED", label: "Expired — inactive", tone: "caution", explanation: "The session expired after a period of inactivity." },
  ABSOLUTE_TIMEOUT: { group: "EXPIRED", label: "Expired — maximum lifetime", tone: "caution", explanation: "The session reached its maximum lifetime and expired." },
  REVOKED: { group: "REVOKED", label: "Revoked", tone: "caution", explanation: "The session was revoked before it expired." },
  RECOVERY_RESTRICTED: { group: "ENDED", label: "Ended by a recovery-code restriction", tone: "warning", explanation: "The session ended because a recovery-code restriction was applied to the account." },
};

// ---------------------------------------------------------------------------
// Classification
// ---------------------------------------------------------------------------

/**
 * Classify ONE session from the backend's fields.
 *
 * THE ONE INVARIANT THAT MATTERS: `live` is `true` only on positive evidence. Every
 * path that cannot prove liveness returns `false` or `null`, never `true` by default.
 */
export function classifySession(entry: SessionLike): ClassifiedSession {
  const hasEndedAt = entry.endedAt !== null && entry.endedAt !== undefined && entry.endedAt !== "";
  const hasReason = entry.endReason !== null && entry.endReason !== undefined && entry.endReason !== "";

  /*
   * A CURRENT SESSION THAT ALSO REPORTS AN END is a contradiction. The contract does
   * not define it, so it is surfaced as UNKNOWN: presenting it as current would tell
   * the operator the session they are using has already ended, and presenting it as
   * ended would hide that they are using it.
   */
  if (entry.current && hasEndedAt) {
    return {
      group: "UNKNOWN",
      label: "Contradictory state",
      tone: "warning",
      live: null,
      explanation: "The backend marked this session as current but also recorded an end time. The page will not guess which is right.",
    };
  }

  if (entry.current) {
    return {
      group: "CURRENT",
      label: "This session",
      tone: "positive",
      live: true,
      explanation: "This is the session making the request.",
    };
  }

  // Any end reason present means the session has ended, whatever `endedAt` says.
  if (hasReason) {
    const known = END_REASON_PRESENTATION[entry.endReason as string];
    if (known) {
      return { group: known.group, label: known.label, tone: known.tone, live: false, explanation: known.explanation };
    }
    /*
     * AN UNRECOGNISED REASON IS NOT "ACTIVE". A future backend reason (or a typo)
     * reaches here; the honest reading is that the session ended for a reason this
     * page does not model, and the code is shown so it can be quoted to support.
     */
    return {
      group: "ENDED",
      label: `Ended (${entry.endReason as string})`,
      tone: "neutral",
      live: false,
      explanation: "The session ended for a reason this page does not recognise. The code is shown so it can be reported.",
    };
  }

  if (hasEndedAt) {
    // Ended with no reason: still ended.
    return {
      group: "ENDED",
      label: "Ended",
      tone: "neutral",
      live: false,
      explanation: "The session has an end time but no recorded reason.",
    };
  }

  /*
   * POSITIVE EVIDENCE OF LIVENESS: no end time, no end reason, not the current
   * session. That is the only combination the page will call active.
   */
  return {
    group: "ACTIVE",
    label: "Signed in",
    tone: "positive",
    live: true,
    explanation: "The backend reports this session as live.",
  };
}

// ---------------------------------------------------------------------------
// Grouping a page of history
// ---------------------------------------------------------------------------

export type GroupedSessions = {
  readonly current: ClassifiedSession[];
  readonly active: ClassifiedSession[];
  readonly ended: ClassifiedSession[];
  readonly unknown: ClassifiedSession[];
  /**
   * How many sessions the page will describe as live: the current one plus any other
   * active ones. Computed from classifications, never from array length.
   */
  readonly liveCount: number;
  /**
   * True when more than one row claims to be the current session. The page warns
   * rather than quietly showing two "This session" rows.
   */
  readonly multipleCurrent: boolean;
};

/** Group a list of sessions, preserving the backend's order within each group. */
export function groupSessions(entries: readonly SessionLike[]): GroupedSessions {
  const current: ClassifiedSession[] = [];
  const active: ClassifiedSession[] = [];
  const ended: ClassifiedSession[] = [];
  const unknown: ClassifiedSession[] = [];

  for (const entry of entries) {
    const classified = classifySession(entry);
    if (classified.group === "CURRENT") current.push(classified);
    else if (classified.group === "ACTIVE") active.push(classified);
    else if (classified.group === "UNKNOWN") unknown.push(classified);
    else ended.push(classified);
  }

  return {
    current,
    active,
    ended,
    unknown,
    liveCount: current.length + active.length,
    multipleCurrent: current.length > 1,
  };
}

/**
 * The heading for the card.
 *
 * A HISTORY endpoint must not be headed "Active sessions". The heading states what the
 * list contains, and how much of it is live is stated separately as a count.
 */
export function sessionPanelHeading(): { title: string; description: string } {
  return {
    title: "Session history",
    description:
      "Every session recorded for your staff account, most recent first. A session ends on sign-out, inactivity or its maximum lifetime. Only sessions marked as live are currently signed in.",
  };
}

/** The one-line summary above the table. */
export function sessionSummary(grouped: GroupedSessions): string {
  if (grouped.liveCount === 0) return "No session is currently signed in.";
  if (grouped.liveCount === 1) return "1 session is currently signed in.";
  return `${grouped.liveCount} sessions are currently signed in.`;
}

/**
 * A warning when the backend reported more than one current session.
 *
 * Two rows carrying `current: true` is a backend contradiction, not something the UI
 * should resolve by picking the newest. Stated plainly so it can be reported.
 */
export function multipleCurrentWarning(grouped: GroupedSessions): string | null {
  return grouped.multipleCurrent
    ? "The backend marked more than one session as current. This page cannot tell which one you are using; report this rather than relying on either row."
    : null;
}
