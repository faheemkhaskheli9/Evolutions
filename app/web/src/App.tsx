import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { EngineClient } from "./engine/client";
import { templateFileName } from "./engine/userTemplates";
import type { AlleleInfo, AutosaveInfo, Brush, Catalog, CompareSide, DesignReport, FromWorker, Hydrology, ModeChoice, NewWorldConfig, SimEvent, SpeciesDesign, SpeciesDetail, SpeciesInfo, Status, StoredTemplate, Why, WorldInfo } from "./engine/protocol";
import { designFromLibrary, loadDesigns, mergeDesigns, storeDesigns } from "./engine/designs";
import { CompareBranches } from "./components/CompareBranches";
import type { BranchInfo } from "./engine/branches";
import { inspectReply } from "./engine/protocol";
import { MapView, type FrameData, type Layer, type Tool } from "./components/MapView";
import { SpeciesPanel } from "./components/SpeciesPanel";
import { PhyloTree } from "./components/PhyloTree";
import { EventsPanel } from "./components/EventsPanel";
import { chartTarget } from "./components/why";
import { Inspector } from "./components/Inspector";
import { WorldPanel } from "./components/WorldPanel";
import { NewWorldDialog } from "./components/NewWorldDialog";
import { strokePoints } from "./components/brush";
import { RunUntil } from "./components/RunUntil";
import { Timeline } from "./components/Timeline";
import type { CheckpointInfo } from "./engine/checkpoints";
import { describeSpeed, downloadBlob, formatDate, formatYears, SPEEDS, type RGB } from "./util";

// three.js is large; load it only when the 3D view is shown.
const SpeciesDesigner = lazy(() => import("./components/SpeciesDesigner").then((m) => ({ default: m.SpeciesDesigner })));
const WorldView3D = lazy(() => import("./components/WorldView3D").then((m) => ({ default: m.WorldView3D })));

type Tab = "species" | "tree" | "events" | "inspect" | "world";
type View = "3d" | "map";

const VIEW_KEY = "evolutions.view";
function savedView(): View {
  try {
    return localStorage.getItem(VIEW_KEY) === "map" ? "map" : "3d";
  } catch {
    return "3d";
  }
}

interface WorldState {
  info: WorldInfo;
  elevation: Float32Array;
  biome: Float32Array;
  water: Float32Array;
  hydro: Hydrology;
}

export default function App() {
  const client = useMemo(() => new EngineClient(), []);
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [autosave, setAutosave] = useState<AutosaveInfo | null>(null);
  const [world, setWorld] = useState<WorldState | null>(null);
  const [status, setStatus] = useState<Status | null>(null);
  const [playing, setPlaying] = useState(false);
  const [modeChoice, setModeChoice] = useState<ModeChoice>("Auto");
  const [capExceeded, setCapExceeded] = useState(false);
  const [achieved, setAchieved] = useState(0);
  const [speed, setSpeed] = useState(SPEEDS[1].value);
  const [species, setSpecies] = useState<SpeciesInfo[]>([]);
  const [events, setEvents] = useState<SimEvent[]>([]);
  const [checkpoints, setCheckpoints] = useState<{ list: CheckpointInfo[]; bytes: number; budget: number }>({ list: [], bytes: 0, budget: 0 });
  const [tab, setTab] = useState<Tab>("species");
  const [selectedSpecies, setSelectedSpecies] = useState<number | null>(null);
  /** The trait the Species panel charts. */
  const [chartTrait, setChartTrait] = useState("body_mass");
  /** "Why?" explanations received, by event index (PRD FR-O8). */
  const [whys, setWhys] = useState<Record<number, Why | null>>({});
  /** The explanation of the charted trait's change; data null while it is worked out. */
  const [traitWhy, setTraitWhy] = useState<{ species: number; key: string; data: Why | null } | null>(null);
  const [detail, setDetail] = useState<SpeciesDetail | null>(null);
  /** Alleles whose trajectories the Species panel charts, per species. */
  const [trackUids, setTrackUids] = useState<Record<number, number[]>>({});
  const [inspectId, setInspectId] = useState<number | null>(null);
  const [inspectData, setInspectData] = useState<Record<string, unknown> | null>(null);
  const [layer, setLayer] = useState<Layer>("terrain");
  const [layerData, setLayerData] = useState<Float32Array | null>(null);
  const [densitySpecies, setDensitySpecies] = useState<number | null>(null);
  const [alleleSpecies, setAlleleSpecies] = useState<number | null>(null);
  const [alleleUid, setAlleleUid] = useState<number | null>(null);
  /** Polymorphic alleles per species, for the map layer and the Species panel. */
  const [alleles, setAlleles] = useState<Record<number, AlleleInfo[]>>({});
  /** The layer last requested, so a late reply for another layer is not drawn. */
  const layerKind = useRef<string | null>(null);
  const [tool, setTool] = useState<Tool>("inspect");
  const [view, setView] = useState<View>(savedView);
  const [progress, setProgress] = useState<{ done: number; total: number; label: string; title?: string } | null>(null);
  const [notices, setNotices] = useState<{ id: number; text: string; error?: boolean }[]>([]);
  const [showNew, setShowNew] = useState(true);
  const [userTemplates, setUserTemplates] = useState<StoredTemplate[]>([]);
  const [busy, setBusy] = useState(false);
  const [founderSpecies, setFounderSpecies] = useState("hare");
  const [founderCount, setFounderCount] = useState(100);
  /** World editor (PRD FR-W3): the brush, and the edits that can be undone and redone. */
  const [brush, setBrush] = useState<Brush>("Ocean");
  const [brushRadius, setBrushRadius] = useState(2);
  const [brushStrength, setBrushStrength] = useState(0.5);
  const [editHistory, setEditHistory] = useState<[number, number]>([0, 0]);
  /** Species designer (PRD FR-S2): the user's designs, and the design being edited. */
  const [myDesigns, setMyDesigns] = useState<SpeciesDesign[]>(loadDesigns);
  const [branches, setBranches] = useState<BranchInfo[]>([]);
  /** The comparison view: open, and the histories once they arrive (PRD FR-T7). */
  const [comparing, setComparing] = useState<{ a: number; b: number; data: { a: CompareSide; b: CompareSide } | null } | null>(null);
  const [designing, setDesigning] = useState<{ initial: SpeciesDesign; withWorld: boolean; onSaved?: (d: SpeciesDesign) => void } | null>(null);
  const checkId = useRef(0);
  const frame = useRef<FrameData>({ mode: "Individual", focus: null });
  const [frameVersion, setFrameVersion] = useState(0);
  const noticeId = useRef(0);
  const inspectRef = useRef<number | null>(null);
  inspectRef.current = inspectId;

  const notify = useCallback((text: string, error = false) => {
    const id = ++noticeId.current;
    setNotices((n) => [...n.slice(-3), { id, text, error }]);
    setTimeout(() => setNotices((n) => n.filter((x) => x.id !== id)), error ? 9000 : 5000);
  }, []);

  useEffect(() => {
    const off = client.on((m: FromWorker) => {
      switch (m.type) {
        case "ready":
          setCatalog(m.catalog);
          setAutosave(m.autosave);
          setUserTemplates(m.templates);
          break;
        case "templates":
          setUserTemplates(m.list);
          if (m.added) {
            if (m.download) downloadBlob(m.added.text, templateFileName(m.added.template.name), "application/json");
            notify(`Template "${m.added.template.name}" saved${m.download ? " and downloaded" : ""}. It is listed under Your templates when you create a world.`);
          }
          break;
        case "created":
          setWorld({ info: m.world, elevation: m.elevation, biome: m.biome, water: m.water, hydro: m.hydro });
          setEvents([]);
          setWhys({});
          setTraitWhy(null);
          setSpecies([]);
          setSelectedSpecies(null);
          setInspectId(null);
          setInspectData(null);
          setDetail(null);
          setTrackUids({});
          setAlleles({});
          setComparing(null);
          setShowNew(false);
          setBusy(false);
          setLayerData(null);
          setDensitySpecies(null);
          setAlleleSpecies(null);
          setAlleleUid(null);
          setAlleles({});
          break;
        case "terrain":
          // The same world, edited: keep its info object so the views keep their camera.
          setWorld((w) => w && { ...w, elevation: m.elevation, biome: m.biome, water: m.water, hydro: m.hydro });
          break;
        case "frame": {
          setEditHistory(m.editHistory);
          const f = frame.current;
          f.mode = m.status.mode;
          f.focus = m.status.focus;
          if (m.positions) {
            f.positions = m.positions;
            f.species = m.species;
            f.actions = m.actions;
            f.ids = m.ids;
            f.shape = m.shape;
          } else if (m.status.mode !== "Individual") {
            f.positions = undefined;
            f.species = undefined;
            f.actions = undefined;
            f.ids = undefined;
            f.shape = undefined;
          }
          if (m.snow) f.snow = m.snow;
          if (m.forage) f.forage = m.forage;
          f.day = m.status.day_of_year;
          f.days = m.status.days;
          f.speed = m.playing ? m.achievedSpeed : 0;
          if (m.density) {
            f.density = m.density;
            f.dominant = m.dominant;
          }
          setFrameVersion((v) => v + 1);
          setStatus(m.status);
          setPlaying(m.playing);
          setModeChoice(m.modeChoice);
          setCapExceeded(m.capExceeded);
          setAchieved(m.achievedSpeed);
          if (m.events.length) setEvents((e) => [...e, ...m.events].slice(-2000));
          if (m.speciesList) setSpecies(m.speciesList);
          break;
        }
        case "progress":
          setProgress({ done: m.done, total: m.total, label: m.label, title: m.title });
          break;
        case "jumpDone":
          setProgress(null);
          break;
        case "inspect": {
          // Ignore replies for an animal no longer inspected (or from a replaced world).
          const reply = inspectReply(inspectRef.current, m);
          if (reply === "update") setInspectData(m.data);
          else if (reply === "gone") {
            // It died, or left the simulated area: keep its last state and stop polling.
            setInspectId(null);
            setInspectData((d) => (d ? { ...d, gone: true } : null));
          }
          break;
        }
        case "picked":
          if (m.id >= 0) {
            inspectRef.current = m.id;
            setInspectId(m.id);
            setTab("inspect");
            client.send({ type: "inspect", id: m.id });
          }
          break;
        case "speciesDetail":
          setDetail({ id: m.id, traits: m.traits, metrics: m.metrics, popgen: m.popgen, uids: m.uids });
          break;
        case "layer":
          if (m.kind === layerKind.current) setLayerData(m.data);
          break;
        case "alleles":
          setAlleles((a) => ({ ...a, [m.species]: m.list }));
          break;
        case "why":
          setWhys((w) => ({ ...w, [m.index]: m.data }));
          break;
        case "traitWhy":
          setTraitWhy((t) => (t && t.species === m.species && t.key === m.key ? { ...t, data: m.data } : t));
          break;
        case "saved":
          downloadBlob(m.bytes, `evolutions-${Date.now()}.evo`);
          notify("World saved.");
          break;
        case "newick":
          downloadBlob(m.text, "phylogeny.nwk", "text/plain");
          break;
        case "exportedData":
          for (const f of m.files) downloadBlob(f.text, f.name, f.mime);
          if (m.files.length > 1) notify(`Exported ${m.files.length} files.`);
          break;
        case "branches":
          setBranches(m.list);
          break;
        case "comparison":
          setComparing((c) => (c && c.a === m.a.id && c.b === m.b.id ? { ...c, data: { a: m.a, b: m.b } } : c));
          break;
        case "checkpoints":
          setCheckpoints({ list: m.list, bytes: m.bytes, budget: m.budget });
          break;
        case "replayScript":
          downloadBlob(m.text, `evolutions-replay-${Date.now()}.json`, "application/json");
          notify("Replay log exported. Open it to replay the run.");
          break;
        case "notice":
          notify(m.message);
          break;
        case "error":
          setBusy(false);
          // A comparison that failed would otherwise show its loading state for good.
          setComparing((c) => (c && !c.data ? null : c));
          notify(m.message, true);
          break;
      }
    });
    return () => {
      off();
      client.terminate();
    };
  }, [client, notify]);

  // Test hook: land tiles on the map as shown (the end-to-end test paints a sea).
  useEffect(() => {
    (window as unknown as { __evoLand: unknown }).__evoLand = () => (world ? world.water.reduce((n, v) => (v === 1 ? n : n + 1), 0) : null);
  }, [world]);

  // Test hook: the state hash, to check that a rewound run repeats the original.
  useEffect(() => {
    (window as unknown as { __evoHash: unknown }).__evoHash = () =>
      new Promise((resolve) => {
        const off = client.on((m) => {
          if (m.type !== "hash") return;
          off();
          resolve({ year: m.year, hash: m.hash });
        });
        client.send({ type: "hash" });
      });
  }, [client]);

  // Keep the inspector and species detail fresh while time runs.
  useEffect(() => {
    if (inspectId === null) return;
    const t = setInterval(() => client.send({ type: "inspect", id: inspectId }), 500);
    return () => clearInterval(t);
  }, [inspectId, client]);
  const selectedUids = selectedSpecies !== null ? trackUids[selectedSpecies] : undefined;
  useEffect(() => {
    if (selectedSpecies === null) return;
    const ask = () => client.send({ type: "speciesDetail", id: selectedSpecies, uids: selectedUids ?? [] });
    ask();
    const t = setInterval(ask, 1500);
    return () => clearInterval(t);
  }, [selectedSpecies, selectedUids, client]);
  // The Species panel's allele picker lists the selected species' polymorphic alleles.
  useEffect(() => {
    if (!world || tab !== "species" || selectedSpecies === null) return;
    client.send({ type: "alleles", species: selectedSpecies });
    const t = setInterval(() => client.send({ type: "alleles", species: selectedSpecies }), 3000);
    return () => clearInterval(t);
  }, [tab, selectedSpecies, world, client]);
  // Start each species' trajectory chart with its most variable allele.
  useEffect(() => {
    if (selectedSpecies === null || trackUids[selectedSpecies] !== undefined) return;
    const list = alleles[selectedSpecies];
    if (list?.length) setTrackUids((t) => ({ ...t, [selectedSpecies]: [list[0].uid] }));
  }, [alleles, selectedSpecies, trackUids]);
  useEffect(() => {
    setLayerData(null);
    const kind =
      !world || layer === "terrain" || layer === "population"
        ? null
        : layer === "alleles"
          ? alleleSpecies !== null && alleleUid !== null
            ? `allele:${alleleSpecies}:${alleleUid}`
            : null
          : layer === "temperature"
            ? "temperature"
            : layer === "rainfall"
              ? "precip"
              : "forage";
    layerKind.current = kind;
    if (!kind) return;
    client.send({ type: "layer", kind });
    if (kind === "precip") return;
    const t = setInterval(() => client.send({ type: "layer", kind }), 1500);
    return () => clearInterval(t);
  }, [layer, world, client, alleleSpecies, alleleUid]);

  // Allele-frequency layer: the species defaults to the selected one, and its list of
  // polymorphic alleles is refreshed while time runs.
  useEffect(() => {
    if (layer !== "alleles" || alleleSpecies !== null) return;
    const alive = species.filter((s) => s.extinct_year === null);
    const pick = alive.find((s) => s.id === selectedSpecies) ?? alive[0];
    if (pick) setAlleleSpecies(pick.id);
  }, [layer, alleleSpecies, species, selectedSpecies]);
  useEffect(() => {
    if (!world || layer !== "alleles" || alleleSpecies === null) return;
    client.send({ type: "alleles", species: alleleSpecies });
    const t = setInterval(() => client.send({ type: "alleles", species: alleleSpecies }), 3000);
    return () => clearInterval(t);
  }, [layer, alleleSpecies, world, client]);
  useEffect(() => {
    // Start with the most variable allele; keep a chosen one even if it is lost or fixed.
    const list = alleleSpecies !== null ? alleles[alleleSpecies] : undefined;
    if (alleleUid === null && list?.length) setAlleleUid(list[0].uid);
  }, [alleles, alleleSpecies, alleleUid]);

  useEffect(() => {
    if (world) client.send({ type: "density", on: layer === "population", species: densitySpecies });
  }, [layer, densitySpecies, world, client]);

  useEffect(() => {
    if (species.length && selectedSpecies === null) setSelectedSpecies(species[0].id);
  }, [species, selectedSpecies]);

  const togglePlay = useCallback(() => client.send({ type: playing ? "pause" : "play" }), [client, playing]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // A dialog on top of the world keeps its keys to itself.
      if (showNew || document.querySelector('[aria-modal="true"]')) return;
      if (e.key === "Escape") setTool("inspect");
      // Undo inside a text field belongs to the field; a slider or checkbox has no undo of its own.
      const typing = e.target instanceof HTMLTextAreaElement || (e.target instanceof HTMLInputElement && !["range", "checkbox", "radio", "color"].includes(e.target.type));
      if (tool === "paint" && !typing && (e.ctrlKey || e.metaKey) && (e.key === "z" || e.key === "Z" || e.key === "y" || e.key === "Y")) {
        e.preventDefault();
        client.send({ type: e.key === "y" || e.key === "Y" || e.shiftKey ? "redoEdit" : "undoEdit" });
        return;
      }
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement || e.target instanceof HTMLTextAreaElement) return;
      // Space presses the button or link that has the focus.
      if (e.code === "Space" && !(e.target instanceof Element && e.target.closest('button, a[href], summary, [role="button"], [role="menuitem"], [role="tab"]'))) {
        e.preventDefault();
        if (!e.repeat && world && !progress) togglePlay();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [togglePlay, showNew, world, progress, tool, client]);

  const speciesColors = useMemo(() => new Map<number, RGB>(species.map((s) => [s.id, s.color])), [species]);
  const create = (cfg: NewWorldConfig) => {
    setBusy(true);
    client.send({ type: "create", config: cfg });
  };
  const load = async (file: File) => {
    if (file.name.toLowerCase().endsWith(".json")) {
      // A replay script (PRD FR-P2): rebuild the world from its seed and logged actions.
      client.send({ type: "replay", script: await file.text() });
      return;
    }
    setBusy(true);
    const bytes = await file.arrayBuffer();
    client.send({ type: "load", bytes }, [bytes]);
  };
  const importTemplate = async (file: File) => client.send({ type: "importTemplate", text: await file.text(), fileName: file.name });
  const restore = () => {
    setBusy(true);
    client.send({ type: "restore" });
  };
  const setSpeedAndSend = (v: number) => {
    setSpeed(v);
    client.send({ type: "speed", simSecondsPerSecond: v });
  };
  const chooseView = (v: View) => {
    setView(v);
    try {
      localStorage.setItem(VIEW_KEY, v);
    } catch {
      // Storage may be blocked; the choice then lasts for this session only.
    }
  };
  const apply = (iv: Record<string, unknown>) => client.send({ type: "apply", intervention: iv });
  /** Designs founders can be released as in this world: the world's own, then the user's. */
  const worldDesigns = mergeDesigns(myDesigns, world?.info.designs ?? []);
  /** Releases founders; a designed species travels with them. */
  const addFounders = (region: [number, number, number] | null) =>
    apply({ kind: "AddFounders", group: { species: founderSpecies, count: founderCount, diversity: 0.8, region }, design: worldDesigns.find((d) => d.key === founderSpecies) });
  const checkDesign = useCallback(
    (design: SpeciesDesign, withWorld: boolean) =>
      new Promise<DesignReport>((resolve, reject) => {
        const id = ++checkId.current;
        const off = client.on((m) => {
          if (m.type !== "designReport" || m.id !== id) return;
          off();
          if (m.report) resolve(m.report);
          else reject(new Error(m.error ?? "The design could not be checked."));
        });
        client.send({ type: "checkDesign", id, design, world: withWorld });
      }),
    [client],
  );
  const checkWithWorld = useCallback((d: SpeciesDesign) => checkDesign(d, true), [checkDesign]);
  const checkAlone = useCallback((d: SpeciesDesign) => checkDesign(d, false), [checkDesign]);
  /** Opens the designer on `initial`, or on a new design copied from the hare. */
  const openDesigner = (initial: SpeciesDesign | null, withWorld: boolean, onSaved?: (d: SpeciesDesign) => void) => {
    if (!catalog) return;
    setDesigning({ initial: initial ?? designFromLibrary(catalog, "hare", myDesigns.map((d) => d.key)), withWorld, onSaved });
  };
  const saveDesign = (d: SpeciesDesign) => {
    const next = mergeDesigns(myDesigns, [d]);
    setMyDesigns(next);
    storeDesigns(next);
    designing?.onSaved?.(d);
    setDesigning(null);
  };
  const removeDesign = (key: string) => {
    const next = myDesigns.filter((d) => d.key !== key);
    setMyDesigns(next);
    storeDesigns(next);
  };
  const selected = inspectData && !inspectData.gone && typeof inspectData.x === "number" ? { x: inspectData.x as number, y: inspectData.y as number } : null;

  const mapProps = world && {
    world: world.info,
    elevation: world.elevation,
    biome: world.biome,
    water: world.water,
    hydro: world.hydro,
    frame,
    frameVersion,
    speciesColors,
    layer,
    layerData,
    selected,
    selectedId: selected ? inspectId : null,
    tool,
    onPick: (x: number, y: number, r: number) => client.send({ type: "pick", x, y, radius: r }),
    onRegion: (rect: [number, number, number, number]) => {
      setTool("inspect");
      client.send({ type: "focus", rect });
    },
    brushRadius,
    onPaint: (points: [number, number][]) =>
      client.send({ type: "edit", stroke: { brush, radius: brushRadius, strength: brushStrength, points: strokePoints(points, world.info.w, world.info.h) } }),
    onToolClick: (fx: number, fy: number) => {
      if (tool === "meteor") apply({ kind: "Meteor", fx, fy, radius: 0.06 });
      if (tool === "founders") addFounders([fx, fy, 0.04]);
      setTool("inspect");
    },
  };

  if (!catalog) {
    return (
      <div className="loading">
        <div className="spinner" />
        <p>Loading the simulation engine…</p>
      </div>
    );
  }

  // A "Why?" panel's chart link: the species, and the chart that shows the answer.
  const showChart = (why: Why) => {
    const target = chartTarget(why.chart);
    if (!target) return;
    setSelectedSpecies(why.species);
    if (target.tab === "species" && target.trait) {
      setChartTrait(target.trait);
      setTraitWhy(null);
    }
    setTab(target.tab);
  };
  const explainTrait = (key: string) => {
    const sp = species.find((s) => s.id === selectedSpecies);
    if (!sp) return;
    setTraitWhy({ species: sp.id, key, data: null });
    client.send({ type: "explainTrait", species: sp.id, key, from: sp.origin_year });
  };
  const shownTraitWhy = traitWhy && traitWhy.species === selectedSpecies && traitWhy.key === chartTrait ? traitWhy.data : undefined;

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden>
            <path d="M12 2C7 6 5 10 6 14c1 4 5 7 6 8 1-1 5-4 6-8 1-4-1-8-6-12z" fill="currentColor" opacity="0.9" />
            <path d="M12 6v14M12 12l-3-3M12 15l3-3" stroke="var(--bg)" strokeWidth="1.6" fill="none" />
          </svg>
          <span>Evolutions</span>
        </div>
        {world && status && (
          <div className="world-meta">
            <span className="world-name">{world.info.template}</span>
            <span className="date">{formatDate(status.year, status.day_of_year, status.hour)}</span>
            <span className={`badge mode-${status.mode.toLowerCase()}`} title="Individual: every animal simulated hourly. Population: groups simulated yearly with the same biology. Macro: the same groups in 1,000-year steps, for deep time.">
              {status.mode}
              {status.focus ? " · region" : ""}
            </span>
            <span className="stat">
              <b>{status.population.toLocaleString()}</b> organisms
            </span>
            <span className="stat">
              <b>{status.species_alive}</b> species
            </span>
          </div>
        )}
        <div className="actions">
          <button onClick={() => setShowNew(true)}>New world</button>
          <button disabled={!world} onClick={() => client.send({ type: "save" })}>
            Save
          </button>
          <label className="button file">
            Open
            <input
              type="file"
              accept=".evo,.json"
              onChange={(e) => {
                const file = e.target.files?.[0];
                // Reset so choosing the same file again still fires onChange.
                e.target.value = "";
                if (file) void load(file);
              }}
            />
          </label>
        </div>
      </header>

      <main className="main">
        <section className="map-wrap">
          {mapProps ? (
            view === "3d" ? (
              <Suspense fallback={<div className="empty-map" />}>
                <WorldView3D
                  {...mapProps}
                  onUnsupported={() => {
                    chooseView("map");
                    notify("3D needs WebGL, which this browser does not provide. Showing the flat map.", true);
                  }}
                />
              </Suspense>
            ) : (
              <MapView {...mapProps} />
            )
          ) : (
            <div className="empty-map" />
          )}
          {world && (
            <div className="view-switch" role="radiogroup" aria-label="View">
              {(
                [
                  ["3d", "3D world"],
                  ["map", "Flat map"],
                ] as [View, string][]
              ).map(([k, label]) => (
                <button key={k} role="radio" aria-checked={view === k} className={view === k ? "active" : ""} onClick={() => chooseView(k)}>
                  {label}
                </button>
              ))}
            </div>
          )}
          {capExceeded && status && status.mode !== "Individual" && (
            <div className="map-hint">
              {status.population.toLocaleString()} organisms is more than can be simulated one by one. Shift-drag on the map (or use <b>Watch region</b>) to watch a region
              individually.
            </div>
          )}
          {tool !== "inspect" && <div className="map-hint tool">{tool === "focus"
                ? "Drag a box to watch that region individually. Esc to cancel."
                : tool === "paint"
                  ? "Drag on the map to paint. Ctrl+Z undoes. Esc when done."
                  : "Click on the map. Esc to cancel."}</div>}
          <div className="legend" aria-hidden>
            {species
              .filter((s) => s.extinct_year === null)
              .slice(0, 8)
              .map((s) => (
                <span key={s.id}>
                  <i className="swatch" style={{ background: `rgb(${s.color.join(",")})` }} />
                  {s.common_name}
                </span>
              ))}
          </div>
        </section>

        <aside className="side">
          <nav className="tabs" role="tablist">
            {(
              [
                ["species", "Species"],
                ["tree", "Tree"],
                ["events", "Chronicle"],
                ["inspect", "Inspector"],
                ["world", "World"],
              ] as [Tab, string][]
            ).map(([k, label]) => (
              <button key={k} role="tab" aria-selected={tab === k} className={tab === k ? "active" : ""} onClick={() => setTab(k)}>
                {label}
                {k === "events" && events.length > 0 && <span className="count">{events.length > 999 ? "999+" : events.length}</span>}
              </button>
            ))}
          </nav>
          <div className="tab-content">
            {tab === "species" && (
              <SpeciesPanel species={species} year={status?.year ?? 0} catalog={catalog} selected={selectedSpecies} onSelect={setSelectedSpecies} detail={detail}
                alleles={selectedSpecies !== null ? (alleles[selectedSpecies] ?? null) : null}
                trackUids={selectedUids ?? []}
                setTrackUids={(uids) => selectedSpecies !== null && setTrackUids((t) => ({ ...t, [selectedSpecies]: uids }))}
                trait={chartTrait}
                setTrait={setChartTrait}
                traitWhy={shownTraitWhy}
                onExplainTrait={explainTrait}
              />
            )}
            {tab === "tree" && (
              <PhyloTree
                species={species}
                year={status?.year ?? 0}
                selected={selectedSpecies}
                onSelect={(id) => {
                  setSelectedSpecies(id);
                  setTab("species");
                }}
                onExport={() => client.send({ type: "newick" })}
              />
            )}
            {tab === "events" && (
              <EventsPanel
                events={events}
                species={species}
                onRewindBefore={progress ? undefined : (index) => client.send({ type: "rewindBefore", event: index })}
                whys={whys}
                onWhy={(index) => client.send({ type: "why", index })}
                onShowChart={showChart}
                onSelectSpecies={(id) => {
                  setSelectedSpecies(id);
                  setTab("species");
                }}
              />
            )}
            {tab === "inspect" && (
              <Inspector
                data={inspectData}
                onClose={() => {
                  setInspectId(null);
                  setInspectData(null);
                }}
              />
            )}
            {tab === "world" && (
              <WorldPanel
                catalog={catalog}
                status={status}
                species={species}
                layer={layer}
                setLayer={setLayer}
                densitySpecies={densitySpecies}
                setDensitySpecies={setDensitySpecies}
                alleleSpecies={alleleSpecies}
                setAlleleSpecies={(id) => {
                  setAlleleSpecies(id);
                  setAlleleUid(null);
                }}
                alleles={alleleSpecies !== null ? (alleles[alleleSpecies] ?? null) : null}
                alleleUid={alleleUid}
                setAlleleUid={setAlleleUid}
                tool={tool}
                setTool={(t) => {
                  // Editing happens with time stopped (PRD FR-W3).
                  if (t === "paint" && playing) client.send({ type: "pause" });
                  setTool(t);
                }}
                brush={brush}
                setBrush={setBrush}
                brushRadius={brushRadius}
                setBrushRadius={setBrushRadius}
                brushStrength={brushStrength}
                setBrushStrength={setBrushStrength}
                editHistory={editHistory}
                onUndoEdit={() => client.send({ type: "undoEdit" })}
                onRedoEdit={() => client.send({ type: "redoEdit" })}
                modeChoice={modeChoice}
                setMode={(m) => client.send({ type: "mode", mode: m })}
                apply={apply}
                onAddFounders={() => addFounders(null)}
                designs={worldDesigns}
                onDesignSpecies={() =>
                  openDesigner(null, true, (d) => {
                    setFounderSpecies(d.key);
                  })
                }
                founderSpecies={founderSpecies}
                setFounderSpecies={setFounderSpecies}
                founderCount={founderCount}
                setFounderCount={setFounderCount}
                onExportReplay={() => client.send({ type: "exportReplay" })}
                worldName={world?.info.template ?? ""}
                onSaveTemplate={(name, description) => client.send({ type: "saveTemplate", name, description, download: true })}
                onExportData={(what, species) => client.send({ type: "exportData", what, species })}
                onReplay={() => client.send({ type: "replay" })}
                busy={!!progress}
              />
            )}
          </div>
        </aside>
      </main>

      <footer className="timebar">
        <button className="play" onClick={togglePlay} disabled={!world || !!progress} aria-label={playing ? "Pause" : "Play"} title="Space">
          {playing ? (
            <svg viewBox="0 0 24 24" width="20" height="20">
              <rect x="6" y="5" width="4" height="14" fill="currentColor" />
              <rect x="14" y="5" width="4" height="14" fill="currentColor" />
            </svg>
          ) : (
            <svg viewBox="0 0 24 24" width="20" height="20">
              <path d="M7 5l12 7-12 7z" fill="currentColor" />
            </svg>
          )}
        </button>
        <div className="speeds" role="radiogroup" aria-label="Speed">
          {SPEEDS.map((s) => (
            <button key={s.value} role="radio" aria-checked={speed === s.value} className={speed === s.value ? "active" : ""} onClick={() => setSpeedAndSend(s.value)}>
              {s.label}
            </button>
          ))}
        </div>
        <span className="achieved" title="Speed actually achieved">
          {playing ? `≈ ${describeSpeed(achieved)}` : "paused"}
        </span>
        <div className="jumps">
          <span className="muted">Jump ahead</span>
          {[100, 1000, 10000, 100000].map((y) => (
            <button key={y} disabled={!world || !!progress} onClick={() => client.send({ type: "jump", years: y })}>
              +{y >= 1000 ? `${y / 1000}k` : y} yr
            </button>
          ))}
          <RunUntil catalog={catalog} species={species} disabled={!world || !!progress} onRun={(years, until) => client.send({ type: "jump", years, until })} />
        </div>
        {world && (
          <Timeline
            checkpoints={checkpoints.list}
            bytes={checkpoints.bytes}
            budget={checkpoints.budget}
            year={status?.year ?? 0}
            disabled={!!progress}
            onRewind={(id) => client.send({ type: "rewind", id })}
            branches={branches}
            onBranch={(from) => client.send({ type: "branch", from })}
            onSwitch={(id) => client.send({ type: "switchBranch", id })}
            onRename={(id, name) => client.send({ type: "renameBranch", id, name })}
            onRemove={(id) => client.send({ type: "removeBranch", id })}
            onCompare={() => {
              const active = branches.find((b) => b.active)!;
              const other = branches.find((b) => b.id === active.parent) ?? branches.find((b) => !b.active)!;
              setComparing({ a: other.id, b: active.id, data: null });
              client.send({ type: "compare", a: other.id, b: active.id });
            }}
          />
        )}
      </footer>

      {progress && (
        <div className="progress-overlay" role="status">
          <div className="progress-card">
            <b>{progress.title ?? "Fast-forwarding…"}</b>
            <span>
              {progress.label} — {formatYears(progress.done)} of {formatYears(progress.total)}
            </span>
            <div className="meter-track energy">
              <div style={{ width: `${(100 * progress.done) / progress.total}%` }} />
            </div>
            <button onClick={() => client.send({ type: "cancel" })}>Stop here</button>
          </div>
        </div>
      )}

      <div className="toasts" aria-live="polite">
        {notices.map((n) => (
          <div key={n.id} className={`toast ${n.error ? "error" : ""}`}>
            {n.text}
          </div>
        ))}
      </div>

      {showNew && (
        <NewWorldDialog
          catalog={catalog} onCreate={create} onLoad={load} autosave={world ? null : autosave} onRestore={restore} onClose={world ? () => setShowNew(false) : undefined}
          busy={busy}
          templates={userTemplates}
          onSaveTemplate={(name, description, config) => client.send({ type: "saveTemplate", name, description, config })}
          onImportTemplate={(file) => void importTemplate(file)}
          onRemoveTemplate={(id) => client.send({ type: "removeTemplate", id })}
          designs={myDesigns}
          onDesign={(initial, onSaved) => openDesigner(initial, false, onSaved)}
          onRemoveDesign={removeDesign}
        />
      )}
      {comparing && catalog && (
        <CompareBranches
          catalog={catalog}
          branches={branches}
          a={comparing.a}
          b={comparing.b}
          data={comparing.data}
          onPick={(a, b) => {
            setComparing({ a, b, data: null });
            if (a !== b) client.send({ type: "compare", a, b });
          }}
          onClose={() => setComparing(null)}
        />
      )}
      {designing && (
        <Suspense fallback={null}>
          <SpeciesDesigner
            catalog={catalog}
            initial={designing.initial}
            designs={myDesigns}
            check={designing.withWorld && world ? checkWithWorld : checkAlone}
            withWorld={designing.withWorld && !!world}
            onSave={saveDesign}
            onCancel={() => setDesigning(null)}
          />
        </Suspense>
      )}
    </div>
  );
}
