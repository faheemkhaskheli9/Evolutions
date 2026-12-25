// Autosave of the current world in the browser (PRD FR-P1). One slot: the latest world,
// with its branches and checkpoints. The slot is a small IndexedDB record that refers to
// the saves by key; the saves themselves are in Cache Storage, because Chromium's private
// windows never free overwritten IndexedDB data. A save never changes once taken, so each
// is written only once. Without Cache Storage (or locks), everything is in IndexedDB.

import type { SavedBranches } from "./branches";
import { CheckpointStore } from "./checkpoints";
import type { AutosaveInfo } from "./protocol";

const DB = "evolutions";
const STORE = "autosave";
const KEY = "latest";
const BLOB = "blob:";
/** The cache with the saves, and the lock that keeps two tabs from mixing theirs. */
const CACHE = "evolutions-autosave";
const PATH = "/autosave/";

export interface Slot {
  info: AutosaveInfo;
  bytes: ArrayBuffer;
  /** Missing in autosaves from before branches were kept, or when there was no room for them. */
  branches?: SavedBranches;
}

interface StoredSlot {
  info: AutosaveInfo;
  /** The key of the world's save, or the save itself when it is in IndexedDB. */
  bytes: string | ArrayBuffer;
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

/** The keys in the latest slot written or read in this session. */
let storedKeys = new Set<string>();

/** The keys a stored slot refers to: the world's first, then the branches'. */
function keysIn(slot: StoredSlot | undefined): string[] {
  const world = typeof slot?.bytes === "string" ? [slot.bytes] : [];
  return [...world, ...(slot?.branches?.list.flatMap((b) => [...(b.head ? [b.head] : []), ...b.checkpoints.map((c) => c.bytes)]) ?? [])];
}

/** The cache for the saves, or undefined where the browser has none. */
async function openCache(): Promise<Cache | undefined> {
  if (!globalThis.caches || !globalThis.navigator?.locks) return undefined;
  return caches.open(CACHE).catch(() => undefined);
}

/** Runs `fn` while no other tab reads or writes the autosave: the cache is not part of a transaction. */
const locked = <T>(fn: () => Promise<T>): Promise<T> => (globalThis.navigator?.locks ? (navigator.locks.request(CACHE, fn) as Promise<T>) : fn());

const readSlot = () =>
  run("readonly", (s) => {
    const req: IDBRequest<StoredSlot | undefined> = s.get(KEY);
    return () => req.result;
  });

/** Stores the slot. The stored one stays complete until the new one is, except that `makeRoom` gives up its branches first. */
function put(slot: Slot, makeRoom = false): Promise<void> {
  return locked(async () => {
    const cache = await openCache();
    const blobs = new Map<string, Uint8Array>();
    const ref = (b: Uint8Array) => {
      const k = keyOf(b);
      blobs.set(k, b);
      return k;
    };
    const stored: StoredSlot = {
      info: slot.info,
      bytes: cache ? ref(new Uint8Array(slot.bytes)) : slot.bytes,
      branches: slot.branches && {
        ...slot.branches,
        list: slot.branches.list.map((b) => ({ ...b, head: b.head && ref(b.head), checkpoints: b.checkpoints.map((c) => ({ ...c, bytes: ref(c.bytes) })) })),
      },
    };
    if (!cache) {
      await putSlot(stored, blobs);
    } else {
      const old = await readSlot();
      const keep = new Set([...blobs.keys(), ...(makeRoom ? keysIn(old && { ...old, branches: undefined }) : keysIn(old))]);
      const have = new Set((await cache.keys()).map((r) => new URL(r.url).pathname.slice(PATH.length)));
      const drop = async (needed: { has(k: string): boolean }) => {
        for (const k of have) if (!needed.has(k) && (await cache.delete(PATH + k))) have.delete(k);
      };
      // Also what an interrupted or failed save left behind.
      await drop(keep);
      for (const [k, b] of blobs) {
        if (have.has(k)) continue;
        await cache.put(PATH + k, new Response(b));
        have.add(k);
      }
      await putSlot(stored, new Map());
      // The new slot is stored: what cannot be dropped now goes with the next save.
      await drop(blobs).catch(() => {});
    }
    storedKeys = new Set(blobs.keys());
  });
}

/** Writes the slot to IndexedDB with the saves it needs there, and drops all others. */
function putSlot(stored: StoredSlot, blobs: Map<string, Uint8Array>): Promise<void> {
  const missing = new Map(blobs);
  return run("readwrite", (s) => {
    const have = s.getAllKeys();
    have.onsuccess = () => {
      // What is no longer needed goes first, to make room.
      for (const k of have.result) if (String(k).startsWith(BLOB) && !missing.delete(String(k))) s.delete(k);
      for (const [k, b] of missing) s.put(b, k);
      s.put(stored, KEY);
    };
    return () => {};
  });
}

/** The branches' saves take at most this much, however much room the browser reports: it may have less. */
export const MAX_SAVED_BYTES = 384 * 1024 * 1024;
/** …and at most this share of the quota: the old saves are only dropped once the new ones are stored, and browsers may free their space late. */
const QUOTA_SHARE = 0.4;

async function savedBudget(): Promise<number> {
  const quota = await globalThis.navigator?.storage?.estimate?.().then(
    (e) => e.quota,
    () => undefined,
  );
  return Math.min(MAX_SAVED_BYTES, (quota ?? Infinity) * QUOTA_SHARE);
}

/** The branches (by id) a checkpoint was left out of, so the choice stays the same and nothing is written again. */
const leftOut = new WeakMap<Uint8Array, Set<number>>();

/** Leaves out checkpoints, evenly over the branches, until the saves fit in `budget` bytes. Every branch keeps its head. */
export function fitBranches(b: SavedBranches, budget: number): SavedBranches {
  const list = b.list.map((x) => ({ ...x, checkpoints: x.checkpoints.filter((c) => !leftOut.get(c.bytes)?.has(x.id)) }));
  const size = (blobs: Iterable<Uint8Array>) => [...new Set(blobs)].reduce((t, x) => t + x.byteLength, 0);
  const heads = list.flatMap((x) => (x.head ? [x.head] : []));
  if (size([...heads, ...list.flatMap((x) => x.checkpoints.map((c) => c.bytes))]) <= budget) return { ...b, list };
  const each = Math.max(0, budget - size(heads)) / list.length;
  for (const x of list) {
    const store = CheckpointStore.of(x.checkpoints);
    store.budget = each;
    store.thin(x.year);
    const kept = store.entries();
    for (const c of x.checkpoints) if (!kept.includes(c)) leftOut.set(c.bytes, (leftOut.get(c.bytes) ?? new Set()).add(x.id));
    x.checkpoints = kept;
  }
  return { ...b, list };
}

/**
 * Stores the world and its branches, with as many checkpoints as there is room for. When
 * that fails (the browser may have less room than it reports), tries again with only the
 * checkpoints that are stored already, then without any, then with the world alone.
 * Resolves to whether the branches were stored.
 */
export async function writeAutosave(slot: Slot): Promise<boolean> {
  if (slot.branches) {
    const b = fitBranches(slot.branches, await savedBudget());
    const only = (keep: (bytes: Uint8Array) => boolean) => ({ ...b, list: b.list.map((x) => ({ ...x, checkpoints: x.checkpoints.filter((c) => keep(c.bytes)) })) });
    for (const branches of [() => b, () => only((x) => storedKeys.has(keyOf(x))), () => only(() => false)]) {
      try {
        await put({ ...slot, branches: branches() });
        return true;
      } catch {
        // Try with less.
      }
    }
  }
  const world = { info: slot.info, bytes: slot.bytes };
  await put(world).catch((e) => {
    if (e?.name !== "QuotaExceededError") throw e;
    return put(world, true);
  });
  return false;
}

/** What the autosave holds, without loading it. */
export const readAutosaveInfo = () =>
  locked(async () => {
    const slot = await readSlot();
    if (typeof slot?.bytes === "string" && !(await (await openCache())?.match(PATH + slot.bytes))) return undefined;
    return slot?.info;
  });

/** The stored slot and the saves it refers to, as far as they are there. */
async function load() {
  const blobs = new Map<string, Uint8Array>();
  const stored = await run("readonly", (s) => {
    const req: IDBRequest<StoredSlot | undefined> = s.get(KEY);
    req.onsuccess = () => {
      for (const k of new Set(keysIn(req.result))) {
        const r: IDBRequest<Uint8Array | undefined> = s.get(k);
        r.onsuccess = () => r.result && blobs.set(k, r.result);
      }
    };
    return () => req.result;
  });
  const missing = new Set(keysIn(stored).filter((k) => !blobs.has(k)));
  const cache = missing.size ? await openCache() : undefined;
  for (const k of cache ? missing : []) {
    const r = await cache!.match(PATH + k);
    if (r) blobs.set(k, new Uint8Array(await r.arrayBuffer()));
  }
  return { stored, blobs };
}

export async function readAutosave(): Promise<Slot | undefined> {
  const { stored, blobs } = await locked(load);
  if (!stored) return undefined;
  for (const [k, b] of blobs) keys.set(b, k);
  storedKeys = new Set(blobs.keys());
  const { info, branches: b } = stored;
  const bytes = typeof stored.bytes === "string" ? (blobs.get(stored.bytes)?.buffer as ArrayBuffer | undefined) : stored.bytes;
  if (!bytes) return undefined;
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
