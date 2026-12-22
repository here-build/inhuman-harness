use base64::Engine;
use pdfium_render::prelude::*;
use serde::Deserialize;
use serde_json::{json, Value};
use std::cell::OnceCell;
use std::path::PathBuf;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RenderPdfPageParams {
    pub bytes_base64: String,
    pub page: usize,
    pub dpi: Option<f32>,
    pub max_width: Option<i32>,
}

thread_local! {
    static PDFIUM: OnceCell<Option<Pdfium>> = const { OnceCell::new() };
}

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

pub fn handle_render_pdf_page(params: RenderPdfPageParams, bytes: &[u8]) -> Value {
    PDFIUM.with(|cell| {
        let Some(pdfium) = cell.get_or_init(try_bind_pdfium) else {
            return json!({ "fallback": true, "reason": "pdfium_unavailable" });
        };

        let doc = match pdfium.load_pdf_from_byte_slice(bytes, None) {
            Ok(d) => d,
            Err(e) => {
                let msg = e.to_string();
                if msg.to_lowercase().contains("password") {
                    return json!({ "errorCode": "PDF_ENCRYPTED", "error": "PDF защищён паролем." });
                }
                return json!({ "fallback": true, "reason": format!("pdfium_load_error:{msg}") });
            }
        };

        let page_count = doc.pages().len() as usize;
        if params.page == 0 || params.page > page_count {
            return json!({
                "errorCode": "PDF_PARSE_ERROR",
                "error": format!("Некорректный номер страницы PDF: {} (всего {})", params.page, page_count)
            });
        }

        let page = match doc.pages().get((params.page - 1) as u16) {
            Ok(p) => p,
            Err(e) => return json!({ "fallback": true, "reason": format!("pdfium_page_error:{e}") }),
        };

        let dpi = params.dpi.unwrap_or(150.0).clamp(36.0, 300.0);
        let scale = dpi / 72.0;
        let target_w = ((page.width().value * scale).round() as i32).max(1);
        let max_w = params.max_width.unwrap_or(1600).max(1);
        let width = target_w.min(max_w);

        let config = PdfRenderConfig::new()
            .set_target_width(width)
            .render_form_data(true);

        let bitmap = match page.render_with_config(&config) {
            Ok(b) => b,
            Err(e) => return json!({ "fallback": true, "reason": format!("pdfium_render_error:{e}") }),
        };

        let w = bitmap.width();
        let h = bitmap.height();
        let rgba = bitmap.as_rgba_bytes();
        let rgba_base64 = base64::engine::general_purpose::STANDARD.encode(rgba);

        json!({
            "ok": true,
            "pageCount": page_count,
            "width": w,
            "height": h,
            "channels": 4,
            "rgbaBase64": rgba_base64
        })
    })
}
