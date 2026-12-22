use calamine::{open_workbook_from_rs, Data, Ods, Reader, SheetVisible, Xls, Xlsb, Xlsx};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::io::{Cursor, Read, Seek};
use zip::ZipArchive;

const MAX_ZIP_ENTRIES: usize = 10_000;
const MAX_ZIP_RATIO: f64 = 100.0;
const MIN_RATIO_CHECK_BYTES: u64 = 16 * 1024;
const MAX_PREVIEW_ROWS: usize = 50;
const MAX_HTML_ROWS: usize = 200;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParseSpreadsheetParams {
    pub kind: String,
    pub bytes_base64: String,
    pub file_id: Option<String>,
    pub max_unpacked_bytes: Option<u64>,
    pub include_hidden: Option<bool>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DigestSheet {
    name: String,
    hidden: bool,
    html: String,
    row_count: usize,
    col_count: usize,
    headers: Vec<String>,
    preview_rows: Vec<Vec<Value>>,
    text: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SpreadsheetDigest {
    version: u8,
    #[serde(skip_serializing_if = "Option::is_none")]
    file_id: Option<String>,
    kind: &'static str,
    status: &'static str,
    parsed: &'static str,
    sheets: Vec<DigestSheet>,
    full_text: String,
}

fn preflight_zip(bytes: &[u8], max_unpacked: u64) -> Result<(), (&'static str, String)> {
    let cursor = Cursor::new(bytes);
    let mut archive = ZipArchive::new(cursor)
        .map_err(|e| ("ZIP_INVALID", format!("Некорректный ZIP-архив: {e}")))?;

    if archive.len() > MAX_ZIP_ENTRIES {
        return Err(("ZIP_BOMB", "Слишком много файлов в архиве".to_string()));
    }

    let mut total_unpacked: u64 = 0;
    for i in 0..archive.len() {
        let entry = match archive.by_index(i) {
            Ok(f) => f,
            Err(zip::result::ZipError::UnsupportedArchive(msg)) if msg.contains("encrypted") || msg.contains("Password") => {
                return Err(("ZIP_ENCRYPTED", "Архив зашифрован паролем".to_string()));
            }
            Err(e) => {
                let msg = e.to_string();
                if msg.to_lowercase().contains("encrypt") || msg.to_lowercase().contains("password") {
                    return Err(("ZIP_ENCRYPTED", "Архив зашифрован паролем".to_string()));
                }
                return Err(("ZIP_INVALID", format!("Ошибка чтения архива: {msg}")));
            }
        };
        if entry.encrypted() {
            return Err(("ZIP_ENCRYPTED", "Архив зашифрован паролем".to_string()));
        }
        let uncomp = entry.size();
        let comp = entry.compressed_size();
        if uncomp > max_unpacked {
            return Err(("ZIP_ENTRY_TOO_LARGE", "Файл в архиве превышает лимит размера".to_string()));
        }
        total_unpacked = total_unpacked.saturating_add(uncomp);
        if total_unpacked > max_unpacked {
            return Err(("ZIP_ARCHIVE_TOO_LARGE", "Архив превышает лимит распакованного размера".to_string()));
        }
        if uncomp >= MIN_RATIO_CHECK_BYTES && comp > 0 {
            let ratio = (uncomp as f64) / (comp as f64);
            if ratio > MAX_ZIP_RATIO {
                return Err(("ZIP_BOMB", "Обнаружен подозрительный коэффициент сжатия архива".to_string()));
            }
        }
    }
    Ok(())
}

fn escape_html(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for ch in s.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(ch),
        }
    }
    out
}

fn cell_to_json_and_text(cell: &Data) -> (Value, String) {
    match cell {
        Data::Empty => (Value::Null, String::new()),
        Data::String(s) => (Value::String(s.clone()), s.clone()),
        Data::Int(i) => (json!(*i), i.to_string()),
        Data::Float(f) => {
            if f.is_finite() {
                if f.fract() == 0.0 && *f >= (i64::MIN as f64) && *f <= (i64::MAX as f64) {
                    let i = *f as i64;
                    (json!(i), i.to_string())
                } else {
                    (json!(*f), f.to_string())
                }
            } else {
                (Value::Null, String::new())
            }
        }
        Data::Bool(b) => (Value::Bool(*b), if *b { "TRUE".to_string() } else { "FALSE".to_string() }),
        Data::DateTime(dt) => {
            if let Some(naive) = dt.as_datetime() {
                let s = naive.format("%Y-%m-%d %H:%M:%S").to_string();
                let trimmed = s.strip_suffix(" 00:00:00").unwrap_or(&s).to_string();
                (Value::String(trimmed.clone()), trimmed)
            } else {
                let f = dt.as_f64();
                (json!(f), f.to_string())
            }
        }
        Data::DateTimeIso(s) | Data::DurationIso(s) => (Value::String(s.clone()), s.clone()),
        Data::Error(e) => {
            let s = format!("{e:?}");
            (Value::String(s.clone()), s)
        }
    }
}

fn sanitize_tsv_cell(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut prev_ws = false;
    for ch in s.chars() {
        if ch == '\r' || ch == '\n' || ch == '\t' {
            if !prev_ws {
                out.push(' ');
                prev_ws = true;
            }
        } else {
            out.push(ch);
            prev_ws = false;
        }
    }
    out
}

fn render_html_table(rows: &[Vec<String>]) -> String {
    let limit = rows.len().min(MAX_HTML_ROWS);
    let mut html = String::from("<table>");
    for (r_idx, row) in rows.iter().take(limit).enumerate() {
        html.push_str("<tr>");
        let tag = if r_idx == 0 { "th" } else { "td" };
        for cell in row {
            html.push('<');
            html.push_str(tag);
            html.push('>');
            html.push_str(&escape_html(cell));
            html.push_str("</");
            html.push_str(tag);
            html.push('>');
        }
        html.push_str("</tr>");
    }
    html.push_str("</table>");
    html
}

fn extract_from_reader<RS, R>(
    workbook: &mut R,
    include_hidden: bool,
    file_id: Option<String>,
) -> Result<Value, Value>
where
    RS: Read + Seek,
    R: Reader<RS>,
{
    let metadata = workbook.sheets_metadata().to_vec();
    let mut digest_sheets: Vec<DigestSheet> = Vec::with_capacity(metadata.len());

    for meta in &metadata {
        let hidden = !matches!(meta.visible, SheetVisible::Visible);
        if hidden && !include_hidden {
            continue;
        }

        let range = match workbook.worksheet_range(&meta.name) {
            Ok(r) => r,
            Err(_) => continue,
        };

        // If any cell has an uncached formula (formula present while value is Empty),
        // defer to JS formula evaluator so we never drop computed values.
        if let Ok(formula_range) = workbook.worksheet_formula(&meta.name) {
            for (r, c, formula) in formula_range.used_cells() {
                if !formula.is_empty() {
                    let val = range.get_value((r as u32, c as u32));
                    if matches!(val, None | Some(Data::Empty)) {
                        return Ok(json!({ "fallback": true, "reason": "uncached_formulas" }));
                    }
                }
            }
        }

        let mut json_rows: Vec<Vec<Value>> = Vec::with_capacity(range.height());
        let mut text_rows: Vec<Vec<String>> = Vec::with_capacity(range.height());
        let mut max_cols: usize = 0;

        for row in range.rows() {
            let mut j_row: Vec<Value> = Vec::with_capacity(row.len());
            let mut t_row: Vec<String> = Vec::with_capacity(row.len());
            for cell in row {
                let (jv, tv) = cell_to_json_and_text(cell);
                j_row.push(jv);
                t_row.push(tv);
            }
            while t_row.last().is_some_and(|s| s.is_empty()) {
                t_row.pop();
                j_row.pop();
            }
            if t_row.len() > max_cols {
                max_cols = t_row.len();
            }
            json_rows.push(j_row);
            text_rows.push(t_row);
        }

        while text_rows.last().is_some_and(|r| r.is_empty()) {
            text_rows.pop();
            json_rows.pop();
        }

        let headers = text_rows
            .iter()
            .find(|r| r.iter().any(|c| !c.trim().is_empty()))
            .cloned()
            .unwrap_or_default();

        let preview_rows: Vec<Vec<Value>> = json_rows.into_iter().take(MAX_PREVIEW_ROWS).collect();
        let html = render_html_table(&text_rows);
        let text = text_rows
            .iter()
            .map(|row| {
                row.iter()
                    .map(|cell| sanitize_tsv_cell(cell))
                    .collect::<Vec<_>>()
                    .join("\t")
            })
            .collect::<Vec<_>>()
            .join("\n");

        digest_sheets.push(DigestSheet {
            name: meta.name.clone(),
            hidden,
            html,
            row_count: text_rows.len(),
            col_count: max_cols,
            headers,
            preview_rows,
            text,
        });
    }

    let full_text = digest_sheets
        .iter()
        .filter(|s| !s.hidden && !s.text.trim().is_empty())
        .map(|s| format!("=== {} ===\n{}", s.name, s.text))
        .collect::<Vec<_>>()
        .join("\n\n");

    let digest = SpreadsheetDigest {
        version: 1,
        file_id,
        kind: "spreadsheet",
        status: "ok",
        parsed: "ok",
        sheets: digest_sheets,
        full_text,
    };

    Ok(json!({ "ok": true, "digest": digest }))
}

pub fn handle_parse_spreadsheet(params: ParseSpreadsheetParams, bytes: &[u8]) -> Value {
    let include_hidden = params.include_hidden.unwrap_or(true);
    let max_unpacked = params.max_unpacked_bytes.unwrap_or(128 * 1024 * 1024);

    if matches!(params.kind.as_str(), "xlsx" | "xlsb" | "ods") {
        if let Err((code, message)) = preflight_zip(bytes, max_unpacked) {
            return json!({ "errorCode": code, "error": message });
        }
    }

    let res = match params.kind.as_str() {
        "xlsx" => match open_workbook_from_rs::<Xlsx<_>, _>(Cursor::new(bytes)) {
            Ok(mut wb) => extract_from_reader(&mut wb, include_hidden, params.file_id),
            Err(e) => return classify_calamine_err(e.to_string()),
        },
        "xls" => match open_workbook_from_rs::<Xls<_>, _>(Cursor::new(bytes)) {
            Ok(mut wb) => extract_from_reader(&mut wb, include_hidden, params.file_id),
            Err(e) => return classify_calamine_err(e.to_string()),
        },
        "xlsb" => match open_workbook_from_rs::<Xlsb<_>, _>(Cursor::new(bytes)) {
            Ok(mut wb) => extract_from_reader(&mut wb, include_hidden, params.file_id),
            Err(e) => return classify_calamine_err(e.to_string()),
        },
        "ods" => match open_workbook_from_rs::<Ods<_>, _>(Cursor::new(bytes)) {
            Ok(mut wb) => extract_from_reader(&mut wb, include_hidden, params.file_id),
            Err(e) => return classify_calamine_err(e.to_string()),
        },
        other => return json!({ "fallback": true, "reason": format!("unsupported_kind:{other}") }),
    };

    match res {
        Ok(v) | Err(v) => v,
    }
}

fn classify_calamine_err(msg: String) -> Value {
    let lower = msg.to_lowercase();
    if lower.contains("password") || lower.contains("encrypt") {
        return json!({ "errorCode": "ENCRYPTED", "error": "Файл защищён паролем" });
    }
    json!({ "fallback": true, "reason": format!("calamine_error:{msg}") })
}
