//! Zero-dependency std HTTP/1.1 oRPC client over Unix Domain Sockets (`<kernelRoot>/daemon.sock`).
//!
//! Uses `std::os::unix::net::UnixStream` exclusively (no external HTTP crates) and supports
//! `Authorization: Bearer <daemon.token>`, `Content-Length`, and `Transfer-Encoding: chunked`.

use std::io::{self, BufRead, BufReader, Read, Write};
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde_json::Value;
use thiserror::Error;

#[derive(Debug, Error)]
pub enum UdsClientError {
    #[error("I/O error talking to daemon socket: {0}")]
    Io(#[from] io::Error),
    #[error("JSON encode/decode error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("malformed HTTP/1.1 response: {0}")]
    InvalidResponse(String),
    #[error("daemon returned HTTP {status}: {body}")]
    HttpStatus { status: u16, body: String },
    #[error("missing or empty daemon token at {}", .0.display())]
    MissingToken(PathBuf),
}

/// Read and trim `<kernelRoot>/daemon.token`.
pub fn read_daemon_token(kernel_root: &Path) -> Result<String, UdsClientError> {
    let token_path = kernel_root.join("daemon.token");
    let raw = std::fs::read_to_string(&token_path)
        .map_err(|_| UdsClientError::MissingToken(token_path.clone()))?;
    let trimmed = raw.trim().to_string();
    if trimmed.is_empty() {
        return Err(UdsClientError::MissingToken(token_path));
    }
    Ok(trimmed)
}

/// HTTP/1.1 JSON-over-UDS client for the local harness daemon.
#[derive(Debug, Clone)]
pub struct UdsRpcClient {
    socket_path: PathBuf,
    timeout: Option<Duration>,
}

impl UdsRpcClient {
    pub fn new(socket_path: impl Into<PathBuf>) -> Self {
        Self {
            socket_path: socket_path.into(),
            timeout: Some(Duration::from_secs(15)),
        }
    }

    pub fn from_kernel_root(kernel_root: &Path) -> Self {
        Self::new(kernel_root.join("daemon.sock"))
    }

    pub fn with_timeout(mut self, timeout: Option<Duration>) -> Self {
        self.timeout = timeout;
        self
    }

    pub fn socket_path(&self) -> &Path {
        &self.socket_path
    }

    /// Send an HTTP/1.1 `POST` with `Authorization: Bearer <token>` and JSON body,
    /// decoding either `Transfer-Encoding: chunked` or `Content-Length` responses.
    pub fn post_json(
        &self,
        path: &str,
        token: &str,
        body: &Value,
    ) -> Result<Value, UdsClientError> {
        let mut stream = UnixStream::connect(&self.socket_path)?;
        stream.set_read_timeout(self.timeout)?;
        stream.set_write_timeout(self.timeout)?;

        let normalized_path = if path.starts_with('/') {
            path.to_string()
        } else {
            format!("/{path}")
        };
        let payload = serde_json::to_vec(body)?;
        let req_head = format!(
            "POST {normalized_path} HTTP/1.1\r\n\
             Host: localhost\r\n\
             Authorization: Bearer {token}\r\n\
             Content-Type: application/json\r\n\
             Accept: application/json\r\n\
             Content-Length: {}\r\n\
             Connection: close\r\n\
             \r\n",
            payload.len()
        );
        stream.write_all(req_head.as_bytes())?;
        stream.write_all(&payload)?;
        stream.flush()?;

        let mut reader = BufReader::new(stream);
        let status = read_status_line(&mut reader)?;
        let headers = read_headers(&mut reader)?;

        let is_chunked = headers.iter().any(|(k, v)| {
            k.eq_ignore_ascii_case("transfer-encoding")
                && v.to_ascii_lowercase().contains("chunked")
        });
        let content_length = headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case("content-length"))
            .and_then(|(_, v)| v.trim().parse::<usize>().ok());

        let resp_bytes = if is_chunked {
            read_chunked_body(&mut reader)?
        } else if let Some(len) = content_length {
            let mut buf = vec![0u8; len];
            reader.read_exact(&mut buf)?;
            buf
        } else {
            let mut buf = Vec::new();
            reader.read_to_end(&mut buf)?;
            buf
        };

        if !(200..300).contains(&status) {
            return Err(UdsClientError::HttpStatus {
                status,
                body: String::from_utf8_lossy(&resp_bytes).into_owned(),
            });
        }

        if resp_bytes.is_empty() {
            return Ok(Value::Null);
        }

        Ok(serde_json::from_slice(&resp_bytes)?)
    }
}

fn read_status_line(reader: &mut impl BufRead) -> Result<u16, UdsClientError> {
    let mut line = String::new();
    let n = reader.read_line(&mut line)?;
    if n == 0 {
        return Err(UdsClientError::InvalidResponse(
            "unexpected EOF reading status line".to_string(),
        ));
    }
    let trimmed = line.trim_end_matches(&['\r', '\n'][..]);
    let mut parts = trimmed.split_whitespace();
    let version = parts.next().unwrap_or("");
    if !version.starts_with("HTTP/1.") {
        return Err(UdsClientError::InvalidResponse(format!(
            "unexpected protocol: {version}"
        )));
    }
    let code_str = parts.next().ok_or_else(|| {
        UdsClientError::InvalidResponse(format!("missing status code: {trimmed}"))
    })?;
    code_str
        .parse::<u16>()
        .map_err(|_| UdsClientError::InvalidResponse(format!("invalid status code: {code_str}")))
}

fn read_headers(reader: &mut impl BufRead) -> Result<Vec<(String, String)>, UdsClientError> {
    let mut headers = Vec::new();
    loop {
        let mut line = String::new();
        let n = reader.read_line(&mut line)?;
        if n == 0 {
            break;
        }
        let trimmed = line.trim_end_matches(&['\r', '\n'][..]);
        if trimmed.is_empty() {
            break;
        }
        if let Some((name, value)) = trimmed.split_once(':') {
            headers.push((name.trim().to_string(), value.trim().to_string()));
        }
    }
    Ok(headers)
}

fn read_chunked_body(reader: &mut impl BufRead) -> Result<Vec<u8>, UdsClientError> {
    let mut out = Vec::new();
    loop {
        let mut size_line = String::new();
        let n = reader.read_line(&mut size_line)?;
        if n == 0 {
            return Err(UdsClientError::InvalidResponse(
                "unexpected EOF in chunked body".to_string(),
            ));
        }
        let trimmed = size_line.trim_end_matches(&['\r', '\n'][..]);
        let hex_part = trimmed.split(';').next().unwrap_or("").trim();
        let chunk_size = usize::from_str_radix(hex_part, 16).map_err(|_| {
            UdsClientError::InvalidResponse(format!("invalid chunk size: {trimmed}"))
        })?;
        if chunk_size == 0 {
            // Drain optional trailers until blank line.
            loop {
                let mut trailer = String::new();
                let tn = reader.read_line(&mut trailer)?;
                if tn == 0 || trailer.trim_end_matches(&['\r', '\n'][..]).is_empty() {
                    break;
                }
            }
            break;
        }
        let mut chunk = vec![0u8; chunk_size];
        reader.read_exact(&mut chunk)?;
        out.extend_from_slice(&chunk);

        // Consume trailing CRLF after chunk payload.
        let mut crlf = String::new();
        reader.read_line(&mut crlf)?;
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::os::unix::net::UnixListener;
    use std::sync::atomic::{AtomicU64, Ordering};

    static TEST_COUNTER: AtomicU64 = AtomicU64::new(1);

    fn temp_dir_for_test(name: &str) -> PathBuf {
        let seq = TEST_COUNTER.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "qd-uds-client-{name}-{}-{seq}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    fn read_http_request(stream: &mut UnixStream) -> (String, Vec<(String, String)>, Vec<u8>) {
        let mut reader = BufReader::new(stream);
        let mut req_line = String::new();
        reader.read_line(&mut req_line).expect("read request line");
        let headers = read_headers(&mut reader).expect("read headers");
        let content_len = headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case("content-length"))
            .and_then(|(_, v)| v.parse::<usize>().ok())
            .unwrap_or(0);
        let mut body = vec![0u8; content_len];
        reader.read_exact(&mut body).expect("read request body");
        (req_line.trim().to_string(), headers, body)
    }

    #[test]
    fn roundtrip_orpc_content_length_with_bearer_auth() {
        let dir = temp_dir_for_test("content-length");
        std::fs::write(dir.join("daemon.token"), "  secret-tok-123 \n").unwrap();
        let token = read_daemon_token(&dir).unwrap();
        assert_eq!(token, "secret-tok-123");

        let sock_path = dir.join("daemon.sock");
        let listener = UnixListener::bind(&sock_path).expect("bind unix socket");

        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("accept");
            let (req_line, headers, body) = read_http_request(&mut stream);
            assert_eq!(req_line, "POST /orpc/session/prompt HTTP/1.1");
            let auth = headers
                .iter()
                .find(|(k, _)| k.eq_ignore_ascii_case("authorization"))
                .map(|(_, v)| v.as_str());
            assert_eq!(auth, Some("Bearer secret-tok-123"));

            let req_json: Value = serde_json::from_slice(&body).unwrap();
            assert_eq!(req_json["text"], "ping");

            let resp_body = br#"{"ok":true,"turnId":"t-42"}"#;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                resp_body.len()
            );
            stream.write_all(resp.as_bytes()).unwrap();
            stream.write_all(resp_body).unwrap();
            stream.flush().unwrap();
        });

        let client = UdsRpcClient::from_kernel_root(&dir);
        let resp = client
            .post_json("/orpc/session/prompt", &token, &json!({ "text": "ping" }))
            .expect("post_json succeeds");
        assert_eq!(resp, json!({ "ok": true, "turnId": "t-42" }));

        server.join().unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn roundtrip_orpc_chunked_transfer_encoding() {
        let dir = temp_dir_for_test("chunked");
        let sock_path = dir.join("daemon.sock");
        let listener = UnixListener::bind(&sock_path).expect("bind unix socket");

        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("accept");
            let (_req_line, _headers, _body) = read_http_request(&mut stream);
            let resp = concat!(
                "HTTP/1.1 200 OK\r\n",
                "Content-Type: application/json\r\n",
                "Transfer-Encoding: chunked\r\n",
                "Connection: close\r\n",
                "\r\n",
                "c\r\n{\"chunks\":[\"\r\n",
                "10\r\nhello\",\"world\"]}\r\n",
                "0\r\n\r\n"
            );
            stream.write_all(resp.as_bytes()).unwrap();
            stream.flush().unwrap();
        });

        let client = UdsRpcClient::from_kernel_root(&dir);
        let resp = client
            .post_json("/orpc/session/view", "tok", &json!({}))
            .expect("chunked post_json succeeds");
        assert_eq!(resp, json!({ "chunks": ["hello", "world"] }));

        server.join().unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn non_2xx_returns_http_status_error() {
        let dir = temp_dir_for_test("err-status");
        let sock_path = dir.join("daemon.sock");
        let listener = UnixListener::bind(&sock_path).expect("bind unix socket");

        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("accept");
            let (_req_line, _headers, _body) = read_http_request(&mut stream);
            let resp = "HTTP/1.1 401 Unauthorized\r\nContent-Length: 12\r\n\r\nunauthorized";
            stream.write_all(resp.as_bytes()).unwrap();
            stream.flush().unwrap();
        });

        let client = UdsRpcClient::from_kernel_root(&dir);
        let err = client
            .post_json("/orpc/session/view", "bad-tok", &json!({}))
            .unwrap_err();
        match err {
            UdsClientError::HttpStatus { status, body } => {
                assert_eq!(status, 401);
                assert_eq!(body, "unauthorized");
            }
            other => panic!("expected HttpStatus, got {other:?}"),
        }

        server.join().unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }
}
