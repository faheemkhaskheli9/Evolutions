/// <reference lib="webworker" />
// Engine host: owns the WASM simulation, runs the time loop, and streams frames
// to the UI (System Design §5 and §7).

import init, { Engine, ReplayRun, check_design, check_template, make_template } from "../wasm/evo_wasm.js";
import { Autosaver, readAutosave, readAutosaveInfo, writeAutosave, type Slot } from "./autosave";
import { listTemplates, removeTemplate, storeTemplate } from "./userTemplates";
import { CheckpointStore, compress, decompress, type CheckpointReason } from "./checkpoints";
import { BranchSet, sharedSpecies, type SavedBranches } from "./branches";
import { exportFiles, type CompareSide, type DesignReport, type FrameMsg, type FromWorker, type ModeChoice, type SimEvent, type SpeciesInfo, type StopCondition, type ToWorker } from "./protocol";
import { smoothSpeed } from "../util";

const ctx = self as unknown as DedicatedWorkerGlobalScope;

let engine: Engine | null = null;
let playing = false;
let speed = 86400; // sim-seconds per real second (1 day / s)
let modeChoice: ModeChoice = "Auto";
/** The mode choice to return to when a focus region ends (focusing locks Individual mode). */
let modeBeforeFocus: ModeChoice | null = null;
let carryMinutes = 0;
let lastTick = performance.now();
let eventsSent = 0;
let lastSpeciesPost = 0;
let lastDensityPost = 0;
let lastForagePost = 0;
let slowSince = 0;
let achieved = 0;
let capExceeded = false;
let jumping = false;
let cancelJump = false;

/** Day of the year the snow cover was last sent for (NaN: send on the next frame). */
let snowDay = NaN;
let precip: Float32Array | null = null;
let densityOn = false;
let densitySpecies: number | null = null;
let lastAutosave = 0;
/** The user was told that the autosave lacks the other branches. */
let toldBranchesLost = false;
const writeSlot = async (slot: Slot) => {
  const kept = await writeAutosave(slot);
  if (!kept && !toldBranchesLost && (slot.branches?.list.length ?? 0) > 1)
    post({ type: "notice", message: "The browser is out of storage: only the branch on screen is autosaved. Use Save to keep the others." });
  toldBranchesLost = !kept;
};
const autosaver = new Autosaver(writeSlot, () => {
  if (!engine) return null;
  const info = JSON.parse(engine.world_info());
  const year = engine.year();
  return { info: { template: info.template, seed: info.seed, year, savedAt: Date.now() }, bytes: engine.save().buffer as ArrayBuffer, branches: branches.saved(year) };
});

/** Above this speed the engine uses Population mode in Auto (sim-seconds per second). */
const POPULATION_SPEED = 30 * 86400;
/** At or above this speed Auto uses Macro mode (PRD FR-T4). */
const MACRO_SPEED = 10_000 * 365.25 * 86400;
/** Jumps at least this long run in Macro mode (System Design §5). */
const MACRO_JUMP_YEARS = 20_000;
/** Simulated years per Macro-mode step. */
const MACRO_STEP_YEARS = 1000;
const AUTOSAVE_MS = 60_000;

/** Branches of the world's timeline (PRD FR-T7); only the active one is live. */
const branches = new BranchSet();
/** Checkpoints for rewind (PRD FR-T6), of the active branch. */
let checkpoints = branches.active.store;
/** Bumped when the history is replaced, so a checkpoint still compressing is dropped. */
let cpGeneration = 0;
let cpInFlight = 0;
let lastCpYear = 0;
let lastCpReal = 0;
let rewinding = false;
/** A checkpoint every this many simulated years… */
const CHECKPOINT_YEARS = 10;
/** …or, while time moves slowly (Individual mode), every this many milliseconds… */
const CHECKPOINT_IDLE_MS = 30_000;
/** …but at most one per this many milliseconds, so fast-forwarding stays fast. */
const CHECKPOINT_MIN_MS = 1_000;

function post(msg: FromWorker, transfer: Transferable[] = []) {
  ctx.postMessage(msg, transfer);
}

function fail(e: unknown) {
  // A Rust panic traps the WASM instance and leaves the engine unusable; drop it so the
  // UI asks for a new world instead of failing on every call.
  if (e instanceof WebAssembly.RuntimeError) {
    engine = null;
    playing = false;
    post({ type: "error", message: `The simulation crashed (${e.message}). Create or open a world to continue.` });
    return;
  }
  post({ type: "error", message: e instanceof Error ? e.message : String(e) });
}

function replaceEngine(next: Engine) {
  engine?.free();
  engine = next;
  playing = false;
}

/** Keeps the latest world in IndexedDB so a closed tab can resume (PRD FR-P1). */
function autosave() {
  lastAutosave = performance.now();
  autosaver.save();
}

/** Autosaves in a few seconds rather than now, so a switch of branch stays quick. */
function autosaveSoon() {
  autosaver.dirty = true;
  lastAutosave = performance.now() - AUTOSAVE_MS + 5000;
}

function postCheckpoints() {
  post({ type: "checkpoints", list: checkpoints.infos(), bytes: checkpoints.total, budget: checkpoints.budget });
}

/**
 * Keeps the current state as a checkpoint; it is compressed in the background. When it
 * is taken for a `change` to the world, that is made here: if it fails, no checkpoint is kept.
 */
function checkpoint(reason: CheckpointReason, change?: () => void) {
  if (!engine) return;
  const year = engine.year();
  const events = JSON.parse(engine.status()).events as number;
  const bytes = engine.save();
  change?.();
  const generation = cpGeneration;
  const store = checkpoints;
  lastCpYear = year;
  lastCpReal = performance.now();
  cpInFlight++;
  compress(bytes)
    .then((packed) => {
      if (generation !== cpGeneration) return;
      store.add(year, events, reason, packed);
      autosaver.dirty = true;
      if (store === checkpoints) postCheckpoints();
    })
    .catch(fail)
    .finally(() => cpInFlight--);
}

function maybeCheckpoint() {
  if (!engine || cpInFlight > 0) return;
  const elapsed = performance.now() - lastCpReal;
  const years = engine.year() - lastCpYear;
  if (elapsed >= CHECKPOINT_MIN_MS && (years >= CHECKPOINT_YEARS || (elapsed >= CHECKPOINT_IDLE_MS && years > 0))) checkpoint("periodic");
}

/** Starts a new history: the checkpoints of the previous world no longer apply. */
function resetCheckpoints() {
  cpGeneration++;
  checkpoints = new CheckpointStore();
  branches.reset(checkpoints, engine?.year() ?? 0);
  checkpoint("start");
  postCheckpoints();
  postBranches();
}

/** Carries on with the branches and checkpoints autosaved with the live world. */
function restoreBranches(saved: SavedBranches) {
  cpGeneration++;
  branches.restore(saved);
  checkpoints = branches.active.store;
  lastCpYear = branches.active.year;
  lastCpReal = performance.now();
  if (checkpoints.size === 0) checkpoint("start");
}

function postBranches() {
  if (engine) branches.active.year = engine.year();
  post({ type: "branches", list: branches.infos() });
}

/** Keeps the live world as the active branch's head, so another branch can take its place. */
function park() {
  if (!engine) return;
  const b = branches.active;
  b.year = engine.year();
  // Kept uncompressed: decompressing would make switching back several times slower.
  b.head = engine.save();
}

/**
 * Makes branch `id` the live world: its head is loaded and its checkpoints shown. The
 * branch it replaces is parked only once that worked, so a failure changes nothing.
 */
async function activate(id: number, message: string) {
  const b = branches.get(id);
  if (!b?.head) return;
  const next = Engine.load(await decompress(b.head));
  park();
  branches.activeId = id;
  b.head = null;
  checkpoints = b.store;
  replaceEngine(next);
  lastCpYear = b.year;
  lastCpReal = performance.now();
  sendCreated(false, false);
  autosaveSoon();
  postCheckpoints();
  postBranches();
  post({ type: "notice", message });
}

/**
 * Splits a new branch off the active one, at checkpoint `from` or at the present, and
 * switches to it. The branch it came from keeps its whole history.
 */
async function branchFrom(from: number | null) {
  if (!engine || jumping || rewinding) return;
  const cp = from === null ? undefined : checkpoints.get(from);
  if (from !== null && !cp) return;
  rewinding = true;
  playing = false;
  try {
    if (!cp) {
      // From the present: the live world simply carries on as the new branch.
      const year = engine.year();
      const parent = branches.active;
      const b = branches.add(year, checkpoints.fork(), null);
      park();
      branches.activeId = b.id;
      checkpoints = b.store;
      checkpoint("branch");
      autosaveSoon();
      postCheckpoints();
      postBranches();
      post({ type: "notice", message: `Started "${b.name}" in year ${Math.floor(year).toLocaleString()}; "${parent.name}" is kept as it is.` });
    } else {
      const b = branches.add(cp.year, checkpoints.fork(cp.id), cp.bytes);
      try {
        await activate(b.id, `Started "${b.name}" from year ${Math.floor(cp.year).toLocaleString()}; "${branches.get(b.parent!)!.name}" is kept as it is.`);
      } catch (e) {
        branches.remove(b.id);
        throw e;
      }
    }
  } catch (e) {
    fail(e);
  } finally {
    rewinding = false;
  }
}

async function switchBranch(id: number) {
  if (!engine || jumping || rewinding || id === branches.activeId || !branches.get(id)) return;
  rewinding = true;
  playing = false;
  try {
    const b = branches.get(id)!;
    await activate(id, `Switched to "${b.name}" (year ${Math.floor(b.year).toLocaleString()}).`);
  } catch (e) {
    fail(e);
  } finally {
    rewinding = false;
  }
}

/** A branch's history and the series of `species`; inactive branches are loaded just for this. */
async function history(id: number): Promise<{ side: CompareSide; e: Engine; temp: boolean } | null> {
  const b = branches.get(id);
  if (!b || !engine) return null;
  const temp = id !== branches.activeId;
  const e = temp ? Engine.load(await decompress(b.head!)) : engine;
  try {
    return { side: { id, name: b.name, year: e.year(), species: JSON.parse(e.species()), events: JSON.parse(e.events(0)), metrics: {} }, e, temp };
  } catch (err) {
    if (temp) e.free();
    throw err;
  }
}

async function compare(a: number, b: number) {
  // Holds the live world still, so it cannot be replaced while the other one loads.
  rewinding = true;
  let ha: Awaited<ReturnType<typeof history>> = null;
  let hb: Awaited<ReturnType<typeof history>> = null;
  try {
    ha = await history(a);
    hb = await history(b);
    if (!ha || !hb) return;
    for (const s of sharedSpecies(ha.side, hb.side)) {
      ha.side.metrics[s.id] = JSON.parse(ha.e.metrics(s.id));
      hb.side.metrics[s.id] = JSON.parse(hb.e.metrics(s.id));
    }
    post({ type: "comparison", a: ha.side, b: hb.side });
  } finally {
    rewinding = false;
    if (ha?.temp) ha.e.free();
    if (hb?.temp) hb.e.free();
  }
}

/**
 * Restores checkpoint `id` and discards the history after it. The world the UI shows is
 * replaced as if it were opened from a file.
 */
async function rewind(id: number) {
  const cp = checkpoints.get(id);
  if (!cp || jumping || rewinding) return;
  rewinding = true;
  playing = false;
  try {
    const next = Engine.load(await decompress(cp.bytes));
    cpGeneration++;
    checkpoints.truncateAfter(id);
    replaceEngine(next);
    lastCpYear = cp.year;
    lastCpReal = performance.now();
    sendCreated(false);
    postCheckpoints();
    post({ type: "notice", message: `Rewound to year ${Math.floor(cp.year).toLocaleString()}; what happened after it was discarded.` });
  } catch (e) {
    fail(e);
  } finally {
    rewinding = false;
  }
}

function terrain(e: Engine) {
  return {
    world: JSON.parse(e.world_info()),
    elevation: e.layer("elevation"),
    biome: e.layer("biome"),
    water: e.layer("water"),
    hydro: { flow: e.layer("river_flow"), downstream: e.layer("downstream"), level: e.layer("water_level") },
  };
}

/** After a world edit, undo or redo: the new terrain, and a full frame. */
function sendTerrain() {
  if (!engine) return;
  post({ type: "terrain", ...terrain(engine) });
  precip = engine.layer("precip");
  snowDay = NaN;
  autosaver.dirty = true;
  sendFrame(true);
}

/** `fresh`: a new history (a new, opened or replayed world) rather than a rewind or a branch switch. `save`: autosave now (a switch of branch autosaves a little later instead). */
function sendCreated(fresh = true, save = true) {
  if (!engine) return;
  post({ type: "created", ...terrain(engine) });
  precip = engine.layer("precip");
  snowDay = NaN;
  lastForagePost = 0;
  eventsSent = 0;
  lastSpeciesPost = 0;
  achieved = 0;
  if (modeBeforeFocus !== null) {
    modeChoice = modeBeforeFocus;
    modeBeforeFocus = null;
  }
  autosaver.dirty = true;
  sendFrame(true);
  // First, so that the new world is not saved with the branches of the one before.
  if (fresh) resetCheckpoints();
  if (save) autosave();
}

function sendFrame(full = false) {
  if (!engine) return;
  const status = JSON.parse(engine.status());
  const events = (JSON.parse(engine.events(eventsSent)) as SimEvent[]).map((e, k) => ({ ...e, index: eventsSent + k }));
  eventsSent += events.length;
  const msg: FrameMsg = {
    type: "frame",
    status,
    playing,
    modeChoice,
    achievedSpeed: achieved,
    capExceeded,
    editHistory: Array.from(engine.edit_history()) as [number, number],
    events,
  };
  const transfer: Transferable[] = [];
  const now = performance.now();
  if (status.mode === "Individual") {
    msg.positions = engine.positions();
    msg.species = engine.frame_species();
    msg.actions = engine.frame_actions();
    msg.ids = engine.frame_ids();
    msg.shape = engine.frame_shape();
    transfer.push(msg.positions.buffer, msg.species.buffer, msg.actions.buffer, msg.ids.buffer, msg.shape.buffer);
  }
  // Snow cover changes with the season, so it is sent only when the day has moved on.
  const day = Math.floor(status.day_of_year);
  if (full || day !== snowDay) {
    snowDay = day;
    msg.snow = snowCover(engine);
    transfer.push(msg.snow.buffer);
  }
  // Forage changes with grazing and the season; the 3D world thins its plants by it.
  if (full || now - lastForagePost > 1000) {
    lastForagePost = now;
    msg.forage = engine.layer("forage");
    transfer.push(msg.forage.buffer);
  }
  if (status.mode !== "Individual" || status.focus || densityOn) {
    if (full || now - lastDensityPost > 300) {
      lastDensityPost = now;
      msg.density = engine.density(densityOn && densitySpecies !== null ? densitySpecies : -1);
      msg.dominant = engine.dominant();
      transfer.push(msg.density.buffer, msg.dominant.buffer);
    }
  }
  if (full || now - lastSpeciesPost > 600 || events.length > 0) {
    lastSpeciesPost = now;
    msg.speciesList = JSON.parse(engine.species());
  }
  post(msg, transfer);
}

/** Snow per tile: lies where the day is below freezing and there is enough precipitation (as in the engine's camouflage background). */
function snowCover(e: Engine) {
  const t = e.layer("temperature");
  const out = new Float32Array(t.length);
  for (let i = 0; i < t.length; i++) {
    if (precip && precip[i] > 150) out[i] = Math.max(0, Math.min(1, (-0.5 - t[i]) / 4));
  }
  return out;
}

/**
 * After something forced Population mode (a jump, or the engine's cap), returns to the
 * mode the user chose, or flags that the world is too large for it.
 */
function restoreMode() {
  if (!engine) return;
  const focus = !!JSON.parse(engine.status()).focus;
  if (modeBeforeFocus !== null && !focus) {
    modeChoice = modeBeforeFocus;
    modeBeforeFocus = null;
  }
  // A long jump may have left Macro mode on, or ended its last stretch in Population mode.
  const wantMacro = modeChoice === "Macro" || (modeChoice === "Auto" && speed >= MACRO_SPEED);
  if (engine.mode() === "Macro" && !wantMacro) engine.set_mode("Population");
  else if (engine.mode() === "Population" && wantMacro && !focus) engine.set_mode("Macro");
  if (modeChoice !== "Individual" || engine.mode() !== "Population") return;
  if (engine.population() <= engine.individual_cap()) {
    engine.set_mode("Individual");
    capExceeded = false;
  } else {
    capExceeded = true;
  }
}

/** Puts a world that came in Individual mode (new, opened, rewound) into the chosen mode. */
function applyModeChoice() {
  if (!engine || (modeChoice !== "Population" && modeChoice !== "Macro") || engine.mode() !== "Individual") return;
  if (JSON.parse(engine.status()).focus) return;
  engine.set_mode(modeChoice);
  capExceeded = false;
}

/** Picks the fidelity mode for the requested speed (TRD TR-T3). */
function autoMode() {
  applyModeChoice();
  if (!engine || modeChoice !== "Auto") return;
  if (speed >= MACRO_SPEED) {
    if (engine.mode() !== "Macro") {
      engine.set_mode("Macro");
      capExceeded = false;
    }
    return;
  }
  if (engine.mode() === "Macro") engine.set_mode("Population");
  const mode = engine.mode();
  const st = JSON.parse(engine.status());
  if (speed >= POPULATION_SPEED && mode === "Individual") {
    engine.set_mode("Population");
    capExceeded = false;
  } else if (speed < POPULATION_SPEED && mode === "Population") {
    if (engine.population() <= engine.individual_cap()) {
      engine.set_mode("Individual");
      capExceeded = false;
    } else {
      capExceeded = true;
    }
  } else if (mode === "Individual" && !st.focus) {
    capExceeded = false;
  }
}

function loop() {
  const now = performance.now();
  const dt = Math.min(0.1, (now - lastTick) / 1000);
  lastTick = now;
  if (engine && playing && !jumping && !rewinding) {
    try {
      autoMode();
      carryMinutes += (speed * dt) / 60;
      const stepMin = engine.step_minutes();
      const start = performance.now();
      let ran = 0;
      while (carryMinutes >= stepMin && performance.now() - start < 22) {
        engine.step(1);
        carryMinutes -= stepMin;
        ran += stepMin;
      }
      if (ran > 0) {
        autosaver.dirty = true;
        maybeCheckpoint();
      }
      let dropped = 0;
      if (carryMinutes > stepMin * 2) {
        // Falling behind: drop the backlog; in Auto mode, give up on Individual mode.
        dropped = carryMinutes - stepMin;
        carryMinutes = stepMin;
        if (modeChoice === "Auto" && engine.mode() === "Individual" && !JSON.parse(engine.status()).focus) {
          if (slowSince === 0) slowSince = now;
          if (now - slowSince > 2500) {
            engine.set_mode("Population");
            post({ type: "notice", message: "Too many animals to simulate individually at this speed — switched to Population mode." });
            slowSince = 0;
          }
        }
      } else {
        slowSince = 0;
      }
      achieved = smoothSpeed(achieved, speed, dropped, dt);
      restoreMode();
      if (engine.is_extinct()) {
        playing = false;
        post({ type: "notice", message: "All life has died out." });
      }
    } catch (e) {
      playing = false;
      fail(e);
    }
  }
  try {
    if (engine && !jumping) sendFrame();
    if (engine && !jumping && now - lastAutosave > AUTOSAVE_MS) autosave();
  } catch (e) {
    fail(e);
  } finally {
    setTimeout(loop, 33);
  }
}

/** Returns why `until` is met now, or null. `seen` is the event count already checked. */
function conditionMet(e: Engine, until: StopCondition, seen: { events: number }): string | null {
  if (until.kind === "speciation" || until.kind === "extinction") {
    const kind = until.kind === "speciation" ? "Speciation" : "Extinction";
    const fresh: SimEvent[] = JSON.parse(e.events(seen.events));
    seen.events += fresh.length;
    const hit = fresh.find((ev) => ev.kind === kind);
    return hit ? hit.text : null;
  }
  const crossed = (v: number) => (until.op === "below" ? v < until.value : v > until.value);
  if (until.kind === "population" && until.species === null) {
    const n = e.population();
    return crossed(n) ? `Population ${until.op} ${until.value.toLocaleString()} (now ${n.toLocaleString()}).` : null;
  }
  const sp = (JSON.parse(e.species()) as SpeciesInfo[]).find((s) => s.id === until.species);
  if (!sp) return null;
  if (until.kind === "population") {
    return crossed(sp.n) ? `${sp.common_name}: population ${until.op} ${until.value.toLocaleString()} (now ${sp.n.toLocaleString()}).` : null;
  }
  const v = sp.mean?.[until.trait];
  return v !== undefined && sp.n > 0 && crossed(v) ? `${sp.common_name}: trait ${until.op} ${until.value} (now ${v.toPrecision(3)}).` : null;
}

async function jump(years: number, until?: StopCondition) {
  if (!engine || jumping || rewinding) return;
  jumping = true;
  cancelJump = false;
  const wasPlaying = playing;
  playing = false;
  let reason: string | null = null;
  try {
    // Before the mode switch, so a rewind here repeats the jump exactly.
    checkpoint("jump");
    applyModeChoice();
    if (engine.mode() === "Individual" && years > 2) engine.set_mode("Population");
    // Long jumps take 1,000-year Macro steps while a whole one fits, then finish in
    // Population mode (restoreMode returns to the chosen mode afterwards).
    const deep = years >= MACRO_JUMP_YEARS;
    const startYear = engine.year();
    const target = startYear + years;
    const seen = { events: JSON.parse(engine.status()).events as number };
    // A condition that already holds would stop at once; only react to it becoming true.
    const armed = !until || until.kind === "speciation" || until.kind === "extinction" || conditionMet(engine, until, { events: 0 }) === null;
    autosaver.dirty = true;
    while (engine.year() < target && !cancelJump && !reason) {
      const t0 = performance.now();
      while (engine.year() < target && performance.now() - t0 < 40) {
        if (deep) {
          const want = target - engine.year() >= MACRO_STEP_YEARS ? "Macro" : "Population";
          if (engine.mode() !== want) engine.set_mode(want);
        }
        engine.step(1);
        if (until && armed && (reason = conditionMet(engine, until, seen))) break;
      }
      post({ type: "progress", done: engine.year() - startYear, total: years, label: `Year ${Math.floor(engine.year()).toLocaleString()}` });
      maybeCheckpoint();
      sendFrame();
      await new Promise((r) => setTimeout(r, 0));
      if (engine.is_extinct()) break;
    }
    if (engine.is_extinct()) post({ type: "notice", message: "All life has died out." });
    else if (until && !armed) post({ type: "notice", message: "That condition already holds, so the run went the full length." });
    else if (until && !reason && !cancelJump) post({ type: "notice", message: `Ran ${years.toLocaleString()} years without the condition being met.` });
  } catch (e) {
    fail(e);
  }
  jumping = false;
  playing = wasPlaying && !reason && engine !== null;
  post({ type: "jumpDone" });
  if (reason && engine) post({ type: "notice", message: `Stopped in year ${Math.floor(engine.year()).toLocaleString()}: ${reason}` });
  try {
    if (engine) {
      restoreMode();
      sendFrame(true);
      autosave();
    }
  } catch (e) {
    fail(e);
  }
}

/**
 * Recreates a world from a replay script, applying its logged actions at their times
 * (PRD FR-P2), then reports whether it matches the original run. Runs in slices like a
 * jump, and can be stopped; the current world is kept until the replay finishes.
 */
async function replay(script: string) {
  let run: ReplayRun | null = new ReplayRun(script);
  jumping = true;
  cancelJump = false;
  playing = false;
  const endYear = run.end_year();
  const older = run.older_model();
  const madeWith = older === undefined ? "" : `made with an older model version (${older})`;
  const title = madeWith ? `Replaying a run ${madeWith}; it may turn out differently…` : "Replaying…";
  try {
    let done = false;
    while (!done && !cancelJump) {
      const t0 = performance.now();
      while (!done && performance.now() - t0 < 40) done = run.advance(1);
      post({ type: "progress", done: run.year(), total: endYear, label: `Year ${Math.floor(run.year()).toLocaleString()}`, title });
      await new Promise((r) => setTimeout(r, 0));
    }
    if (done) {
      const same = run.matches();
      replaceEngine(run.finish());
      run = null;
      sendCreated();
      post({
        type: "notice",
        message: same
          ? `Replayed to year ${Math.floor(endYear).toLocaleString()}: identical to the original run.`
          : `Replayed to year ${Math.floor(endYear).toLocaleString()}, but the world differs from the original run (${madeWith || "made by another engine version, or the log was edited"}).`,
      });
    } else {
      post({ type: "notice", message: "Replay stopped; the current world is unchanged." });
    }
  } catch (e) {
    fail(madeWith ? `${e instanceof Error ? e.message : e} (this replay was ${madeWith})` : e);
  } finally {
    run?.free();
    jumping = false;
    post({ type: "jumpDone" });
  }
}

/** Requests that would replace or change the world under a running jump, replay, rewind or comparison. */
const NOT_WHILE_BUSY: ReadonlySet<ToWorker["type"]> = new Set<ToWorker["type"]>(["create", "load", "restore", "replay", "jump", "apply", "focus", "mode", "compare"]);

ctx.onmessage = (ev: MessageEvent<ToWorker>) => {
  const m = ev.data;
  if ((jumping || rewinding) && NOT_WHILE_BUSY.has(m.type)) {
    post({ type: "error", message: "Wait until the current operation has finished." });
    return;
  }
  try {
    switch (m.type) {
      case "create":
        // Build the new engine before freeing the old one so a failure keeps the current world.
        replaceEngine(new Engine(JSON.stringify(m.config)));
        applyModeChoice();
        sendCreated();
        break;
      case "load":
        replaceEngine(Engine.load(new Uint8Array(m.bytes)));
        sendCreated();
        break;
      case "restore":
        rewinding = true;
        readAutosave()
          .then((slot) => {
            if (!slot) throw new Error("There is no autosaved world.");
            replaceEngine(Engine.load(new Uint8Array(slot.bytes)));
            if (slot.branches) restoreBranches(slot.branches);
            sendCreated(!slot.branches);
            if (slot.branches) {
              postCheckpoints();
              postBranches();
            }
          })
          .catch(fail)
          .finally(() => {
            rewinding = false;
          });
        break;
      case "play":
        playing = true;
        lastTick = performance.now();
        break;
      case "pause":
        playing = false;
        break;
      case "speed":
        speed = m.simSecondsPerSecond;
        carryMinutes = 0;
        break;
      case "mode":
        modeChoice = m.mode;
        modeBeforeFocus = null;
        if (engine && m.mode !== "Auto") {
          try {
            engine.set_mode(m.mode);
            capExceeded = false;
          } catch (e) {
            capExceeded = true;
            fail(e);
          }
        } else if (engine && engine.mode() === "Macro" && speed < MACRO_SPEED) {
          // Auto at a slow speed leaves Macro mode at once, even while paused.
          engine.set_mode("Population");
        }
        sendFrame(true);
        break;
      case "focus":
        if (engine) {
          const n = engine.focus(...m.rect);
          if (modeBeforeFocus === null) modeBeforeFocus = modeChoice;
          modeChoice = "Individual";
          capExceeded = false;
          post({ type: "notice", message: `Watching ${n.toLocaleString()} animals individually in the selected region.` });
          sendFrame(true);
        }
        break;
      case "jump":
        void jump(m.years, m.until);
        break;
      case "cancel":
        cancelJump = true;
        break;
      case "apply":
        if (!engine) break;
        checkpoint("intervention", () => engine!.apply(JSON.stringify(m.intervention)));
        autosaver.dirty = true;
        sendFrame(true);
        break;
      case "edit":
        if (!engine || jumping || rewinding) break;
        playing = false;
        engine.edit_world(JSON.stringify(m.stroke));
        sendTerrain();
        break;
      case "undoEdit":
        if (engine && !jumping && !rewinding && engine.undo_edit()) sendTerrain();
        break;
      case "redoEdit":
        if (engine && !jumping && !rewinding && engine.redo_edit()) sendTerrain();
        break;
      case "pick":
        if (engine) post({ type: "picked", id: engine.pick(m.x, m.y, m.radius) });
        break;
      case "inspect":
        if (engine) post({ type: "inspect", id: m.id, data: JSON.parse(engine.inspect(m.id)) });
        break;
      case "speciesDetail":
        if (engine) {
          const traits = JSON.parse(engine.trait_table(m.id));
          // null: the species id belongs to a world that has since been replaced.
          if (traits) {
            const uids = m.uids ?? [];
            const popgen = JSON.parse(engine.popgen(m.id, new Float64Array(uids)));
            post({ type: "speciesDetail", id: m.id, traits, metrics: JSON.parse(engine.metrics(m.id)), popgen, uids });
          }
        }
        break;
      case "layer":
        if (engine) {
          const allele = /^allele:(\d+):(\d+)$/.exec(m.kind);
          const data = allele ? engine.allele_frequency(Number(allele[1]), Number(allele[2])) : engine.layer(m.kind);
          post({ type: "layer", kind: m.kind, data }, [data.buffer]);
        }
        break;
      case "alleles":
        if (engine) post({ type: "alleles", species: m.species, list: JSON.parse(engine.alleles(m.species)) });
        break;
      case "why":
        if (engine) post({ type: "why", index: m.index, data: JSON.parse(engine.why(m.index)) });
        break;
      case "explainTrait":
        if (engine) {
          const now = JSON.parse(engine.status()).year as number;
          post({ type: "traitWhy", species: m.species, key: m.key, data: JSON.parse(engine.explain_trait(m.species, m.key, m.from, now)) });
        }
        break;
      case "density":
        densityOn = m.on;
        densitySpecies = m.species;
        sendFrame(true);
        break;
      case "save":
        if (engine) {
          const bytes = engine.save();
          post({ type: "saved", bytes: bytes.buffer as ArrayBuffer }, [bytes.buffer]);
        }
        break;
      case "newick":
        if (engine) post({ type: "newick", text: engine.newick() });
        break;
      case "exportData":
        if (engine) post({ type: "exportedData", files: exportFiles(engine, m.what, m.species) });
        break;
      case "exportReplay":
        if (engine) post({ type: "replayScript", text: engine.replay_script() });
        break;
      case "rewind":
        void rewind(m.id);
        break;
      case "rewindBefore": {
        const cp = checkpoints.before(m.event);
        if (cp) void rewind(cp.id);
        else post({ type: "notice", message: "No checkpoint from before that event is kept." });
        break;
      }
      case "checkDesign": {
        const json = JSON.stringify(m.design);
        try {
          const text = m.world && engine ? engine.check_design(json) : check_design(json);
          post({ type: "designReport", id: m.id, report: JSON.parse(text) as DesignReport });
        } catch (e) {
          post({ type: "designReport", id: m.id, report: null, error: e instanceof Error ? e.message : String(e) });
        }
        break;
      }
      case "hash":
        if (engine) post({ type: "hash", year: engine.year(), hash: engine.state_hash() });
        break;
      case "branch":
        void branchFrom(m.from);
        break;
      case "switchBranch":
        void switchBranch(m.id);
        break;
      case "renameBranch":
        branches.rename(m.id, m.name);
        postBranches();
        autosaveSoon();
        break;
      case "removeBranch":
        if (branches.remove(m.id)) {
          postBranches();
          autosaveSoon();
        }
        break;
      case "compare":
        void compare(m.a, m.b).catch(fail);
        break;
      case "saveTemplate": {
        const text = m.config ? make_template(JSON.stringify(m.config), m.name, m.description) : engine?.user_template(m.name, m.description);
        if (text) void keepTemplate(text, m.download);
        break;
      }
      case "importTemplate": {
        let text: string;
        try {
          text = check_template(m.text);
        } catch (e) {
          post({ type: "error", message: `Could not import ${m.fileName}: ${e instanceof Error ? e.message : String(e)}` });
          break;
        }
        void keepTemplate(text);
        break;
      }
      case "removeTemplate":
        void removeTemplate(m.id)
          .then(() => listTemplates())
          .then((list) => post({ type: "templates", list }), fail);
        break;
      case "replay":
        if (m.script !== undefined) void replay(m.script).catch(fail);
        else if (engine) void replay(engine.replay_script()).catch(fail);
        break;
    }
  } catch (e) {
    fail(e);
  }
};

/** Stores a checked template and sends the new list. */
async function keepTemplate(text: string, download = false) {
  try {
    const added = await storeTemplate(text);
    post({ type: "templates", list: await listTemplates(), added, download });
  } catch (e) {
    post({ type: "error", message: `Could not keep the template in this browser (${e instanceof Error ? e.message : String(e)}).` });
  }
}

init().then(async () => {
  const autosaved = await readAutosaveInfo().catch(() => undefined);
  const templates = await listTemplates().catch(() => []);
  post({ type: "ready", catalog: JSON.parse(Engine.catalog()), autosave: autosaved ?? null, templates });
  loop();
}, fail);
