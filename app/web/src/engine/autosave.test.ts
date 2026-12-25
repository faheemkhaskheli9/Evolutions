import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Autosaver, fitBranches, readAutosave, readAutosaveInfo, writeAutosave, type Slot } from "./autosave";
import { BranchSet } from "./branches";
import { CheckpointStore } from "./checkpoints";
import type { AutosaveInfo } from "./protocol";

const info = (year: number): AutosaveInfo => ({ template: "earth", seed: 1, year, savedAt: 1000 + year });
const bytes = (...v: number[]) => new Uint8Array(v).buffer;

describe("IndexedDB slot", () => {
  it("is empty at first, then holds the latest world", async () => {
    expect(await readAutosave()).toBeUndefined();
    await writeAutosave({ info: info(10), bytes: bytes(1, 2, 3) });
    await writeAutosave({ info: info(20), bytes: bytes(4, 5) });
    const slot = await readAutosave();
    expect(slot?.info).toEqual(info(20));
    expect(Array.from(new Uint8Array(slot!.bytes))).toEqual([4, 5]);
    expect(slot!.branches).toBeUndefined();
    expect(await readAutosaveInfo()).toEqual(info(20));
  });
});

const data = (...v: number[]) => new Uint8Array(v);

/** Main (parked in year 20) and a live branch from year 10, sharing the first checkpoint. */
function twoBranches() {
  const main = new CheckpointStore();
  const a = main.add(0, 0, "start", data(1));
  main.add(15, 2, "intervention", data(2, 2));
  const set = new BranchSet();
  set.reset(main, 0);
  const b = set.add(10, main.fork(a.id), null, "Wolves");
  set.active.head = data(9, 9, 9);
  set.active.year = 20;
  set.activeId = b.id;
  return set;
}
const slot = (set: BranchSet, year: number): Slot => ({ info: info(year), bytes: bytes(7), branches: set.saved(year) });

describe("autosaved branches", () => {
  afterEach(() => vi.restoreAllMocks());

  it("come back with their checkpoints", async () => {
    const set = twoBranches();
    await writeAutosave(slot(set, 30));
    const back = new BranchSet();
    back.restore((await readAutosave())!.branches!);
    set.active.year = 30;
    expect(back.infos()).toEqual(set.infos());
    expect(Array.from(back.get(1)!.head!)).toEqual([9, 9, 9]);
    expect(back.get(1)!.store.infos()).toEqual(set.get(1)!.store.infos());
    expect(back.get(1)!.store.total).toBe(3);
    // A checkpoint both have is still held only once.
    expect(back.active.store.latest()!.bytes).toBe(back.get(1)!.store.get(1)!.bytes);
    // New ids do not clash with the restored ones.
    expect(back.add(30, new CheckpointStore(), null).id).toBe(3);
    expect(back.get(1)!.store.add(25, 3, "periodic", data(3)).id).toBe(3);
  });

  it("writes each save once and drops what is no longer needed", async () => {
    const set = twoBranches();
    await writeAutosave(slot(set, 30));
    const put = vi.spyOn(IDBObjectStore.prototype, "put");
    const del = vi.spyOn(IDBObjectStore.prototype, "delete");
    await writeAutosave(slot(set, 40));
    expect(put).toHaveBeenCalledTimes(1);
    // Also after a reload, when the bytes were read back.
    const back = new BranchSet();
    back.restore((await readAutosave())!.branches!);
    await writeAutosave(slot(back, 50));
    expect(put).toHaveBeenCalledTimes(2);
    expect(del).not.toHaveBeenCalled();
    // Removing Main drops its head and the checkpoint only it had.
    back.remove(1);
    await writeAutosave(slot(back, 60));
    expect(del).toHaveBeenCalledTimes(2);
    expect((await readAutosave())!.branches!.list.map((b) => b.name)).toEqual(["Wolves"]);
  });

  it("leaves out a branch whose world is missing", async () => {
    const saved = twoBranches().saved(30);
    saved.list[0].head = null;
    const back = new BranchSet();
    back.restore(saved);
    expect(back.infos().map((b) => [b.name, b.parent, b.active])).toEqual([["Wolves", null, true]]);
  });

  it("saves less when everything does not fit", async () => {
    const real = IDBObjectStore.prototype.put;
    let limit = 1;
    vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (this: IDBObjectStore, v: unknown, k?: IDBValidKey) {
      if (v instanceof Uint8Array && v.byteLength <= limit) throw new DOMException("full", "QuotaExceededError");
      return real.call(this, v, k);
    });
    await writeAutosave(slot(twoBranches(), 30));
    let back = (await readAutosave())!;
    expect(back.branches!.list.map((b) => [b.name, b.head?.length, b.checkpoints.length])).toEqual([["Main", 3, 0], ["Wolves", undefined, 0]]);
    limit = 9;
    await writeAutosave(slot(twoBranches(), 40));
    back = (await readAutosave())!;
    expect(back.info).toEqual(info(40));
    expect(back.branches).toBeUndefined();
  });

  it("keeps the branches and the stored checkpoints when new ones do not fit", async () => {
    const set = twoBranches();
    expect(await writeAutosave(slot(set, 30))).toBe(true);
    const real = IDBObjectStore.prototype.put;
    vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (this: IDBObjectStore, v: unknown, k?: IDBValidKey) {
      if (v instanceof Uint8Array) throw new DOMException("full", "QuotaExceededError");
      return real.call(this, v, k);
    });
    set.active.store.add(35, 3, "periodic", data(5, 5, 5));
    expect(await writeAutosave(slot(set, 40))).toBe(true);
    const back = (await readAutosave())!;
    expect(back.info).toEqual(info(40));
    expect(back.branches!.list.map((b) => [b.name, b.head?.length, b.checkpoints.map((c) => c.year)])).toEqual([["Main", 3, [0, 15]], ["Wolves", undefined, [0]]]);
  });

  it("leaves out checkpoints, not branches, to stay within the browser's quota", async () => {
    const set = new BranchSet();
    for (let y = 0; y < 40; y++) set.active.store.add(y * 10, 0, y === 30 ? "jump" : "periodic", new Uint8Array(10));
    set.add(400, set.active.store.fork(), new Uint8Array(50));
    vi.stubGlobal("navigator", { storage: { estimate: () => Promise.resolve({ quota: 500 }) } });
    try {
      expect(await writeAutosave(slot(set, 400))).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
    const list = (await readAutosave())!.branches!.list;
    expect(list).toHaveLength(2);
    // 40 % of 500 is 200 bytes: 50 for the head and 75 for each branch's checkpoints.
    for (const b of list) {
      expect(b.checkpoints).toHaveLength(7);
      const years = b.checkpoints.map((c) => c.year);
      expect([years[0], years[6]]).toEqual([0, 390]);
      expect(years).toContain(300);
    }
  });

  it("keeps leaving out the same checkpoints", () => {
    const set = new BranchSet();
    for (let y = 0; y < 20; y++) set.active.store.add(y, 0, "periodic", new Uint8Array(10));
    const years = (budget: number) => fitBranches(set.saved(20), budget).list[0].checkpoints.map((c) => c.year);
    const first = years(100);
    expect(first).toHaveLength(10);
    expect(years(100)).toEqual(first);
    set.active.store.add(20, 0, "periodic", new Uint8Array(10));
    expect(years(100).filter((y) => y < 20 && !first.includes(y))).toEqual([]);
  });
});

/** Cache Storage with room for `room` bytes; `puts` lists the sizes written. */
class FakeCache {
  readonly held = new Map<string, Uint8Array>();
  readonly puts: number[] = [];
  room = Infinity;
  private url = (k: string) => new URL(k, "http://localhost").href;
  get used() {
    return [...this.held.values()].reduce((t, b) => t + b.length, 0);
  }
  open = async () => this;
  keys = async () => [...this.held.keys()].map((url) => ({ url }));
  match = async (k: string) => (this.held.has(this.url(k)) ? new Response(this.held.get(this.url(k))) : undefined);
  delete = async (k: string) => this.held.delete(this.url(k));
  put = async (k: string, r: Response) => {
    const b = new Uint8Array(await r.arrayBuffer());
    if (this.used + b.length > this.room) throw new DOMException("full", "QuotaExceededError");
    this.puts.push(b.length);
    this.held.set(this.url(k), b);
  };
}

describe("autosave in Cache Storage", () => {
  let cache: FakeCache;
  let last: Promise<unknown>;
  const useCache = () => {
    vi.stubGlobal("caches", cache);
    vi.stubGlobal("navigator", {
      locks: { request: (_: string, fn: () => Promise<unknown>) => (last = last.then(fn, fn)) },
    });
  };
  beforeEach(() => {
    vi.stubGlobal("indexedDB", new IDBFactory());
    cache = new FakeCache();
    last = Promise.resolve();
    useCache();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });
  const shape = (s: Slot | undefined) => s?.branches?.list.map((b) => [b.name, b.head?.length, b.checkpoints.map((c) => c.year)]);
  const all = [["Main", 3, [0, 15]], ["Wolves", undefined, [0]]];

  it("puts only a small record in IndexedDB, and each save in the cache once", async () => {
    const put = vi.spyOn(IDBObjectStore.prototype, "put");
    const set = twoBranches();
    expect(await writeAutosave(slot(set, 30))).toBe(true);
    // The world, Main's head and the two checkpoints; later only the world.
    expect([...cache.puts].sort()).toEqual([1, 1, 2, 3]);
    await writeAutosave(slot(set, 40));
    expect(cache.puts).toHaveLength(5);
    expect(put.mock.calls.map((c) => c[1])).toEqual(["latest", "latest"]);
    expect(JSON.stringify(put.mock.calls[1][0])).toContain('"bytes":"blob:');
    // The first world is gone.
    expect(cache.held.size).toBe(4);
    const back = (await readAutosave())!;
    expect(back.info).toEqual(info(40));
    expect(await readAutosaveInfo()).toEqual(info(40));
    expect(Array.from(new Uint8Array(back.bytes))).toEqual([7]);
    expect(shape(back)).toEqual(all);
    // Also after a reload, when the bytes were read back.
    const again = new BranchSet();
    again.restore(back.branches!);
    await writeAutosave(slot(again, 50));
    expect(cache.puts).toHaveLength(6);
    again.remove(1);
    await writeAutosave(slot(again, 60));
    expect(cache.held.size).toBe(2);
  });

  it("moves an autosave from IndexedDB", async () => {
    vi.unstubAllGlobals();
    vi.stubGlobal("indexedDB", new IDBFactory());
    await writeAutosave(slot(twoBranches(), 30));
    useCache();
    expect(await readAutosaveInfo()).toEqual(info(30));
    const back = (await readAutosave())!;
    expect(shape(back)).toEqual(all);
    const del = vi.spyOn(IDBObjectStore.prototype, "delete");
    await writeAutosave({ ...back, info: info(40) });
    expect(del).toHaveBeenCalledTimes(3);
    expect(cache.held.size).toBe(4);
    expect(shape(await readAutosave())).toEqual(all);
  });

  it("keeps the last autosave when a save is cut short, and cleans up after it", async () => {
    const set = twoBranches();
    await writeAutosave(slot(set, 30));
    set.active.store.add(35, 3, "periodic", data(5, 5, 5));
    const put = vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(() => {
      throw new Error("closed");
    });
    await expect(writeAutosave(slot(set, 40))).rejects.toThrow();
    put.mockRestore();
    const back = await readAutosave();
    expect(back!.info).toEqual(info(30));
    expect(shape(back)).toEqual(all);
    await writeAutosave(back!);
    expect(cache.held.size).toBe(4);
  });

  it("leaves out new checkpoints, then branches, when the cache is full", async () => {
    const set = twoBranches();
    await writeAutosave(slot(set, 30));
    cache.room = cache.used + 2; // room for the next world, not for the checkpoint
    set.active.store.add(35, 3, "periodic", data(5, 5, 5));
    expect(await writeAutosave(slot(set, 40))).toBe(true);
    expect(shape(await readAutosave())).toEqual(all);
    // A world that only fits in the place of the branches.
    cache.room = 8;
    expect(await writeAutosave({ ...slot(set, 50), bytes: bytes(1, 2, 3, 4, 5, 6) })).toBe(false);
    const back = (await readAutosave())!;
    expect([back.info, back.bytes.byteLength, back.branches]).toEqual([info(50), 6, undefined]);
    // A world that does not fit at all: the last one stays.
    await expect(writeAutosave({ ...slot(set, 60), bytes: new ArrayBuffer(9) })).rejects.toThrow("full");
    expect((await readAutosave())!.info).toEqual(info(50));
  });

  it("offers nothing when the world is missing", async () => {
    await writeAutosave(slot(twoBranches(), 30));
    cache.held.clear();
    expect(await readAutosaveInfo()).toBeUndefined();
    expect(await readAutosave()).toBeUndefined();
  });

  it("does not mix the saves of two tabs", async () => {
    const a = twoBranches();
    const b = new BranchSet();
    await Promise.all([writeAutosave(slot(a, 30)), writeAutosave(slot(b, 40)), writeAutosave(slot(a, 50))]);
    const back = await readAutosave();
    expect(back!.info).toEqual(info(50));
    expect(shape(back)).toEqual(all);
    expect(cache.held.size).toBe(4);
  });
});

/** A write the test finishes by hand. */
function controlledWriter() {
  const writes: { info: AutosaveInfo; done: () => void; fail: () => void }[] = [];
  const write = ({ info: i }: Slot) =>
    new Promise<void>((resolve, reject) => writes.push({ info: i, done: resolve, fail: () => reject(new Error("quota")) }));
  return { writes, write };
}

describe("Autosaver", () => {
  let year = 0;
  const world = (): Slot => ({ info: info(++year), bytes: bytes(year) });

  it("writes only after the world changed", async () => {
    const { writes, write } = controlledWriter();
    const a = new Autosaver(write, world);
    void a.save();
    expect(writes).toHaveLength(0);
    a.dirty = true;
    const p = a.save();
    expect(writes).toHaveLength(1);
    expect(a.dirty).toBe(false);
    writes[0].done();
    await p;
    void a.save();
    expect(writes).toHaveLength(1);
  });

  it("writes nothing when there is no world", async () => {
    const { writes, write } = controlledWriter();
    const a = new Autosaver(write, () => null);
    a.dirty = true;
    await a.save();
    expect(writes).toHaveLength(0);
  });

  // Phase 5 web bug 9: a new world could go unsaved for a minute if an older save was
  // still being written.
  it("saves a change made during a write once that write finishes", async () => {
    const { writes, write } = controlledWriter();
    const a = new Autosaver(write, world);
    a.dirty = true;
    void a.save();
    a.dirty = true; // a new world is created while the first write runs
    const queued = a.save();
    expect(writes).toHaveLength(1);
    writes[0].done();
    await Promise.resolve();
    await new Promise((r) => setTimeout(r));
    expect(writes).toHaveLength(2);
    expect(writes[1].info.year).toBeGreaterThan(writes[0].info.year);
    writes[1].done();
    await queued;
    expect(a.dirty).toBe(false);
  });

  it("ignores write errors and keeps saving later changes", async () => {
    const { writes, write } = controlledWriter();
    const a = new Autosaver(write, world);
    a.dirty = true;
    const p = a.save();
    writes[0].fail();
    await expect(p).resolves.toBeUndefined();
    a.dirty = true;
    void a.save();
    expect(writes).toHaveLength(2);
  });
});
