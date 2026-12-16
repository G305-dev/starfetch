import { A45_UUID } from "./operations-a45";

export type Write45 = {
  actor: string;
  operation: string;
  path: string;
  targetId: string;
  version: number;
  ifMatch: string | null;
  bodyText: string;
};
export function sameWrite(a: Write45, b: Write45) {
  return (
    a.actor === b.actor &&
    a.operation === b.operation &&
    a.path === b.path &&
    a.targetId === b.targetId &&
    a.version === b.version &&
    a.ifMatch === b.ifMatch &&
    a.bodyText === b.bodyText
  );
}
// A retry needs both an explicit click and a new challenge. Only immutable request data lives here.
export class Intent45 {
  private current?: { intent: Write45; key: string; phase: "sending" | "unknown" | "done" | "stale" };
  begin(intent: Write45, retry: boolean, generate: () => string): string | null {
    if (!A45_UUID.test(intent.actor)) return null;
    if (this.current) {
      if (!retry || this.current.phase !== "unknown" || !sameWrite(this.current.intent, intent)) return null;
      this.current.phase = "sending";
    } else {
      if (retry) return null;
      this.current = { intent: Object.freeze({ ...intent }), key: generate(), phase: "sending" };
    }
    return this.current.key;
  }
  finish(result: "unknown" | "done" | "stale" | "denied") {
    if (this.current?.phase !== "sending") return;
    if (result === "denied") this.current = undefined;
    else this.current.phase = result;
  }
}

// A refresh may destroy every React ref after a draft was accepted but before its
// response arrived. Keep a per-tab random seed and a one-way fingerprint only.
// No form values, identity, idempotency header, credential or grant are persisted.
type RecoveryStore = Pick<Storage, "getItem" | "setItem" | "removeItem">;
async function digest(input: string) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

async function draftSlot(actor: string) {
  if (!A45_UUID.test(actor)) throw new Error("Invalid operator");
  return "sf.a45.pending." + (await digest(JSON.stringify([actor, "transactionPrepare"])));
}

export async function pendingDraft45(actor: string, store: RecoveryStore) {
  return store.getItem(await draftSlot(actor)) !== null;
}

export async function reserveDraft45(
  intent: Write45,
  retry: boolean,
  store: RecoveryStore,
  generate: () => string,
) {
  if (intent.operation !== "transactionPrepare" || !A45_UUID.test(intent.actor))
    throw new Error("Invalid draft");
  const slot = await draftSlot(intent.actor);
  const saved = store.getItem(slot);
  if (saved !== null && !/^[\w-]{43}\.[\w-]{43}$/.test(saved)) throw new Error("Invalid recovery record");
  if (retry && saved === null) throw new Error("Missing recovery record");
  const seed = saved?.slice(0, 43) ?? generate();
  const bytes = JSON.stringify([
    intent.actor,
    intent.operation,
    intent.path,
    intent.targetId,
    intent.version,
    intent.ifMatch,
    intent.bodyText,
  ]);
  const mark = seed + "." + (await digest("match/" + seed + "/" + bytes));
  if (saved !== null && saved !== mark) return null;
  const key = await digest("request/" + seed + "/" + bytes);
  // Do not overwrite a competing reservation while Web Crypto was running.
  if (store.getItem(slot) !== saved) throw new Error("Recovery record changed");
  if (saved === null) store.setItem(slot, mark);
  if (store.getItem(slot) !== mark) throw new Error("Recovery record unavailable");
  return {
    key,
    restored: saved !== null,
    release() {
      // A storage error must never turn a confirmed receipt into a second submission.
      try {
        if (store.getItem(slot) === mark) store.removeItem(slot);
      } catch {
        /* keep the safe reservation */
      }
    },
  };
}
