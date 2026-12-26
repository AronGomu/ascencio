//! Session-scoped HTTP resources backed by verified startup buffers and media capabilities.
use super::{
    cancelled, media_revision, read_media_with_revision, serve_startup_transfer, session,
    StartupState, TransferKind,
};
use tauri::http::{header, HeaderValue, Method, Request, Response, StatusCode};
use tauri::{AppHandle, Manager};

enum Resource<'a> {
    Metadata,
    Engine,
    Media { package: &'a str, logical: String },
    Revision { package: &'a str, logical: String },
}

fn decode_logical(value: &str) -> Option<String> {
    if value.is_empty() || value.len() > 2048 || value.len() % 2 != 0 {
        return None;
    }
    let bytes = value
        .as_bytes()
        .chunks_exact(2)
        .map(|pair| {
            let digit = |byte: u8| match byte {
                b'0'..=b'9' => Some(byte - b'0'),
                b'a'..=b'f' => Some(byte - b'a' + 10),
                _ => None,
            };
            Some(digit(pair[0])? * 16 + digit(pair[1])?)
        })
        .collect::<Option<Vec<_>>>()?;
    let logical = String::from_utf8(bytes).ok()?;
    (!logical.contains('\0')).then_some(logical)
}

fn resource(path: &str) -> Option<(&str, Resource<'_>)> {
    if path.len() > 2304 {
        return None;
    }
    let parts = path
        .strip_prefix("/game-content/")?
        .split('/')
        .collect::<Vec<_>>();
    let token = *parts.first()?;
    uuid::Uuid::parse_str(token).ok()?;
    let item = match parts.as_slice() {
        [_, "metadata.json"] => Resource::Metadata,
        [_, "engine.wasm"] => Resource::Engine,
        [_, kind @ ("media" | "revision"), package, hex]
            if !package.is_empty()
                && package.len() <= 128
                && package
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || b"-_.".contains(&byte)) =>
        {
            let logical = decode_logical(hex)?;
            if *kind == "media" {
                Resource::Media { package, logical }
            } else {
                Resource::Revision { package, logical }
            }
        }
        _ => return None,
    };
    Some((token, item))
}

fn response(status: StatusCode, mime: &str, bytes: Vec<u8>, head: bool) -> Response<Vec<u8>> {
    let length = bytes.len();
    let mut response = Response::new(if head { Vec::new() } else { bytes });
    *response.status_mut() = status;
    let headers = response.headers_mut();
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(header::VARY, HeaderValue::from_static("Origin"));
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_str(mime)
            .unwrap_or_else(|_| HeaderValue::from_static("application/octet-stream")),
    );
    if let Ok(length) = HeaderValue::from_str(&length.to_string()) {
        headers.insert(header::CONTENT_LENGTH, length);
    }
    if status == StatusCode::METHOD_NOT_ALLOWED {
        headers.insert(header::ALLOW, HeaderValue::from_static("GET, HEAD"));
    }
    response
}

fn allowed_origin(
    handle: &AppHandle,
    webview_label: &str,
    request: &Request<Vec<u8>>,
) -> Result<Option<HeaderValue>, ()> {
    let mut origins = request.headers().get_all(header::ORIGIN).iter();
    let Some(value) = origins.next() else {
        return Ok(None);
    };
    if origins.next().is_some() {
        return Err(());
    }
    let origin = value.to_str().map_err(|_| ())?;
    let native_origin = matches!(
        origin,
        "tauri://localhost" | "http://tauri.localhost" | "https://tauri.localhost"
    );
    #[cfg(debug_assertions)]
    let development_origin = handle
        .config()
        .build
        .dev_url
        .as_ref()
        .is_some_and(|url| origin == url.origin().ascii_serialization());
    #[cfg(not(debug_assertions))]
    let development_origin = false;
    let native_opaque_origin = origin == "null"
        && handle
            .get_webview_window(webview_label)
            .and_then(|webview| webview.url().ok())
            .is_some_and(|url| match url.scheme() {
                "tauri" => url.host_str() == Some("localhost") && url.port().is_none(),
                "http" | "https" => {
                    url.host_str() == Some("tauri.localhost") && url.port().is_none()
                }
                _ => false,
            });
    if native_origin || development_origin || native_opaque_origin {
        Ok(Some(value.clone()))
    } else {
        Err(())
    }
}

fn set_etag(reply: &mut Response<Vec<u8>>, revision: &str) {
    if revision
        .bytes()
        .any(|byte| byte == b'"' || byte < 0x20 || byte == 0x7f)
    {
        return;
    }
    if let Ok(value) = HeaderValue::from_str(&format!("\"{revision}\"")) {
        reply.headers_mut().insert(header::ETAG, value);
    }
}

fn etag_matches(header_value: &HeaderValue, revision: &str) -> bool {
    let Ok(raw) = header_value.to_str() else {
        return false;
    };
    let trimmed = raw.trim();
    if trimmed == "*" {
        return true;
    }
    trimmed.split(',').any(|candidate| {
        let candidate = candidate.trim();
        let candidate = candidate.strip_prefix("W/").unwrap_or(candidate);
        let unquoted = candidate
            .strip_prefix('"')
            .and_then(|value| value.strip_suffix('"'))
            .unwrap_or(candidate);
        unquoted == revision
    })
}

pub(crate) fn respond(
    handle: &AppHandle,
    webview_label: &str,
    request: Request<Vec<u8>>,
) -> Response<Vec<u8>> {
    let origin = match allowed_origin(handle, webview_label, &request) {
        Ok(origin) => origin,
        Err(()) => {
            return response(
                StatusCode::FORBIDDEN,
                "text/plain",
                Vec::new(),
                request.method() == Method::HEAD,
            );
        }
    };
    if request.method() == Method::OPTIONS {
        if let Some(origin) = origin {
            let mut reply = Response::new(Vec::new());
            *reply.status_mut() = StatusCode::NO_CONTENT;
            let headers = reply.headers_mut();
            headers.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, origin);
            headers.insert(
                header::ACCESS_CONTROL_ALLOW_METHODS,
                HeaderValue::from_static("GET, HEAD, OPTIONS"),
            );
            headers.insert(
                header::ACCESS_CONTROL_ALLOW_HEADERS,
                HeaderValue::from_static("If-None-Match"),
            );
            headers.insert(
                header::ACCESS_CONTROL_MAX_AGE,
                HeaderValue::from_static("86400"),
            );
            headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
            headers.insert(header::VARY, HeaderValue::from_static("Origin"));
            return reply;
        }
    }
    let mut reply = respond_resource(&handle.state::<StartupState>(), request);
    if let Some(origin) = origin {
        let headers = reply.headers_mut();
        headers.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, origin);
        headers.insert(
            header::ACCESS_CONTROL_EXPOSE_HEADERS,
            HeaderValue::from_static("ETag"),
        );
    }
    reply
}

fn respond_resource(state: &StartupState, request: Request<Vec<u8>>) -> Response<Vec<u8>> {
    let head = request.method() == Method::HEAD;
    let error = |status| response(status, "text/plain", Vec::new(), head);
    if request.method() != Method::GET && !head {
        return error(StatusCode::METHOD_NOT_ALLOWED);
    }
    let Some((token, resource)) = resource(request.uri().path()) else {
        return error(StatusCode::NOT_FOUND);
    };
    let Ok(current) = session(state, token) else {
        return error(StatusCode::GONE);
    };
    if cancelled(&current).is_err() {
        return error(StatusCode::GONE);
    }
    let revision = matches!(&resource, Resource::Revision { .. });
    let result = match resource {
        Resource::Metadata | Resource::Engine => {
            let (kind, mime) = match resource {
                Resource::Metadata => (TransferKind::Metadata, "application/json"),
                _ => (TransferKind::Engine, "application/wasm"),
            };
            match serve_startup_transfer(&current, kind, head) {
                Ok((bytes, length)) => {
                    let mut reply = response(StatusCode::OK, mime, bytes, head);
                    if head {
                        if let Ok(length) = HeaderValue::from_str(&length.to_string()) {
                            reply.headers_mut().insert(header::CONTENT_LENGTH, length);
                        }
                    }
                    reply
                }
                Err(status) => error(status),
            }
        }
        Resource::Media { package, logical } | Resource::Revision { package, logical } => {
            let resolved = match current.data.lock() {
                Ok(data) => data.media.resolve(package, &logical),
                Err(_) => return error(StatusCode::INTERNAL_SERVER_ERROR),
            };
            if revision {
                let value = resolved.and_then(|item| media_revision(&item));
                let Ok(bytes) = serde_json::to_vec(&value) else {
                    return error(StatusCode::INTERNAL_SERVER_ERROR);
                };
                response(StatusCode::OK, "application/json", bytes, head)
            } else {
                let Some(item) = resolved else {
                    return error(StatusCode::NOT_FOUND);
                };
                if head {
                    let Some(rev) = media_revision(&item) else {
                        return error(StatusCode::NOT_FOUND);
                    };
                    let mut reply = response(StatusCode::OK, &item.mime, Vec::new(), true);
                    reply.headers_mut().remove(header::CONTENT_LENGTH);
                    set_etag(&mut reply, &rev);
                    reply
                } else if let Some(if_none_match) = request.headers().get(header::IF_NONE_MATCH) {
                    let Some(rev) = media_revision(&item) else {
                        return error(StatusCode::NOT_FOUND);
                    };
                    if etag_matches(if_none_match, &rev) {
                        let mut reply =
                            response(StatusCode::NOT_MODIFIED, &item.mime, Vec::new(), true);
                        reply.headers_mut().remove(header::CONTENT_TYPE);
                        reply.headers_mut().remove(header::CONTENT_LENGTH);
                        set_etag(&mut reply, &rev);
                        reply
                    } else {
                        let Ok((bytes, rev)) = read_media_with_revision(&item) else {
                            return error(StatusCode::NOT_FOUND);
                        };
                        let mut reply = response(StatusCode::OK, &item.mime, bytes, false);
                        if let Some(rev) = rev {
                            set_etag(&mut reply, &rev);
                        }
                        reply
                    }
                } else {
                    let Ok((bytes, rev)) = read_media_with_revision(&item) else {
                        return error(StatusCode::NOT_FOUND);
                    };
                    let mut reply = response(StatusCode::OK, &item.mime, bytes, false);
                    if let Some(rev) = rev {
                        set_etag(&mut reply, &rev);
                    }
                    reply
                }
            }
        }
    };
    if cancelled(&current).is_err() {
        return error(StatusCode::GONE);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::native_startup::{Data, Mapping, Session};
    use std::{
        collections::HashMap,
        fs,
        sync::{
            atomic::{AtomicBool, Ordering},
            Arc, Mutex,
        },
    };

    fn hex_encode(value: &str) -> String {
        value.bytes().map(|b| format!("{b:02x}")).collect()
    }

    fn setup_state(root: &std::path::Path, logical: &str, relative: &str) -> (StartupState, String) {
        let token = uuid::Uuid::new_v4().to_string();
        let mut media = super::super::MediaStore::default();
        media.insert_pack_mappings(
            "card-library",
            root,
            vec![Mapping {
                id: logical.into(),
                path: relative.into(),
                mime: "image/jpeg".into(),
            }],
        );
        let session = Arc::new(Session {
            id: token.clone(),
            cancelled: Arc::new(AtomicBool::new(false)),
            data: Mutex::new(Data {
                media,
                ..Data::default()
            }),
        });
        (StartupState(Mutex::new(Some(session))), token)
    }

    #[test]
    fn media_endpoint_sets_etag_and_honors_if_none_match_304() {
        let root =
            std::env::temp_dir().join(format!("ascencio-res-etag-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&root).unwrap();
        fs::write(root.join("card.jpg"), b"\xff\xd8first-bytes\xff\xd9").unwrap();
        let logical = "cards/full/1.jpg";
        let (state, token) = setup_state(&root, logical, "card.jpg");
        let uri = format!(
            "/game-content/{token}/media/card-library/{}",
            hex_encode(logical)
        );

        // 1. Initial GET returns 200 OK with body and ETag.
        let req = Request::builder().method(Method::GET).uri(&uri).body(Vec::new()).unwrap();
        let res = respond_resource(&state, req);
        assert_eq!(res.status(), StatusCode::OK);
        assert_eq!(res.body(), b"\xff\xd8first-bytes\xff\xd9");
        let etag = res
            .headers()
            .get(header::ETAG)
            .expect("ETag present")
            .to_str()
            .unwrap()
            .to_owned();
        assert!(etag.starts_with('"') && etag.ends_with('"'));

        // 2. Conditional GET with matching If-None-Match returns 304 Not Modified and empty body.
        let req304 = Request::builder()
            .method(Method::GET)
            .uri(&uri)
            .header(header::IF_NONE_MATCH, &etag)
            .body(Vec::new())
            .unwrap();
        let res304 = respond_resource(&state, req304);
        assert_eq!(res304.status(), StatusCode::NOT_MODIFIED);
        assert!(res304.body().is_empty());
        assert_eq!(res304.headers().get(header::ETAG).unwrap(), etag.as_str());

        // 3. Weak ETag and comma-separated If-None-Match also match.
        let req_weak = Request::builder()
            .method(Method::GET)
            .uri(&uri)
            .header(header::IF_NONE_MATCH, format!("\"other\", W/{etag}"))
            .body(Vec::new())
            .unwrap();
        assert_eq!(respond_resource(&state, req_weak).status(), StatusCode::NOT_MODIFIED);

        // 4. Stale If-None-Match returns 200 OK with bytes.
        let req_stale = Request::builder()
            .method(Method::GET)
            .uri(&uri)
            .header(header::IF_NONE_MATCH, "\"stale-rev\"")
            .body(Vec::new())
            .unwrap();
        let res_stale = respond_resource(&state, req_stale);
        assert_eq!(res_stale.status(), StatusCode::OK);
        assert_eq!(res_stale.body(), b"\xff\xd8first-bytes\xff\xd9");

        // 5. File rewrite invalidates old ETag -> 200 OK with new bytes and new ETag.
        fs::write(root.join("card.jpg"), b"\xff\xd8updated-longer-bytes\xff\xd9").unwrap();
        let req_updated = Request::builder()
            .method(Method::GET)
            .uri(&uri)
            .header(header::IF_NONE_MATCH, &etag)
            .body(Vec::new())
            .unwrap();
        let res_updated = respond_resource(&state, req_updated);
        assert_eq!(res_updated.status(), StatusCode::OK);
        assert_eq!(res_updated.body(), b"\xff\xd8updated-longer-bytes\xff\xd9");
        let new_etag = res_updated
            .headers()
            .get(header::ETAG)
            .unwrap()
            .to_str()
            .unwrap()
            .to_owned();
        assert_ne!(new_etag, etag);

        // 6. HEAD returns 200 OK, empty body, and matching ETag.
        let req_head = Request::builder().method(Method::HEAD).uri(&uri).body(Vec::new()).unwrap();
        let res_head = respond_resource(&state, req_head);
        assert_eq!(res_head.status(), StatusCode::OK);
        assert!(res_head.body().is_empty());
        assert_eq!(res_head.headers().get(header::ETAG).unwrap(), new_etag.as_str());

        // 7. Deleted file returns 404 even when If-None-Match is sent.
        fs::remove_file(root.join("card.jpg")).unwrap();
        let req_deleted = Request::builder()
            .method(Method::GET)
            .uri(&uri)
            .header(header::IF_NONE_MATCH, &new_etag)
            .body(Vec::new())
            .unwrap();
        assert_eq!(respond_resource(&state, req_deleted).status(), StatusCode::NOT_FOUND);

        // 8. Cancelled session returns 410 GONE even for matching conditional GET.
        fs::write(root.join("card.jpg"), b"restored").unwrap();
        state
            .0
            .lock()
            .unwrap()
            .as_ref()
            .unwrap()
            .cancelled
            .store(true, Ordering::Release);
        let req_gone = Request::builder()
            .method(Method::GET)
            .uri(&uri)
            .header(header::IF_NONE_MATCH, "*")
            .body(Vec::new())
            .unwrap();
        assert_eq!(respond_resource(&state, req_gone).status(), StatusCode::GONE);

        fs::remove_dir_all(root).unwrap();
    }
}
