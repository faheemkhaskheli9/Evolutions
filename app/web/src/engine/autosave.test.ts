import "fake-indexeddb/auto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Autosaver, readAutosave, readAutosaveInfo, writeAutosave, type Slot } from "./autosave";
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

describe("autosaved branches", () => {
  const data = (...v: number[]) => new Uint8Array(v);
  afterEach(() => vi.restoreAllMocks());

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
