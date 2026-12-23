//! Checks a web address with one HTTP request through WinHTTP, which uses the
//! certificates and the proxy of Windows. No extra library in the app.

use std::ffi::c_void;
use std::ptr::{null, null_mut};
use std::slice::from_raw_parts;
use std::time::Instant;

use windows_sys::Win32::Foundation::GetLastError;
use windows_sys::Win32::Networking::WinHttp::{
    WinHttpCloseHandle, WinHttpConnect, WinHttpCrackUrl, WinHttpOpen, WinHttpOpenRequest, WinHttpQueryHeaders,
    WinHttpReadData, WinHttpReceiveResponse, WinHttpSendRequest, WinHttpSetOption, WinHttpSetTimeouts,
    ERROR_WINHTTP_CANNOT_CONNECT, ERROR_WINHTTP_CONNECTION_ERROR, ERROR_WINHTTP_NAME_NOT_RESOLVED,
    ERROR_WINHTTP_SECURE_FAILURE, ERROR_WINHTTP_TIMEOUT, SECURITY_FLAG_IGNORE_CERT_CN_INVALID,
    SECURITY_FLAG_IGNORE_CERT_DATE_INVALID, SECURITY_FLAG_IGNORE_CERT_WRONG_USAGE, SECURITY_FLAG_IGNORE_UNKNOWN_CA,
    URL_COMPONENTS, WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY, WINHTTP_ACCESS_TYPE_NO_PROXY, WINHTTP_FLAG_REFRESH,
    WINHTTP_FLAG_SECURE, WINHTTP_INTERNET_SCHEME_HTTPS, WINHTTP_OPTION_SECURITY_FLAGS, WINHTTP_QUERY_FLAG_NUMBER,
    WINHTTP_QUERY_SERVER, WINHTTP_QUERY_STATUS_CODE,
};

use crate::ping::{Kind, Reply};

struct Handle(*mut c_void);

impl Drop for Handle {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe { WinHttpCloseHandle(self.0) };
        }
    }
}

fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain([0]).collect()
}

/// Why the last WinHTTP call failed. Must run before any handle closes.
fn failed() -> Reply {
    let kind = match unsafe { GetLastError() } {
        ERROR_WINHTTP_TIMEOUT => Kind::Timeout,
        ERROR_WINHTTP_NAME_NOT_RESOLVED => Kind::Dns,
        ERROR_WINHTTP_CANNOT_CONNECT | ERROR_WINHTTP_CONNECTION_ERROR => Kind::Refused,
        ERROR_WINHTTP_SECURE_FAILURE => Kind::Tls,
        _ => Kind::Error,
    };
    Reply::failed(kind)
}

/// The handles of one request. Fields drop in order: request first.
struct Request {
    request: Handle,
    _connection: Handle,
    _session: Handle,
}

/// Opens a GET request for `url`, sends it and waits for the headers.
/// `local` skips the proxy and accepts any certificate: devices on the
/// network mostly have self-signed ones. Returns the request and its time.
fn send(url: &str, timeout_ms: u32, local: bool) -> Result<(Request, u32), Reply> {
    let url = wide(url);
    unsafe {
        // Lengths of u32::MAX ask for pointers into `url` instead of copies.
        let mut parts = URL_COMPONENTS {
            dwStructSize: size_of::<URL_COMPONENTS>() as u32,
            dwHostNameLength: u32::MAX,
            dwUrlPathLength: u32::MAX,
            dwExtraInfoLength: u32::MAX,
            ..Default::default()
        };
        if WinHttpCrackUrl(url.as_ptr(), 0, 0, &mut parts) == 0 || parts.lpszHostName.is_null() {
            return Err(Reply::failed(Kind::Error));
        }
        let mut host = from_raw_parts(parts.lpszHostName, parts.dwHostNameLength as usize).to_vec();
        host.push(0);
        // The path and the query follow each other in the URL.
        let path_length = (parts.dwUrlPathLength + parts.dwExtraInfoLength) as usize;
        let mut path = if parts.lpszUrlPath.is_null() || path_length == 0 {
            vec![u16::from(b'/')]
        } else {
            from_raw_parts(parts.lpszUrlPath, path_length).to_vec()
        };
        path.push(0);

        let access = if local { WINHTTP_ACCESS_TYPE_NO_PROXY } else { WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY };
        let session = Handle(WinHttpOpen(wide("PingGrid").as_ptr(), access, null(), null(), 0));
        if session.0.is_null() {
            return Err(failed());
        }
        let timeout = timeout_ms.clamp(1, i32::MAX as u32) as i32;
        WinHttpSetTimeouts(session.0, timeout, timeout, timeout, timeout);
        let connection = Handle(WinHttpConnect(session.0, host.as_ptr(), parts.nPort, 0));
        if connection.0.is_null() {
            return Err(failed());
        }
        let secure = if parts.nScheme == WINHTTP_INTERNET_SCHEME_HTTPS { WINHTTP_FLAG_SECURE } else { 0 };
        let request = Handle(WinHttpOpenRequest(
            connection.0,
            wide("GET").as_ptr(),
            path.as_ptr(),
            null(),
            null(),
            null(),
            secure | WINHTTP_FLAG_REFRESH,
        ));
        if request.0.is_null() {
            return Err(failed());
        }
        if local && secure != 0 {
            let flags: u32 = SECURITY_FLAG_IGNORE_UNKNOWN_CA
                | SECURITY_FLAG_IGNORE_CERT_DATE_INVALID
                | SECURITY_FLAG_IGNORE_CERT_CN_INVALID
                | SECURITY_FLAG_IGNORE_CERT_WRONG_USAGE;
            WinHttpSetOption(request.0, WINHTTP_OPTION_SECURITY_FLAGS, (&raw const flags).cast(), 4);
        }
        let began = Instant::now();
        if WinHttpSendRequest(request.0, null(), 0, null(), 0, 0, 0) == 0
            || WinHttpReceiveResponse(request.0, null_mut()) == 0
        {
            return Err(failed());
        }
        let ms = began.elapsed().as_millis().min(u128::from(u32::MAX)) as u32;
        Ok((Request { request, _connection: connection, _session: session }, ms))
    }
}

fn status_of(request: &Request) -> Option<u16> {
    let (mut status, mut size) = (0u32, 4u32);
    let read = unsafe {
        WinHttpQueryHeaders(
            request.request.0,
            WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER,
            null(),
            (&raw mut status).cast(),
            &mut size,
            null_mut(),
        )
    };
    (read != 0).then(|| status.min(999) as u16)
}

fn header(request: &Request, which: u32) -> Option<String> {
    let mut buffer = [0u16; 256];
    let mut size = (buffer.len() * 2) as u32;
    let read = unsafe {
        WinHttpQueryHeaders(request.request.0, which, null(), buffer.as_mut_ptr().cast(), &mut size, null_mut())
    };
    (read != 0).then(|| String::from_utf16_lossy(&buffer[..size as usize / 2]))
}

/// Asks for the page and waits for the status, not the content. Statuses
/// below 400 count as an answer; redirects are followed.
pub fn check(url: &str, timeout_ms: u32) -> Reply {
    let (request, ms) = match send(url, timeout_ms, false) {
        Ok(sent) => sent,
        Err(reply) => return reply,
    };
    let Some(status) = status_of(&request) else { return failed() };
    let kind = if (200..400).contains(&status) { Kind::Ok } else { Kind::Http };
    Reply { kind, from: None, ms, ttl: None, status: Some(status) }
}

/// A page from a device on the network: its status, server and content.
pub struct Page {
    pub status: u16,
    pub server: Option<String>,
    pub body: String,
}

/// Reads up to `max_bytes` of a page, without proxy and with any certificate.
pub fn page(url: &str, timeout_ms: u32, max_bytes: usize) -> Option<Page> {
    let (request, _) = send(url, timeout_ms, true).ok()?;
    let status = status_of(&request)?;
    let server = header(&request, WINHTTP_QUERY_SERVER).filter(|s| !s.trim().is_empty());
    let mut body = Vec::new();
    let mut chunk = [0u8; 8192];
    while body.len() < max_bytes {
        let mut read = 0u32;
        let ok = unsafe { WinHttpReadData(request.request.0, chunk.as_mut_ptr().cast(), chunk.len() as u32, &mut read) };
        if ok == 0 || read == 0 {
            break;
        }
        body.extend_from_slice(&chunk[..read as usize]);
    }
    body.truncate(max_bytes);
    Some(Page { status, server, body: String::from_utf8_lossy(&body).into_owned() })
}

/// Reads a whole file from the internet, with the certificate checked. Fails
/// above `max_bytes`, and with the status when the server refuses.
pub fn download(url: &str, timeout_ms: u32, max_bytes: usize, on_bytes: &mut dyn FnMut(usize)) -> Result<Vec<u8>, Reply> {
    let (request, ms) = send(url, timeout_ms, false)?;
    let Some(status) = status_of(&request) else { return Err(failed()) };
    if status != 200 {
        return Err(Reply { kind: Kind::Http, from: None, ms, ttl: None, status: Some(status) });
    }
    let mut body = Vec::new();
    let mut chunk = vec![0u8; 64 * 1024];
    loop {
        let mut read = 0u32;
        let ok = unsafe { WinHttpReadData(request.request.0, chunk.as_mut_ptr().cast(), chunk.len() as u32, &mut read) };
        if ok == 0 {
            return Err(failed());
        }
        if read == 0 {
            return Ok(body);
        }
        body.extend_from_slice(&chunk[..read as usize]);
        if body.len() > max_bytes {
            return Err(Reply::failed(Kind::Error));
        }
        on_bytes(body.len());
    }
}

/// Turns the few HTML entities titles use back into characters.
pub fn unescape(text: &str) -> String {
    text.replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&apos;", "'")
        .replace("&nbsp;", " ")
}

/// The text of the first <title> of a page.
pub fn title(html: &str) -> Option<String> {
    let lower = html.to_ascii_lowercase();
    let open = lower.find("<title")?;
    let start = open + lower[open..].find('>')? + 1;
    let end = start + lower[start..].find("</title")?;
    let text = crate::net::clean_text(&unescape(&html[start..end]), 100);
    (!text.is_empty()).then_some(text)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::thread;

    /// A server that answers one request with the given status line.
    fn serve(status: &'static str) -> u16 {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut buffer = [0u8; 2048];
            let _ = stream.read(&mut buffer);
            let _ = write!(stream, "HTTP/1.1 {status}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
        });
        port
    }

    #[test]
    fn reads_the_status_of_a_page() {
        let ok = check(&format!("http://127.0.0.1:{}/health?full=1", serve("204 No Content")), 3000);
        assert_eq!((ok.kind, ok.status), (Kind::Ok, Some(204)));
        let broken = check(&format!("http://127.0.0.1:{}/", serve("503 Service Unavailable")), 3000);
        assert_eq!((broken.kind, broken.status), (Kind::Http, Some(503)));
    }

    #[test]
    fn reads_a_page_with_its_title_and_server() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut buffer = [0u8; 2048];
            let _ = stream.read(&mut buffer);
            let body = "<html><head><TITLE> Router &amp; Wi-Fi\n setup </TITLE></head></html>";
            let _ = write!(
                stream,
                "HTTP/1.1 200 OK\r\nServer: lighttpd/1.4\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
        });
        let page = page(&format!("http://127.0.0.1:{port}/"), 3000, 4096).unwrap();
        assert_eq!((page.status, page.server.as_deref()), (200, Some("lighttpd/1.4")));
        assert_eq!(title(&page.body).as_deref(), Some("Router & Wi-Fi setup"));
        assert_eq!(title("<p>no title</p>"), None);
    }

    #[test]
    fn downloads_a_whole_file_up_to_the_limit() {
        let body: Vec<u8> = (0..200_000u32).map(|i| i as u8).collect();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://127.0.0.1:{}/file", listener.local_addr().unwrap().port());
        let sent = body.clone();
        thread::spawn(move || {
            for stream in listener.incoming().take(2) {
                let mut stream = stream.unwrap();
                let _ = stream.read(&mut [0u8; 2048]);
                let _ = write!(stream, "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", sent.len());
                let _ = stream.write_all(&sent);
            }
        });
        let mut seen = 0;
        assert_eq!(download(&url, 3000, body.len(), &mut |bytes| seen = bytes).unwrap(), body);
        assert_eq!(seen, body.len());
        assert!(download(&url, 3000, 1000, &mut |_| {}).is_err());
        let missing = download(&format!("http://127.0.0.1:{}/", serve("404 Not Found")), 3000, 10, &mut |_| {}).unwrap_err();
        assert_eq!((missing.kind, missing.status), (Kind::Http, Some(404)));
    }

    #[test]
    fn tells_a_closed_port_from_a_missing_name() {
        let port = TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        assert_eq!(check(&format!("http://127.0.0.1:{port}/"), 3000).kind, Kind::Refused);
        assert_eq!(check("http://does-not-exist.invalid/", 5000).kind, Kind::Dns);
    }
}
