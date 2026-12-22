use base64::Engine;
use pdfium_render::prelude::*;
use serde::Deserialize;
use serde_json::{json, Value};
use std::cell::OnceCell;
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::OnceLock;

const MAX_RENDER_PIXELS: u64 = 25_000_000;
const MAX_CROP_REGIONS: usize = 64;
const MIN_DPI: f64 = 72.0;
const MAX_DPI: f64 = 240.0;
const DEFAULT_DPI: f64 = 150.0;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RenderPdfPageParams {
    pub bytes_base64: String,
    pub page: usize,
    pub dpi: Option<f64>,
    pub max_width: Option<i32>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CropRegionInput {
    pub page: usize,
    pub bbox: [f64; 4],
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CropPdfRegionsParams {
    pub bytes_base64: String,
    pub dpi: Option<f64>,
    pub padding_ratio: Option<f64>,
    pub regions: Vec<CropRegionInput>,
}

thread_local! {
    static PDFIUM: OnceCell<Option<Pdfium>> = const { OnceCell::new() };
}

static POPPLER_AVAILABLE: OnceLock<bool> = OnceLock::new();
static TMP_COUNTER: AtomicU64 = AtomicU64::new(1);

fn try_bind_pdfium() -> Option<Pdfium> {
    if let Ok(explicit) = std::env::var("PDFIUM_LIB_PATH") {
        if !explicit.is_empty() {
            if let Ok(bindings) = Pdfium::bind_to_library(&explicit) {
                return Some(Pdfium::new(bindings));
            }
            if let Ok(bindings) = Pdfium::bind_to_library(Pdfium::pdfium_platform_library_name_at_path(&explicit)) {
                return Some(Pdfium::new(bindings));
            }
        }
    }

    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            let candidate: PathBuf = Pdfium::pdfium_platform_library_name_at_path(dir);
            if let Ok(bindings) = Pdfium::bind_to_library(&candidate) {
                return Some(Pdfium::new(bindings));
            }
        }
    }

    if let Ok(bindings) = Pdfium::bind_to_system_library() {
        return Some(Pdfium::new(bindings));
    }

    None
}

pub fn pdfium_available() -> bool {
    PDFIUM.with(|cell| cell.get_or_init(try_bind_pdfium).is_some())
}

pub fn poppler_available() -> bool {
    *POPPLER_AVAILABLE.get_or_init(|| {
        let info_ok = Command::new("pdfinfo").arg("-v").output().is_ok();
        let ppm_ok = Command::new("pdftoppm").arg("-v").output().is_ok();
        info_ok && ppm_ok
    })
}

struct TempWorkDir {
    path: PathBuf,
}

impl TempWorkDir {
    fn new() -> Result<Self, String> {
        let seq = TMP_COUNTER.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!("doc-engine-pdf-{}-{seq}", std::process::id()));
        fs::create_dir_all(&dir).map_err(|e| format!("Failed to create temp dir: {e}"))?;
        Ok(Self { path: dir })
    }

    fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for TempWorkDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

struct PageMeta {
    width_pt: Option<f64>,
    height_pt: Option<f64>,
    rot: Option<i32>,
    crop_box: Option<[f64; 4]>,
    media_box: Option<[f64; 4]>,
}

struct ParsedPdfInfo {
    page_count: usize,
    global_size: Option<(f64, f64)>,
    global_rot: i32,
    global_crop_box: Option<[f64; 4]>,
    global_media_box: Option<[f64; 4]>,
    per_page: HashMap<usize, PageMeta>,
}

fn parse_four_floats(s: &str) -> Option<[f64; 4]> {
    let mut vals = [0.0_f64; 4];
    let mut count = 0;
    for part in s.split_whitespace() {
        if count >= 4 {
            return None;
        }
        let v: f64 = part.parse().ok()?;
        if !v.is_finite() {
            return None;
        }
        vals[count] = v;
        count += 1;
    }
    if count == 4 { Some(vals) } else { None }
}

fn parse_size_pts(s: &str) -> Option<(f64, f64)> {
    // e.g. "600 x 800 pts" or "595.28 x 841.89 pts (A4)"
    let mut parts = s.split_whitespace();
    let w: f64 = parts.next()?.parse().ok()?;
    if parts.next()? != "x" {
        return None;
    }
    let h: f64 = parts.next()?.parse().ok()?;
    if w.is_finite() && h.is_finite() && w > 0.0 && h > 0.0 {
        Some((w, h))
    } else {
        None
    }
}

fn parse_pdfinfo(stdout: &str) -> ParsedPdfInfo {
    let mut info = ParsedPdfInfo {
        page_count: 0,
        global_size: None,
        global_rot: 0,
        global_crop_box: None,
        global_media_box: None,
        per_page: HashMap::new(),
    };

    for raw_line in stdout.lines() {
        let line = raw_line.trim();
        if let Some(rest) = line.strip_prefix("Pages:") {
            if let Ok(n) = rest.trim().parse::<usize>() {
                info.page_count = n;
            }
            continue;
        }
        if let Some(rest) = line.strip_prefix("Page size:") {
            info.global_size = parse_size_pts(rest.trim());
            continue;
        }
        if let Some(rest) = line.strip_prefix("Page rot:") {
            if let Ok(r) = rest.trim().parse::<i32>() {
                info.global_rot = r;
            }
            continue;
        }
        if let Some(rest) = line.strip_prefix("CropBox:") {
            info.global_crop_box = parse_four_floats(rest.trim());
            continue;
        }
        if let Some(rest) = line.strip_prefix("MediaBox:") {
            info.global_media_box = parse_four_floats(rest.trim());
            continue;
        }
        if let Some(rest) = line.strip_prefix("Page ") {
            // "Page <N> size: ..." / "Page <N> rot: ..." / "Page <N> CropBox: ..." / "Page <N> MediaBox: ..."
            let mut split = rest.splitn(2, ' ');
            let Some(num_str) = split.next() else { continue };
            let Some(tail) = split.next() else { continue };
            let Ok(page_num) = num_str.parse::<usize>() else { continue };
            let tail = tail.trim();
            let entry = info.per_page.entry(page_num).or_insert(PageMeta {
                width_pt: None,
                height_pt: None,
                rot: None,
                crop_box: None,
                media_box: None,
            });
            if let Some(v) = tail.strip_prefix("size:") {
                if let Some((w, h)) = parse_size_pts(v.trim()) {
                    entry.width_pt = Some(w);
                    entry.height_pt = Some(h);
                }
            } else if let Some(v) = tail.strip_prefix("rot:") {
                if let Ok(r) = v.trim().parse::<i32>() {
                    entry.rot = Some(r);
                }
            } else if let Some(v) = tail.strip_prefix("CropBox:") {
                entry.crop_box = parse_four_floats(v.trim());
            } else if let Some(v) = tail.strip_prefix("MediaBox:") {
                entry.media_box = parse_four_floats(v.trim());
            }
        }
    }
    info
}

fn effective_page_px(info: &ParsedPdfInfo, page: usize, dpi: f64) -> Option<(u32, u32)> {
    let entry = info.per_page.get(&page);
    let rot = entry.and_then(|e| e.rot).unwrap_or(info.global_rot).rem_euclid(360);
    let box_opt = entry
        .and_then(|e| e.crop_box.or(e.media_box))
        .or(info.global_crop_box)
        .or(info.global_media_box);

    let (mut w_pt, mut h_pt) = if let Some(b) = box_opt {
        ((b[2] - b[0]).abs(), (b[3] - b[1]).abs())
    } else if let Some((w, h)) = entry.and_then(|e| Some((e.width_pt?, e.height_pt?))).or(info.global_size) {
        (w, h)
    } else {
        return None;
    };

    if rot == 90 || rot == 270 {
        std::mem::swap(&mut w_pt, &mut h_pt);
    }

    let scale = dpi / 72.0;
    let w_px = (w_pt * scale).round().max(1.0) as u32;
    let h_px = (h_pt * scale).round().max(1.0) as u32;
    Some((w_px, h_px))
}

fn map_poppler_error(code: i32, stderr: &str) -> Value {
    let lower = stderr.to_lowercase();
    if code == 3 || lower.contains("incorrect password") {
        return json!({ "errorCode": "PDF_ENCRYPTED", "error": "PDF защищён паролем." });
    }
    let clean: String = stderr
        .lines()
        .take(3)
        .map(str::trim)
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(300)
        .collect();
    let msg = if clean.is_empty() {
        "Не удалось разобрать PDF для рендера.".to_string()
    } else {
        format!("Не удалось разобрать PDF для рендера: {clean}")
    };
    json!({ "errorCode": "PDF_PARSE_ERROR", "error": msg })
}

fn run_pdfinfo(pdf_path: &Path, first: usize, last: usize) -> Result<ParsedPdfInfo, Value> {
    let output = Command::new("pdfinfo")
        .arg("-box")
        .arg("-f")
        .arg(first.to_string())
        .arg("-l")
        .arg(last.to_string())
        .arg(pdf_path)
        .output()
        .map_err(|e| json!({ "fallback": true, "reason": format!("pdfinfo_exec_error:{e}") }))?;

    if !output.status.success() {
        let code = output.status.code().unwrap_or(1);
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(map_poppler_error(code, &stderr));
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    Ok(parse_pdfinfo(&stdout))
}

fn clamp_dpi(dpi: Option<f64>) -> f64 {
    match dpi {
        Some(v) if v.is_finite() => v.round().clamp(MIN_DPI, MAX_DPI),
        _ => DEFAULT_DPI,
    }
}

fn render_with_poppler(bytes: &[u8], page: usize, dpi: f64) -> Value {
    if !poppler_available() {
        return json!({ "fallback": true, "reason": "poppler_unavailable" });
    }

    let work = match TempWorkDir::new() {
        Ok(d) => d,
        Err(e) => return json!({ "fallback": true, "reason": e }),
    };
    let pdf_path = work.path().join("input.pdf");
    if let Err(e) = fs::write(&pdf_path, bytes) {
        return json!({ "fallback": true, "reason": format!("tmp_write_error:{e}") });
    }

    let info = match run_pdfinfo(&pdf_path, page, page) {
        Ok(i) => i,
        Err(err_val) => return err_val,
    };

    if info.page_count == 0 || page == 0 || page > info.page_count {
        return json!({
            "errorCode": "PDF_PARSE_ERROR",
            "error": format!("Некорректный номер страницы PDF: {} (всего {}).", page, info.page_count)
        });
    }

    if let Some((w_px, h_px)) = effective_page_px(&info, page, dpi) {
        if (w_px as u64).saturating_mul(h_px as u64) > MAX_RENDER_PIXELS {
            return json!({
                "errorCode": "PDF_PIXEL_LIMIT",
                "error": format!("Размер рендера страницы превышает лимит {} пикселей.", MAX_RENDER_PIXELS)
            });
        }
    }

    let out_prefix = work.path().join("page");
    let output = match Command::new("pdftoppm")
        .arg("-png")
        .arg("-cropbox")
        .arg("-r")
        .arg((dpi as u32).to_string())
        .arg("-f")
        .arg(page.to_string())
        .arg("-l")
        .arg(page.to_string())
        .arg("-singlefile")
        .arg(&pdf_path)
        .arg(&out_prefix)
        .output()
    {
        Ok(o) => o,
        Err(e) => return json!({ "fallback": true, "reason": format!("pdftoppm_exec_error:{e}") }),
    };

    if !output.status.success() {
        let code = output.status.code().unwrap_or(1);
        let stderr = String::from_utf8_lossy(&output.stderr);
        return map_poppler_error(code, &stderr);
    }

    let png_path = work.path().join("page.png");
    let png_bytes = match fs::read(&png_path) {
        Ok(b) => b,
        Err(e) => return json!({ "fallback": true, "reason": format!("png_read_error:{e}") }),
    };

    let png_base64 = base64::engine::general_purpose::STANDARD.encode(png_bytes);
    json!({
        "ok": true,
        "pageCount": info.page_count,
        "pngBase64": png_base64
    })
}

pub fn handle_render_pdf_page(params: RenderPdfPageParams, bytes: &[u8]) -> Value {
    let dpi = clamp_dpi(params.dpi);

    // Tier 1: libpdfium (in-process C++ if available)
    let pdfium_result: Option<Value> = PDFIUM.with(|cell| {
        let pdfium = cell.get_or_init(try_bind_pdfium).as_ref()?;

        let doc = match pdfium.load_pdf_from_byte_slice(bytes, None) {
            Ok(d) => d,
            Err(e) => {
                let msg = e.to_string();
                if msg.to_lowercase().contains("password") {
                    return Some(json!({ "errorCode": "PDF_ENCRYPTED", "error": "PDF защищён паролем." }));
                }
                return None;
            }
        };

        let page_count = doc.pages().len() as usize;
        if params.page == 0 || params.page > page_count {
            return Some(json!({
                "errorCode": "PDF_PARSE_ERROR",
                "error": format!("Некорректный номер страницы PDF: {} (всего {}).", params.page, page_count)
            }));
        }

        let page = doc.pages().get((params.page - 1) as u16).ok()?;
        let scale = (dpi as f32) / 72.0;
        let target_w = ((page.width().value * scale).round() as i32).max(1);
        let target_h = ((page.height().value * scale).round() as i32).max(1);
        if (target_w as u64).saturating_mul(target_h as u64) > MAX_RENDER_PIXELS {
            return Some(json!({
                "errorCode": "PDF_PIXEL_LIMIT",
                "error": format!("Размер рендера страницы превышает лимит {} пикселей.", MAX_RENDER_PIXELS)
            }));
        }

        let max_w = params.max_width.unwrap_or(4096).max(1);
        let width = target_w.min(max_w);

        let config = PdfRenderConfig::new()
            .set_target_width(width)
            .render_form_data(true);

        let bitmap = page.render_with_config(&config).ok()?;
        let w = bitmap.width();
        let h = bitmap.height();
        let rgba = bitmap.as_rgba_bytes();
        let rgba_base64 = base64::engine::general_purpose::STANDARD.encode(rgba);

        Some(json!({
            "ok": true,
            "pageCount": page_count,
            "width": w,
            "height": h,
            "channels": 4,
            "rgbaBase64": rgba_base64
        }))
    });

    if let Some(res) = pdfium_result {
        return res;
    }

    // Tier 2: Poppler (pdfinfo + pdftoppm)
    render_with_poppler(bytes, params.page, dpi)
}

pub fn handle_crop_pdf_regions(params: CropPdfRegionsParams, bytes: &[u8]) -> Value {
    if !poppler_available() {
        return json!({ "fallback": true, "reason": "poppler_unavailable" });
    }
    if params.regions.is_empty() || params.regions.len() > MAX_CROP_REGIONS {
        return json!({
            "errorCode": "PDF_INVALID_INPUT",
            "error": format!("Некорректное число регионов для кропа (1..{}).", MAX_CROP_REGIONS)
        });
    }

    let dpi = clamp_dpi(params.dpi);
    let padding_ratio = params.padding_ratio.unwrap_or(0.015).max(0.0);

    let min_page = params.regions.iter().map(|r| r.page).min().unwrap_or(1);
    let max_page = params.regions.iter().map(|r| r.page).max().unwrap_or(1);

    let work = match TempWorkDir::new() {
        Ok(d) => d,
        Err(e) => return json!({ "fallback": true, "reason": e }),
    };
    let pdf_path = work.path().join("input.pdf");
    if let Err(e) = fs::write(&pdf_path, bytes) {
        return json!({ "fallback": true, "reason": format!("tmp_write_error:{e}") });
    }

    let info = match run_pdfinfo(&pdf_path, min_page, max_page) {
        Ok(i) => i,
        Err(err_val) => return err_val,
    };

    let mut total_pixels: u64 = 0;
    let mut items: Vec<Value> = Vec::with_capacity(params.regions.len());

    for (idx, reg) in params.regions.iter().enumerate() {
        if reg.page == 0 || reg.page > info.page_count {
            return json!({
                "errorCode": "PDF_PARSE_ERROR",
                "error": format!("Некорректный номер страницы PDF в регионе: {} (всего {}).", reg.page, info.page_count)
            });
        }
        let Some((page_w, page_h)) = effective_page_px(&info, reg.page, dpi) else {
            return json!({ "fallback": true, "reason": "missing_page_dims" });
        };

        let pad_x = ((dpi * 0.08).round() as i64).max(((page_w as f64) * padding_ratio).round() as i64);
        let pad_y = ((dpi * 0.08).round() as i64).max(((page_h as f64) * padding_ratio).round() as i64);
        let max_left = (page_w as i64 - 1).max(0);
        let max_top = (page_h as i64 - 1).max(0);

        let left = ((reg.bbox[0] * page_w as f64).floor() as i64 - pad_x).clamp(0, max_left);
        let top = ((reg.bbox[1] * page_h as f64).floor() as i64 - pad_y).clamp(0, max_top);
        let right = ((reg.bbox[2] * page_w as f64).ceil() as i64 + pad_x).clamp(left + 1, page_w as i64);
        let bottom = ((reg.bbox[3] * page_h as f64).ceil() as i64 + pad_y).clamp(top + 1, page_h as i64);
        let extract_w = (right - left).max(1) as u64;
        let extract_h = (bottom - top).max(1) as u64;

        total_pixels = total_pixels.saturating_add(extract_w.saturating_mul(extract_h));
        if total_pixels > MAX_RENDER_PIXELS {
            return json!({
                "errorCode": "PDF_PIXEL_LIMIT",
                "error": format!("Суммарный размер кропов превышает лимит {} пикселей.", MAX_RENDER_PIXELS)
            });
        }

        let out_prefix = work.path().join(format!("crop-{idx}"));
        let output = match Command::new("pdftoppm")
            .arg("-png")
            .arg("-cropbox")
            .arg("-r")
            .arg((dpi as u32).to_string())
            .arg("-f")
            .arg(reg.page.to_string())
            .arg("-l")
            .arg(reg.page.to_string())
            .arg("-x")
            .arg(left.to_string())
            .arg("-y")
            .arg(top.to_string())
            .arg("-W")
            .arg(extract_w.to_string())
            .arg("-H")
            .arg(extract_h.to_string())
            .arg("-singlefile")
            .arg(&pdf_path)
            .arg(&out_prefix)
            .output()
        {
            Ok(o) => o,
            Err(e) => return json!({ "fallback": true, "reason": format!("pdftoppm_crop_exec_error:{e}") }),
        };

        if !output.status.success() {
            let code = output.status.code().unwrap_or(1);
            let stderr = String::from_utf8_lossy(&output.stderr);
            return map_poppler_error(code, &stderr);
        }

        let png_path = work.path().join(format!("crop-{idx}.png"));
        let png_bytes = match fs::read(&png_path) {
            Ok(b) => b,
            Err(e) => return json!({ "fallback": true, "reason": format!("crop_png_read_error:{e}") }),
        };
        let _ = fs::remove_file(&png_path);

        let png_base64 = base64::engine::general_purpose::STANDARD.encode(png_bytes);
        items.push(json!({
            "page": reg.page,
            "pngBase64": png_base64
        }));
    }

    json!({
        "ok": true,
        "pageCount": info.page_count,
        "items": items
    })
}
