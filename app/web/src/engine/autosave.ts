// Autosave of the current world in IndexedDB (PRD FR-P1). One slot: the latest world,
// with its branches and checkpoints. Their bytes never change once taken, so each is
// stored under its own key and written only once; the slot refers to them by key.

import type { SavedBranches } from "./branches";
import type { AutosaveInfo } from "./protocol";

const DB = "evolutions";
const STORE = "autosave";
const KEY = "latest";
const BLOB = "blob:";

export interface Slot {
  info: AutosaveInfo;
  bytes: ArrayBuffer;
  /** Missing in autosaves from before branches were kept, or when there was no room for them. */
  branches?: SavedBranches;
}

interface StoredSlot {
  info: AutosaveInfo;
  bytes: ArrayBuffer;
  branches?: SavedBranches<string>;
}

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/** Runs `fn` in one transaction, so a slot and its blobs always belong together; resolves to what `fn` returned a getter for. */
async function run<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => () => T): Promise<T> {
  const db = await open();
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      const result = fn(tx.objectStore(STORE));
      tx.oncomplete = () => resolve(result());
      tx.onerror = tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

/** The key each save is stored under, for saves written or read in this session. */
const keys = new WeakMap<Uint8Array, string>();
const session = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
let nextKey = 1;

function keyOf(bytes: Uint8Array): string {
  let k = keys.get(bytes);
  if (!k) keys.set(bytes, (k = `${BLOB}${session}-${nextKey++}`));
  return k;
}

function put(slot: Slot): Promise<void> {
  const blobs = new Map<string, Uint8Array>();
  const ref = (b: Uint8Array) => {
    const k = keyOf(b);
    blobs.set(k, b);
    return k;
  };
  const stored: StoredSlot = {
    info: slot.info,
    bytes: slot.bytes,
    branches: slot.branches && {
      ...slot.branches,
      list: slot.branches.list.map((b) => ({ ...b, head: b.head && ref(b.head), checkpoints: b.checkpoints.map((c) => ({ ...c, bytes: ref(c.bytes) })) })),
    },
  };
  return run("readwrite", (s) => {
    const have = s.getAllKeys();
    have.onsuccess = () => {
      // What is no longer needed goes first, to make room.
      for (const k of have.result) if (String(k).startsWith(BLOB) && !blobs.delete(String(k))) s.delete(k);
      for (const [k, b] of blobs) s.put(b, k);
      s.put(stored, KEY);
    };
    return () => {};
  });
}

/**
 * Stores the world and its branches. When that fails (they may not fit the browser's
 * quota), tries again without the checkpoints, then with the world alone.
 */
export async function writeAutosave(slot: Slot): Promise<void> {
  const b = slot.branches;
  if (b) {
    for (const branches of [b, { ...b, list: b.list.map((x) => ({ ...x, checkpoints: [] })) }]) {
      try {
        return await put({ ...slot, branches });
      } catch {
        // Try with less.
      }
    }
  }
  return put({ info: slot.info, bytes: slot.bytes });
}

/** What the autosave holds, without loading the branches. */
export const readAutosaveInfo = () =>
  run("readonly", (s) => {
    const req: IDBRequest<StoredSlot | undefined> = s.get(KEY);
    return () => req.result?.info;
  });

export async function readAutosave(): Promise<Slot | undefined> {
  const blobs = new Map<string, Uint8Array>();
  const stored = await run("readonly", (s) => {
    const req: IDBRequest<StoredSlot | undefined> = s.get(KEY);
    req.onsuccess = () => {
      const wanted = new Set(req.result?.branches?.list.flatMap((b) => [...(b.head ? [b.head] : []), ...b.checkpoints.map((c) => c.bytes)]));
      for (const k of wanted) {
        const r: IDBRequest<Uint8Array | undefined> = s.get(k);
        r.onsuccess = () => {
          if (!r.result) return;
          blobs.set(k, r.result);
          keys.set(r.result, k);
        };
      }
    };
    return () => req.result;
  });
  if (!stored) return undefined;
  const { info, bytes, branches: b } = stored;
  if (!b) return { info, bytes };
  const list = b.list.map((x) => ({
    ...x,
    head: x.head === null ? null : (blobs.get(x.head) ?? null),
    checkpoints: x.checkpoints.flatMap((c) => {
      const data = blobs.get(c.bytes);
      return data ? [{ ...c, bytes: data }] : [];
    }),
  }));
  return { info, bytes, branches: { ...b, list } };
}

/**
 * Decides when to write the autosave: only after the world changed (`dirty`), never two
 * writes at once, and a save asked for during a write runs when it finishes, so a new
 * world is not skipped. Write errors are ignored: autosave is best-effort (private
 * windows, quota).
 */
export class Autosaver {
  /** The world changed since the last autosave (time ran, an intervention, a new world). */
  dirty = false;
  private writing: Promise<void> | null = null;
  private pending = false;

  constructor(
    private write: (slot: Slot) => Promise<unknown>,
    /** The world to save, or null when there is none. */
    private snapshot: () => Slot | null,
  ) {}

  /** Saves if the world changed. Resolves when this save (and any queued after it) is written. */
  save(): Promise<void> {
    if (!this.dirty) return this.writing ?? Promise.resolve();
    if (this.writing) {
      this.pending = true;
      return this.writing;
    }
    const slot = this.snapshot();
    if (!slot) return Promise.resolve();
    this.dirty = false;
    this.writing = this.write(slot)
      .then(
        () => {},
        () => {},
      )
      .then(() => {
        this.writing = null;
        if (this.pending) {
          this.pending = false;
          return this.save();
        }
      });
    return this.writing;
  }
}
