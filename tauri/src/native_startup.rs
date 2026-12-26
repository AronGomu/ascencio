//! Authenticated base startup. Source directories are installation/authoring inputs only.
use crate::native_io_trace::{self, Category, Operation};
use serde::{
    de::{IgnoredAny, MapAccess, SeqAccess, Visitor},
    Deserialize, Deserializer, Serialize,
};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    fmt, fs,
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
};
use tauri::{http::StatusCode, Emitter, Manager};

const MAX_CRITICAL: u64 = 128 * 1024 * 1024;
const MAX_TOTAL: u64 = 256 * 1024 * 1024;
const MAX_ENGINE: u64 = 16 * 1024 * 1024;
const MAX_MEDIA: u64 = 64 * 1024 * 1024;
const MAX_SNAPSHOT_COLLECTION: usize = 100_000;
const MAX_STARTUP_TRANSFER_SERVES: u8 = 4;
const TRUSTED_RELEASE: &str = include_str!(concat!(env!("OUT_DIR"), "/critical-release.json"));
#[cfg(any(debug_assertions, feature = "native-acceptance"))]
pub(crate) mod acceptance;
pub(crate) mod maintenance;
pub(crate) mod resources;

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Resource {
    path: String,
    bytes: u64,
    sha256: String,
}
#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct PackResource {
    package_id: String,
    version: String,
    path: String,
    bytes: u64,
    sha256: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Release {
    schema_version: u8,
    compiler_version: u8,
    packages: Vec<PackResource>,
    engine: Vec<Resource>,
}
#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct Mapping {
    id: String,
    path: String,
    mime: String,
}

#[derive(Clone)]
pub(super) struct ResolvedMedia {
    pub(super) root: Arc<Path>,
    pub(super) path: Box<str>,
    pub(super) mime: Arc<str>,
}

#[derive(Clone)]
struct MediaEntry {
    root: u32,
    mime: u32,
    path: Box<str>,
}

#[derive(Default)]
pub(super) struct MediaStore {
    roots: Vec<Arc<Path>>,
    root_index: HashMap<PathBuf, u32>,
    mimes: Vec<Arc<str>>,
    mime_index: HashMap<Box<str>, u32>,
    entries: HashMap<Box<str>, HashMap<Box<str>, MediaEntry>>,
}

impl MediaStore {
    fn intern_root(&mut self, root: &Path) -> u32 {
        if let Some(&idx) = self.root_index.get(root) {
            return idx;
        }
        let idx = u32::try_from(self.roots.len()).expect("media root index overflow");
        let owned = root.to_path_buf();
        self.roots.push(Arc::<Path>::from(owned.as_path()));
        self.root_index.insert(owned, idx);
        idx
    }

    fn intern_mime(&mut self, mime: &str) -> u32 {
        if let Some(&idx) = self.mime_index.get(mime) {
            return idx;
        }
        let idx = u32::try_from(self.mimes.len()).expect("media mime index overflow");
        let boxed: Box<str> = mime.into();
        self.mimes.push(Arc::<str>::from(mime));
        self.mime_index.insert(boxed, idx);
        idx
    }

    pub(super) fn insert_pack_mappings(
        &mut self,
        package_id: &str,
        root: &Path,
        mappings: Vec<Mapping>,
    ) {
        if mappings.is_empty() {
            return;
        }
        let root_idx = self.intern_root(root);
        let mut mime_indices = Vec::with_capacity(mappings.len());
        for mapping in &mappings {
            mime_indices.push(self.intern_mime(&mapping.mime));
        }
        let pack_map = self
            .entries
            .entry(package_id.into())
            .or_insert_with(|| HashMap::with_capacity(mappings.len()));
        pack_map.reserve(mappings.len());
        for (mapping, mime_idx) in mappings.into_iter().zip(mime_indices) {
            pack_map.insert(
                mapping.id.into_boxed_str(),
                MediaEntry {
                    root: root_idx,
                    mime: mime_idx,
                    path: mapping.path.into_boxed_str(),
                },
            );
        }
    }

    fn insert_indexed(
        &mut self,
        root_idx: u32,
        mime_idx: u32,
        package_id: &str,
        logical_id: Box<str>,
        path: Box<str>,
    ) {
        let pack_map = if let Some(map) = self.entries.get_mut(package_id) {
            map
        } else {
            self.entries
                .entry(package_id.into())
                .or_insert_with(HashMap::new)
        };
        pack_map.insert(
            logical_id,
            MediaEntry {
                root: root_idx,
                mime: mime_idx,
                path,
            },
        );
    }

    pub(super) fn resolve(&self, package_id: &str, logical_id: &str) -> Option<ResolvedMedia> {
        let entry = self.entries.get(package_id)?.get(logical_id)?;
        Some(ResolvedMedia {
            root: Arc::clone(&self.roots[entry.root as usize]),
            path: entry.path.clone(),
            mime: Arc::clone(&self.mimes[entry.mime as usize]),
        })
    }

    #[cfg(test)]
    fn len(&self) -> usize {
        self.entries.values().map(HashMap::len).sum()
    }
}

struct ExpectOne(bool);

impl<'de> Deserialize<'de> for ExpectOne {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct OneVisitor;
        impl<'de> Visitor<'de> for OneVisitor {
            type Value = ExpectOne;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("any JSON value")
            }
            fn visit_i64<E>(self, v: i64) -> Result<Self::Value, E> {
                Ok(ExpectOne(v == 1))
            }
            fn visit_u64<E>(self, v: u64) -> Result<Self::Value, E> {
                Ok(ExpectOne(v == 1))
            }
            fn visit_f64<E>(self, _v: f64) -> Result<Self::Value, E> {
                Ok(ExpectOne(false))
            }
            fn visit_bool<E>(self, _v: bool) -> Result<Self::Value, E> {
                Ok(ExpectOne(false))
            }
            fn visit_str<E>(self, _v: &str) -> Result<Self::Value, E> {
                Ok(ExpectOne(false))
            }
            fn visit_unit<E>(self) -> Result<Self::Value, E> {
                Ok(ExpectOne(false))
            }
            fn visit_none<E>(self) -> Result<Self::Value, E> {
                Ok(ExpectOne(false))
            }
            fn visit_some<D: Deserializer<'de>>(
                self,
                deserializer: D,
            ) -> Result<Self::Value, D::Error> {
                deserializer.deserialize_any(self)
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                while seq.next_element::<IgnoredAny>()?.is_some() {}
                Ok(ExpectOne(false))
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
                Ok(ExpectOne(false))
            }
        }
        deserializer.deserialize_any(OneVisitor)
    }
}

struct BoundedArray(bool);

impl<'de> Deserialize<'de> for BoundedArray {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct ArrayVisitor;
        impl<'de> Visitor<'de> for ArrayVisitor {
            type Value = BoundedArray;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("any JSON value")
            }
            fn visit_bool<E>(self, _: bool) -> Result<Self::Value, E> {
                Ok(BoundedArray(false))
            }
            fn visit_i64<E>(self, _: i64) -> Result<Self::Value, E> {
                Ok(BoundedArray(false))
            }
            fn visit_u64<E>(self, _: u64) -> Result<Self::Value, E> {
                Ok(BoundedArray(false))
            }
            fn visit_f64<E>(self, _: f64) -> Result<Self::Value, E> {
                Ok(BoundedArray(false))
            }
            fn visit_str<E>(self, _: &str) -> Result<Self::Value, E> {
                Ok(BoundedArray(false))
            }
            fn visit_unit<E>(self) -> Result<Self::Value, E> {
                Ok(BoundedArray(false))
            }
            fn visit_none<E>(self) -> Result<Self::Value, E> {
                Ok(BoundedArray(false))
            }
            fn visit_some<D: Deserializer<'de>>(
                self,
                deserializer: D,
            ) -> Result<Self::Value, D::Error> {
                deserializer.deserialize_any(self)
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                let mut count = 0usize;
                let mut ok = true;
                while seq.next_element::<IgnoredAny>()?.is_some() {
                    if count < MAX_SNAPSHOT_COLLECTION {
                        count += 1;
                    } else {
                        ok = false;
                    }
                }
                Ok(BoundedArray(ok))
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
                Ok(BoundedArray(false))
            }
        }
        deserializer.deserialize_any(ArrayVisitor)
    }
}

enum MediaArray {
    InvalidSize,
    Valid(Vec<Mapping>),
}

impl<'de> Deserialize<'de> for MediaArray {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct MediaVisitor;
        impl<'de> Visitor<'de> for MediaVisitor {
            type Value = MediaArray;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("media array")
            }
            fn visit_bool<E>(self, _: bool) -> Result<Self::Value, E> {
                Ok(MediaArray::InvalidSize)
            }
            fn visit_i64<E>(self, _: i64) -> Result<Self::Value, E> {
                Ok(MediaArray::InvalidSize)
            }
            fn visit_u64<E>(self, _: u64) -> Result<Self::Value, E> {
                Ok(MediaArray::InvalidSize)
            }
            fn visit_f64<E>(self, _: f64) -> Result<Self::Value, E> {
                Ok(MediaArray::InvalidSize)
            }
            fn visit_str<E>(self, _: &str) -> Result<Self::Value, E> {
                Ok(MediaArray::InvalidSize)
            }
            fn visit_unit<E>(self) -> Result<Self::Value, E> {
                Ok(MediaArray::InvalidSize)
            }
            fn visit_none<E>(self) -> Result<Self::Value, E> {
                Ok(MediaArray::InvalidSize)
            }
            fn visit_some<D: Deserializer<'de>>(
                self,
                deserializer: D,
            ) -> Result<Self::Value, D::Error> {
                deserializer.deserialize_any(self)
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                let mut items =
                    Vec::with_capacity(seq.size_hint().unwrap_or(0).min(MAX_SNAPSHOT_COLLECTION));
                loop {
                    if items.len() == MAX_SNAPSHOT_COLLECTION {
                        if seq.next_element::<IgnoredAny>()?.is_some() {
                            while seq.next_element::<IgnoredAny>()?.is_some() {}
                            return Ok(MediaArray::InvalidSize);
                        }
                        break;
                    }
                    match seq.next_element::<Mapping>()? {
                        Some(mapping) => items.push(mapping),
                        None => break,
                    }
                }
                Ok(MediaArray::Valid(items))
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
                Ok(MediaArray::InvalidSize)
            }
        }
        deserializer.deserialize_any(MediaVisitor)
    }
}

#[derive(Default)]
struct SnapshotEnvelope {
    schema_version_ok: bool,
    compiler_version_ok: bool,
    manifest: Option<Value>,
    cards_ok: bool,
    scripts_ok: bool,
    sets_ok: bool,
    decks_ok: bool,
    opponents_ok: bool,
    limits_ok: bool,
    stories_ok: bool,
    media: Option<MediaArray>,
}

impl<'de> Deserialize<'de> for SnapshotEnvelope {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct EnvelopeVisitor;
        impl<'de> Visitor<'de> for EnvelopeVisitor {
            type Value = SnapshotEnvelope;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("snapshot envelope object")
            }
            fn visit_bool<E>(self, _: bool) -> Result<Self::Value, E> {
                Ok(SnapshotEnvelope::default())
            }
            fn visit_i64<E>(self, _: i64) -> Result<Self::Value, E> {
                Ok(SnapshotEnvelope::default())
            }
            fn visit_u64<E>(self, _: u64) -> Result<Self::Value, E> {
                Ok(SnapshotEnvelope::default())
            }
            fn visit_f64<E>(self, _: f64) -> Result<Self::Value, E> {
                Ok(SnapshotEnvelope::default())
            }
            fn visit_str<E>(self, _: &str) -> Result<Self::Value, E> {
                Ok(SnapshotEnvelope::default())
            }
            fn visit_unit<E>(self) -> Result<Self::Value, E> {
                Ok(SnapshotEnvelope::default())
            }
            fn visit_none<E>(self) -> Result<Self::Value, E> {
                Ok(SnapshotEnvelope::default())
            }
            fn visit_some<D: Deserializer<'de>>(
                self,
                deserializer: D,
            ) -> Result<Self::Value, D::Error> {
                deserializer.deserialize_any(self)
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                while seq.next_element::<IgnoredAny>()?.is_some() {}
                Ok(SnapshotEnvelope::default())
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut envelope = SnapshotEnvelope::default();
                while let Some(key) = map.next_key::<std::borrow::Cow<'de, str>>()? {
                    match key.as_ref() {
                        "schemaVersion" => {
                            envelope.schema_version_ok = map.next_value::<ExpectOne>()?.0;
                        }
                        "compilerVersion" => {
                            envelope.compiler_version_ok = map.next_value::<ExpectOne>()?.0;
                        }
                        "manifest" => {
                            envelope.manifest = Some(map.next_value::<Value>()?);
                        }
                        "cards" => {
                            envelope.cards_ok = map.next_value::<BoundedArray>()?.0;
                        }
                        "scripts" => {
                            envelope.scripts_ok = map.next_value::<BoundedArray>()?.0;
                        }
                        "sets" => {
                            envelope.sets_ok = map.next_value::<BoundedArray>()?.0;
                        }
                        "decks" => {
                            envelope.decks_ok = map.next_value::<BoundedArray>()?.0;
                        }
                        "opponents" => {
                            envelope.opponents_ok = map.next_value::<BoundedArray>()?.0;
                        }
                        "limits" => {
                            envelope.limits_ok = map.next_value::<BoundedArray>()?.0;
                        }
                        "stories" => {
                            envelope.stories_ok = map.next_value::<BoundedArray>()?.0;
                        }
                        "media" => {
                            envelope.media = Some(map.next_value::<MediaArray>()?);
                        }
                        _ => {
                            let _ = map.next_value::<IgnoredAny>()?;
                        }
                    }
                }
                Ok(envelope)
            }
        }
        deserializer.deserialize_any(EnvelopeVisitor)
    }
}

fn parse_snapshot_envelope(
    bytes: &[u8],
    pack: &PackResource,
) -> Result<(Value, Vec<Mapping>), String> {
    let envelope: SnapshotEnvelope = serde_json::from_slice(bytes)
        .map_err(|e| format!("BASE_JSON_INVALID: {}: {e}", pack.path))?;
    let Some(manifest) = envelope.manifest else {
        return Err(format!("BASE_ENVELOPE_INVALID: {}", pack.path));
    };
    if !envelope.schema_version_ok
        || !envelope.compiler_version_ok
        || manifest["packageId"] != pack.package_id
        || manifest["version"] != pack.version
    {
        return Err(format!("BASE_ENVELOPE_INVALID: {}", pack.path));
    }
    for (key, ok) in [
        ("cards", envelope.cards_ok),
        ("scripts", envelope.scripts_ok),
        ("sets", envelope.sets_ok),
        ("decks", envelope.decks_ok),
        ("opponents", envelope.opponents_ok),
        ("limits", envelope.limits_ok),
        ("stories", envelope.stories_ok),
    ] {
        if !ok {
            return Err(format!("BASE_SIZE_INVALID: {key}"));
        }
    }
    let mappings = match envelope.media {
        Some(MediaArray::Valid(mappings)) => mappings,
        _ => return Err("BASE_SIZE_INVALID: media".into()),
    };
    Ok((manifest, mappings))
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Progress {
    session_id: String,
    phase: &'static str,
    completed: usize,
    total: usize,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Prepared {
    session_id: String,
    generation: u64,
    packages: Vec<PackResource>,
    metadata_bytes: usize,
    metadata_sha256: String,
    engine_bytes: usize,
    engine_sha256: String,
    vendor_manifest: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    io_trace_session_id: Option<String>,
}
#[derive(Default)]
pub(crate) struct StartupState(Mutex<Option<Arc<Session>>>);
pub(super) struct Session {
    id: String,
    cancelled: Arc<AtomicBool>,
    pub(super) data: Mutex<Data>,
}
#[derive(Clone, Copy)]
pub(super) enum TransferKind {
    Metadata,
    Engine,
}
#[derive(Default)]
pub(super) struct Data {
    metadata: Option<Vec<u8>>,
    metadata_bytes: usize,
    metadata_sha256: String,
    metadata_serves: u8,
    engine: Option<Vec<u8>>,
    engine_bytes: usize,
    engine_sha256: String,
    engine_resource: Option<Resource>,
    engine_serves: u8,
    transfer_released: bool,
    pub(super) media: MediaStore,
    progress: Option<Progress>,
    mods: HashMap<String, (PathBuf, Value)>,
    maintenance: Option<maintenance::Installed>,
    #[cfg(any(debug_assertions, feature = "native-acceptance"))]
    pub(super) original_media: Option<(ResolvedMedia, Vec<u8>)>,
}
fn cancelled(session: &Session) -> Result<(), String> {
    if session.cancelled.load(Ordering::Acquire) {
        Err("OPERATION_CANCELLED".into())
    } else {
        Ok(())
    }
}
pub(crate) fn safe_path(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 1024
        && !value.contains(['\\', '\0', ':'])
        && value
            .split('/')
            .all(|s| !s.is_empty() && s != "." && s != "..")
}
fn digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn expected_metadata_len(packages: &[PackResource]) -> Result<usize, String> {
    let payload_bytes = packages
        .iter()
        .try_fold(0usize, |acc, pack| {
            usize::try_from(pack.bytes)
                .ok()
                .and_then(|n| acc.checked_add(n))
        })
        .ok_or_else(|| "BASE_ENVELOPE_INVALID".to_string())?;
    payload_bytes
        .checked_add(2 + packages.len().saturating_sub(1))
        .ok_or_else(|| "BASE_ENVELOPE_INVALID".to_string())
}

fn read_verified_into(
    root: &Path,
    resource: &Resource,
    cap: u64,
    category: Category,
    out: &mut Vec<u8>,
) -> Result<(), String> {
    if !safe_path(&resource.path)
        || resource.bytes == 0
        || resource.bytes > cap
        || resource.sha256.len() != 64
    {
        return Err("BASE_ENVELOPE_INVALID".into());
    }
    let start = out.len();
    let expected = usize::try_from(resource.bytes).map_err(|_| "BASE_ENVELOPE_INVALID")?;
    let spare = out.capacity().saturating_sub(start);
    if spare < expected {
        out.reserve_exact(expected - spare);
    }
    let mut read = native_io_trace::start(category, Operation::Read, "critical-resource");
    let file = crate::scoped_files::open(root, &resource.path)
        .map_err(|e| format!("BASE_MISSING: {}: {e}", root.join(&resource.path).display()))?;
    let mut limited = file.take(cap + 1);
    let mut remaining = expected;
    let mut chunk = [0u8; 64 * 1024];
    while remaining > 0 {
        let to_read = remaining.min(chunk.len());
        let count = limited
            .read(&mut chunk[..to_read])
            .map_err(|e| e.to_string())?;
        if count == 0 {
            break;
        }
        out.extend_from_slice(&chunk[..count]);
        remaining -= count;
    }
    // Probe one extra byte on the stack so exact-capacity buffers never double on EOF.
    if remaining == 0 {
        let extra = limited.read(&mut chunk[..1]).map_err(|e| e.to_string())?;
        if extra > 0 {
            out.extend_from_slice(&chunk[..extra]);
            limited.read_to_end(out).map_err(|e| e.to_string())?;
        }
    }
    let slice = &out[start..];
    if let Some(span) = &mut read {
        span.bytes(slice.len() as u64);
    }
    drop(read);
    let _hash = native_io_trace::start(category, Operation::Hash, "critical-resource");
    if slice.len() as u64 != resource.bytes || digest(slice) != resource.sha256 {
        return Err(format!(
            "BASE_HASH_MISMATCH: {}: expected {} received {}",
            root.join(&resource.path).display(),
            resource.sha256,
            digest(slice)
        ));
    }
    Ok(())
}

fn read_verified(
    root: &Path,
    resource: &Resource,
    cap: u64,
    category: Category,
) -> Result<Vec<u8>, String> {
    let mut bytes = Vec::with_capacity(resource.bytes.min(cap) as usize);
    read_verified_into(root, resource, cap, category, &mut bytes)?;
    Ok(bytes)
}

fn assemble_metadata_bytes(root: &Path, packages: &[PackResource]) -> Result<Vec<u8>, String> {
    let expected_len = expected_metadata_len(packages)?;
    let mut metadata = Vec::with_capacity(expected_len);
    metadata.push(b'[');
    for (index, pack) in packages.iter().enumerate() {
        if index > 0 {
            metadata.push(b',');
        }
        read_verified_into(
            root,
            &Resource {
                path: pack.path.clone(),
                bytes: pack.bytes,
                sha256: pack.sha256.clone(),
            },
            MAX_CRITICAL,
            Category::Gameplay,
            &mut metadata,
        )?;
    }
    metadata.push(b']');
    Ok(metadata)
}
fn progress(
    handle: &tauri::AppHandle,
    session: &Session,
    phase: &'static str,
    completed: usize,
    total: usize,
) {
    let event = Progress {
        session_id: session.id.clone(),
        phase,
        completed,
        total,
    };
    session
        .data
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .progress = Some(event.clone());
    let _ = handle.emit("startup-progress", event);
}

fn install_tree(
    from: &Path,
    to: &Path,
    session: &Session,
    handle: &tauri::AppHandle,
) -> Result<(), String> {
    fs::create_dir_all(to).map_err(|e| e.to_string())?;
    if fs::symlink_metadata(to)
        .map_err(|e| e.to_string())?
        .file_type()
        .is_symlink()
    {
        return Err("MEDIA_PATH_REFUSED".into());
    }
    let root = cap_std::fs::Dir::open_ambient_dir(to, cap_std::ambient_authority())
        .map_err(|e| e.to_string())?;
    fn copy(
        from: &Path,
        relative: &Path,
        root: &cap_std::fs::Dir,
        session: &Session,
    ) -> Result<(), String> {
        cancelled(session)?;
        if !relative.as_os_str().is_empty() {
            root.create_dir_all(relative).map_err(|e| e.to_string())?;
        }
        for entry in fs::read_dir(from).map_err(|e| e.to_string())? {
            cancelled(session)?;
            let entry = entry.map_err(|e| e.to_string())?;
            let kind = entry.file_type().map_err(|e| e.to_string())?;
            let target = relative.join(entry.file_name());
            if kind.is_dir() {
                copy(&entry.path(), &target, root, session)?;
            } else if kind.is_file() {
                // Never overwrite user edits, and publish only a complete copied file.
                if root.symlink_metadata(&target).is_ok() {
                    continue;
                }
                let temporary =
                    relative.join(format!(".ascencio-{}.partial", uuid::Uuid::new_v4()));
                let result = (|| -> std::io::Result<()> {
                    let mut options = cap_std::fs::OpenOptions::new();
                    options.write(true).create_new(true);
                    let mut output = root.open_with(&temporary, &options)?;
                    let mut source = fs::File::open(entry.path())?;
                    std::io::copy(&mut source, &mut output)?;
                    // Optional media and readable authoring copies are recoverable resources,
                    // independent of the durable, authenticated critical generation.
                    drop(output);
                    match root.hard_link(&temporary, root, &target) {
                        Ok(()) => Ok(()),
                        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => Ok(()),
                        Err(error) => Err(error),
                    }
                })();
                let _ = root.remove_file(&temporary);
                result.map_err(|e| e.to_string())?;
            } else {
                return Err("BUNDLED_SOURCE_SYMLINK".into());
            }
        }
        Ok(())
    }
    progress(handle, session, "source-and-media-copy", 0, 1);
    let result = copy(from, Path::new(""), &root, session);
    if result.is_ok() {
        progress(handle, session, "source-and-media-copy", 1, 1);
    }
    result
}

fn load(handle: tauri::AppHandle, session: Arc<Session>) -> Result<Prepared, String> {
    let mut release: Release =
        serde_json::from_str(TRUSTED_RELEASE).map_err(|_| "BASE_RELEASE_UNAVAILABLE")?;
    if release.schema_version != 1
        || release.compiler_version != 1
        || release.packages.len() > 64
        || release.engine.len() != 2
        || release.packages.iter().map(|p| p.bytes).sum::<u64>() > MAX_TOTAL
    {
        return Err("BASE_ENVELOPE_INVALID".into());
    }
    let bundle = handle
        .path()
        .resolve("readable-content", tauri::path::BaseDirectory::Resource)
        .map_err(|e| e.to_string())?;
    let app = handle.path().app_data_dir().map_err(|e| e.to_string())?;
    let identity = digest(TRUSTED_RELEASE.as_bytes());
    let generation = app.join("critical-generations").join(&identity);
    let all_packages = release.packages.clone();
    let selection_path = app.join(format!("critical-selection-{identity}.json"));
    let selected = maintenance::read_selection(&selection_path, &all_packages)?;
    if !generation.exists() {
        progress(
            &handle,
            &session,
            "installation",
            0,
            all_packages.len() + release.engine.len() + 1,
        );
        let temporary = generation.with_extension(format!("{}.partial", session.id));
        fs::create_dir_all(&temporary).map_err(|e| e.to_string())?;
        let result = (|| -> Result<(), String> {
            for (index, pack) in all_packages.iter().enumerate() {
                cancelled(&session)?;
                let resource = Resource {
                    path: pack.path.clone(),
                    bytes: pack.bytes,
                    sha256: pack.sha256.clone(),
                };
                let bytes = read_verified(&bundle, &resource, MAX_CRITICAL, Category::Maintenance)?;
                let target = temporary.join(&pack.path);
                fs::create_dir_all(target.parent().unwrap()).map_err(|e| e.to_string())?;
                let mut file = fs::File::create(target).map_err(|e| e.to_string())?;
                file.write_all(&bytes)
                    .and_then(|_| file.sync_all())
                    .map_err(|e| e.to_string())?;
                progress(
                    &handle,
                    &session,
                    "installation",
                    index + 1,
                    all_packages.len() + release.engine.len() + 1,
                );
            }
            for (index, resource) in release.engine.iter().enumerate() {
                cancelled(&session)?;
                let bytes = read_verified(&bundle, resource, MAX_ENGINE, Category::Maintenance)?;
                let target = temporary.join(&resource.path);
                fs::create_dir_all(target.parent().unwrap()).map_err(|e| e.to_string())?;
                let mut file = fs::File::create(target).map_err(|e| e.to_string())?;
                file.write_all(&bytes)
                    .and_then(|_| file.sync_all())
                    .map_err(|e| e.to_string())?;
                progress(
                    &handle,
                    &session,
                    "installation",
                    all_packages.len() + index + 1,
                    all_packages.len() + release.engine.len() + 1,
                );
            }
            cancelled(&session)?;
            fs::rename(&temporary, &generation).map_err(|e| e.to_string())?;
            let total = all_packages.len() + release.engine.len() + 1;
            progress(&handle, &session, "installation", total, total);
            Ok(())
        })();
        if temporary.exists() {
            let _ = fs::remove_dir_all(&temporary);
        }
        result?;
    }
    // Explicit first installation only. Existing readable sources/media are never reseeded.
    let authored = app.join("readable-content");
    if !generation.join(".media-install-attempted").exists() {
        let _enumeration = native_io_trace::start(
            Category::Maintenance,
            Operation::Metadata,
            "readable-source-installation",
        );
        match install_tree(&bundle, &authored, &session, &handle) {
            Ok(()) => {}
            Err(error) if error == "OPERATION_CANCELLED" => return Err(error),
            Err(error) => eprintln!("MEDIA_INSTALL_UNAVAILABLE: {error}"),
        }
        if let Err(error) = fs::write(generation.join(".media-install-attempted"), b"1\n") {
            eprintln!("MEDIA_INSTALL_MARKER_UNAVAILABLE: {error}");
        }
    }
    release
        .packages
        .retain(|pack| selected.contains(&pack.package_id));
    let expected_len = expected_metadata_len(&release.packages)?;
    let mut metadata = Vec::with_capacity(expected_len);
    metadata.push(b'[');
    let mut media = MediaStore::default();
    let mut catalog = Vec::new();
    progress(&handle, &session, "verification", 0, release.packages.len());
    for (index, pack) in release.packages.iter().enumerate() {
        cancelled(&session)?;
        if index > 0 {
            metadata.push(b',');
        }
        let start = metadata.len();
        read_verified_into(
            &generation,
            &Resource {
                path: pack.path.clone(),
                bytes: pack.bytes,
                sha256: pack.sha256.clone(),
            },
            MAX_CRITICAL,
            Category::Gameplay,
            &mut metadata,
        )?;
        let _parse =
            native_io_trace::start(Category::Gameplay, Operation::Parse, "critical-snapshot");
        let (manifest, mappings) = parse_snapshot_envelope(&metadata[start..], pack)?;
        catalog.push(maintenance::active_pack(pack, &manifest));
        media.insert_pack_mappings(&pack.package_id, &authored.join(&pack.package_id), mappings);
        progress(
            &handle,
            &session,
            "verification",
            index + 1,
            release.packages.len(),
        );
    }
    metadata.push(b']');
    let mut engine = None;
    let mut engine_resource = None;
    let mut vendor_manifest = None;
    progress(
        &handle,
        &session,
        "engine-preparation",
        0,
        release.engine.len(),
    );
    for (i, resource) in release.engine.iter().enumerate() {
        cancelled(&session)?;
        let bytes = read_verified(&generation, resource, MAX_ENGINE, Category::Engine)?;
        if resource.path.ends_with("ocgcore.sync.wasm") {
            if !bytes.starts_with(b"\0asm\x01\0\0\0") {
                return Err("ENGINE_INCOMPATIBLE".into());
            }
            engine = Some(bytes);
            engine_resource = Some(resource.clone());
        } else {
            let _: Value = serde_json::from_slice(&bytes).map_err(|_| "ENGINE_MANIFEST_INVALID")?;
            vendor_manifest =
                Some(String::from_utf8(bytes).map_err(|_| "ENGINE_MANIFEST_INVALID")?);
        }
        progress(
            &handle,
            &session,
            "engine-preparation",
            i + 1,
            release.engine.len(),
        );
    }
    cancelled(&session)?;
    let engine = engine.ok_or("ENGINE_MISSING")?;
    let metadata_bytes = metadata.len();
    let metadata_sha256 = digest(&metadata);
    let engine_bytes = engine.len();
    let engine_sha256 = digest(&engine);
    let result = Prepared {
        session_id: session.id.clone(),
        generation: maintenance::generation(&selected),
        packages: release.packages,
        metadata_bytes,
        metadata_sha256: metadata_sha256.clone(),
        engine_bytes,
        engine_sha256: engine_sha256.clone(),
        vendor_manifest: vendor_manifest.ok_or("ENGINE_MANIFEST_MISSING")?,
        io_trace_session_id: native_io_trace::session_id(),
    };
    *session.data.lock().map_err(|e| e.to_string())? = Data {
        metadata: Some(metadata),
        metadata_bytes,
        metadata_sha256,
        metadata_serves: 0,
        engine: Some(engine),
        engine_bytes,
        engine_sha256,
        engine_resource,
        engine_serves: 0,
        transfer_released: false,
        media,
        progress: Some(Progress {
            session_id: session.id.clone(),
            phase: "engine-preparation",
            completed: release.engine.len(),
            total: release.engine.len(),
        }),
        mods: HashMap::new(),
        maintenance: Some(maintenance::Installed {
            selected,
            catalog,
            trusted: all_packages,
            selection_path,
            root: generation,
        }),
        #[cfg(any(debug_assertions, feature = "native-acceptance"))]
        original_media: None,
    };
    Ok(result)
}

pub(crate) fn release_startup_transfers(state: &StartupState) {
    let active = state
        .0
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .as_ref()
        .cloned();
    if let Some(current) = active {
        let mut data = current.data.lock().unwrap_or_else(|e| e.into_inner());
        data.metadata = None;
        data.engine = None;
        data.transfer_released = true;
    }
}

pub(super) fn serve_startup_transfer(
    current: &Session,
    kind: TransferKind,
    head: bool,
) -> Result<(Vec<u8>, usize), StatusCode> {
    enum Action {
        Immediate(Vec<u8>, usize),
        ReloadMetadata {
            root: PathBuf,
            packages: Vec<PackResource>,
            expected_bytes: usize,
            expected_sha256: String,
        },
        ReloadEngine {
            root: PathBuf,
            resource: Resource,
            expected_bytes: usize,
            expected_sha256: String,
        },
    }

    let action = {
        let mut data = current
            .data
            .lock()
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
        if data.transfer_released {
            return Err(StatusCode::GONE);
        }
        match kind {
            TransferKind::Metadata => {
                if head {
                    let available = data.metadata.is_some()
                        || (data.metadata_serves < MAX_STARTUP_TRANSFER_SERVES
                            && data.maintenance.is_some());
                    if !available {
                        return Err(StatusCode::GONE);
                    }
                    let len = data.metadata.as_ref().map_or(data.metadata_bytes, Vec::len);
                    Action::Immediate(Vec::new(), len)
                } else if let Some(bytes) = data.metadata.take() {
                    let len = bytes.len();
                    data.metadata_serves = data.metadata_serves.saturating_add(1);
                    Action::Immediate(bytes, len)
                } else {
                    if data.metadata_serves >= MAX_STARTUP_TRANSFER_SERVES {
                        return Err(StatusCode::GONE);
                    }
                    let installed = data.maintenance.as_ref().ok_or(StatusCode::GONE)?;
                    let packages = installed
                        .trusted
                        .iter()
                        .filter(|pack| installed.selected.contains(&pack.package_id))
                        .cloned()
                        .collect::<Vec<_>>();
                    let root = installed.root.clone();
                    let expected_bytes = data.metadata_bytes;
                    let expected_sha256 = data.metadata_sha256.clone();
                    data.metadata_serves = data.metadata_serves.saturating_add(1);
                    Action::ReloadMetadata {
                        root,
                        packages,
                        expected_bytes,
                        expected_sha256,
                    }
                }
            }
            TransferKind::Engine => {
                if head {
                    let available = data.engine.is_some()
                        || (data.engine_serves < MAX_STARTUP_TRANSFER_SERVES
                            && data.maintenance.is_some()
                            && data.engine_resource.is_some());
                    if !available {
                        return Err(StatusCode::GONE);
                    }
                    let len = data.engine.as_ref().map_or(data.engine_bytes, Vec::len);
                    Action::Immediate(Vec::new(), len)
                } else if let Some(bytes) = data.engine.take() {
                    let len = bytes.len();
                    data.engine_serves = data.engine_serves.saturating_add(1);
                    Action::Immediate(bytes, len)
                } else {
                    if data.engine_serves >= MAX_STARTUP_TRANSFER_SERVES {
                        return Err(StatusCode::GONE);
                    }
                    let installed = data.maintenance.as_ref().ok_or(StatusCode::GONE)?;
                    let resource = data.engine_resource.clone().ok_or(StatusCode::GONE)?;
                    let root = installed.root.clone();
                    let expected_bytes = data.engine_bytes;
                    let expected_sha256 = data.engine_sha256.clone();
                    data.engine_serves = data.engine_serves.saturating_add(1);
                    Action::ReloadEngine {
                        root,
                        resource,
                        expected_bytes,
                        expected_sha256,
                    }
                }
            }
        }
    };

    match action {
        Action::Immediate(bytes, len) => Ok((bytes, len)),
        Action::ReloadMetadata {
            root,
            packages,
            expected_bytes,
            expected_sha256,
        } => {
            let bytes = assemble_metadata_bytes(&root, &packages)
                .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
            if bytes.len() != expected_bytes || digest(&bytes) != expected_sha256 {
                return Err(StatusCode::INTERNAL_SERVER_ERROR);
            }
            Ok((bytes, expected_bytes))
        }
        Action::ReloadEngine {
            root,
            resource,
            expected_bytes,
            expected_sha256,
        } => {
            let bytes = read_verified(&root, &resource, MAX_ENGINE, Category::Engine)
                .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
            if bytes.len() != expected_bytes || digest(&bytes) != expected_sha256 {
                return Err(StatusCode::INTERNAL_SERVER_ERROR);
            }
            Ok((bytes, expected_bytes))
        }
    }
}
fn session(state: &StartupState, token: &str) -> Result<Arc<Session>, String> {
    state
        .0
        .lock()
        .map_err(|e| e.to_string())?
        .as_ref()
        .filter(|s| s.id == token)
        .cloned()
        .ok_or("STARTUP_SESSION_INVALID".into())
}
pub(crate) fn mod_cancellation(
    state: &StartupState,
    token: &str,
) -> Result<Arc<AtomicBool>, String> {
    let current = session(state, token)?;
    cancelled(&current)?;
    Ok(current.cancelled.clone())
}
pub(crate) fn register_mod_roots(
    state: &StartupState,
    token: &str,
    roots: Vec<(String, PathBuf, Value)>,
) -> Result<(), String> {
    let current = session(state, token)?;
    cancelled(&current)?;
    let mut data = current.data.lock().map_err(|e| e.to_string())?;
    data.mods = roots
        .into_iter()
        .map(|(id, path, manifest)| (id, (path, manifest)))
        .collect();
    Ok(())
}
fn apply_mod_media(
    data: &mut Data,
    owners: Vec<crate::native_mods::MediaOwner>,
) -> Result<(), String> {
    if owners.len() > MAX_SNAPSHOT_COLLECTION {
        return Err("MOD_SIZE".into());
    }
    let mut mod_index: HashMap<&str, (&Path, HashMap<(&str, &str), Option<(&str, &str)>>)> =
        HashMap::with_capacity(data.mods.len());
    for (mod_id, (root, manifest)) in &data.mods {
        let mut entries = HashMap::new();
        if let Some(arr) = manifest["media"].as_array() {
            entries.reserve(arr.len());
            for item in arr {
                if let (Some(pkg), Some(id)) = (item["packageId"].as_str(), item["id"].as_str()) {
                    let target = item["path"].as_str().zip(item["mime"].as_str());
                    entries.entry((pkg, id)).or_insert(target);
                }
            }
        }
        mod_index.insert(mod_id.as_str(), (root.as_path(), entries));
    }
    let mut mod_roots = Vec::<PathBuf>::new();
    let mut mod_root_pos: HashMap<&Path, usize> = HashMap::new();
    let mut mod_mimes = Vec::<String>::new();
    let mut mod_mime_pos: HashMap<&str, usize> = HashMap::new();
    let mut selected = Vec::with_capacity(owners.len());
    for owner in owners {
        let (root, entries) = mod_index
            .get(owner.mod_id.as_str())
            .ok_or("MOD_MEDIA_UNDECLARED")?;
        let (path, mime) = entries
            .get(&(owner.package_id.as_str(), owner.id.as_str()))
            .copied()
            .flatten()
            .ok_or("MOD_MEDIA_UNDECLARED")?;
        let root_slot = match mod_root_pos.get(root) {
            Some(&slot) => slot,
            None => {
                let slot = mod_roots.len();
                mod_roots.push(root.to_path_buf());
                mod_root_pos.insert(root, slot);
                slot
            }
        };
        let mime_slot = match mod_mime_pos.get(mime) {
            Some(&slot) => slot,
            None => {
                let slot = mod_mimes.len();
                mod_mimes.push(mime.to_owned());
                mod_mime_pos.insert(mime, slot);
                slot
            }
        };
        selected.push((
            root_slot,
            mime_slot,
            owner.package_id,
            owner.id.into_boxed_str(),
            Box::<str>::from(path),
        ));
    }
    drop(mod_mime_pos);
    drop(mod_root_pos);
    drop(mod_index);
    let interned_roots = mod_roots
        .iter()
        .map(|root| data.media.intern_root(root))
        .collect::<Vec<_>>();
    let interned_mimes = mod_mimes
        .iter()
        .map(|mime| data.media.intern_mime(mime))
        .collect::<Vec<_>>();
    for (root_slot, mime_slot, package_id, logical_id, path) in selected {
        data.media.insert_indexed(
            interned_roots[root_slot],
            interned_mimes[mime_slot],
            &package_id,
            logical_id,
            path,
        );
    }
    data.mods.clear();
    Ok(())
}

pub(crate) fn activate_mod_media(
    state: &StartupState,
    token: &str,
    owners: Vec<crate::native_mods::MediaOwner>,
) -> Result<(), String> {
    if owners.len() > MAX_SNAPSHOT_COLLECTION {
        return Err("MOD_SIZE".into());
    }
    let current = session(state, token)?;
    cancelled(&current)?;
    let mut data = current.data.lock().map_err(|e| e.to_string())?;
    apply_mod_media(&mut data, owners)
}
#[tauri::command]
pub(crate) async fn native_startup_load(
    handle: tauri::AppHandle,
    state: tauri::State<'_, StartupState>,
    session_id: String,
) -> Result<Prepared, String> {
    uuid::Uuid::parse_str(&session_id).map_err(|_| "STARTUP_SESSION_INVALID")?;
    let current = Arc::new(Session {
        id: session_id,
        cancelled: Arc::new(AtomicBool::new(false)),
        data: Mutex::new(Data::default()),
    });
    let loading_id = current.id.clone();
    {
        let mut slot = state.0.lock().map_err(|e| e.to_string())?;
        if slot.is_some() {
            return Err("STARTUP_SESSION_ACTIVE".into());
        }
        *slot = Some(current.clone());
    }
    native_io_trace::mark_startup();
    let result = match tauri::async_runtime::spawn_blocking(move || load(handle, current)).await {
        Ok(result) => result,
        Err(error) => Err(error.to_string()),
    };
    if result.is_err() {
        let mut slot = state.0.lock().map_err(|e| e.to_string())?;
        if slot.as_ref().is_some_and(|s| s.id == loading_id) {
            *slot = None;
        }
    }
    result
}
#[tauri::command]
pub(crate) fn native_startup_cancel(
    state: tauri::State<'_, StartupState>,
    session_id: String,
) -> Result<(), String> {
    let current = session(&state, &session_id)?;
    current.cancelled.store(true, Ordering::Release);
    Ok(())
}
#[tauri::command]
pub(crate) fn native_startup_close(
    state: tauri::State<'_, StartupState>,
    session_id: String,
) -> Result<(), String> {
    let mut slot = state.0.lock().map_err(|e| e.to_string())?;
    if slot.as_ref().is_some_and(|s| s.id == session_id) {
        let s = slot.take().unwrap();
        s.cancelled.store(true, Ordering::Release);
    }
    Ok(())
}
#[tauri::command]
pub(crate) async fn native_live_media_read(
    state: tauri::State<'_, StartupState>,
    session_id: String,
    package_id: String,
    logical_id: String,
) -> Result<tauri::ipc::Response, String> {
    let current = session(&state, &session_id)?;
    let resolved = current
        .data
        .lock()
        .map_err(|e| e.to_string())?
        .media
        .resolve(&package_id, &logical_id)
        .ok_or("MEDIA_UNMAPPED")?;
    tauri::async_runtime::spawn_blocking(move || {
        cancelled(&current)?;
        let bytes = read_media(&resolved)?;
        cancelled(&current)?;
        Ok(tauri::ipc::Response::new(bytes))
    })
    .await
    .map_err(|e| e.to_string())?
}
fn format_revision(
    len: u64,
    modified: std::time::SystemTime,
    identity: String,
) -> Option<String> {
    let modified = modified.duration_since(std::time::UNIX_EPOCH).ok()?;
    Some(format!("{len}:{}:{identity}", modified.as_nanos()))
}

fn revision_from_std_metadata(metadata: &std::fs::Metadata) -> Option<String> {
    if !metadata.is_file() || metadata.len() > MAX_MEDIA {
        return None;
    }
    let modified = metadata.modified().ok()?;
    #[cfg(unix)]
    let identity = {
        use std::os::unix::fs::MetadataExt;
        format!(
            "{}:{}:{}:{}",
            metadata.dev(),
            metadata.ino(),
            metadata.ctime(),
            metadata.ctime_nsec()
        )
    };
    #[cfg(not(unix))]
    let identity = format!("{:?}", metadata.created().ok());
    format_revision(metadata.len(), modified, identity)
}

fn revision_from_cap_metadata(metadata: &cap_std::fs::Metadata) -> Option<String> {
    if !metadata.is_file() || metadata.len() > MAX_MEDIA {
        return None;
    }
    let modified = metadata.modified().ok()?.into_std();
    #[cfg(unix)]
    let identity = {
        use cap_std::fs::MetadataExt;
        format!(
            "{}:{}:{}:{}",
            metadata.dev(),
            metadata.ino(),
            metadata.ctime(),
            metadata.ctime_nsec()
        )
    };
    #[cfg(not(unix))]
    let identity = format!("{:?}", metadata.created().ok().map(|t| t.into_std()));
    format_revision(metadata.len(), modified, identity)
}

pub(super) fn read_media_with_revision(
    media: &ResolvedMedia,
) -> Result<(Vec<u8>, Option<String>), String> {
    if !safe_path(&media.path) || media.mime.len() > 256 {
        return Err("MEDIA_PATH_REFUSED".into());
    }
    for attempt in 0..2 {
        let _metadata = native_io_trace::start(Category::Media, Operation::Metadata, "live-media");
        let file = crate::scoped_files::open(&media.root, &media.path)?;
        let metadata = file.metadata().map_err(|e| e.to_string())?;
        if !metadata.is_file() || metadata.len() > MAX_MEDIA {
            return Err("MEDIA_TOO_LARGE".into());
        }
        let rev_before = revision_from_std_metadata(&metadata);
        let capacity = (metadata.len() as usize)
            .saturating_add(32)
            .min(MAX_MEDIA as usize + 1);
        drop(_metadata);
        let mut span = native_io_trace::start(Category::Media, Operation::Read, "live-media");
        let mut bytes = Vec::with_capacity(capacity);
        let mut handle = file.take(MAX_MEDIA + 1);
        handle
            .read_to_end(&mut bytes)
            .map_err(|e| e.to_string())?;
        if bytes.len() as u64 > MAX_MEDIA {
            return Err("MEDIA_TOO_LARGE".into());
        }
        if let Some(span) = &mut span {
            span.bytes(bytes.len() as u64);
        }
        drop(span);
        let file = handle.into_inner();
        let rev_after = file
            .metadata()
            .ok()
            .and_then(|meta| revision_from_std_metadata(&meta));
        if rev_before == rev_after {
            return Ok((bytes, rev_after));
        }
        if attempt == 1 {
            return Err("MEDIA_CHANGED".into());
        }
    }
    Err("MEDIA_CHANGED".into())
}

pub(super) fn read_media(media: &ResolvedMedia) -> Result<Vec<u8>, String> {
    read_media_with_revision(media).map(|(bytes, _)| bytes)
}

pub(super) fn media_revision(media: &ResolvedMedia) -> Option<String> {
    if !safe_path(&media.path) {
        return None;
    }
    let _span = native_io_trace::start(Category::Media, Operation::Metadata, "live-media-revision");
    let dir = cap_std::fs::Dir::open_ambient_dir(&media.root, cap_std::ambient_authority()).ok()?;
    let metadata = dir.metadata(&*media.path).ok()?;
    revision_from_cap_metadata(&metadata)
}
#[tauri::command]
pub(crate) async fn native_live_media_revision(
    state: tauri::State<'_, StartupState>,
    session_id: String,
    package_id: String,
    logical_id: String,
) -> Result<Option<String>, String> {
    let current = session(&state, &session_id)?;
    let resolved = current
        .data
        .lock()
        .map_err(|e| e.to_string())?
        .media
        .resolve(&package_id, &logical_id);
    tauri::async_runtime::spawn_blocking(move || {
        cancelled(&current)?;
        Ok(resolved.and_then(|item| media_revision(&item)))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub(crate) fn native_content_location(handle: tauri::AppHandle) -> Result<String, String> {
    Ok(handle
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("readable-content")
        .to_string_lossy()
        .into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn hashes_and_parses_the_same_bounded_buffer() {
        let root = std::env::temp_dir().join(format!("ascencio-snapshot-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&root).unwrap();
        let bytes = br#"{"schemaVersion":1}"#;
        fs::write(root.join("critical.json"), bytes).unwrap();
        let resource = Resource {
            path: "critical.json".into(),
            bytes: bytes.len() as u64,
            sha256: digest(bytes),
        };
        let read = read_verified(&root, &resource, 100, Category::Gameplay).unwrap();
        assert_eq!(
            serde_json::from_slice::<Value>(&read).unwrap()["schemaVersion"],
            1
        );
        fs::write(root.join("critical.json"), b"corrupt").unwrap();
        assert!(read_verified(&root, &resource, 100, Category::Gameplay)
            .unwrap_err()
            .contains("BASE_HASH_MISMATCH"));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn media_containment_rechecked_and_missing_media_is_not_a_startup_input() {
        let root = std::env::temp_dir().join(format!("ascencio-media-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&root).unwrap();
        let escaped = ResolvedMedia {
            root: Arc::<Path>::from(root.as_path()),
            path: "../user-data.json".into(),
            mime: Arc::<str>::from("image/png"),
        };
        assert_eq!(read_media(&escaped).unwrap_err(), "MEDIA_PATH_REFUSED");
        let valid = ResolvedMedia {
            path: "image.png".into(),
            ..escaped
        };
        assert!(read_media(&valid).is_err());
        fs::write(root.join("image.png"), b"one").unwrap();
        assert_eq!(read_media(&valid).unwrap(), b"one");
        fs::write(root.join("image.png"), b"two").unwrap();
        assert_eq!(read_media(&valid).unwrap(), b"two");
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn streaming_envelope_enforces_schema_bounds_and_extracts_media_without_dom() {
        let pack = PackResource {
            package_id: "card-library".into(),
            version: "1.1.3".into(),
            path: "card-library/critical.json".into(),
            bytes: 1,
            sha256: "0".repeat(64),
        };
        let valid = serde_json::to_vec(&json!({
            "schemaVersion": 1,
            "compilerVersion": 1,
            "manifest": { "packageId": "card-library", "version": "1.1.3", "dependencies": [] },
            "config": { "defaultLocale": "en" },
            "cards": [{ "definition": { "code": 1 }, "texts": [] }],
            "scripts": [],
            "sets": [],
            "decks": [],
            "opponents": [],
            "limits": [],
            "stories": [],
            "media": [{ "id": "cards/full/1.jpg", "path": "cards/1/artwork.jpg", "mime": "image/jpeg" }]
        }))
        .unwrap();
        let (manifest, mappings) = parse_snapshot_envelope(&valid, &pack).unwrap();
        assert_eq!(manifest["packageId"], "card-library");
        assert_eq!(mappings.len(), 1);
        assert_eq!(mappings[0].id, "cards/full/1.jpg");

        let bad_version = serde_json::to_vec(&json!({
            "schemaVersion": "1",
            "compilerVersion": 1,
            "manifest": { "packageId": "card-library", "version": "1.1.3" },
            "cards": [], "scripts": [], "sets": [], "decks": [],
            "opponents": [], "limits": [], "stories": [], "media": []
        }))
        .unwrap();
        assert!(parse_snapshot_envelope(&bad_version, &pack)
            .unwrap_err()
            .starts_with("BASE_ENVELOPE_INVALID"));

        let missing_cards = serde_json::to_vec(&json!({
            "schemaVersion": 1,
            "compilerVersion": 1,
            "manifest": { "packageId": "card-library", "version": "1.1.3" },
            "cards": null, "scripts": [], "sets": [], "decks": [],
            "opponents": [], "limits": [], "stories": [], "media": []
        }))
        .unwrap();
        assert_eq!(
            parse_snapshot_envelope(&missing_cards, &pack).unwrap_err(),
            "BASE_SIZE_INVALID: cards"
        );
    }

    #[test]
    fn compact_media_store_and_indexed_mod_activation_share_interned_roots_and_mimes() {
        let mut data = Data::default();
        let base_root = PathBuf::from("/tmp/base/card-library");
        data.media.insert_pack_mappings(
            "card-library",
            &base_root,
            vec![
                Mapping {
                    id: "cards/full/1.jpg".into(),
                    path: "cards/1/artwork.jpg".into(),
                    mime: "image/jpeg".into(),
                },
                Mapping {
                    id: "cards/full/2.jpg".into(),
                    path: "cards/2/artwork.jpg".into(),
                    mime: "image/jpeg".into(),
                },
            ],
        );
        assert_eq!(data.media.len(), 2);
        assert_eq!(data.media.roots.len(), 1);
        assert_eq!(data.media.mimes.len(), 1);

        let mod_root = PathBuf::from("/tmp/mods/mod-a");
        data.mods.insert(
            "mod-a".into(),
            (
                mod_root.clone(),
                json!({
                    "media": [
                        { "packageId": "card-library", "id": "cards/full/1.jpg", "path": "media/1.jpg", "mime": "image/jpeg" },
                        { "packageId": "card-library", "id": "cards/full/3.jpg", "path": "media/3.png", "mime": "image/png" }
                    ]
                }),
            ),
        );
        apply_mod_media(
            &mut data,
            vec![
                crate::native_mods::MediaOwner {
                    mod_id: "mod-a".into(),
                    package_id: "card-library".into(),
                    id: "cards/full/1.jpg".into(),
                },
                crate::native_mods::MediaOwner {
                    mod_id: "mod-a".into(),
                    package_id: "card-library".into(),
                    id: "cards/full/3.jpg".into(),
                },
            ],
        )
        .unwrap();
        assert!(data.mods.is_empty());
        assert_eq!(data.media.len(), 3);
        let overridden = data
            .media
            .resolve("card-library", "cards/full/1.jpg")
            .unwrap();
        assert_eq!(overridden.root.as_ref(), mod_root.as_path());
        assert_eq!(overridden.path.as_ref(), "media/1.jpg");
        assert_eq!(overridden.mime.as_ref(), "image/jpeg");
        let untouched = data
            .media
            .resolve("card-library", "cards/full/2.jpg")
            .unwrap();
        assert_eq!(untouched.root.as_ref(), base_root.as_path());
    }

    #[test]
    fn startup_transfer_releases_buffer_immediately_supports_retry_and_locks_after_ready() {
        let root = std::env::temp_dir().join(format!("ascencio-transfer-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(root.join("freeplay")).unwrap();
        let pack_bytes = br#"{"schemaVersion":1,"compilerVersion":1}"#.to_vec();
        fs::write(root.join("freeplay/critical.json"), &pack_bytes).unwrap();
        let pack = PackResource {
            package_id: "freeplay".into(),
            version: "1.0.0".into(),
            path: "freeplay/critical.json".into(),
            bytes: pack_bytes.len() as u64,
            sha256: digest(&pack_bytes),
        };
        let metadata = assemble_metadata_bytes(&root, &[pack.clone()]).unwrap();
        assert_eq!(metadata.len(), metadata.capacity());
        let expected_sha = digest(&metadata);
        let expected_len = metadata.len();

        let state = StartupState::default();
        let session = Arc::new(Session {
            id: uuid::Uuid::new_v4().to_string(),
            cancelled: Arc::new(AtomicBool::new(false)),
            data: Mutex::new(Data {
                metadata: Some(metadata.clone()),
                metadata_bytes: expected_len,
                metadata_sha256: expected_sha,
                maintenance: Some(maintenance::Installed {
                    selected: vec!["freeplay".into()],
                    catalog: vec![],
                    trusted: vec![pack],
                    selection_path: root.join("selection.json"),
                    root: root.clone(),
                }),
                ..Data::default()
            }),
        });
        *state.0.lock().unwrap() = Some(session.clone());

        // HEAD reports length without consuming metadata buffer
        let (head_bytes, head_len) =
            serve_startup_transfer(&session, TransferKind::Metadata, true).unwrap();
        assert!(head_bytes.is_empty());
        assert_eq!(head_len, expected_len);
        assert!(session.data.lock().unwrap().metadata.is_some());

        // First GET moves buffer with zero clone and frees Data.metadata immediately
        let (first_bytes, first_len) =
            serve_startup_transfer(&session, TransferKind::Metadata, false).unwrap();
        assert_eq!(first_len, expected_len);
        assert_eq!(first_bytes, metadata);
        assert!(session.data.lock().unwrap().metadata.is_none());

        // Second GET (dropped-connection retry before READY) reloads exact verified bytes
        let (retry_bytes, retry_len) =
            serve_startup_transfer(&session, TransferKind::Metadata, false).unwrap();
        assert_eq!(retry_len, expected_len);
        assert_eq!(retry_bytes, metadata);

        // Once READY releases transfers, no further reload is permitted
        release_startup_transfers(&state);
        assert_eq!(
            serve_startup_transfer(&session, TransferKind::Metadata, false).unwrap_err(),
            StatusCode::GONE
        );
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn media_revision_matches_read_media_and_refuses_symlink_escape() {
        let root =
            std::env::temp_dir().join(format!("ascencio-media-rev-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&root).unwrap();
        let resolved = ResolvedMedia {
            root: Arc::<Path>::from(root.as_path()),
            path: "card.jpg".into(),
            mime: Arc::<str>::from("image/jpeg"),
        };
        assert_eq!(media_revision(&resolved), None);
        fs::write(root.join("card.jpg"), b"initial-jpeg-bytes").unwrap();
        let rev1 = media_revision(&resolved).expect("revision present");
        let (bytes1, read_rev1) = read_media_with_revision(&resolved).unwrap();
        assert_eq!(bytes1, b"initial-jpeg-bytes");
        assert_eq!(read_rev1.as_deref(), Some(rev1.as_str()));

        // Rewriting with different length/contents changes the revision and preserves parity.
        fs::write(root.join("card.jpg"), b"updated-longer-jpeg-bytes").unwrap();
        let rev2 = media_revision(&resolved).expect("updated revision present");
        let (bytes2, read_rev2) = read_media_with_revision(&resolved).unwrap();
        assert_eq!(bytes2, b"updated-longer-jpeg-bytes");
        assert_eq!(read_rev2.as_deref(), Some(rev2.as_str()));
        assert_ne!(rev1, rev2);

        #[cfg(unix)]
        {
            let outside = std::env::temp_dir()
                .join(format!("ascencio-outside-{}", uuid::Uuid::new_v4()));
            fs::write(&outside, b"secret").unwrap();
            std::os::unix::fs::symlink(&outside, root.join("escape.jpg")).unwrap();
            let escaped = ResolvedMedia {
                root: Arc::<Path>::from(root.as_path()),
                path: "escape.jpg".into(),
                mime: Arc::<str>::from("image/jpeg"),
            };
            assert_eq!(media_revision(&escaped), None);
            assert!(read_media_with_revision(&escaped).is_err());
            let _ = fs::remove_file(outside);
        }
        fs::remove_dir_all(root).unwrap();
    }
}
