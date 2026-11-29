#!/usr/bin/env bash
# Builds the whisper.cpp-based `whisper-stt-server` helper and stages it (plus
# any ggml backend shared libraries) under
# `electron/native/bin/linux-<arch>/`.
#
# The helper is a long-lived HTTP server that exposes the same
# spawn -> GET / -> POST /inference contract the previous native STT helper
# used, but links libwhisper directly and reads whisper.cpp's DTW token timestamps.
# See technical-documentation/architecture/transcription-and-captions.md
#
# Local use:
#   bash scripts/build-whisper-stt.sh         # Vulkan backend
#   bash scripts/build-whisper-stt.sh --clean # wipe build cache first

set -euo pipefail

readonly ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
readonly OUT_ROOT="${ROOT}/electron/native/bin"
readonly SRC_DIR="${ROOT}/electron/native/whisper-stt"

readonly BUILD_ROOT="${WHISPER_STT_BUILD_ROOT:-${ROOT}/.cache/whisper-stt-build}"

CLEAN=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --clean) CLEAN=1; shift ;;
    -h|--help)
      cat <<-EOF
		Usage: $0 [--clean]
		Builds whisper-stt-server and stages it under
		\`electron/native/bin/linux-<arch>/\`.

		--clean   Wipe the build cache before configuring.
		EOF
      exit 0
      ;;
    *) echo "Unknown flag: $1" >&2; exit 2 ;;
  esac
done

os_arch_tag() {
  case "$(uname -s):$(uname -m)" in
    Linux:x86_64)  echo "linux-x64" ;;
    Linux:aarch64) echo "linux-arm64" ;;
    *) echo "Unsupported host: $(uname -s):$(uname -m)" >&2; exit 1 ;;
  esac
}

readonly OS_ARCH="$(os_arch_tag)"
readonly OUT_DIR="${OUT_ROOT}/${OS_ARCH}"

build_variant() {
  local variant_name="$1"
  shift
  local extra_cmake_flags=("$@")

  local build_dir="${BUILD_ROOT}/build-${OS_ARCH}-${variant_name}"
  if [[ "${CLEAN}" -eq 1 ]]; then
    rm -rf "${build_dir}"
  fi
  mkdir -p "${build_dir}" "${OUT_DIR}"

  echo "[whisper-stt] configuring ${variant_name} in ${build_dir}"
  cmake -S "${SRC_DIR}" -B "${build_dir}" \
    -DCMAKE_BUILD_TYPE=Release \
    "${extra_cmake_flags[@]}"

  echo "[whisper-stt] building ${variant_name}"
  cmake --build "${build_dir}" --config Release -j "$(nproc 2>/dev/null || echo 4)"

  local bin_name="whisper-stt-server"

  # The binary lands at the build root and the libraries under bin/.
  local built_exe=""
  local search_dirs=("${build_dir}/bin" "${build_dir}")
  for cand in "${build_dir}/whisper-stt-server" "${build_dir}/Release/whisper-stt-server"; do
    if [[ -f "${cand}" ]]; then built_exe="${cand}"; break; fi
  done
  if [[ -z "${built_exe}" ]]; then
    echo "FATAL: could not find whisper-stt-server binary in ${build_dir}" >&2
    exit 1
  fi
  cp "${built_exe}" "${OUT_DIR}/${bin_name}"

  # Stage the ggml/whisper/parakeet shared libraries CMake produced, versioned
  # forms included (libggml-base.so.0, libggml-base.so.0.15.1): without them the
  # helper dies in ld.so before main().
  #
  # -P preserves the symlink farm (libggml.so -> libggml.so.0 -> libggml.so.0.15.1);
  # plain `cp` dereferences each one into a full copy of the same payload, which
  # tripled the staged size for no benefit.
  local found_libs=0
  for lib_dir in "${search_dirs[@]}"; do
    if [[ -d "${lib_dir}" ]]; then
      for f in "${lib_dir}"/*; do
        # -f follows symlinks (true for both link and target); -L catches the
        # links themselves so the farm is staged intact.
        if [[ -f "${f}" || -L "${f}" ]]; then
          case "${f##*/}" in
            libggml*.so|libggml*.so.*|libwhisper*.so|libwhisper*.so.*|\
libparakeet*.so|libparakeet*.so.*)
              # The output directory may contain dereferenced regular files from a
              # downloaded release artifact. Remove the exact destination first so
              # cp can recreate this build's symlink farm without following an old
              # regular-file/symlink mix.
              rm -f "${OUT_DIR}/${f##*/}"
              cp -P "${f}" "${OUT_DIR}/"
              found_libs=1
              ;;
          esac
        fi
      done
    fi
  done

  # Fail here rather than in the installed app: a staging glob that matches
  # nothing must not exit 0 and produce a green build.
  if [[ "${found_libs}" -eq 0 ]]; then
    echo "FATAL: staged no shared libraries alongside ${bin_name}." >&2
    echo "       Searched: ${search_dirs[*]}" >&2
    echo "       The helper links ggml/whisper as shared libraries; without them" >&2
    echo "       it cannot start. Check the sidecar glob in this script." >&2
    exit 1
  fi

  # Stage GCC's OpenMP runtime beside what links it.
  #
  # Every binary staged above links libgomp.so.1, and nothing shipped it. The
  # deb/rpm/pacman declare it since 1.9.2, but the AppImage has no dependency
  # mechanism at all, so on a machine without it the whole STT stack dies in
  # ld.so before main() and transcription shows an end user a developer error.
  #
  # It belongs HERE rather than in a packaging step, and that distinction is
  # the whole point: this script runs on the machine that COMPILES these
  # binaries, which for a published build is ubuntu-22.04, matching the
  # floor before-pack.cjs enforces. Copying it at packaging time instead took it
  # from whoever happened to run the build — and a 24.04 desktop's libgomp needs
  # GLIBC_2.38, so a developer there could no longer package at all. Staged here
  # it travels inside the whisper artifact, so every consumer gets the 22.04 copy
  # whatever their own distro is.
  #
  # libgomp is the only system library this stack may bundle. The AppImage
  # project's excludelist names the two it must not — libgbm.so.1 is "part of
  # mesa" and speaks to the host's DRM stack, libasound.so.2 loads the host's
  # ALSA plugins — and libgomp, a self-contained runtime, is absent from it.
  #
  # Resolved through the binary rather than a hardcoded /usr/lib path so arm64
  # needs no second case, and copied under its soname because that is the
  # DT_NEEDED the loader looks for; the file on disk is libgomp.so.1.0.0. No
  # patchelf is needed: these binaries already carry RUNPATH=$ORIGIN.
  local gomp
  gomp="$(ldd "${OUT_DIR}/${bin_name}" 2>/dev/null | awk '/libgomp\.so\.1/ {print $3; exit}')"
  if [[ -z "${gomp}" || ! -f "${gomp}" ]]; then
    echo "FATAL: libgomp.so.1 is not resolvable for ${bin_name}." >&2
    echo "       Install it (libgomp1 on Debian/Ubuntu, libgomp on Fedora/Arch)." >&2
    echo "       Without it the AppImage ships an STT stack that cannot load," >&2
    echo "       which is silent until a user tries to transcribe." >&2
    exit 1
  fi
  # Already ours: ldd resolved it through $ORIGIN on a re-run of this script.
  if [[ "$(cd "$(dirname "${gomp}")" && pwd)" != "$(cd "${OUT_DIR}" && pwd)" ]]; then
    cp -v "${gomp}" "${OUT_DIR}/libgomp.so.1"
  fi

  echo "[whisper-stt] built ${variant_name} -> ${OUT_DIR}/${bin_name}"
  ls -la "${OUT_DIR}"
}

build_variant "default" -DOSC_ENABLE_VULKAN=ON

echo "[whisper-stt] done. Binaries under: ${OUT_DIR}"
