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

fn dispatch(req: RpcRequest) -> Value {
    match req.method.as_str() {
        "ping" => json!({
            "ok": true,
            "pdfium": pdf::pdfium_available(),
            "poppler": pdf::poppler_available(),
        }),
        "parse_spreadsheet" => {
            let params: spreadsheet::ParseSpreadsheetParams = match serde_json::from_value(req.params) {
                Ok(p) => p,
                Err(e) => return json!({ "errorCode": "INVALID_PARAMS", "error": e.to_string() }),
            };
            let bytes = match base64::engine::general_purpose::STANDARD.decode(&params.bytes_base64) {
                Ok(b) => b,
                Err(e) => return json!({ "errorCode": "INVALID_BASE64", "error": e.to_string() }),
            };
            spreadsheet::handle_parse_spreadsheet(params, &bytes)
        }
        "render_pdf_page" => {
            let params: pdf::RenderPdfPageParams = match serde_json::from_value(req.params) {
                Ok(p) => p,
                Err(e) => return json!({ "errorCode": "INVALID_PARAMS", "error": e.to_string() }),
            };
            let bytes = match base64::engine::general_purpose::STANDARD.decode(&params.bytes_base64) {
                Ok(b) => b,
                Err(e) => return json!({ "errorCode": "INVALID_BASE64", "error": e.to_string() }),
            };
            pdf::handle_render_pdf_page(params, &bytes)
        }
        "crop_pdf_regions" => {
            let params: pdf::CropPdfRegionsParams = match serde_json::from_value(req.params) {
                Ok(p) => p,
                Err(e) => return json!({ "errorCode": "INVALID_PARAMS", "error": e.to_string() }),
            };
            let bytes = match base64::engine::general_purpose::STANDARD.decode(&params.bytes_base64) {
                Ok(b) => b,
                Err(e) => return json!({ "errorCode": "INVALID_BASE64", "error": e.to_string() }),
            };
            pdf::handle_crop_pdf_regions(params, &bytes)
        }
        other => json!({ "fallback": true, "reason": format!("unknown_method:{other}") }),
    }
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
                let result = dispatch(req);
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
