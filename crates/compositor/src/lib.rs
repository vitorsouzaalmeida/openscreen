//! Le compositeur natif d'OpenScreen : décodage, pipeline, effets, scène, curseur, audio, et la
//! vue live embarquable (`live`).
//!
//! C'est du code de PRODUCTION. `compositor-view-napi` s'y lie pour produire
//! `compositor_view.node`, le binaire que l'app Electron charge — la preview comme l'export
//! passent par ici.
//!
//! # Backend
//!
//! Linux seulement : `d3d_linux::Gpu` (wgpu sur Vulkan, lavapipe en repli logiciel), shaders
//! WGSL (`vk_shaders/`), décodage ffmpeg dans `linux_decode.rs` / `linux_frames.rs`. Le moteur
//! est dans `compositor_linux.rs`, le pipeline d'export dans `pipeline_linux.rs` et le
//! rastériseur de texte dans `text_linux.rs`.
//!
//! Les noms `d3d`, `compositor`, `pipeline` et `text` sont des ré-exports de ces modules : ce
//! sont eux que les call-sites (et `compositor-view-napi`) nomment.

pub mod audio;
pub mod audio_jobs;
pub mod camera;
pub mod config;
pub mod cursor;
pub mod cursor_sdf;
pub mod export_control;
pub mod export_probe;
pub mod ffi;
pub mod frame_geometry;
pub mod gif_export;
pub mod regions;
pub mod prism_mesh;
pub mod remux;
pub mod scene;
pub mod sculpt;
// Effets shader écrits par un agent (docs/shader-effects.md) : WGSL -> naga -> backend.
pub mod shader_fx;
// Segmentation du sujet webcam (masque -> `t3`). Le module compile toujours ; sans la feature
// `segmentation` ses deux entrées échouent proprement, ce qui garde le reste du crate
// indépendant du choix de packaging d'ONNX Runtime.
pub mod segmentation;
pub mod text_anim;
pub mod text_fonts;
pub mod text_plate;
pub mod timeline_walk;

// Backend GPU, moteur de composition, pipeline d'export et rastériseur de texte, ré-exportés
// sous les noms que les call-sites utilisent. Les modules sous-jacents sont `pub mod` (pas
// `mod`) pour que `pub use … as …` puisse les ré-exporter hors du crate.
pub mod compositor_linux;
pub mod d3d_linux;
mod linux_decode;
mod linux_frames;
pub mod pipeline_linux;
pub mod text_linux;

pub use compositor_linux as compositor;
pub use d3d_linux as d3d;
pub use pipeline_linux as pipeline;
pub use text_linux as text;

pub mod live;
