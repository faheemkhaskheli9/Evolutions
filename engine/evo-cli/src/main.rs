//! `evo` — headless runner (TRD TR-API3).
//!
//! ```text
//! evo run --template earth --seed 42 --years 500 --mode auto \
//!         --out run.evo --csv metrics/ --chronicle events.csv --newick tree.nwk
//! evo list
//! evo info run.evo
//! ```

use evo_engine::macro_mode::MACRO_STEP_YEARS;
use evo_engine::{Mode, NewWorld, Realism, Simulation, UserTemplate};

/// Runs at least this long use Macro mode in `--mode auto` (System Design §5).
const AUTO_MACRO_YEARS: f64 = 20_000.0;
use std::collections::HashMap;
use std::time::Instant;

fn usage() -> ! {
    eprintln!(
        "usage:
  evo list                                   list templates and species
  evo run [options]                          run a simulation headless
      --template <key|random>  (default earth)
      --template-file <file>   create the world from a user template (.evotemplate);
                               --seed, if given, replaces the template's seed
      --seed <u64>             (default 1)
      --years <f64>            (default 100)
      --mode auto|individual|population|macro   (default auto; auto uses Macro mode
                               for stretches of 20,000 years or more)
      --individual-years <f64> years to watch individually before switching in auto mode (default 1)
      --strict                 literature mutation rates instead of accelerated
      --load <file.evo>        continue a saved run instead of creating one
      --out <file.evo>         save the final state
      --csv <dir>              write per-species metrics CSV files (trait means and SDs)
      --chronicle <file>       write the Chronicle events as CSV
      --newick <file>          write the phylogeny
      --why <file>             write the \"Why?\" explanations of Chronicle events as JSON
      --settings <file>        write the world's creation settings as JSON
      --save-template <file>   write the world's creation settings as a user template
      --quiet                  no progress output
      --debug                  print each species' yearly vital rates (Population mode)
  evo info <file.evo>        summarise a save file"
    );
    std::process::exit(2)
}

fn fail(message: impl std::fmt::Display) -> ! {
    eprintln!("{message}");
    std::process::exit(1)
}

fn write(path: &str, data: impl AsRef<[u8]>) {
    std::fs::write(path, data).unwrap_or_else(|e| fail(format!("cannot write {path}: {e}")));
}

/// Options that take no value.
const RUN_FLAGS: &[&str] = &["strict", "quiet", "debug"];

fn parse(args: &[String]) -> Result<HashMap<String, String>, String> {
    let mut m = HashMap::new();
    let mut args = args.iter();
    while let Some(arg) = args.next() {
        let Some(key) = arg.strip_prefix("--") else {
            return Err(format!("unexpected argument '{arg}'"));
        };
        let value = if RUN_FLAGS.contains(&key) {
            "true".to_string()
        } else if RUN_OPTIONS.contains(&key) {
            match args.next() {
                Some(v) if !v.starts_with("--") => v.clone(),
                _ => return Err(format!("--{key} needs a value")),
            }
        } else {
            return Err(format!("unknown option '{arg}'"));
        };
        if m.insert(key.to_string(), value).is_some() {
            return Err(format!("--{key} is given twice"));
        }
    }
    Ok(m)
}

/// Options that take a value.
const RUN_OPTIONS: &[&str] = &[
    "template",
    "template-file",
    "save-template",
    "seed",
    "years",
    "mode",
    "individual-years",
    "load",
    "out",
    "csv",
    "chronicle",
    "newick",
    "why",
    "settings",
];

/// Parses `--key value`, exiting with a message (rather than silently using the default)
/// when the value is present but malformed.
fn num<T: std::str::FromStr>(o: &HashMap<String, String>, key: &str, default: T) -> T {
    match o.get(key) {
        None => default,
        Some(v) => v.parse().unwrap_or_else(|_| {
            eprintln!("invalid value for --{key}: '{v}'");
            std::process::exit(2)
        }),
    }
}

fn summary(sim: &Simulation) {
    let st = sim.status();
    println!(
        "year {:.1} | mode {} | population {} | species alive {} / total {} | alleles {}",
        sim.year(),
        st["mode"].as_str().unwrap_or(""),
        sim.population(),
        st["species_alive"],
        st["species_total"],
        st["alleles"]
    );
    let counts = sim.species_counts();
    for s in &sim.species.list {
        let n = counts.get(&s.id).copied().unwrap_or(0);
        let mean = sim
            .metrics
            .series
            .get(&s.id)
            .and_then(|v| v.iter().rev().find(|m| m.n > 0).or(v.last()))
            .map(|l| l.mean.clone());
        let status = match s.extinct_year {
            Some(y) => format!("extinct at year {y:.0}"),
            None => format!("n = {n}"),
        };
        print!("  [{}] {} ({}) — {}", s.id, s.common_name, s.name, status);
        if let (Some(m), Some(o)) = (mean, s.origin_mean) {
            if s.extinct_year.is_none() {
                print!(
                    " | mass {:.2} kg (origin {:.2}) | insulation {:.2} ({:.2}) | coat {:.2} ({:.2})",
                    m[0], o[0], m[1], o[1], m[6], o[6]
                );
            }
        }
        println!();
    }
    println!("  deaths: {}", st["deaths"]);
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let Some(cmd) = args.first() else { usage() };
    match cmd.as_str() {
        "list" => {
            println!(
                "{}",
                serde_json::to_string_pretty(&Simulation::catalog()).unwrap()
            );
        }
        "info" => {
            let Some(path) = args.get(1) else { usage() };
            let bytes = std::fs::read(path).unwrap_or_else(|e| {
                eprintln!("cannot read {path}: {e}");
                std::process::exit(1)
            });
            let sim = Simulation::load_bytes(&bytes).unwrap_or_else(|e| {
                eprintln!("{e}");
                std::process::exit(1)
            });
            summary(&sim);
        }
        "run" => {
            let o = parse(&args[1..]).unwrap_or_else(|e| {
                eprintln!("{e}");
                usage()
            });
            // A save or template already fixes these, so they would have no effect.
            for (source, excluded) in [
                ("template-file", &["template", "strict", "load"][..]),
                ("load", &["template", "strict", "seed"][..]),
            ] {
                for k in excluded {
                    if o.contains_key(source) && o.contains_key(*k) {
                        eprintln!("--{source} cannot be combined with --{k}");
                        std::process::exit(2)
                    }
                }
            }
            let seed: u64 = num(&o, "seed", 1);
            let years: f64 = num(&o, "years", 100.0);
            if !(years.is_finite() && years >= 0.0) {
                eprintln!("--years must be a non-negative number");
                std::process::exit(2)
            }
            let mode = o.get("mode").map(|s| s.as_str()).unwrap_or("auto");
            if !["auto", "individual", "population", "macro"].contains(&mode) {
                eprintln!("--mode must be auto, individual, population or macro (got '{mode}')");
                std::process::exit(2)
            }
            let quiet = o.contains_key("quiet");
            let mut sim = if let Some(path) = o.get("load") {
                let bytes = std::fs::read(path).unwrap_or_else(|e| {
                    eprintln!("cannot read {path}: {e}");
                    std::process::exit(1)
                });
                Simulation::load_bytes(&bytes).unwrap_or_else(|e| {
                    eprintln!("{e}");
                    std::process::exit(1)
                })
            } else if let Some(path) = o.get("template-file") {
                let text = std::fs::read_to_string(path).unwrap_or_else(|e| {
                    eprintln!("cannot read {path}: {e}");
                    std::process::exit(1)
                });
                let t = UserTemplate::parse(&text).unwrap_or_else(|e| {
                    eprintln!("{path}: {e}");
                    std::process::exit(1)
                });
                let mut cfg = t.new_world();
                if o.contains_key("seed") {
                    cfg.seed = seed;
                }
                Simulation::new(cfg).unwrap_or_else(|e| {
                    eprintln!("{e}");
                    std::process::exit(1)
                })
            } else {
                Simulation::new(NewWorld {
                    template: o.get("template").cloned().unwrap_or_else(|| "earth".into()),
                    seed,
                    gen: None,
                    founders: None,
                    realism: Some(if o.contains_key("strict") {
                        Realism::Strict
                    } else {
                        Realism::Accelerated
                    }),
                    label: None,
                    edits: vec![],
                    designs: vec![],
                })
                .unwrap_or_else(|e| {
                    eprintln!("{e}");
                    std::process::exit(1)
                })
            };
            let watch: f64 = num(&o, "individual-years", 1.0);
            let start = Instant::now();
            let start_year = sim.year();
            let end_year = start_year + years;
            let mut last_report = sim.year();
            if mode == "population" || mode == "macro" {
                sim.set_mode(Mode::Population).unwrap_or_else(|e| fail(e));
            } else if mode == "individual" {
                sim.set_mode(Mode::Individual).unwrap_or_else(|e| fail(e));
            }
            while sim.year() < end_year {
                if mode == "auto"
                    && sim.mode == Mode::Individual
                    && sim.year() - start_year >= watch
                {
                    sim.set_mode(Mode::Population).unwrap_or_else(|e| fail(e));
                }
                // Macro mode takes 1,000-year steps while at least one fits before the
                // end (in auto mode, only for a long run); Population mode finishes.
                let left = end_year - sim.year();
                let deep = mode == "macro" || (mode == "auto" && years >= AUTO_MACRO_YEARS);
                if deep && sim.mode.has_demes() {
                    let want = if left >= MACRO_STEP_YEARS {
                        Mode::Macro
                    } else {
                        Mode::Population
                    };
                    if sim.mode != want {
                        sim.set_mode(want).unwrap_or_else(|e| fail(e));
                    }
                }
                sim.step();
                if o.contains_key("debug") && sim.mode.has_demes() {
                    let mut by: std::collections::BTreeMap<
                        u32,
                        (u32, evo_engine::population::Annual),
                    > = Default::default();
                    for (sp, _, n, r) in &sim.diagnostics {
                        let e = by.entry(*sp).or_insert((0, *r));
                        if *n > e.0 {
                            *e = (*n, *r);
                        }
                    }
                    println!("  totals y{:.0}: {:?}", sim.year(), sim.species_counts());
                    for (sp, (n, r)) in by {
                        println!("  y{:.0} sp{} largest deme n={} hazard {:.2} [starve {:.2} water {:.2} pred {:.2} heat {:.2} cold {:.2}] food {:.2} fec {:.2} juv {:.2}",
                            sim.year(), sp, n, r.hazard, r.starvation, r.dehydration, r.predation, r.heat, r.cold, r.food_ratio, r.fecundity, r.juvenile_survival);
                    }
                }
                if !quiet && sim.year() - last_report >= (years / 10.0).max(1.0) {
                    last_report = sim.year();
                    println!(
                        "… year {:.1}  population {}  species {}  ({:.1}s)",
                        sim.year(),
                        sim.population(),
                        sim.species.alive().count(),
                        start.elapsed().as_secs_f64()
                    );
                }
                if sim.is_extinct() {
                    println!("All life has died out at year {:.1}.", sim.year());
                    break;
                }
            }
            if !quiet {
                println!("\nFinished in {:.1}s\n", start.elapsed().as_secs_f64());
                summary(&sim);
                println!("\nChronicle:");
                for e in &sim.events {
                    println!("  year {:>8.1}  {:?}: {}", e.year, e.kind, e.text);
                }
            }
            if let Some(dir) = o.get("csv") {
                std::fs::create_dir_all(dir)
                    .unwrap_or_else(|e| fail(format!("cannot create {dir}: {e}")));
                for (name, out) in sim.species_csv_files() {
                    write(&format!("{dir}/{name}"), out);
                }
            }
            if let Some(path) = o.get("chronicle") {
                write(path, sim.chronicle_csv());
            }
            if let Some(path) = o.get("settings") {
                let json = serde_json::to_string_pretty(&sim.settings_json()).unwrap();
                write(path, json);
            }
            if let Some(path) = o.get("save-template") {
                let name = sim.display_name().to_string();
                let t = sim.user_template(&name, "").unwrap_or_else(|e| {
                    eprintln!("{e}");
                    std::process::exit(1)
                });
                write(path, t.to_json());
            }
            if let Some(path) = o.get("why") {
                write(path, sim.explanations_json().to_string());
            }
            if let Some(path) = o.get("newick") {
                write(path, sim.newick());
            }
            if let Some(path) = o.get("out") {
                write(path, sim.save_bytes().unwrap_or_else(|e| fail(e)));
                if !quiet {
                    println!("\nSaved to {path}");
                }
            }
        }
        _ => usage(),
    }
}
