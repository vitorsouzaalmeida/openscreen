# crates/ — le compositeur natif

| Crate | Rôle |
|---|---|
| [`compositor/`](compositor) | La bibliothèque : wgpu (Vulkan), décodage ffmpeg, pipeline d'export, effets WGSL, scène, curseur, audio, vue live. **Code de production** — la preview et l'export de l'app passent par là. |
| [`compositor-view-napi/`](compositor-view-napi) | L'addon napi-rs. C'est lui qui produit `compositor_view.node`, **le binaire packagé dans l'app**. |

Linux seulement. Le rendu passe par Vulkan : un vrai GPU quand il y en a un, le rastériseur
logiciel de Mesa (lavapipe) sinon, que l'app signale comme backend `"cpu"`.

Un `.node` périmé s'est déjà retrouvé packagé sans que personne tique. Le garde-fou est
décrit dans
[`build-and-packaging.md`](../technical-documentation/engineering/build-and-packaging.md#stale-native-artifacts).

## Disposition

- `compositor/src/lib.rs` ré-exporte les modules du backend sous les noms que le reste du
  code utilise : `d3d` (`d3d_linux.rs`, le device), `compositor` (`compositor_linux.rs`, le
  moteur), `pipeline` (`pipeline_linux.rs`, décodeur et export), `text` (`text_linux.rs`).
- `frame_geometry.rs`, `regions.rs`, `scene.rs`, `cursor.rs`, `timeline_walk.rs` : tout ce
  qui se calcule sans GPU, donc se teste sans device.
- `src/vk_shaders/*.wgsl` : les shaders. Ce sont des ports des shaders HLSL et Metal des
  anciens backends Windows et macOS, auxquels leurs commentaires renvoient encore pour le
  détail ; ils se lisent dans l'historique git
  (`git show 035f4fac:crates/compositor/src/shaders.hlsl`).
- `shim.c` + `wrapper_linux.h` : ce que `build.rs` donne à `cc` et à `bindgen` pour lier
  ffmpeg.

## Prérequis

- Rust, un compilateur C, et libclang (pour `bindgen`).
- Le build ffmpeg **LGPL-shared** dans `thirdparty/ffmpeg-linux64-lgpl-shared` (non
  versionné) : `npm run fetch:ffmpeg:sdk` le pose. `FFMPEG_DIR` désigne un autre arbre
  s'il contient `include/` et `lib/`.

## Build et tests

L'addon de l'app se construit depuis la racine du dépôt :

```sh
npm run build:native:compositor:linux
```

Le script renomme les symboles ffmpeg des bibliothèques vendorisées avant l'édition de
liens (sans quoi l'addon se rattacherait au ffmpeg de Chromium) et pose le `.node` dans
`electron/native/bin/linux-<arch>/`.

Pour travailler sur les crates, `cargo` suffit, depuis ce dossier :

```sh
cargo check --all-targets
LD_LIBRARY_PATH=$PWD/thirdparty/ffmpeg-linux64-lgpl-shared/lib cargo test --workspace --lib --tests
```

`--lib --tests` écarte les doc-tests : `bindgen` recopie les commentaires des en-têtes
ffmpeg dans `ffi.rs`, et rustdoc prend leurs exemples C pour du Rust.

Les tests qui rendent des pixels se sautent d'eux-mêmes sans device Vulkan (lavapipe
suffit), et ceux qui lisent un vrai média sont opt-in par variable d'environnement — chaque
fichier de `compositor/tests/` dit laquelle en tête.

## Docs

L'architecture du compositeur est documentée dans
[`technical-documentation/architecture/native-compositor.md`](../technical-documentation/architecture/native-compositor.md),
et les mesures qui l'ont choisie dans
[`technical-documentation/engineering/rendering-performance.md`](../technical-documentation/engineering/rendering-performance.md).
