# `@inhuman.tools/plugin-documents`

Optional document-parsing, upload enrichment, and reading/inspection plugin for Inhuman hosts.

Keeps heavy parsers (`unpdf`, `pdf-lib`, `exceljs`, `word-extractor`, `yauzl`, `chardet`, `sharp`) out of `@inhuman.tools/harness` and `@inhuman.tools/harness-model`.

## Tools

- `list_chat_files` — lists files attached to the current session.
- `read_chat_file` — reads paged text (`pageStart`/`pageEnd`), character slices (`offset`/`maxChars`), spreadsheet sheets (`sheet`), or archive entries (`archiveEntry`). Optionally invokes `DocumentOcrPort` on scan-needed PDF pages or advises calling `inspect_chat_file_page`.
- `inspect_chat_file_page` — renders a PDF page (or normalized `[x0, y0, x1, y1]` `bbox` crop) or image to WebP and returns native MCP `{ type: "image", mimeType: "image/webp", data }` content blocks.
- `cite_chat_file` — verifies a verbatim quote against a document and returns grounded evidence plus a native WebP crop image block for PDF matches.
