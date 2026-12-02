//! Zero-copy import of a compositor dmabuf into a VAAPI NV12 surface (issue #507).
//!
//! On GNOME/Wayland + AMD a whole-monitor capture arrives as a *tiled* dmabuf
//! that cannot be CPU-mapped. Rather than fall back to the shm path (which mutter
//! throttles hard), we keep the frame on the GPU: wrap the dmabuf as a
//! `DRM_PRIME` frame, [`av_hwframe_map`] it into a VAAPI surface, and run it
//! through a `scale_vaapi` VPP that converts the BGRx layout to the NV12 the
//! H.264 VAAPI encoder wants. Nothing is read back to system memory.
//!
//! The importer owns the VAAPI device and the filtergraph. The encoder is opened
//! against [`Self::output_frames_ctx`] so the NV12 surface this produces is one
//! `avcodec_send_frame` accepts directly. See docs/dmabuf-vaapi-plan.md.
//!
//! NEVER READ OR WRITE A SURFACE FROM SYSTEM MEMORY HERE. Nothing on this path,
//! `available()` included, consults the `vaMapBuffer2` guard in encoder.rs
//! (`vaapi_is_safe_to_probe`). It gets away with that only because it maps and
//! never transfers. A CPU fallback added here, such as `av_hwframe_transfer_data`
//! or a map into a software frame, would reach that symbol unguarded and abort
//! the helper on a libva that lacks it (issues #534 and #576).

use crate::ffmpeg as ff;
use std::os::fd::AsRawFd;
use std::ptr;

/// `av_frame_free` wants a `**AVFrame`; wrap the pointer in a local so the null
/// it writes back does not land in a temporary.
unsafe fn free_frame(frame: *mut ff::AVFrame) {
    let mut p = frame;
    ff::av_frame_free(&mut p);
}

/// Frees the heap-allocated `AVDRMFrameDescriptor` when its AVBufferRef drops —
/// which is after the mapped frame that retained the source (and thus this
/// buffer) is released.
unsafe extern "C" fn drm_descriptor_free(_opaque: *mut std::ffi::c_void, data: *mut u8) {
    ff::av_free(data as *mut std::ffi::c_void);
}

/// A dmabuf frame to import. Reuses [`crate::shim::DmabufPlane`] (an identical
/// `{fd, offset, stride}`) rather than a second copy, so the capture path can
/// borrow `DmabufDesc::planes` straight through instead of reallocating a plane
/// vector per frame — on the one path whose whole purpose is avoiding per-frame
/// copies. The fds are borrowed for the duration of [`DmabufImporter::import`]
/// only: VAAPI dups them during surface creation, so the caller may close after.
pub struct DmabufFrame<'a> {
    pub drm_fourcc: u32,
    pub modifier: u64,
    pub planes: &'a [crate::shim::DmabufPlane],
}

/// The pixel format the VAAPI-mapped surface presents, derived from the dmabuf's
/// DRM fourcc. Only the 32-bit RGB layouts we negotiate are handled.
fn sw_format_for_fourcc(drm_fourcc: u32) -> Option<ff::AVPixelFormat> {
    // DRM fourccs (little-endian) → the matching packed ffmpeg format.
    const XRGB8888: u32 = 0x34325258; // SPA BGRx
    const ARGB8888: u32 = 0x34325241; // SPA BGRA
    const XBGR8888: u32 = 0x34324258; // SPA RGBx
    const ABGR8888: u32 = 0x34324241; // SPA RGBA
    match drm_fourcc {
        XRGB8888 => Some(ff::AV_PIX_FMT_BGR0),
        ARGB8888 => Some(ff::AV_PIX_FMT_BGRA),
        XBGR8888 => Some(ff::AV_PIX_FMT_0BGR),
        ABGR8888 => Some(ff::AV_PIX_FMT_ABGR),
        _ => None,
    }
}

/// Whether the zero-copy VAAPI dmabuf-import pipeline can be built on this
/// machine. Constructs a nominal importer, which exercises the DRM→VAAPI device
/// creation, the frames contexts and the `scale_vaapi` graph — everything that
/// fails on a non-VAAPI GPU or a driver that cannot map a dmabuf. Success does
/// not depend on the exact dimensions, so a fixed probe size is representative.
/// When this is true the stream prefers dmabuf; when false it stays on shm.
pub fn available() -> bool {
    const XRGB8888: u32 = 0x34325258;
    DmabufImporter::new((1920, 1080), (1920, 1080), (1920, 1080), XRGB8888).is_ok()
}

pub struct DmabufImporter {
    /// Size of the incoming dmabuf (the whole stream). For a window this is the
    /// monitor; for a monitor it equals the crop size.
    src_width: i32,
    src_height: i32,
    /// Size of the region of the source that is recorded, in source pixels. For a
    /// window this is the committed crop rectangle; for a monitor it equals the
    /// source size.
    crop_width: i32,
    crop_height: i32,
    /// Size of the NV12 the graph emits — the encoded size. The crop size, unless
    /// that is more than an encoder takes: the graph then scales the region down
    /// to this (see `encoder::Backend::encodable_size`).
    out_width: i32,
    out_height: i32,
    sw_format: ff::AVPixelFormat,
    /// VAAPI device, shared with the encoder (whose `hw_frames_ctx` comes from
    /// [`Self::output_frames_ctx`]).
    va_device: *mut ff::AVBufferRef,
    /// DRM device derived from `va_device`; backs the DRM_PRIME source frames.
    drm_device: *mut ff::AVBufferRef,
    /// Frames context for the incoming DRM_PRIME buffers.
    drm_frames: *mut ff::AVBufferRef,
    /// Frames context for the VAAPI surface the dmabuf maps into (still BGRx).
    va_map_frames: *mut ff::AVBufferRef,
    graph: *mut ff::AVFilterGraph,
    buffersrc_ctx: *mut ff::AVFilterContext,
    buffersink_ctx: *mut ff::AVFilterContext,
}

impl DmabufImporter {
    /// Builds the device, frames contexts and `scale_vaapi` graph. Each size is
    /// (width, height). `src` is the incoming dmabuf (the whole stream); `crop` is
    /// the region of it that is recorded — equal to `src` for a monitor, or the
    /// window's crop rectangle for a window; `out` is the size that region is
    /// encoded at, equal to `crop` unless an encoder cannot take it. The graph
    /// crops and scales on the GPU.
    pub fn new(
        src: (i32, i32),
        crop: (i32, i32),
        out: (i32, i32),
        drm_fourcc: u32,
    ) -> Result<Self, String> {
        let (src_width, src_height) = src;
        let (crop_width, crop_height) = crop;
        let (out_width, out_height) = out;
        let sw_format =
            sw_format_for_fourcc(drm_fourcc).ok_or_else(|| format!("unsupported dmabuf fourcc {drm_fourcc:#x}"))?;

        // SAFETY: every pointer is checked before use and freed in Drop.
        unsafe {
            let mut me = DmabufImporter {
                src_width,
                src_height,
                crop_width,
                crop_height,
                out_width,
                out_height,
                sw_format,
                va_device: ptr::null_mut(),
                drm_device: ptr::null_mut(),
                drm_frames: ptr::null_mut(),
                va_map_frames: ptr::null_mut(),
                graph: ptr::null_mut(),
                buffersrc_ctx: ptr::null_mut(),
                buffersink_ctx: ptr::null_mut(),
            };

            // Order matters: create the DRM device on the render node FIRST, then
            // derive VAAPI from it. The reverse (DRM derived from VAAPI) returns
            // ENOSYS on radeonsi — VAAPI knows how to open on a DRM fd, but not the
            // other way round. The DRM device backs the DRM_PRIME source frames;
            // the derived VAAPI device backs the mapped surface and the encoder.
            // /dev/dri/renderD128 is the default, but on hybrid graphics the
            // compositor may render on a different node — mapping a dmabuf from the
            // wrong GPU then fails on every frame, with `available()` still passing.
            // Honour an override so such a machine can point at the right node
            // without a rebuild; the single-GPU default is unchanged.
            let node_path = std::env::var("OPENSCREEN_LINUX_RENDER_NODE")
                .unwrap_or_else(|_| "/dev/dri/renderD128".to_owned());
            let node = std::ffi::CString::new(node_path)
                .map_err(|_| "OPENSCREEN_LINUX_RENDER_NODE has an interior NUL byte".to_owned())?;
            let created = ff::av_hwdevice_ctx_create(
                &mut me.drm_device,
                ff::AV_HWDEVICE_TYPE_DRM,
                node.as_ptr(),
                ptr::null_mut(),
                0,
            );
            if created < 0 {
                return Err(format!("av_hwdevice_ctx_create(DRM): {}", ff::err_to_string(created)));
            }

            let derived = ff::av_hwdevice_ctx_create_derived(
                &mut me.va_device,
                ff::AV_HWDEVICE_TYPE_VAAPI,
                me.drm_device,
                0,
            );
            if derived < 0 {
                return Err(format!(
                    "av_hwdevice_ctx_create_derived(VAAPI): {}",
                    ff::err_to_string(derived)
                ));
            }

            me.drm_frames = me.alloc_frames(me.drm_device, ff::AV_PIX_FMT_DRM_PRIME)?;
            me.va_map_frames = me.alloc_frames(me.va_device, ff::AV_PIX_FMT_VAAPI)?;
            me.build_graph()?;
            Ok(me)
        }
    }

    /// Allocates and initialises a frames context of `hw_format` (VAAPI or
    /// DRM_PRIME) whose software format is the stream's RGB layout.
    unsafe fn alloc_frames(
        &self,
        device: *mut ff::AVBufferRef,
        hw_format: ff::AVPixelFormat,
    ) -> Result<*mut ff::AVBufferRef, String> {
        let frames = ff::av_hwframe_ctx_alloc(device);
        if frames.is_null() {
            return Err("av_hwframe_ctx_alloc failed".to_owned());
        }
        let ctx = (*frames).data as *mut ff::AVHWFramesContext;
        (*ctx).format = hw_format;
        (*ctx).sw_format = self.sw_format;
        (*ctx).width = self.src_width;
        (*ctx).height = self.src_height;
        // Pool size 0: these contexts only WRAP/MAP externally-supplied surfaces
        // (the DRM_PRIME source is our imported dmabuf; the VAAPI context is filled
        // by av_hwframe_map DIRECT). Asking for a pre-allocated pool makes
        // av_hwframe_ctx_init reject the format with EINVAL, since neither has an
        // allocator for these RGB layouts.
        (*ctx).initial_pool_size = 0;
        let init = ff::av_hwframe_ctx_init(frames);
        if init < 0 {
            let mut f = frames;
            ff::av_buffer_unref(&mut f);
            return Err(format!("av_hwframe_ctx_init: {}", ff::err_to_string(init)));
        }
        Ok(frames)
    }

    /// Builds `buffer (VAAPI/BGRx) -> scale_vaapi=format=nv12 -> buffersink`.
    unsafe fn build_graph(&mut self) -> Result<(), String> {
        self.graph = ff::avfilter_graph_alloc();
        if self.graph.is_null() {
            return Err("avfilter_graph_alloc failed".to_owned());
        }

        let buffersrc = ff::avfilter_get_by_name(c"buffer".as_ptr());
        let buffersink = ff::avfilter_get_by_name(c"buffersink".as_ptr());
        let scale = ff::avfilter_get_by_name(c"scale_vaapi".as_ptr());
        if buffersrc.is_null() || buffersink.is_null() || scale.is_null() {
            return Err("a required filter (buffer/buffersink/scale_vaapi) is missing".to_owned());
        }

        // buffersrc: the input is a VAAPI surface. Allocate WITHOUT initialising
        // (avfilter_graph_alloc_filter, not ..._create_filter): a hardware pix_fmt
        // is rejected at init unless hw_frames_ctx is already set, and only
        // av_buffersrc_parameters_set can set it. So: alloc → set params → init.
        self.buffersrc_ctx = ff::avfilter_graph_alloc_filter(self.graph, buffersrc, c"in".as_ptr());
        if self.buffersrc_ctx.is_null() {
            return Err("avfilter_graph_alloc_filter(buffersrc) failed".to_owned());
        }
        let par = ff::av_buffersrc_parameters_alloc();
        if par.is_null() {
            return Err("av_buffersrc_parameters_alloc failed".to_owned());
        }
        (*par).format = ff::AV_PIX_FMT_VAAPI as i32;
        (*par).width = self.src_width;
        (*par).height = self.src_height;
        (*par).time_base = ff::AVRational { num: 1, den: 1_000_000 };
        (*par).hw_frames_ctx = ff::av_buffer_ref(self.va_map_frames);
        let set = ff::av_buffersrc_parameters_set(self.buffersrc_ctx, par);
        ff::av_free(par as *mut _);
        if set < 0 {
            return Err(format!("av_buffersrc_parameters_set: {}", ff::err_to_string(set)));
        }
        let inited = ff::avfilter_init_str(self.buffersrc_ctx, ptr::null());
        if inited < 0 {
            return Err(format!("avfilter_init_str(buffersrc): {}", ff::err_to_string(inited)));
        }

        let rc = ff::avfilter_graph_create_filter(
            &mut self.buffersink_ctx,
            buffersink,
            c"out".as_ptr(),
            ptr::null(),
            ptr::null_mut(),
            self.graph,
        );
        if rc < 0 {
            return Err(format!("create buffersink: {}", ff::err_to_string(rc)));
        }

        // Output size = the encoded (out) size. The per-frame crop fields set in
        // `import` pick which region of the source is scaled into it: all of it
        // for a monitor, the crop rectangle for a window. The two sizes differ
        // only when the region is more than an encoder takes.
        // BT.709 studio range out, as `ensure_sws` converts the CPU path and as
        // the compositor decodes; left to the driver it is not guaranteed (#926).
        let scale_args = std::ffi::CString::new(format!(
            "w={}:h={}:format=nv12:out_color_matrix=bt709:out_range=limited:             out_color_primaries=bt709:out_color_transfer=bt709",
            self.out_width, self.out_height
        ))
        .map_err(|_| "scale_vaapi args contained a NUL".to_owned())?;
        let mut scale_ctx: *mut ff::AVFilterContext = ptr::null_mut();
        let rc = ff::avfilter_graph_create_filter(
            &mut scale_ctx,
            scale,
            c"vpp".as_ptr(),
            scale_args.as_ptr(),
            ptr::null_mut(),
            self.graph,
        );
        if rc < 0 {
            return Err(format!("create scale_vaapi: {}", ff::err_to_string(rc)));
        }
        // scale_vaapi needs a device to allocate its NV12 output pool; take it
        // from the shared VAAPI device rather than relying on propagation.
        (*scale_ctx).hw_device_ctx = ff::av_buffer_ref(self.va_device);

        let rc = ff::avfilter_link(self.buffersrc_ctx, 0, scale_ctx, 0);
        if rc < 0 {
            return Err(format!("avfilter_link(in->vpp): {}", ff::err_to_string(rc)));
        }
        let rc = ff::avfilter_link(scale_ctx, 0, self.buffersink_ctx, 0);
        if rc < 0 {
            return Err(format!("avfilter_link(vpp->out): {}", ff::err_to_string(rc)));
        }

        let rc = ff::avfilter_graph_config(self.graph, ptr::null_mut());
        if rc < 0 {
            return Err(format!("avfilter_graph_config: {}", ff::err_to_string(rc)));
        }
        Ok(())
    }

    /// The NV12 VAAPI frames context the graph emits into — the encoder opens
    /// against this so it accepts the surfaces [`Self::import`] returns.
    pub fn output_frames_ctx(&self) -> *mut ff::AVBufferRef {
        // SAFETY: valid after a successful `build_graph`; the sink has one input.
        unsafe { ff::av_buffersink_get_hw_frames_ctx(self.buffersink_ctx) }
    }

    /// The shared VAAPI device, for the encoder's `hwaccel` context.
    pub fn device(&self) -> *mut ff::AVBufferRef {
        self.va_device
    }

    /// Maps one dmabuf and returns an NV12 VAAPI frame (caller unrefs it). The
    /// plane fds are only touched during this call. `crop_x`/`crop_y` are the
    /// origin of the recorded region within the source; the region size is the
    /// importer's crop size. For a monitor both are 0 and crop == src (no crop).
    pub fn import(
        &mut self,
        frame: &DmabufFrame,
        crop_x: i32,
        crop_y: i32,
    ) -> Result<*mut ff::AVFrame, String> {
        if frame.planes.is_empty() || frame.planes.len() > 4 {
            return Err(format!("dmabuf has {} planes", frame.planes.len()));
        }
        // We build a single DRM object from planes[0]'s fd and point every plane at
        // it, so all planes must be backed by that one fd. Each plane now owns its
        // own dup (see `DmabufPlane`), so two planes aliasing one buffer no longer
        // share a NUMBER — this therefore accepts only the single-plane case. That is
        // exactly our RGB formats; a genuine multi-plane buffer (never negotiated) is
        // conservatively rejected rather than risk VAAPI reading the wrong memory.
        if frame
            .planes
            .iter()
            .any(|plane| plane.fd.as_raw_fd() != frame.planes[0].fd.as_raw_fd())
        {
            return Err("dmabuf planes span multiple fds, which this importer does not handle".to_owned());
        }
        // SAFETY: every allocated frame/buffer is freed on the error paths and on
        // success ownership of the NV12 frame passes to the caller.
        unsafe {
            // The DRM descriptor must outlive the mapped frame: av_hwframe_map
            // retains `src` (ref-counted) until the mapping is released, so a
            // stack descriptor would dangle once this function returns. Allocate
            // it on the heap and free it from the AVBufferRef's own callback.
            let desc = ff::av_mallocz(std::mem::size_of::<ff::AVDRMFrameDescriptor>())
                as *mut ff::AVDRMFrameDescriptor;
            if desc.is_null() {
                return Err("av_mallocz(drm descriptor) failed".to_owned());
            }
            (*desc).nb_objects = 1;
            (*desc).objects[0].fd = frame.planes[0].fd.as_raw_fd();
            (*desc).objects[0].size = 0; // recovered by the driver from the fd
            (*desc).objects[0].format_modifier = frame.modifier;
            (*desc).nb_layers = 1;
            (*desc).layers[0].format = frame.drm_fourcc;
            (*desc).layers[0].nb_planes = frame.planes.len() as i32;
            for (i, plane) in frame.planes.iter().enumerate() {
                (*desc).layers[0].planes[i].object_index = 0;
                (*desc).layers[0].planes[i].offset = plane.offset as isize;
                (*desc).layers[0].planes[i].pitch = plane.stride as isize;
            }

            let src = ff::av_frame_alloc();
            if src.is_null() {
                ff::av_free(desc as *mut std::ffi::c_void);
                return Err("av_frame_alloc(src) failed".to_owned());
            }
            (*src).format = ff::AV_PIX_FMT_DRM_PRIME as i32;
            (*src).width = self.src_width;
            (*src).height = self.src_height;
            // av_hwframe_map needs a ref-counted source; wrap the heap descriptor
            // in an AVBufferRef that frees it when the last reference drops (which
            // is after the mapped frame that retains `src` is released).
            let buf = ff::av_buffer_create(
                desc as *mut u8,
                std::mem::size_of::<ff::AVDRMFrameDescriptor>(),
                Some(drm_descriptor_free),
                ptr::null_mut(),
                0,
            );
            if buf.is_null() {
                ff::av_free(desc as *mut std::ffi::c_void);
                free_frame(src);
                return Err("av_buffer_create(drm descriptor) failed".to_owned());
            }
            (*src).buf[0] = buf;
            (*src).data[0] = (*buf).data;
            (*src).hw_frames_ctx = ff::av_buffer_ref(self.drm_frames);

            // Map the dmabuf into a VAAPI (BGRx) surface, zero-copy.
            let mapped = ff::av_frame_alloc();
            if mapped.is_null() {
                free_frame(src);
                return Err("av_frame_alloc(mapped) failed".to_owned());
            }
            (*mapped).format = ff::AV_PIX_FMT_VAAPI as i32;
            (*mapped).hw_frames_ctx = ff::av_buffer_ref(self.va_map_frames);
            let mrc = ff::av_hwframe_map(
                mapped,
                src,
                (ff::AV_HWFRAME_MAP_DIRECT | ff::AV_HWFRAME_MAP_READ) as i32,
            );
            // `src` (and thus `desc`) is no longer needed once mapped.
            free_frame(src);
            if mrc < 0 {
                free_frame(mapped);
                return Err(format!("av_hwframe_map: {}", ff::err_to_string(mrc)));
            }

            // Crop the source down to the recorded region at the live origin.
            // scale_vaapi reads these fields to set the VA source rectangle, so a
            // window is cropped on the GPU before scaling. A monitor leaves them
            // at 0 (crop_x/y are 0 and crop == src), so nothing is cropped. The
            // region is the CROP size, not the output size: with the output size
            // a picture scaled down to fit the encoder would show the top-left
            // corner of the window at full scale instead of all of it.
            (*mapped).crop_left = crop_x.max(0) as usize;
            (*mapped).crop_top = crop_y.max(0) as usize;
            (*mapped).crop_right = (self.src_width - crop_x - self.crop_width).max(0) as usize;
            (*mapped).crop_bottom = (self.src_height - crop_y - self.crop_height).max(0) as usize;

            // Push through scale_vaapi → NV12.
            let pushed = ff::av_buffersrc_add_frame(self.buffersrc_ctx, mapped);
            free_frame(mapped);
            if pushed < 0 {
                return Err(format!("av_buffersrc_add_frame: {}", ff::err_to_string(pushed)));
            }

            let nv12 = ff::av_frame_alloc();
            if nv12.is_null() {
                return Err("av_frame_alloc(nv12) failed".to_owned());
            }
            let got = ff::av_buffersink_get_frame(self.buffersink_ctx, nv12);
            if got < 0 {
                free_frame(nv12);
                return Err(format!("av_buffersink_get_frame: {}", ff::err_to_string(got)));
            }
            Ok(nv12)
        }
    }
}

impl Drop for DmabufImporter {
    fn drop(&mut self) {
        // SAFETY: each pointer is freed once; nulls are ignored by the ffmpeg
        // frees, and the order is graph → frames → devices.
        unsafe {
            if !self.graph.is_null() {
                ff::avfilter_graph_free(&mut self.graph);
            }
            for frames in [&mut self.drm_frames, &mut self.va_map_frames] {
                if !frames.is_null() {
                    ff::av_buffer_unref(frames);
                }
            }
            for device in [&mut self.drm_device, &mut self.va_device] {
                if !device.is_null() {
                    ff::av_buffer_unref(device);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // Pins the DRM-fourcc → ffmpeg-format mapping. The fourcc constants are
    // hand-duplicated between this file and the C shim's `osc_spa_format_to_drm_fourcc`,
    // so a transposed XBGR/XRGB would silently swap red and blue in every recording
    // with nothing else to catch it. The fourccs are spelled out here independently
    // of `sw_format_for_fourcc`'s own consts so the two must agree.
    #[test]
    fn maps_each_negotiated_fourcc_to_its_packed_format() {
        // "XR24" (BGRx) → BGR0, "AR24" (BGRA) → BGRA,
        // "XB24" (RGBx) → 0BGR, "AB24" (RGBA) → ABGR.
        assert_eq!(sw_format_for_fourcc(0x3432_5258), Some(ff::AV_PIX_FMT_BGR0));
        assert_eq!(sw_format_for_fourcc(0x3432_5241), Some(ff::AV_PIX_FMT_BGRA));
        assert_eq!(sw_format_for_fourcc(0x3432_4258), Some(ff::AV_PIX_FMT_0BGR));
        assert_eq!(sw_format_for_fourcc(0x3432_4241), Some(ff::AV_PIX_FMT_ABGR));
    }

    /// A dmabuf this process made, described the way a captured frame is.
    struct StandIn {
        /// The DRM PRIME frame the descriptor came from. It keeps the surface
        /// alive, so it is freed only once the dmabuf has been imported.
        exported: *mut ff::AVFrame,
        drm_fourcc: u32,
        modifier: u64,
        planes: [crate::shim::DmabufPlane; 1],
    }

    /// Paints a BGRx surface on the importer's device with `pixels` and exports
    /// it as a dmabuf, or says which step this driver refused.
    ///
    /// SAFETY: `pixels` must hold the importer's source height in rows of
    /// `stride` bytes, each at least the source width in BGRx pixels.
    unsafe fn painted_dmabuf(
        importer: &DmabufImporter,
        pixels: &[u8],
        stride: usize,
    ) -> Result<StandIn, String> {
        use std::os::fd::BorrowedFd;

        let mut surfaces = importer.alloc_frames(importer.va_device, ff::AV_PIX_FMT_VAAPI)?;
        let surface = ff::av_frame_alloc();
        let painted = ff::av_frame_alloc();
        let exported = ff::av_frame_alloc();
        // One exit for every refusal, so nothing below has to free on its way out.
        let result = (|| {
            let got = ff::av_hwframe_get_buffer(surfaces, surface, 0);
            if got < 0 {
                return Err(format!("av_hwframe_get_buffer: {}", ff::err_to_string(got)));
            }
            (*painted).format = importer.sw_format;
            (*painted).width = importer.src_width;
            (*painted).height = importer.src_height;
            let allocated = ff::av_frame_get_buffer(painted, 0);
            if allocated < 0 {
                return Err(format!("av_frame_get_buffer: {}", ff::err_to_string(allocated)));
            }
            let linesize = (*painted).linesize[0] as usize;
            for y in 0..importer.src_height as usize {
                ptr::copy_nonoverlapping(
                    pixels.as_ptr().add(y * stride),
                    (*painted).data[0].add(y * linesize),
                    importer.src_width as usize * 4,
                );
            }
            let uploaded = ff::av_hwframe_transfer_data(surface, painted, 0);
            if uploaded < 0 {
                return Err(format!("upload: {}", ff::err_to_string(uploaded)));
            }
            (*exported).format = ff::AV_PIX_FMT_DRM_PRIME;
            let mapped = ff::av_hwframe_map(exported, surface, ff::AV_HWFRAME_MAP_READ as i32);
            if mapped < 0 {
                return Err(format!("export to DRM PRIME: {}", ff::err_to_string(mapped)));
            }
            let descriptor = (*exported).data[0] as *const ff::AVDRMFrameDescriptor;
            if (*descriptor).nb_layers != 1 || (*descriptor).layers[0].nb_planes != 1 {
                return Err("the exported surface is not one packed plane".to_owned());
            }
            let layer = &(*descriptor).layers[0];
            let object = &(*descriptor).objects[layer.planes[0].object_index as usize];
            let fd = BorrowedFd::borrow_raw(object.fd)
                .try_clone_to_owned()
                .map_err(|error| format!("dup the plane fd: {error}"))?;
            Ok((
                layer.format,
                object.format_modifier,
                [crate::shim::DmabufPlane {
                    fd,
                    offset: layer.planes[0].offset as i32,
                    stride: layer.planes[0].pitch as i32,
                }],
            ))
        })();
        // The export holds its own reference to the surface, and the surface to
        // its pool, so these three can go whatever happened.
        free_frame(painted);
        free_frame(surface);
        ff::av_buffer_unref(&mut surfaces);
        match result {
            Ok((drm_fourcc, modifier, planes)) => Ok(StandIn { exported, drm_fourcc, modifier, planes }),
            Err(reason) => {
                free_frame(exported);
                Err(reason)
            }
        }
    }

    /// The zero-copy route on real hardware, for the take that found the limit: a
    /// window maximised on a 3840x2160 monitor at 150%, which mutter streams at
    /// twice the logical size — a 5120x2832 crop of a 5120x2880 buffer, wider than
    /// any H.264 encoder takes. It ended at the first frame, on `avcodec_open2`.
    ///
    /// A GPU surface stands in for the compositor's buffer: painted, exported as
    /// a dmabuf, and imported back the way a captured frame is. The picture the
    /// importer hands the encoder is then read back, because a file that merely
    /// opens proves nothing — cropped to the encoded size instead of scaled into
    /// it, the take plays and shows the top-left corner of the window.
    ///
    /// Skips where there is no VAAPI device to build any of it on.
    #[test]
    fn a_window_wider_than_the_encoder_takes_is_scaled_whole_on_the_gpu() {
        const XRGB8888: u32 = 0x3432_5258;
        let src = (5120, 2880);
        let crop = (5120, 2832);
        let (crop_x, crop_y) = (0, 48);
        let out = crate::encoder::Backend::Vaapi.encodable_size(crop.0, crop.1);
        assert_eq!(out, (4096, 2266));

        // The paint below is an upload, which is what the guard is for.
        if !crate::encoder::vaapi_is_safe_to_probe() {
            eprintln!("skipped: libva has no vaMapBuffer2, so nothing can be uploaded");
            return;
        }
        let mut importer = match DmabufImporter::new(src, crop, out, XRGB8888) {
            Ok(importer) => importer,
            Err(reason) => {
                eprintln!("skipped: no VAAPI dmabuf import on this machine ({reason})");
                return;
            }
        };

        // White above the window (the part of the monitor the crop leaves out),
        // black inside it, and a grey band 128 px deep along the window's right
        // and bottom edges — past where a read at the encoded size would stop.
        let stride = src.0 as usize * 4;
        let mut pixels = vec![0u8; stride * src.1 as usize];
        for y in 0..src.1 as usize {
            for x in 0..src.0 as usize {
                let value = if y < crop_y as usize {
                    0xff
                } else if x >= (crop.0 - 128) as usize || y >= (crop_y + crop.1 - 128) as usize {
                    0x80
                } else {
                    0x00
                };
                pixels[y * stride + x * 4..y * stride + x * 4 + 3].fill(value);
            }
        }

        // The stand-in for the compositor's buffer. Building it is scaffolding, not
        // what is under test, and drivers differ in what they let a client paint
        // and export: one that cannot is a machine to skip, not a failure.
        // SAFETY: `pixels` is `src.1` rows of `stride` bytes, as `painted_dmabuf`
        // requires, and the importer outlives the call.
        let stand_in = match unsafe { painted_dmabuf(&importer, &pixels, stride) } {
            Ok(stand_in) => stand_in,
            Err(reason) => {
                eprintln!("skipped: this driver cannot stand in for the compositor ({reason})");
                return;
            }
        };

        // SAFETY: every ffmpeg object is checked when it is made and freed before
        // the block ends.
        unsafe {
            let frame = DmabufFrame {
                drm_fourcc: stand_in.drm_fourcc,
                modifier: stand_in.modifier,
                planes: &stand_in.planes,
            };

            let nv12 = importer.import(&frame, crop_x, crop_y).expect("import the window");
            free_frame(stand_in.exported);
            assert_eq!(((*nv12).width, (*nv12).height), out, "the encoder's picture is the fitted size");

            // What the encoder is about to be given, read back to system memory.
            let read_back = ff::av_frame_alloc();
            (*read_back).format = ff::AV_PIX_FMT_NV12;
            let downloaded = ff::av_hwframe_transfer_data(read_back, nv12, 0);
            assert!(downloaded >= 0, "download: {}", ff::err_to_string(downloaded));
            let luma = |x: usize, y: usize| {
                let linesize = (*read_back).linesize[0] as usize;
                i32::from(*(*read_back).data[0].add(y * linesize + x))
            };
            // BT.709 studio range: black 16, white 235, the band's 0x80 about 126.
            let near = |x: usize, y: usize, expected: i32, what: &str| {
                let got = luma(x, y);
                assert!((got - expected).abs() <= 12, "{what}: luma {got} at ({x}, {y}), expected {expected}");
            };
            near(8, 8, 16, "the top-left corner is the window, not the bar above it");
            near(2000, 1000, 16, "the middle of the window is black");
            // The band starts at 4992 of 5120 columns, 3994 of 4096; and at 2704 of
            // 2832 rows, 2164 of 2266.
            near(3900, 1000, 16, "left of the right-hand band is still black");
            near(4080, 1000, 126, "the window's right edge reaches the picture's right edge");
            near(2000, 2100, 16, "above the bottom band is still black");
            near(2000, 2250, 126, "the window's bottom edge reaches the picture's bottom edge");
            free_frame(read_back);

            // And the step that failed: the encoder opens on the importer's pool at
            // the fitted size and takes the frame.
            let mut encoder = crate::encoder::VideoEncoder::open_importing(
                crate::encoder::VideoParams { width: out.0, height: out.1, fps: 60, bitrate: None },
                importer.device(),
                importer.output_frames_ctx(),
            )
            .expect("the GPU encoder opens at the fitted size");
            encoder.stage_hw(nv12);
            let mut packets = 0;
            encoder
                .encode_staged(0, |_| {
                    packets += 1;
                    Ok(())
                })
                .expect("encode the imported frame");
            encoder
                .finish(|_| {
                    packets += 1;
                    Ok(())
                })
                .expect("drain");
            assert!(packets >= 1, "the imported frame must come out as H.264");
        }
    }

    #[test]
    fn rejects_a_fourcc_we_do_not_negotiate() {
        // "NV12" is a real fourcc, just not one of our packed RGB layouts.
        assert_eq!(sw_format_for_fourcc(0x3231_564e), None);
        assert_eq!(sw_format_for_fourcc(0), None);
    }
}
