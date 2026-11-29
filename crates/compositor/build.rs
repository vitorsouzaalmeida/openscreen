use std::env;
use std::path::{Path, PathBuf};

fn main() {
    // `FFMPEG_DIR` explicite (posé par un dev ou par
    // scripts/build-linux-compositor-addon.mjs) s'il désigne un arbre RÉEL, sinon
    // l'emplacement vendorisé conventionnel, dans le même ordre que ce script
    // (`resolveFfmpegDir`), pour qu'un `cargo check` nu et un build via npm voient le
    // même arbre.
    let ff = env::var("FFMPEG_DIR")
        .ok()
        .filter(|v| usable_ffmpeg_tree(Path::new(v)))
        .or_else(|| vendored_ffmpeg_tree("ffmpeg-linux64-lgpl-shared"))
        .unwrap_or_else(|| {
            panic!(
                "crates/compositor build.rs: aucun arbre ffmpeg utilisable. Poser FFMPEG_DIR \
                 ou vendoriser thirdparty/ffmpeg-linux64-lgpl-shared (arbre *shared*, avec \
                 include/ et lib/ — celui de scripts/fetch-ffmpeg.mjs est statique et ne \
                 convient pas)."
            )
        });
    let include_dir = Path::new(&ff).join("include").to_string_lossy().to_string();

    // --- linkage : les bibliothèques partagées LGPL ---
    let lib_dir = Path::new(&ff).join("lib");
    println!("cargo:rustc-link-search=native={}", lib_dir.display());
    for lib in ["avformat", "avcodec", "avutil", "swscale", "swresample", "avfilter"] {
        println!("cargo:rustc-link-lib=dylib={}", lib);
    }

    // Décodage logiciel/VAAPI : aucun hwcontext propriétaire dans le wrapper.
    let wrapper = "wrapper_linux.h";

    println!("cargo:rerun-if-changed={}", wrapper);
    println!("cargo:rerun-if-changed=shim.c");
    println!("cargo:rerun-if-env-changed=FFMPEG_DIR");

    // shim C : accesseurs pour les structs que bindgen rend opaques (AVFormatContext).
    cc::Build::new()
        .file("shim.c")
        .include(&include_dir)
        .compile("sn_shim");

    // --- bindings générés sur les VRAIS headers 8.x (immunisé contre la version) ---
    let mut builder = bindgen::Builder::default()
        .header(wrapper)
        .clang_arg(format!("-I{}", include_dir))
        .allowlist_function("av.*")
        .allowlist_function("avcodec_.*")
        .allowlist_function("avformat_.*")
        .allowlist_function("avio_.*")
        .allowlist_function("swr_.*")
        .allowlist_function("sws_.*")
        .allowlist_type("AV.*")
        .allowlist_type("SwrContext")
        .allowlist_type("SwsContext")
        .allowlist_var("SWS_.*")
        .allowlist_var("AV_.*")
        .allowlist_var("AVERROR.*")
        .allowlist_var("FF_.*")
        .allowlist_var("AVIO_.*")
        // enums en constantes simples : plus simple à manipuler en FFI brut
        .default_enum_style(bindgen::EnumVariation::ModuleConsts)
        .derive_default(true)
        .layout_tests(false);

    for arg in freestanding_header_args() {
        builder = builder.clang_arg(arg);
    }

    let bindings = builder
        .generate()
        .expect("bindgen a échoué sur les headers ffmpeg");

    let out = PathBuf::from(env::var("OUT_DIR").unwrap());
    let ffi_path = out.join("ffi.rs");
    bindings.write_to_file(&ffi_path).expect("écriture ffi.rs");

    // Les symboles ffmpeg des .so vendorisés sont renommés avec un préfixe avant
    // l'édition de liens (cf. scripts/build-linux-compositor-addon.mjs). Il faut donc que
    // CES déclarations importent les noms préfixés — sinon l'éditeur de liens ne trouve
    // rien, ou pire, l'addon se rattache au ffmpeg de Chromium au runtime.
    if let Ok(prefix) = env::var("OPENSCREEN_FFMPEG_SYMBOL_PREFIX") {
        prefix_ffmpeg_symbols(&ffi_path, &prefix);
    }
}

/// Flags `-I` supplémentaires pour que clang trouve les en-têtes « freestanding » qu'il
/// embarque normalement lui-même (`stddef.h`, `limits.h`, `stdint.h`).
///
/// Ubuntu scinde libclang : `libclang.so.1` vient du paquet runtime, le répertoire
/// d'en-têtes builtin de `libclang-N-dev`. Avec seulement le premier — le cas courant —
/// parser n'importe quel header réel échoue sur
/// `/usr/include/stdio.h: 'stddef.h' file not found`, parce que la copie de la glibc fait
/// un `#include_next` de celle du compilateur et qu'il n'y en a aucune. Celles de gcc
/// sont interchangeables pour cet usage : on y pointe clang plutôt que d'imposer une
/// seconde toolchain à chaque contributeur.
///
/// Jumeau de `freestanding_header_args()` dans
/// electron/native/pipewire-capture/build.rs, et comme lui ça vit DANS build.rs plutôt
/// que dans scripts/build-linux-compositor-addon.mjs : tant que seul le script posait
/// `BINDGEN_EXTRA_CLANG_ARGS`, un `cargo check -p openscreen-compositor` nu échouait sur
/// une Ubuntu de série — y compris en x86_64.
fn freestanding_header_args() -> Vec<String> {
    if let Ok(extra) = env::var("BINDGEN_EXTRA_CLANG_ARGS") {
        // Déjà configuré par l'appelant ; bindgen le lit de lui-même.
        if !extra.trim().is_empty() {
            return Vec::new();
        }
    }
    // Le triplet vendeur n'est PAS codé en dur : c'est `x86_64-linux-gnu` sur Debian/
    // Ubuntu amd64, `aarch64-linux-gnu` sur arm64 et `x86_64-pc-linux-gnu` sur Arch.
    // Matcher sur le préfixe d'architecture de la CIBLE couvre les trois, et sur une
    // machine où un cross-gcc est installé refuse quand même les en-têtes de l'AUTRE
    // architecture, dont les largeurs de types seraient fausses.
    let arch = env::var("CARGO_CFG_TARGET_ARCH").unwrap_or_else(|_| env::consts::ARCH.to_string());
    let prefix = format!("{arch}-");
    let Ok(vendors) = std::fs::read_dir("/usr/lib/gcc") else {
        return Vec::new();
    };
    // Les DEUX en-têtes sont exigés : l'échec observé porte tantôt sur `stddef.h`
    // (compositor) tantôt sur `limits.h` (pipewire-capture), et un répertoire qui n'a
    // que l'un des deux ne réglerait qu'une moitié du problème tout en ayant l'air
    // d'un candidat valable.
    let mut dirs: Vec<PathBuf> = vendors
        .filter_map(|entry| entry.ok())
        .filter(|entry| entry.file_name().to_string_lossy().starts_with(&prefix))
        .filter_map(|vendor| std::fs::read_dir(vendor.path()).ok())
        .flatten()
        .filter_map(|entry| entry.ok())
        .map(|entry| entry.path().join("include"))
        .filter(|dir| dir.join("limits.h").is_file() && dir.join("stddef.h").is_file())
        .collect();
    // gcc le plus récent d'abord, pour une machine qui en a plusieurs.
    dirs.sort();
    dirs.reverse();
    dirs.into_iter()
        .take(1)
        .map(|dir| format!("-I{}", dir.display()))
        .collect()
}

/// Ajoute `#[link_name = "<prefix><nom>"]` devant chaque `pub fn` ffmpeg de `ffi.rs`.
///
/// Seul le SYMBOLE importé change ; l'identifiant Rust reste `avformat_open_input`, donc
/// aucun site d'appel du crate ne bouge. bindgen ne génère ici que des fonctions (aucun
/// `pub static`), ce qui rend la réécriture sûre et purement textuelle.
///
/// Pourquoi ce détour plutôt qu'un `#[link(name = ...)]` : le problème n'est pas de
/// désigner une bibliothèque mais d'éviter une COLLISION DE NOMS. Electron charge
/// `libffmpeg.so` (le ffmpeg de Chromium) comme dépendance directe, donc ses symboles
/// occupent la portée globale avant tout addon ; sous ELF, nos imports s'y rattachent
/// quoi que dise notre RUNPATH. Renommer supprime la collision à la racine, là où jouer
/// sur la portée de résolution (RTLD_DEEPBIND) casse l'interposition de l'allocateur de
/// Chromium et fait planter le process.
fn prefix_ffmpeg_symbols(ffi_path: &Path, prefix: &str) {
    let source = std::fs::read_to_string(ffi_path).expect("relecture ffi.rs");
    let mut out = String::with_capacity(source.len() + 64 * 1024);
    let mut renamed = 0usize;

    for line in source.lines() {
        if let Some(name) = line
            .strip_prefix("    pub fn ")
            .and_then(|rest| rest.split('(').next())
            .filter(|n| is_ffmpeg_symbol(n))
        {
            out.push_str(&format!("    #[link_name = \"{prefix}{name}\"]\n"));
            renamed += 1;
        }
        out.push_str(line);
        out.push('\n');
    }

    assert!(
        renamed > 0,
        "OPENSCREEN_FFMPEG_SYMBOL_PREFIX est posé mais aucune fonction ffmpeg n'a été \
         trouvée dans ffi.rs — le format de sortie de bindgen a changé, et l'addon se \
         lierait silencieusement au ffmpeg de Chromium."
    );
    std::fs::write(ffi_path, out).expect("réécriture ffi.rs");
}

/// Les préfixes que ffmpeg expose : `av*` (avutil/avcodec/avformat + `avpriv_`),
/// `sws_*` (swscale) et `swr_*` (swresample). Aligné sur le filtre du script de build,
/// qui dérive la table de renommage des mêmes bibliothèques.
fn is_ffmpeg_symbol(name: &str) -> bool {
    name.starts_with("av") || name.starts_with("sws_") || name.starts_with("swr_")
}

/// Un arbre ffmpeg exploitable : `include/` pour bindgen ET `lib/` pour le linkage.
///
/// Les deux, pas seulement le premier : la section « linkage » plus bas pose un
/// `rustc-link-search` sur `<tree>/lib` et réclame avformat/avcodec/avutil/swscale/
/// swresample. Un arbre n'ayant que les en-têtes passait le filtre, écartait le repli
/// vers un arbre vendorisé complet, et échouait bien plus tard sur un `cannot find
/// -lavformat` qui ne désigne pas sa cause. `resolveFfmpegDir()` dans
/// scripts/build-linux-compositor-addon.mjs vérifie déjà les deux — c'est la même règle
/// des deux côtés.
fn usable_ffmpeg_tree(dir: &Path) -> bool {
    dir.join("include").is_dir() && dir.join("lib").is_dir()
}

/// L'arbre ffmpeg vendorisé sous `crates/thirdparty/<name>`, s'il existe vraiment.
///
/// `thirdparty/` est frère de `compositor/`, sous `crates/`. build.rs s'exécute avec
/// cwd = racine du crate, pas `crates/`, donc on remonte depuis CARGO_MANIFEST_DIR plutôt
/// que d'écrire un chemin relatif qui viserait `crates/compositor/thirdparty/`.
fn vendored_ffmpeg_tree(name: &str) -> Option<String> {
    let candidate = Path::new(&env::var("CARGO_MANIFEST_DIR").ok()?)
        .parent()?
        .join("thirdparty")
        .join(name);
    usable_ffmpeg_tree(&candidate).then(|| candidate.to_string_lossy().to_string())
}
