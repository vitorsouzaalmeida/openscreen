//! Where a recorded window really is inside its stream, read from the alpha
//! channel of one frame.
//!
//! WHY ALPHA. mutter clears a window stream's buffer to transparent and paints
//! the window's surface into its top-left corner. `SPA_META_VideoCrop` then says
//! how much of the buffer that surface covers, and that is all the stream says.
//! Two things it does not say are both written in the alpha channel:
//!
//!   * WHERE THE VISIBLE WINDOW IS. A client that draws its own decorations
//!     (GTK, libadwaita, Firefox) draws its drop shadow inside its surface, in a
//!     margin around the geometry it declares with `xdg_surface.set_window_geometry`.
//!     The crop is the whole surface, margin included, and H.264 has no alpha, so
//!     the margin is recorded as a black band around the window. The shadow is
//!     translucent and the window is not: the first fully opaque pixel from each
//!     side is the window's edge. Measured on mutter 51, a GTK4 window at scale 2:
//!     alpha climbs 0, 1, 2 ... 55 over 26 px and then steps to 255.
//!
//!   * HOW MUCH WAS REALLY PAINTED. Under fractional scaling the crop and the
//!     paint can disagree. Measured on mutter 51.1 at 150%, a GTK4 window whose
//!     surface is 668x449 logical: over a dmabuf the surface is painted at its
//!     buffer's own 1.5x and the crop says 1002x674, which is right. Over shared
//!     memory the same surface is painted at 2x, 1336x898, and the crop still
//!     says 1002x674: read through it, the take is the top-left three quarters of
//!     the window. The paint is the truth, and its extent is the alpha's extent.
//!
//! One frame is enough: both are properties of the window and the scale, not of
//! what the window is showing. Everything here is a measurement that can come
//! back empty, never a guess — a window that is translucent all over, a format
//! with no alpha, or a first frame with nothing in it yields `None` and the take
//! is recorded exactly as it was before this module existed.

use crate::shim::{self, CropRect};

/// The alpha channel of one frame: 4 bytes a pixel with alpha last, which is
/// true of BGRA and RGBA alike.
pub struct Alpha<'a> {
    pub pixels: &'a [u8],
    pub stride: usize,
    pub width: i32,
    pub height: i32,
}

impl Alpha<'_> {
    /// Whether `pixels` really holds `height` rows of `width` pixels at `stride`.
    fn is_whole(&self) -> bool {
        if self.width <= 0 || self.height <= 0 || self.stride < self.width as usize * 4 {
            return false;
        }
        let needed = self.stride * (self.height as usize - 1) + self.width as usize * 4;
        self.pixels.len() >= needed
    }

    fn row(&self, y: i32) -> &[u8] {
        let start = y as usize * self.stride;
        &self.pixels[start..start + self.width as usize * 4]
    }

    fn at(&self, x: i32, y: i32) -> u8 {
        self.pixels[y as usize * self.stride + x as usize * 4 + 3]
    }
}

/// What the alpha channel says about a window frame, in stream pixels.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WindowBounds {
    /// Everything that was painted: the bounding box of alpha above zero.
    pub painted: CropRect,
    /// The window without the margin its shadow is drawn in: the opaque
    /// rectangle inside `painted`. `None` when the window has no clean opaque
    /// edge to find, which is a translucent window and not a failure.
    pub visible: Option<CropRect>,
}

/// How far two scan lines may disagree about where an edge is and still be
/// reading the same edge. Antialiasing along a straight edge moves it a pixel.
const EDGE_TOLERANCE: i32 = 2;

/// Reads the bounds of the window painted into `alpha`, or `None` when nothing
/// is painted there at all.
pub fn measure(alpha: &Alpha) -> Option<WindowBounds> {
    if !alpha.is_whole() {
        return None;
    }
    let painted = painted_bounds(alpha)?;
    Some(WindowBounds { painted, visible: visible_bounds(alpha, painted) })
}

fn painted_bounds(alpha: &Alpha) -> Option<CropRect> {
    let (mut left, mut right, mut top, mut bottom) = (i32::MAX, -1, -1, -1);
    for y in 0..alpha.height {
        let row = alpha.row(y);
        let Some(first) = row.chunks_exact(4).position(|pixel| pixel[3] != 0) else {
            continue;
        };
        // A row with a first painted pixel has a last one.
        let last = row.chunks_exact(4).rposition(|pixel| pixel[3] != 0).unwrap_or(first);
        left = left.min(first as i32);
        right = right.max(last as i32);
        if top < 0 {
            top = y;
        }
        bottom = y;
    }
    (top >= 0).then(|| CropRect {
        x: left,
        y: top,
        width: right - left + 1,
        height: bottom - top + 1,
    })
}

/// The opaque rectangle inside `painted`, found from each side along three scan
/// lines that have to agree.
///
/// THREE LINES, NEAR THE MIDDLE. One line can cross something that is not the
/// window's edge: a translucent terminal with one opaque glyph on that row would
/// put the "edge" at the glyph. Three that agree are reading a straight edge.
/// They sit in the middle quarter of each side so that they clear the rounded
/// corners, where the first opaque pixel is further in than the edge.
fn visible_bounds(alpha: &Alpha, painted: CropRect) -> Option<CropRect> {
    let lines = |start: i32, length: i32| [3, 4, 5].map(|eighths| start + length * eighths / 8);
    let right_edge = painted.x + painted.width;
    let bottom_edge = painted.y + painted.height;

    let mut lefts = Vec::with_capacity(3);
    let mut rights = Vec::with_capacity(3);
    for y in lines(painted.y, painted.height) {
        lefts.push((painted.x..right_edge).find(|&x| alpha.at(x, y) == u8::MAX)?);
        rights.push((painted.x..right_edge).rev().find(|&x| alpha.at(x, y) == u8::MAX)?);
    }
    let mut tops = Vec::with_capacity(3);
    let mut bottoms = Vec::with_capacity(3);
    for x in lines(painted.x, painted.width) {
        tops.push((painted.y..bottom_edge).find(|&y| alpha.at(x, y) == u8::MAX)?);
        bottoms.push((painted.y..bottom_edge).rev().find(|&y| alpha.at(x, y) == u8::MAX)?);
    }

    // The innermost reading of each side, so that no sliver of shadow is left in.
    let agreed = |readings: &[i32], innermost: fn(i32, i32) -> i32| {
        let (low, high) = (*readings.iter().min()?, *readings.iter().max()?);
        (high - low <= EDGE_TOLERANCE).then(|| innermost(low, high))
    };
    let left = agreed(&lefts, i32::max)?;
    let right = agreed(&rights, i32::min)?;
    let top = agreed(&tops, i32::max)?;
    let bottom = agreed(&bottoms, i32::min)?;

    let visible = CropRect { x: left, y: top, width: right - left + 1, height: bottom - top + 1 };
    // A shadow margin is a border, not most of the picture. An "opaque
    // rectangle" under half the painted one on either side is something inside
    // a translucent window, not the window.
    (visible.width * 2 >= painted.width && visible.height * 2 >= painted.height).then_some(visible)
}

/// The widest ring of a shadow that fades to exactly zero, in stream pixels: how
/// far inside its surface's corner a window's paint may begin.
///
/// THE RING SCALES WITH THE PAINT, and the paint that needs correcting is the one
/// done at the scale rounded up. Measured on mutter 51.1 at 150% over shared
/// memory, the paint therefore at 2x: a bare GTK4 window starts at (1, 4), and a
/// libadwaita one (gnome-text-editor) at (10, 9), its shadow reaching zero five
/// logical pixels before the edge of its surface. This was 8, fitted to the first
/// of the two, and the second was refused as "painted somewhere else": its take
/// was the top-left three quarters of the window. 32 holds that ring up to a 4x
/// paint, the largest scale mutter offers, and what it is here to refuse (a paint
/// that is not this window's at all) is not a few dozen pixels off.
const SHADOW_RIM: i32 = 32;

/// How far past the reported crop the paint really runs, per axis.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct CropScale {
    pub x: f64,
    pub y: f64,
}

impl CropScale {
    /// The factor between a reported crop and what was painted, when they
    /// disagree the way a scale mismatch makes them: from the same origin, past
    /// the crop on both axes, by the same factor. Anything else is left to the
    /// crop, which is right in every other case there is.
    pub fn between(reported: CropRect, painted: CropRect) -> Option<Self> {
        if reported.width <= 0 || reported.height <= 0 {
            return None;
        }
        // The paint starts at the crop's origin, give or take the rim of the
        // shadow that fades all the way to zero.
        if (painted.x - reported.x).abs() > SHADOW_RIM || (painted.y - reported.y).abs() > SHADOW_RIM {
            return None;
        }
        // Measured to the far edge from the crop's own origin, so the rim on the
        // near side does not shrink the factor.
        let x = f64::from(painted.x + painted.width - reported.x) / f64::from(reported.width);
        let y = f64::from(painted.y + painted.height - reported.y) / f64::from(reported.height);
        // The smallest mismatch mutter can produce is 2 / 1.75, about 1.14.
        let past_the_crop = x > 1.05 && y > 1.05;
        let same_factor = (x - y).abs() <= 0.02 * x.max(y);
        (past_the_crop && same_factor).then_some(Self { x, y })
    }

    /// `crop` as it should be read: the same origin, the painted extent, inside
    /// a `frame_width`x`frame_height` frame.
    pub fn apply(self, crop: CropRect, frame_width: i32, frame_height: i32) -> CropRect {
        let scaled = |length: i32, factor: f64, room: i32| {
            ((f64::from(length) * factor).round() as i32).clamp(0, room.max(0))
        };
        CropRect {
            x: crop.x,
            y: crop.y,
            width: scaled(crop.width, self.x, frame_width - crop.x),
            height: scaled(crop.height, self.y, frame_height - crop.y),
        }
    }
}

/// A rectangle as fractions of another: the visible window inside the recorded
/// picture. Fractions survive the scale-to-fit and the rounding to even sizes
/// that stand between the stream and the file.
#[derive(Debug, Clone, Copy, PartialEq, serde::Serialize)]
pub struct FractionRect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

impl FractionRect {
    /// `inner` as fractions of `outer`, clipped to it. `None` when nothing of
    /// `inner` is inside, or when it is all of `outer` give or take a pixel:
    /// there is then no margin to speak of, and saying nothing is how a take
    /// without one has always been described.
    pub fn of(inner: CropRect, outer: CropRect) -> Option<Self> {
        if outer.width <= 0 || outer.height <= 0 {
            return None;
        }
        let left = inner.x.max(outer.x);
        let top = inner.y.max(outer.y);
        let right = (inner.x + inner.width).min(outer.x + outer.width);
        let bottom = (inner.y + inner.height).min(outer.y + outer.height);
        if right <= left || bottom <= top {
            return None;
        }
        let margin = (left - outer.x)
            .max(top - outer.y)
            .max(outer.x + outer.width - right)
            .max(outer.y + outer.height - bottom);
        if margin <= 1 {
            return None;
        }
        Some(Self {
            x: f64::from(left - outer.x) / f64::from(outer.width),
            y: f64::from(top - outer.y) / f64::from(outer.height),
            width: f64::from(right - left) / f64::from(outer.width),
            height: f64::from(bottom - top) / f64::from(outer.height),
        })
    }
}

/// What the first frame of a capture settles for the whole recording.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Settled {
    /// How to read every frame's crop, when the paint runs past it.
    pub scale: Option<CropScale>,
    /// The rectangle of the stream that is recorded: the crop as it should be
    /// read, at the even size H.264 chroma needs. A window's rect is its own
    /// pixel size and is routinely odd, and odd dimensions are a per-encoder
    /// lottery.
    pub recorded: CropRect,
    /// The visible window inside `recorded`, when there is a margin around it
    /// and it could be found.
    pub window: Option<FractionRect>,
}

impl Settled {
    /// A frame taken at its word: its own crop, nothing known about a window.
    /// What a monitor is, and what a window is when it cannot be measured.
    pub fn as_reported(frame: &shim::Frame) -> Self {
        Self { scale: None, recorded: even(frame.crop), window: None }
    }

    /// A window's first frame, measured. `Err` is a frame that could not be
    /// read, for the caller to say so and fall back on [`Self::as_reported`].
    pub fn for_window(frame: &shim::Frame) -> Result<Self, String> {
        let Some(bounds) = bounds_of_frame(frame)? else {
            return Ok(Self::as_reported(frame));
        };
        let scale = CropScale::between(frame.crop, bounds.painted);
        let crop = match scale {
            Some(scale) => scale.apply(frame.crop, frame.width, frame.height),
            None => frame.crop,
        };
        let recorded = even(crop);
        let window = bounds.visible.and_then(|visible| FractionRect::of(visible, recorded));
        Ok(Self { scale, recorded, window })
    }
}

fn even(crop: CropRect) -> CropRect {
    CropRect { width: crop.width & !1, height: crop.height & !1, ..crop }
}

/// Measures a captured window frame, wherever its pixels are.
///
/// A frame in system memory is read where it lies. A dmabuf is read back
/// through EGL, once: 44 ms for a 5120x2880 buffer on a Radeon RX 6800 XT, paid
/// before the encoder is opened and never again. `Ok(None)` is a frame with no
/// alpha to read or nothing painted in it; `Err` is a readback that failed, which
/// costs the measurement and nothing else.
pub fn bounds_of_frame(frame: &shim::Frame) -> Result<Option<WindowBounds>, String> {
    if let Some(desc) = frame.dmabuf.as_ref() {
        if !desc.has_alpha() {
            return Ok(None);
        }
        let pixels = shim::read_back(desc)?;
        return Ok(measure(&Alpha {
            pixels: &pixels,
            stride: desc.width.max(0) as usize * 4,
            width: desc.width,
            height: desc.height,
        }));
    }
    let constants = shim::constants();
    if frame.video_format != constants.video_format_bgra && frame.video_format != constants.video_format_rgba {
        return Ok(None);
    }
    Ok(measure(&Alpha {
        pixels: &frame.pixels,
        stride: frame.stride,
        width: frame.width,
        height: frame.height,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A transparent frame with a window painted at its top-left corner the way
    /// mutter paints one: a shadow margin whose alpha climbs towards the window,
    /// then the window itself, opaque, with its corners rounded off.
    struct Painted {
        pixels: Vec<u8>,
        width: i32,
        height: i32,
    }

    impl Painted {
        fn new(width: i32, height: i32) -> Self {
            Self { pixels: vec![0; (width * height * 4) as usize], width, height }
        }

        fn set(&mut self, x: i32, y: i32, alpha: u8) {
            self.pixels[((y * self.width + x) * 4 + 3) as usize] = alpha;
        }

        /// A surface `surface` with the window `window` inside it. Everything
        /// between the two is shadow.
        fn window(mut self, surface: CropRect, window: CropRect, window_alpha: u8, corner: i32) -> Self {
            for y in surface.y..surface.y + surface.height {
                for x in surface.x..surface.x + surface.width {
                    let inside_x = x >= window.x && x < window.x + window.width;
                    let inside_y = y >= window.y && y < window.y + window.height;
                    let alpha = if inside_x && inside_y {
                        // Cut the corners: a diagonal is rounded enough for a scan.
                        let from_left = x - window.x;
                        let from_right = window.x + window.width - 1 - x;
                        let from_top = y - window.y;
                        let from_bottom = window.y + window.height - 1 - y;
                        let cut = from_left.min(from_right) + from_top.min(from_bottom) < corner;
                        if cut { 90 } else { window_alpha }
                    } else {
                        // Distance to the window, as a ramp that reaches zero at
                        // the very rim of the surface.
                        let dx = (window.x - x).max(x - (window.x + window.width - 1)).max(0);
                        let dy = (window.y - y).max(y - (window.y + window.height - 1)).max(0);
                        (60 - dx.max(dy) * 2).clamp(0, 60) as u8
                    };
                    self.set(x, y, alpha);
                }
            }
            self
        }

        fn alpha(&self) -> Alpha<'_> {
            Alpha {
                pixels: &self.pixels,
                stride: self.width as usize * 4,
                width: self.width,
                height: self.height,
            }
        }
    }

    const SURFACE: CropRect = CropRect { x: 0, y: 0, width: 400, height: 300 };
    /// 26 px of margin left and right, 23 above and 29 below: the shape of a
    /// libadwaita shadow, which is deeper under the window than over it.
    const WINDOW: CropRect = CropRect { x: 26, y: 23, width: 348, height: 248 };

    #[test]
    fn the_window_is_the_opaque_rectangle_inside_its_shadow() {
        let frame = Painted::new(640, 480).window(SURFACE, WINDOW, 255, 12);
        let bounds = measure(&frame.alpha()).expect("a painted frame");
        assert_eq!(bounds.visible, Some(WINDOW));
        // The outermost ring of the margin fades to exactly zero, so the painted
        // box is the surface less that ring, as it is in a real frame.
        assert!(bounds.painted.width >= SURFACE.width - 8 && bounds.painted.width <= SURFACE.width);
        assert!(bounds.painted.height >= SURFACE.height - 8 && bounds.painted.height <= SURFACE.height);
    }

    #[test]
    fn a_window_with_no_shadow_is_all_of_what_was_painted() {
        // A maximised window, or one the compositor decorates.
        let frame = Painted::new(640, 480).window(SURFACE, SURFACE, 255, 0);
        let bounds = measure(&frame.alpha()).expect("a painted frame");
        assert_eq!(bounds.painted, SURFACE);
        assert_eq!(bounds.visible, Some(SURFACE));
        assert_eq!(FractionRect::of(SURFACE, SURFACE), None, "no margin is not a rectangle to report");
    }

    #[test]
    fn a_translucent_window_has_no_visible_rectangle_to_report() {
        // A terminal at 90% opacity: nothing in it is fully opaque, so nothing
        // says where the shadow stops. Painted is still known.
        let frame = Painted::new(640, 480).window(SURFACE, WINDOW, 230, 12);
        let bounds = measure(&frame.alpha()).expect("a painted frame");
        assert_eq!(bounds.visible, None);
    }

    #[test]
    fn one_opaque_glyph_in_a_translucent_window_is_not_an_edge() {
        let mut frame = Painted::new(640, 480).window(SURFACE, WINDOW, 230, 12);
        // On the middle scan line only, as a line of text would be.
        for x in 120..160 {
            frame.set(x, SURFACE.height / 2, 255);
        }
        assert_eq!(measure(&frame.alpha()).expect("painted").visible, None);
    }

    #[test]
    fn an_empty_or_truncated_frame_measures_nothing() {
        assert_eq!(measure(&Painted::new(64, 64).alpha()), None);
        let frame = Painted::new(640, 480).window(SURFACE, WINDOW, 255, 12);
        let truncated = Alpha { pixels: &frame.pixels[..1000], ..frame.alpha() };
        assert_eq!(measure(&truncated), None);
    }

    /// mutter 51.1 at 150%, shared memory: the surface is painted at 2x and the
    /// crop is reported at 1.5x. The numbers are the ones measured.
    #[test]
    fn a_paint_that_runs_past_the_crop_by_one_factor_corrects_it() {
        let reported = CropRect { x: 0, y: 0, width: 1002, height: 674 };
        let painted = CropRect { x: 1, y: 4, width: 1334, height: 892 };
        let scale = CropScale::between(reported, painted).expect("a scale mismatch");
        assert!((scale.x - 4.0 / 3.0).abs() < 0.01 && (scale.y - 4.0 / 3.0).abs() < 0.01, "{scale:?}");
        assert_eq!(
            scale.apply(reported, 5120, 2880),
            CropRect { x: 0, y: 0, width: 1335, height: 896 }
        );
        // The window is resized later: its crop moves, and is read the same way.
        let resized = scale.apply(CropRect { x: 0, y: 0, width: 1500, height: 900 }, 5120, 2880);
        assert_eq!((resized.width, resized.height), (1999, 1196));
        // And never past the frame.
        let huge = scale.apply(CropRect { x: 0, y: 0, width: 5000, height: 2800 }, 5120, 2880);
        assert_eq!((huge.width, huge.height), (5120, 2880));
    }

    /// The same mismatch on a libadwaita window (gnome-text-editor, 1150x832
    /// logical), whose shadow fades to zero further in: the paint starts ten
    /// pixels inside the surface's corner. The numbers are the ones measured.
    /// Refused, this take was cut off on the right and at the bottom.
    #[test]
    fn a_shadow_that_fades_out_well_inside_its_surface_still_corrects_the_crop() {
        let reported = CropRect { x: 0, y: 0, width: 1725, height: 1248 };
        let painted = CropRect { x: 10, y: 9, width: 2281, height: 1646 };
        let scale = CropScale::between(reported, painted).expect("a scale mismatch");
        let read = scale.apply(reported, 5120, 2880);
        // Everything painted, to the pixel: the far edge of the paint.
        assert_eq!((read.width, read.height), (2291, 1655));
        // The window inside it (measured too) is whole, with its margin around it.
        let visible = CropRect { x: 52, y: 51, width: 2197, height: 1562 };
        let window = FractionRect::of(visible, even(read)).expect("a margin");
        assert!(window.x + window.width < 0.99 && window.y + window.height < 0.99, "{window:?}");
    }

    #[test]
    fn a_paint_that_agrees_with_the_crop_is_left_to_the_crop() {
        // The dmabuf route, and every integer scale: the paint is the crop less
        // the rim of the shadow.
        let reported = CropRect { x: 0, y: 0, width: 1002, height: 674 };
        let painted = CropRect { x: 1, y: 3, width: 1000, height: 669 };
        assert_eq!(CropScale::between(reported, painted), None);
        // Past the crop on one axis only is not a scale: something else is in
        // the buffer, and the crop is the safer reading.
        let lopsided = CropRect { x: 0, y: 0, width: 1400, height: 674 };
        assert_eq!(CropScale::between(reported, lopsided), None);
        // Painted somewhere else entirely.
        let elsewhere = CropRect { x: 600, y: 300, width: 1336, height: 898 };
        assert_eq!(CropScale::between(reported, elsewhere), None);
    }

    /// A frame as shared memory delivers it: BGRA, alpha in place.
    fn shm_frame(painted: &Painted, crop: CropRect) -> shim::Frame {
        shim::Frame {
            pixels: painted.pixels.clone(),
            stride: painted.width as usize * 4,
            width: painted.width,
            height: painted.height,
            video_format: shim::constants().video_format_bgra,
            crop,
            has_crop: true,
            dmabuf: None,
        }
    }

    #[test]
    fn a_measured_window_settles_what_is_recorded_and_where_the_window_is() {
        // The surface is 401x301, odd both ways as a real one routinely is.
        let surface = CropRect { x: 0, y: 0, width: 401, height: 301 };
        let painted = Painted::new(640, 480).window(surface, WINDOW, 255, 12);
        let settled = Settled::for_window(&shm_frame(&painted, surface)).expect("readable");
        assert_eq!(settled.scale, None);
        assert_eq!(settled.recorded, CropRect { x: 0, y: 0, width: 400, height: 300 });
        let window = settled.window.expect("a margin around the window");
        assert!((window.x - 26.0 / 400.0).abs() < 1e-9 && (window.width - 348.0 / 400.0).abs() < 1e-9);
        assert!((window.y - 23.0 / 300.0).abs() < 1e-9 && (window.height - 248.0 / 300.0).abs() < 1e-9);
    }

    #[test]
    fn a_window_painted_past_its_crop_is_recorded_whole() {
        // Painted 400x300 with the crop reported at three quarters of it, as
        // mutter does over shared memory at 150%.
        let painted = Painted::new(640, 480).window(SURFACE, WINDOW, 255, 12);
        let reported = CropRect { x: 0, y: 0, width: 300, height: 225 };
        let settled = Settled::for_window(&shm_frame(&painted, reported)).expect("readable");
        assert!(settled.scale.is_some(), "the paint runs past the crop by 4/3 on both axes");
        assert_eq!(settled.recorded, SURFACE);
        // The window is found in what is recorded, not in the crop it overran.
        let window = settled.window.expect("a margin around the window");
        assert!((window.x - 0.065).abs() < 1e-9 && (window.width - 0.87).abs() < 1e-9, "{window:?}");
    }

    #[test]
    fn a_frame_without_alpha_is_taken_at_its_word() {
        let painted = Painted::new(640, 480).window(SURFACE, WINDOW, 255, 12);
        let mut frame = shm_frame(&painted, SURFACE);
        // BGRx: the fourth byte is padding, whatever happens to be in it.
        frame.video_format = shim::constants().video_format_bgrx;
        assert_eq!(Settled::for_window(&frame), Ok(Settled::as_reported(&frame)));
        assert_eq!(Settled::as_reported(&frame).recorded, SURFACE);
    }

    #[test]
    fn the_window_is_reported_as_fractions_of_the_recorded_picture() {
        let recorded = CropRect { x: 0, y: 0, width: 400, height: 300 };
        let rect = FractionRect::of(WINDOW, recorded).expect("a margin");
        assert!((rect.x - 0.065).abs() < 1e-9 && (rect.y - 23.0 / 300.0).abs() < 1e-9, "{rect:?}");
        assert!((rect.width - 0.87).abs() < 1e-9 && (rect.height - 248.0 / 300.0).abs() < 1e-9, "{rect:?}");
        // A window that sticks out of the recorded picture is clipped to it.
        let clipped = FractionRect::of(CropRect { x: 26, y: 23, width: 900, height: 248 }, recorded)
            .expect("still a margin on three sides");
        assert!((clipped.x + clipped.width - 1.0).abs() < 1e-9, "{clipped:?}");
    }
}
