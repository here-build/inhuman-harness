mod pdf;
mod spreadsheet;

use base64::Engine;
use serde::Deserialize;
use serde_json::{json, Value};
use std::io::{self, BufRead, BufWriter, Write};

#[derive(Deserialize)]
struct RpcRequest {
    id: u64,
    method: String,
    #[serde(default)]
    params: Value,
}

fn main() {
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut writer = BufWriter::new(stdout.lock());

    for line in stdin.lock().lines() {
        let line = match line {
            Ok(l) => l,
            Err(_) => break,
        };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let response = match serde_json::from_str::<RpcRequest>(trimmed) {
            Ok(req) => {
                let id = req.id;
                let result = match req.method.as_str() {
                    "ping" => json!({
                        "ok": true,
                        "pdfium": pdf::pdfium_available(),
                        "poppler": pdf::poppler_available(),
                    }),
                    "parse_spreadsheet" => match serde_json::from_value::<spreadsheet::ParseSpreadsheetParams>(req.params) {
                        Ok(params) => match base64::engine::general_purpose::STANDARD.decode(&params.bytes_base64) {
                            Ok(bytes) => spreadsheet::handle_parse_spreadsheet(params, &bytes),
                            Err(e) => json!({ "errorCode": "INVALID_BASE64", "error": e.to_string() }),
                        },
                        Err(e) => json!({ "errorCode": "INVALID_PARAMS", "error": e.to_string() }),
                    },
                    "render_pdf_page" => match serde_json::from_value::<pdf::RenderPdfPageParams>(req.params) {
                        Ok(params) => match base64::engine::general_purpose::STANDARD.decode(&params.bytes_base64) {
                            Ok(bytes) => pdf::handle_render_pdf_page(params, &bytes),
                            Err(e) => json!({ "errorCode": "INVALID_BASE64", "error": e.to_string() }),
                        },
                        Err(e) => json!({ "errorCode": "INVALID_PARAMS", "error": e.to_string() }),
                    },
                    "crop_pdf_regions" => match serde_json::from_value::<pdf::CropPdfRegionsParams>(req.params) {
                        Ok(params) => match base64::engine::general_purpose::STANDARD.decode(&params.bytes_base64) {
                            Ok(bytes) => pdf::handle_crop_pdf_regions(params, &bytes),
                            Err(e) => json!({ "errorCode": "INVALID_BASE64", "error": e.to_string() }),
                        },
                        Err(e) => json!({ "errorCode": "INVALID_PARAMS", "error": e.to_string() }),
                    },
                    other => json!({ "fallback": true, "reason": format!("unknown_method:{other}") }),
                };
                json!({ "id": id, "result": result })
            }
            Err(e) => json!({ "id": null, "error": format!("invalid_request: {e}") }),
        };
        if serde_json::to_writer(&mut writer, &response).is_err() {
            break;
        }
        if writer.write_all(b"\n").is_err() || writer.flush().is_err() {
            break;
        }
    }
}
