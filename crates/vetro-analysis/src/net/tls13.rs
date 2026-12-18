//! TLS 1.3 decryption with secrets found from outside the guest (ADR 0092).
//!
//! The input is what the app's socket carries, in both directions (the
//! records as the guest sends and receives them) and, separately, bytes of
//! the app's memory read from outside. A window of memory is a *candidate*
//! secret; it is accepted only if it authenticates a captured record (the
//! AEAD tag): a wrong guess cannot produce plaintext, so the plaintext is
//! either right or absent, never invented.
//!
//! A candidate is tried in two roles of the key schedule (RFC 8446 §7.1):
//!
//! - **traffic secret** (`[sender]_handshake_traffic_secret` or
//!   `[sender]_application_traffic_secret_0`): it opens a record of one
//!   direction as the first of its epoch (sequence 0). Whether it is a
//!   handshake or an application secret is read from what it decrypts;
//! - **handshake secret**: with the transcript hash of ClientHello and
//!   ServerHello (both in clear on the wire) it gives both handshake traffic
//!   secrets; once the server's Finished is decrypted, the master secret and
//!   both application traffic secrets follow. One value found gives the four
//!   secrets Wireshark wants.
//!
//! What it does not cover yet, stated by [`Tls13Session::unsupported`]:
//! TLS 1.2 and older, HelloRetryRequest, KeyUpdate, 0-RTT data. A connection
//! whose secrets are not found keeps its records undecrypted and says so.

use std::net::SocketAddrV4;

use std::cell::OnceCell;

use aes_gcm::aead::{AeadInPlace, KeyInit};
use aes_gcm::aes::cipher::BlockEncrypt;
use aes_gcm::aes::{Aes128, Aes256};
use aes_gcm::{Aes128Gcm, Aes256Gcm};
use chacha20::ChaCha20;
use chacha20::cipher::{KeyIvInit, StreamCipher, StreamCipherSeek};
use chacha20poly1305::ChaCha20Poly1305;
use hkdf::Hkdf;
use sha2::{Digest, Sha256, Sha384};

use super::tls::{TlsConversation, TlsMessage};

/// A TLS 1.3 cipher suite.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Suite {
    Aes128GcmSha256,
    Aes256GcmSha384,
    Chacha20Poly1305Sha256,
}

impl Suite {
    pub fn from_id(id: u16) -> Option<Suite> {
        match id {
            0x1301 => Some(Suite::Aes128GcmSha256),
            0x1302 => Some(Suite::Aes256GcmSha384),
            0x1303 => Some(Suite::Chacha20Poly1305Sha256),
            _ => None,
        }
    }

    pub fn id(self) -> u16 {
        match self {
            Suite::Aes128GcmSha256 => 0x1301,
            Suite::Aes256GcmSha384 => 0x1302,
            Suite::Chacha20Poly1305Sha256 => 0x1303,
        }
    }

    /// The IANA name.
    pub fn name(self) -> &'static str {
        match self {
            Suite::Aes128GcmSha256 => "TLS_AES_128_GCM_SHA256",
            Suite::Aes256GcmSha384 => "TLS_AES_256_GCM_SHA384",
            Suite::Chacha20Poly1305Sha256 => "TLS_CHACHA20_POLY1305_SHA256",
        }
    }

    /// Length of the hash, and so of every secret.
    pub fn hash_len(self) -> usize {
        match self {
            Suite::Aes256GcmSha384 => 48,
            _ => 32,
        }
    }

    fn key_len(self) -> usize {
        match self {
            Suite::Aes128GcmSha256 => 16,
            _ => 32,
        }
    }

    fn hash(self, data: &[u8]) -> Vec<u8> {
        match self {
            Suite::Aes256GcmSha384 => Sha384::digest(data).to_vec(),
            _ => Sha256::digest(data).to_vec(),
        }
    }

    /// HKDF-Extract.
    fn extract(self, salt: &[u8], ikm: &[u8]) -> Vec<u8> {
        match self {
            Suite::Aes256GcmSha384 => Hkdf::<Sha384>::extract(Some(salt), ikm).0.to_vec(),
            _ => Hkdf::<Sha256>::extract(Some(salt), ikm).0.to_vec(),
        }
    }

    /// HKDF-Expand.
    fn expand(self, prk: &[u8], info: &[u8], len: usize) -> Option<Vec<u8>> {
        let mut out = vec![0u8; len];
        match self {
            Suite::Aes256GcmSha384 => Hkdf::<Sha384>::from_prk(prk).ok()?.expand(info, &mut out).ok()?,
            _ => Hkdf::<Sha256>::from_prk(prk).ok()?.expand(info, &mut out).ok()?,
        }
        Some(out)
    }

    /// HKDF-Expand-Label (RFC 8446 §7.1).
    pub fn expand_label(self, secret: &[u8], label: &str, context: &[u8], len: usize) -> Option<Vec<u8>> {
        let full = format!("tls13 {label}");
        let mut info = Vec::with_capacity(4 + full.len() + context.len());
        info.extend((len as u16).to_be_bytes());
        info.push(full.len() as u8);
        info.extend(full.as_bytes());
        info.push(context.len() as u8);
        info.extend(context);
        self.expand(secret, &info, len)
    }

    /// The record key and IV of a traffic secret (one HMAC key setup for
    /// both).
    fn key_iv(self, secret: &[u8]) -> Option<(Vec<u8>, [u8; 12])> {
        let info = |label: &str, len: usize| {
            let full = format!("tls13 {label}");
            let mut info = Vec::with_capacity(4 + full.len());
            info.extend((len as u16).to_be_bytes());
            info.push(full.len() as u8);
            info.extend(full.as_bytes());
            info.push(0);
            info
        };
        let (ik, ii) = (info("key", self.key_len()), info("iv", 12));
        let mut key = vec![0u8; self.key_len()];
        let mut iv = [0u8; 12];
        match self {
            Suite::Aes256GcmSha384 => {
                let h = Hkdf::<Sha384>::from_prk(secret).ok()?;
                h.expand(&ik, &mut key).ok()?;
                h.expand(&ii, &mut iv).ok()?;
            }
            _ => {
                let h = Hkdf::<Sha256>::from_prk(secret).ok()?;
                h.expand(&ik, &mut key).ok()?;
                h.expand(&ii, &mut iv).ok()?;
            }
        }
        Some((key, iv))
    }

    /// Derive-Secret with the transcript hash already computed.
    fn derive_secret(self, secret: &[u8], label: &str, transcript_hash: &[u8]) -> Option<Vec<u8>> {
        self.expand_label(secret, label, transcript_hash, self.hash_len())
    }
}

/// The record protection of one traffic secret.
enum Aead {
    Aes128(Box<Aes128Gcm>),
    Aes256(Box<Aes256Gcm>),
    Chacha(Box<ChaCha20Poly1305>),
}

/// The bare block or stream cipher, for [`Keys::plausible`].
enum Stream {
    Aes128(Box<Aes128>),
    Aes256(Box<Aes256>),
    Chacha([u8; 32]),
}

struct Keys {
    suite: Suite,
    key: Vec<u8>,
    iv: [u8; 12],
    stream: Stream,
    /// Built on the first record that passes [`Keys::plausible`].
    aead: OnceCell<Option<Aead>>,
}

impl Keys {
    fn new(suite: Suite, secret: &[u8]) -> Option<Keys> {
        let (key, iv) = suite.key_iv(secret)?;
        let stream = match suite {
            Suite::Aes128GcmSha256 => Stream::Aes128(Box::new(Aes128::new_from_slice(&key).ok()?)),
            Suite::Aes256GcmSha384 => Stream::Aes256(Box::new(Aes256::new_from_slice(&key).ok()?)),
            Suite::Chacha20Poly1305Sha256 => Stream::Chacha(key.as_slice().try_into().ok()?),
        };
        Some(Keys { suite, key, iv, stream, aead: OnceCell::new() })
    }

    fn nonce(&self, seq: u64) -> [u8; 12] {
        let mut nonce = self.iv;
        for (n, s) in nonce[4..].iter_mut().zip(seq.to_be_bytes()) {
            *n ^= s;
        }
        nonce
    }

    /// A cheap filter before the tag: the last byte of a TLSInnerPlaintext
    /// is its content type, or zero padding. One cipher block instead of
    /// the whole record; a wrong key passes 4 times in 256.
    fn plausible(&self, seq: u64, r: &Record) -> bool {
        if r.body.len() < 17 {
            return false;
        }
        let last = r.body.len() - 17;
        let nonce = self.nonce(seq);
        let ks = match &self.stream {
            Stream::Aes128(c) => gcm_keystream(|b| c.encrypt_block(b), &nonce, last),
            Stream::Aes256(c) => gcm_keystream(|b| c.encrypt_block(b), &nonce, last),
            Stream::Chacha(key) => {
                let mut c = ChaCha20::new(key.into(), &nonce.into());
                c.seek(64 + last as u64);
                let mut x = [0u8];
                c.apply_keystream(&mut x);
                x[0]
            }
        };
        matches!(r.body[last] ^ ks, 0 | CT_ALERT | CT_HANDSHAKE | CT_APPLICATION_DATA)
    }

    /// Opens a record (RFC 8446 §5.2): `None` if the tag does not match.
    fn open(&self, seq: u64, r: &Record) -> Option<Inner> {
        if !self.plausible(seq, r) {
            return None;
        }
        let aead = self
            .aead
            .get_or_init(|| {
                Some(match self.suite {
                    Suite::Aes128GcmSha256 => {
                        Aead::Aes128(Box::new(Aes128Gcm::new_from_slice(&self.key).ok()?))
                    }
                    Suite::Aes256GcmSha384 => {
                        Aead::Aes256(Box::new(Aes256Gcm::new_from_slice(&self.key).ok()?))
                    }
                    Suite::Chacha20Poly1305Sha256 => {
                        Aead::Chacha(Box::new(ChaCha20Poly1305::new_from_slice(&self.key).ok()?))
                    }
                })
            })
            .as_ref()?;
        let nonce = self.nonce(seq);
        let (ct, tag) = r.body.split_at(r.body.len() - 16);
        let mut buf = ct.to_vec();
        let nonce = aes_gcm::Nonce::from_slice(&nonce);
        let tag = aes_gcm::Tag::from_slice(tag);
        let ok = match aead {
            Aead::Aes128(a) => a.decrypt_in_place_detached(nonce, &r.header, &mut buf, tag).is_ok(),
            Aead::Aes256(a) => a.decrypt_in_place_detached(nonce, &r.header, &mut buf, tag).is_ok(),
            Aead::Chacha(a) => a.decrypt_in_place_detached(nonce, &r.header, &mut buf, tag).is_ok(),
        };
        if !ok {
            return None;
        }
        // TLSInnerPlaintext: content, type, zero padding.
        while buf.last() == Some(&0) {
            buf.pop();
        }
        let ctype = buf.pop()?;
        Some(Inner { ctype, data: buf })
    }
}

/// The GCM keystream byte at offset `at` of the plaintext (the counter
/// starts at 2: block 1 masks the tag).
fn gcm_keystream(encrypt: impl Fn(&mut aes_gcm::aes::Block), nonce: &[u8; 12], at: usize) -> u8 {
    let mut b = aes_gcm::aes::Block::default();
    b[..12].copy_from_slice(nonce);
    b[12..].copy_from_slice(&(2 + (at / 16) as u32).to_be_bytes());
    encrypt(&mut b);
    b[at % 16]
}

/// An encrypted record (outer type `application_data`).
struct Record {
    /// Guest time when its last byte went through the socket.
    at_us: u64,
    /// Arrival order across both directions.
    order: u64,
    header: [u8; 5],
    body: Vec<u8>,
}

/// A decrypted record.
#[derive(Clone, Debug, PartialEq, Eq)]
struct Inner {
    ctype: u8,
    data: Vec<u8>,
}

const CT_CHANGE_CIPHER_SPEC: u8 = 20;
const CT_ALERT: u8 = 21;
const CT_HANDSHAKE: u8 = 22;
const CT_APPLICATION_DATA: u8 = 23;

/// The keys of one epoch of one direction, with the role in the key log.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Label {
    ClientHandshake,
    ServerHandshake,
    Client0,
    Server0,
}

impl Label {
    /// The NSS key log label (what Wireshark reads).
    pub fn keylog(self) -> &'static str {
        match self {
            Label::ClientHandshake => "CLIENT_HANDSHAKE_TRAFFIC_SECRET",
            Label::ServerHandshake => "SERVER_HANDSHAKE_TRAFFIC_SECRET",
            Label::Client0 => "CLIENT_TRAFFIC_SECRET_0",
            Label::Server0 => "SERVER_TRAFFIC_SECRET_0",
        }
    }

    fn for_side(to_server: bool, handshake: bool) -> Label {
        match (to_server, handshake) {
            (true, true) => Label::ClientHandshake,
            (false, true) => Label::ServerHandshake,
            (true, false) => Label::Client0,
            (false, false) => Label::Server0,
        }
    }
}

struct Epoch {
    label: Label,
    secret: Vec<u8>,
    keys: Keys,
    /// Index of its first record, once a record has proved it.
    start: Option<usize>,
    /// Next record it is expected to open.
    next: usize,
}

/// One direction of the connection.
#[derive(Default)]
struct Side {
    /// Bytes of an incomplete record.
    pending: Vec<u8>,
    /// Handshake messages in clear (before encryption), concatenated.
    clear_handshake: Vec<u8>,
    records: Vec<Record>,
    plain: Vec<Option<Inner>>,
    epochs: Vec<Epoch>,
    /// Not a TLS stream (or a framing error): nothing more is parsed.
    broken: bool,
}

impl Side {
    fn undecrypted(&self) -> impl Iterator<Item = usize> + '_ {
        self.plain.iter().enumerate().filter(|(_, p)| p.is_none()).map(|(i, _)| i)
    }

    /// The last record could not be opened yet.
    fn behind(&self) -> bool {
        matches!(self.plain.last(), Some(None))
    }

    /// Opens what the epochs can open: each epoch continues where it
    /// stopped; an epoch with no record yet tries the first unopened ones.
    /// Returns the indices opened.
    fn advance(&mut self) -> Vec<usize> {
        let mut opened = Vec::new();
        loop {
            let mut progress = false;
            for e in &mut self.epochs {
                match e.start {
                    Some(start) => {
                        while e.next < self.records.len() && self.plain[e.next].is_none() {
                            let Some(inner) = e.keys.open((e.next - start) as u64, &self.records[e.next])
                            else {
                                break;
                            };
                            self.plain[e.next] = Some(inner);
                            opened.push(e.next);
                            e.next += 1;
                            progress = true;
                        }
                    }
                    None => {
                        let first = self.plain.iter().position(Option::is_none);
                        if let Some(i) = first {
                            for j in i..self.records.len().min(i + MAX_TRIAL_RECORDS) {
                                if self.plain[j].is_some() {
                                    continue;
                                }
                                if let Some(inner) = e.keys.open(0, &self.records[j]) {
                                    self.plain[j] = Some(inner);
                                    opened.push(j);
                                    e.start = Some(j);
                                    e.next = j + 1;
                                    progress = true;
                                    break;
                                }
                            }
                        }
                    }
                }
            }
            if !progress {
                return opened;
            }
        }
    }
}

/// How many unopened records of a direction a candidate is tried on.
const MAX_TRIAL_RECORDS: usize = 8;

/// The negotiated version, from the ServerHello.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Version {
    Unknown,
    Tls13,
    /// TLS 1.2 or older (the `legacy_version` of the ServerHello).
    Older(u16),
    HelloRetry,
}

/// The `random` of a HelloRetryRequest (RFC 8446 §4.1.3).
const HRR_RANDOM: [u8; 32] = [
    0xcf, 0x21, 0xad, 0x74, 0xe5, 0x9a, 0x61, 0x11, 0xbe, 0x1d, 0x8c, 0x02, 0x1e, 0x65, 0xb8, 0x91, 0xc2,
    0xa2, 0x11, 0x16, 0x7a, 0xbb, 0x8c, 0x5e, 0x07, 0x9e, 0x09, 0xe2, 0xc8, 0xa8, 0x33, 0x9c,
];

/// Counters of a memory search.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct SearchStats {
    /// Bytes of memory looked at.
    pub bytes: u64,
    /// Windows that passed the entropy filter and were tried as secrets.
    pub candidates: u64,
    /// Secrets accepted.
    pub found: u32,
}

/// A TLS connection seen from one end, decrypted as far as the secrets allow.
#[derive(Default)]
pub struct Tls13Session {
    client: Side,
    server: Side,
    order: u64,
    client_hello: Option<Vec<u8>>,
    server_hello: Option<Vec<u8>>,
    pub client_random: Option<[u8; 32]>,
    pub suite: Option<Suite>,
    suite_id: Option<u16>,
    version: Option<Version>,
    /// Transcript hash of ClientHello..ServerHello.
    hello_hash: Option<Vec<u8>>,
    handshake_secret: Option<Vec<u8>>,
    /// The server's decrypted handshake messages (EncryptedExtensions to
    /// Finished), for the application secrets.
    server_handshake: Vec<u8>,
    application_derived: bool,
    key_update: bool,
}

impl Tls13Session {
    pub fn new() -> Self {
        Self::default()
    }

    fn side(&mut self, to_server: bool) -> &mut Side {
        if to_server { &mut self.client } else { &mut self.server }
    }

    /// Bytes through the socket: `to_server` from the client. Returns how
    /// many new encrypted records could not be opened with the secrets known.
    pub fn push(&mut self, to_server: bool, at_us: u64, data: &[u8]) -> usize {
        let mut fresh = 0;
        {
            let side = self.side(to_server);
            if side.broken {
                return 0;
            }
            side.pending.extend_from_slice(data);
        }
        loop {
            let side = self.side(to_server);
            if side.pending.len() < 5 {
                break;
            }
            let ctype = side.pending[0];
            let len = usize::from(u16::from_be_bytes([side.pending[3], side.pending[4]]));
            if !(CT_CHANGE_CIPHER_SPEC..=CT_APPLICATION_DATA).contains(&ctype)
                || side.pending[1] != 3
                || len > (1 << 14) + 256
            {
                side.broken = true;
                side.pending.clear();
                break;
            }
            if side.pending.len() < 5 + len {
                break;
            }
            let rec: Vec<u8> = side.pending.drain(..5 + len).collect();
            match ctype {
                CT_HANDSHAKE if side.records.is_empty() => {
                    side.clear_handshake.extend_from_slice(&rec[5..]);
                    self.hellos();
                }
                CT_APPLICATION_DATA => {
                    self.order += 1;
                    let order = self.order;
                    let side = self.side(to_server);
                    side.records.push(Record {
                        at_us,
                        order,
                        header: rec[..5].try_into().unwrap_or_default(),
                        body: rec[5..].to_vec(),
                    });
                    side.plain.push(None);
                    fresh += 1;
                }
                // ChangeCipherSpec (compatibility mode), clear alerts.
                _ => {}
            }
        }
        if fresh > 0 {
            self.advance();
        }
        let side = self.side(to_server);
        side.plain.iter().rev().take(fresh).filter(|p| p.is_none()).count()
    }

    /// Reads the ClientHello and the ServerHello once complete.
    fn hellos(&mut self) {
        if self.client_hello.is_none()
            && let Some(m) = first_message(&self.client.clear_handshake, 1)
            && m.len() >= 38
        {
            let mut r = [0u8; 32];
            r.copy_from_slice(&m[6..38]);
            self.client_random = Some(r);
            self.client_hello = Some(m.to_vec());
        }
        if self.server_hello.is_none()
            && let Some(m) = first_message(&self.server.clear_handshake, 2)
        {
            let sh = parse_server_hello(m);
            self.server_hello = Some(m.to_vec());
            match sh {
                Some((random, suite, selected)) => {
                    self.suite_id = Some(suite);
                    self.version = Some(if random == HRR_RANDOM {
                        Version::HelloRetry
                    } else if selected == Some(0x0304) {
                        Version::Tls13
                    } else {
                        Version::Older(u16::from_be_bytes([m[4], m[5]]))
                    });
                    if self.version == Some(Version::Tls13) {
                        self.suite = Suite::from_id(suite);
                    }
                }
                None => self.version = Some(Version::Unknown),
            }
        }
        if self.hello_hash.is_none()
            && let (Some(s), Some(ch), Some(sh)) = (self.suite, &self.client_hello, &self.server_hello)
        {
            let mut t = ch.clone();
            t.extend_from_slice(sh);
            self.hello_hash = Some(s.hash(&t));
        }
    }

    /// Why this connection cannot be decrypted by this code, if so.
    pub fn unsupported(&self) -> Option<String> {
        if self.client.broken || self.server.broken {
            return Some("not a TLS stream".into());
        }
        match self.version {
            Some(Version::Older(v)) => Some(format!("TLS version {v:#06x} (only TLS 1.3 is supported)")),
            Some(Version::HelloRetry) => Some("HelloRetryRequest (not supported yet)".into()),
            Some(Version::Unknown) => Some("unreadable ServerHello".into()),
            Some(Version::Tls13) if self.suite.is_none() => {
                Some(format!("cipher suite {:#06x} not supported", self.suite_id.unwrap_or(0)))
            }
            _ if self.key_update => Some("KeyUpdate (records after it are not followed)".into()),
            _ => None,
        }
    }

    /// There are encrypted records that the secrets known cannot open, at
    /// the end of one direction: a memory search may help.
    pub fn wants_secrets(&self) -> bool {
        self.suite.is_some() && self.unsupported().is_none() && (self.client.behind() || self.server.behind())
    }

    fn advance(&mut self) {
        loop {
            let opened = self.server.advance();
            let mut progress = !opened.is_empty();
            for i in opened {
                let from_handshake_epoch = self.server.epochs.iter().any(|e| {
                    e.label == Label::ServerHandshake && e.start.is_some_and(|s| s <= i) && e.next > i
                });
                if let Some(inner) = &self.server.plain[i] {
                    if inner.ctype == CT_HANDSHAKE && from_handshake_epoch {
                        self.server_handshake.extend_from_slice(&inner.data);
                    }
                    if inner.ctype == CT_HANDSHAKE && has_message(&inner.data, 24) && !from_handshake_epoch {
                        self.key_update = true;
                    }
                }
            }
            if self.derive_application() {
                progress = true;
            }
            for i in self.client.advance() {
                progress = true;
                if let Some(inner) = &self.client.plain[i]
                    && inner.ctype == CT_HANDSHAKE
                    && has_message(&inner.data, 24)
                {
                    self.key_update = true;
                }
            }
            if !progress {
                return;
            }
        }
    }

    /// With the handshake secret and the server's Finished: the master
    /// secret and both application traffic secrets.
    fn derive_application(&mut self) -> bool {
        if self.application_derived {
            return false;
        }
        let (Some(s), Some(hs), Some(ch), Some(sh)) =
            (self.suite, &self.handshake_secret, &self.client_hello, &self.server_hello)
        else {
            return false;
        };
        let Some(fin_end) = message_end(&self.server_handshake, 20) else { return false };
        let mut t = ch.clone();
        t.extend_from_slice(sh);
        t.extend_from_slice(&self.server_handshake[..fin_end]);
        let th = s.hash(&t);
        let Some(derived) = s.derive_secret(hs, "derived", &s.hash(&[])) else { return false };
        let master = s.extract(&derived, &vec![0u8; s.hash_len()]);
        self.application_derived = true;
        for (to_server, label) in [(true, "c ap traffic"), (false, "s ap traffic")] {
            if let Some(secret) = s.derive_secret(&master, label, &th) {
                self.add_epoch(to_server, Label::for_side(to_server, false), secret, None);
            }
        }
        true
    }

    fn add_epoch(&mut self, to_server: bool, label: Label, secret: Vec<u8>, start: Option<usize>) {
        let Some(suite) = self.suite else { return };
        let side = self.side(to_server);
        if side.epochs.iter().any(|e| e.secret == secret) {
            return;
        }
        let Some(keys) = Keys::new(suite, &secret) else { return };
        let next = start.map_or(0, |s| s + 1);
        side.epochs.push(Epoch { label, secret, keys, start, next });
    }

    /// Tries a candidate secret (see the module): true if accepted.
    pub fn try_secret(&mut self, candidate: &[u8]) -> bool {
        let Some(suite) = self.suite else { return false };
        if candidate.len() != suite.hash_len() {
            return false;
        }
        // As a traffic secret of either direction.
        if let Some(keys) = Keys::new(suite, candidate) {
            for to_server in [false, true] {
                let side = self.side(to_server);
                if side.epochs.iter().any(|e| e.secret == candidate) {
                    continue;
                }
                let trial: Vec<usize> = side.undecrypted().take(MAX_TRIAL_RECORDS).collect();
                for i in trial {
                    let side = self.side(to_server);
                    if let Some(inner) = keys.open(0, &side.records[i]) {
                        let handshake = inner.ctype == CT_HANDSHAKE
                            && matches!(inner.data.first(), Some(8 | 11 | 13 | 15 | 20));
                        side.plain[i] = Some(inner);
                        let label = Label::for_side(to_server, handshake);
                        self.add_epoch(to_server, label, candidate.to_vec(), Some(i));
                        if label == Label::ServerHandshake
                            && let Some(inner) = &self.server.plain[i]
                        {
                            self.server_handshake.extend_from_slice(&inner.data);
                        }
                        self.advance();
                        return true;
                    }
                }
            }
        }
        // As the handshake secret: proved by the server's first encrypted
        // record (EncryptedExtensions). Not once the server's application
        // data is readable: the handshake records would add nothing to the
        // plaintext, and this role doubles a candidate's cost.
        if self.handshake_secret.is_none()
            && !self.server.epochs.iter().any(|e| e.label == Label::Server0)
            && let Some(th) = self.hello_hash.clone()
            && self.server.plain.first().is_some_and(Option::is_none)
            && let Some(first) = Some(0)
            && let Some(s_hs) = suite.derive_secret(candidate, "s hs traffic", &th)
            && let Some(keys) = Keys::new(suite, &s_hs)
            && let Some(inner) = keys.open(0, &self.server.records[first])
            && !self.server.epochs.iter().any(|e| e.label == Label::ServerHandshake)
        {
            self.server.plain[first] = Some(inner.clone());
            self.server_handshake.extend_from_slice(&inner.data);
            self.handshake_secret = Some(candidate.to_vec());
            self.add_epoch(false, Label::ServerHandshake, s_hs, Some(first));
            if let Some(c_hs) = suite.derive_secret(candidate, "c hs traffic", &th) {
                self.add_epoch(true, Label::ClientHandshake, c_hs, None);
            }
            self.advance();
            return true;
        }
        false
    }

    /// Searches a block of memory for secrets: every byte offset whose
    /// window (the hash length) looks random enough is a candidate, the
    /// 8-byte aligned ones first (where structures keep them). Stops when
    /// nothing more is wanted. `mem` should start at an aligned address.
    pub fn search(&mut self, mem: &[u8], stats: &mut SearchStats) -> bool {
        stats.bytes += mem.len() as u64;
        let aligned = self.search_pass(mem, stats, true);
        let rest = self.wants_secrets() && self.search_pass(mem, stats, false);
        aligned || rest
    }

    /// One of the two passes of [`Tls13Session::search`]: the 8-byte
    /// aligned offsets, or the others (for a caller that searches all its
    /// memory aligned first).
    pub fn search_offsets(&mut self, mem: &[u8], stats: &mut SearchStats, aligned: bool) -> bool {
        stats.bytes += mem.len() as u64;
        self.search_pass(mem, stats, aligned)
    }

    fn search_pass(&mut self, mem: &[u8], stats: &mut SearchStats, aligned: bool) -> bool {
        let Some(suite) = self.suite else { return false };
        let w = suite.hash_len();
        if mem.len() < w || !self.wants_secrets() {
            return false;
        }
        // 32 random bytes have ~30 distinct values (48: ~44); the chance of
        // a random secret falling under these limits is about 1e-6.
        let min_distinct = if w == 32 { 22 } else { 32 };
        let mut counts = [0u16; 256];
        let mut distinct = 0u32;
        for &b in &mem[..w] {
            if counts[usize::from(b)] == 0 {
                distinct += 1;
            }
            counts[usize::from(b)] += 1;
        }
        let mut found = false;
        let mut o = 0;
        loop {
            if distinct >= min_distinct && (o % 8 == 0) == aligned {
                stats.candidates += 1;
                if self.try_secret(&mem[o..o + w]) {
                    stats.found += 1;
                    found = true;
                    if !self.wants_secrets() {
                        return true;
                    }
                }
            }
            if o + w >= mem.len() {
                return found;
            }
            let out = usize::from(mem[o]);
            counts[out] -= 1;
            if counts[out] == 0 {
                distinct -= 1;
            }
            let inn = usize::from(mem[o + w]);
            if counts[inn] == 0 {
                distinct += 1;
            }
            counts[inn] += 1;
            o += 1;
        }
    }

    /// The secrets found, as an NSS key log (`SSLKEYLOGFILE`), for
    /// Wireshark.
    pub fn keylog(&self) -> String {
        let Some(cr) = self.client_random else { return String::new() };
        let cr = hex(&cr);
        let mut out = String::new();
        for label in [Label::ClientHandshake, Label::ServerHandshake, Label::Client0, Label::Server0] {
            for side in [&self.client, &self.server] {
                for e in side.epochs.iter().filter(|e| e.label == label) {
                    out.push_str(&format!("{} {cr} {}\n", label.keylog(), hex(&e.secret)));
                }
            }
        }
        out
    }

    /// The labels of the secrets known.
    pub fn labels(&self) -> Vec<Label> {
        self.client.epochs.iter().chain(&self.server.epochs).map(|e| e.label).collect()
    }

    /// (records opened, encrypted records) in both directions.
    pub fn counts(&self) -> (usize, usize) {
        let opened = self.client.plain.iter().chain(&self.server.plain).filter(|p| p.is_some()).count();
        (opened, self.client.records.len() + self.server.records.len())
    }

    /// The application data, in the order it went through the socket.
    pub fn messages(&self) -> Vec<TlsMessage> {
        let mut v: Vec<(u64, TlsMessage)> = Vec::new();
        for (to_server, side) in [(true, &self.client), (false, &self.server)] {
            for (r, p) in side.records.iter().zip(&side.plain) {
                if let Some(inner) = p
                    && inner.ctype == CT_APPLICATION_DATA
                    && !inner.data.is_empty()
                {
                    v.push((r.order, TlsMessage { at_us: r.at_us, to_server, data: inner.data.clone() }));
                }
            }
        }
        v.sort_by_key(|m| m.0);
        v.into_iter().map(|m| m.1).collect()
    }

    /// The decrypted alerts (level, description), both directions.
    pub fn alerts(&self) -> Vec<(bool, u8, u8)> {
        let mut out = Vec::new();
        for (to_server, side) in [(true, &self.client), (false, &self.server)] {
            for inner in side.plain.iter().flatten() {
                if inner.ctype == CT_ALERT && inner.data.len() == 2 {
                    out.push((to_server, inner.data[0], inner.data[1]));
                }
            }
        }
        out
    }

    /// The server name of the ClientHello (SNI).
    pub fn server_name(&self) -> Option<String> {
        let ch = self.client_hello.as_ref()?;
        let mut rec = vec![CT_HANDSHAKE, 3, 1];
        rec.extend((ch.len() as u16).to_be_bytes());
        rec.extend(ch);
        super::inspector::tls_sni(&rec)
    }

    /// As a conversation for the inspector and the HAR.
    pub fn conversation(&self, client: SocketAddrV4, server: SocketAddrV4, who: Party) -> TlsConversation {
        TlsConversation {
            client,
            server,
            host: self.server_name(),
            pid: who.pid,
            tid: who.tid,
            process: who.process,
            package: who.package,
            library: who.library,
            messages: self.messages(),
        }
    }
}

/// Who owns the connection (for [`Tls13Session::conversation`]).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Party {
    pub pid: i32,
    pub tid: i32,
    pub process: String,
    pub package: Option<String>,
    pub library: String,
}

/// The first handshake message, if complete and of type `kind`.
fn first_message(hs: &[u8], kind: u8) -> Option<&[u8]> {
    if hs.len() < 4 || hs[0] != kind {
        return None;
    }
    let len = (usize::from(hs[1]) << 16) | (usize::from(hs[2]) << 8) | usize::from(hs[3]);
    hs.get(..4 + len)
}

/// Iterates the handshake messages: (type, end offset).
fn messages(hs: &[u8]) -> impl Iterator<Item = (u8, usize)> + '_ {
    let mut at = 0usize;
    std::iter::from_fn(move || {
        let h = hs.get(at..at + 4)?;
        let len = (usize::from(h[1]) << 16) | (usize::from(h[2]) << 8) | usize::from(h[3]);
        let end = at + 4 + len;
        if end > hs.len() {
            return None;
        }
        at = end;
        Some((h[0], end))
    })
}

fn message_end(hs: &[u8], kind: u8) -> Option<usize> {
    messages(hs).find(|m| m.0 == kind).map(|m| m.1)
}

fn has_message(hs: &[u8], kind: u8) -> bool {
    messages(hs).any(|m| m.0 == kind)
}

/// ServerHello: (random, cipher suite, supported_versions).
fn parse_server_hello(m: &[u8]) -> Option<([u8; 32], u16, Option<u16>)> {
    let b = m.get(4..)?;
    let random: [u8; 32] = b.get(2..34)?.try_into().ok()?;
    let sid = usize::from(*b.get(34)?);
    let mut at = 35 + sid;
    let suite = u16::from_be_bytes(b.get(at..at + 2)?.try_into().ok()?);
    at += 3; // suite and compression
    let mut selected = None;
    if let Some(l) = b.get(at..at + 2) {
        let end = (at + 2 + usize::from(u16::from_be_bytes([l[0], l[1]]))).min(b.len());
        at += 2;
        while at + 4 <= end {
            let kind = u16::from_be_bytes([b[at], b[at + 1]]);
            let len = usize::from(u16::from_be_bytes([b[at + 2], b[at + 3]]));
            let data = b.get(at + 4..at + 4 + len)?;
            if kind == 43 && len == 2 {
                selected = Some(u16::from_be_bytes([data[0], data[1]]));
            }
            at += 4 + len;
        }
    }
    Some((random, suite, selected))
}

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// RFC 8448 §3 (Simple 1-RTT Handshake), extracted from the RFC text.
    fn rfc8448(name: &str) -> Vec<u8> {
        let text = include_str!("testdata/rfc8448-1rtt.txt");
        let line = text
            .lines()
            .find_map(|l| l.strip_prefix(name).and_then(|r| r.strip_prefix(' ')))
            .unwrap_or_else(|| panic!("{name} in the fixture"));
        (0..line.len()).step_by(2).map(|i| u8::from_str_radix(&line[i..i + 2], 16).unwrap()).collect()
    }

    /// The RFC 8448 connection through a session, in wire order. `upto`
    /// limits the records pushed (to stop mid-way).
    fn session(upto: usize) -> Tls13Session {
        let mut s = Tls13Session::new();
        let flow = [
            (true, "client_hello_record"),
            (false, "server_hello_record"),
            (false, "server_handshake_record"),
            (true, "client_finished_record"),
            (false, "server_ticket_record"),
            (true, "client_app_record"),
            (false, "server_app_record"),
            (true, "client_alert_record"),
            (false, "server_alert_record"),
        ];
        for (i, (to_server, name)) in flow.iter().take(upto).enumerate() {
            s.push(*to_server, 100 * i as u64, &rfc8448(name));
        }
        s
    }

    /// Pseudo-random filler (xorshift): memory around the secret.
    fn noise(n: usize, mut x: u64) -> Vec<u8> {
        (0..n)
            .map(|_| {
                x ^= x << 13;
                x ^= x >> 7;
                x ^= x << 17;
                x as u8
            })
            .collect()
    }

    #[test]
    fn hellos_are_read_from_the_clear_records() {
        let s = session(2);
        assert_eq!(s.suite, Some(Suite::Aes128GcmSha256));
        assert_eq!(s.client_random.unwrap()[..4], [0xcb, 0x34, 0xec, 0xb1]);
        assert_eq!(s.unsupported(), None);
        assert_eq!(s.server_name().as_deref(), Some("server"));
        // The RFC's ClientHello..ServerHello hash (derive "c hs traffic").
        assert_eq!(
            hex(s.hello_hash.as_ref().unwrap()),
            "860c06edc07858ee8e78f0e7428c58edd6b43f2ca3e6e95f02ed063cf0e1cad8"
        );
    }

    #[test]
    fn key_schedule_matches_rfc_8448() {
        let s = Suite::Aes128GcmSha256;
        let hs = rfc8448("handshake_secret");
        let th = session(2).hello_hash.unwrap();
        assert_eq!(
            s.derive_secret(&hs, "c hs traffic", &th).unwrap(),
            rfc8448("client_handshake_traffic_secret")
        );
        assert_eq!(
            s.derive_secret(&hs, "s hs traffic", &th).unwrap(),
            rfc8448("server_handshake_traffic_secret")
        );
    }

    #[test]
    fn handshake_secret_gives_every_record() {
        let mut s = session(9);
        assert_eq!(s.counts(), (0, 7));
        assert!(s.wants_secrets());
        assert!(!s.try_secret(&[7u8; 32]), "a wrong secret opens nothing");
        assert!(s.try_secret(&rfc8448("handshake_secret")));
        assert_eq!(s.counts(), (7, 7), "every encrypted record of both directions");
        assert!(!s.wants_secrets());
        let m = s.messages();
        assert_eq!(m.len(), 2);
        assert!(m[0].to_server && !m[1].to_server);
        assert_eq!(m[0].data, rfc8448("client_app_payload"));
        assert_eq!(m[1].data, rfc8448("server_app_payload"));
        assert_eq!(s.alerts(), vec![(true, 1, 0), (false, 1, 0)], "close_notify both ways");
        // The application secrets the RFC derives, in the key log.
        let log = s.keylog();
        let cr = hex(&s.client_random.unwrap());
        for (label, name) in [
            ("CLIENT_HANDSHAKE_TRAFFIC_SECRET", "client_handshake_traffic_secret"),
            ("SERVER_HANDSHAKE_TRAFFIC_SECRET", "server_handshake_traffic_secret"),
            ("CLIENT_TRAFFIC_SECRET_0", "client_traffic_secret_0"),
            ("SERVER_TRAFFIC_SECRET_0", "server_traffic_secret_0"),
        ] {
            let line = format!("{label} {cr} {}", hex(&rfc8448(name)));
            assert!(log.lines().any(|l| l == line), "{line}\n{log}");
        }
        assert_eq!(log.lines().count(), 4);
    }

    #[test]
    fn application_secrets_alone_give_the_application_data() {
        let mut s = session(9);
        assert!(s.try_secret(&rfc8448("server_traffic_secret_0")));
        assert!(s.try_secret(&rfc8448("client_traffic_secret_0")));
        // The handshake records stay closed, the data is all there.
        assert_eq!(s.counts(), (5, 7));
        assert_eq!(s.labels(), vec![Label::Client0, Label::Server0]);
        let m = s.messages();
        assert_eq!(
            m.iter().map(|m| m.data.clone()).collect::<Vec<_>>(),
            [rfc8448("client_app_payload"), rfc8448("server_app_payload")]
        );
        assert!(!s.wants_secrets(), "the last records of both directions are open");
    }

    #[test]
    fn handshake_traffic_secret_is_labelled_as_such() {
        let mut s = session(3);
        assert!(s.try_secret(&rfc8448("server_handshake_traffic_secret")));
        assert_eq!(s.labels(), vec![Label::ServerHandshake]);
    }

    #[test]
    fn records_split_across_reads_and_secrets_found_early() {
        // The secret is known before the data arrives (found at the first
        // encrypted record); the rest is pushed a few bytes at a time.
        let mut s = session(3);
        assert!(s.try_secret(&rfc8448("handshake_secret")));
        let rest = [
            (true, "client_finished_record"),
            (false, "server_ticket_record"),
            (true, "client_app_record"),
            (false, "server_app_record"),
        ];
        for (to_server, name) in rest {
            for c in rfc8448(name).chunks(7) {
                assert_eq!(s.push(to_server, 0, c), 0, "{name}: opened as it completes");
            }
        }
        assert_eq!(s.messages().len(), 2);
        assert_eq!(s.counts(), (5, 5));
    }

    #[test]
    fn the_secret_is_found_in_memory() {
        // The handshake secret buried in 32 KiB of random-looking memory,
        // at an odd offset: the aligned pass misses it, the second finds it.
        let mut mem = noise(32 << 10, 0x9e37_79b9_7f4a_7c15);
        let secret = rfc8448("handshake_secret");
        mem[20_001..20_033].copy_from_slice(&secret);
        let mut s = session(9);
        let mut st = SearchStats::default();
        assert!(s.search(&mem, &mut st));
        assert_eq!(st.found, 1);
        assert!(st.candidates > 4096 + 17_000, "{st:?}");
        assert_eq!(s.counts(), (7, 7));
        assert_eq!(s.messages()[1].data, rfc8448("server_app_payload"));
    }

    #[test]
    fn low_entropy_memory_is_not_tried() {
        let mut mem = vec![0u8; 64 << 10];
        for (i, b) in mem.iter_mut().enumerate() {
            *b = b"pointer\0\0\0\x7f\0\0text text"[i % 18];
        }
        let mut s = session(9);
        let mut st = SearchStats::default();
        assert!(!s.search(&mem, &mut st));
        assert_eq!(st.candidates, 0);
        assert!(s.wants_secrets());
        assert_eq!(s.counts(), (0, 7));
    }

    #[test]
    fn what_is_not_supported_says_so() {
        // TLS 1.2: a ServerHello without supported_versions.
        let mut s = Tls13Session::new();
        s.push(true, 0, &rfc8448("client_hello_record"));
        let mut sh = rfc8448("server_hello_record");
        // Cut the extensions block (supported_versions and key_share).
        sh.truncate(5 + 4 + 2 + 32 + 1 + 2 + 1);
        let body = (sh.len() - 5) as u16;
        sh[3..5].copy_from_slice(&body.to_be_bytes());
        let hs = (sh.len() - 9) as u32;
        sh[6..9].copy_from_slice(&hs.to_be_bytes()[1..]);
        s.push(false, 0, &sh);
        assert_eq!(s.unsupported().as_deref(), Some("TLS version 0x0303 (only TLS 1.3 is supported)"));
        assert!(!s.wants_secrets());
        // Something that is not TLS at all.
        let mut s = Tls13Session::new();
        s.push(true, 0, b"GET / HTTP/1.1\r\n\r\n");
        assert_eq!(s.unsupported().as_deref(), Some("not a TLS stream"));
    }

    /// Every suite: a record sealed by the AEAD itself (at a sequence
    /// number other than 0, of every length around a block boundary) is
    /// opened, and [`Keys::plausible`] agrees with the tag.
    #[test]
    fn every_suite_opens_what_its_aead_seals() {
        for suite in [Suite::Aes128GcmSha256, Suite::Aes256GcmSha384, Suite::Chacha20Poly1305Sha256] {
            let secret = noise(suite.hash_len(), 7);
            let k = Keys::new(suite, &secret).unwrap();
            for len in (0..40).chain([100, 1000]) {
                let mut inner = noise(len, len as u64 + 1);
                inner.push(CT_APPLICATION_DATA);
                let header = [CT_APPLICATION_DATA, 3, 3, 0, (inner.len() + 16) as u8];
                let nonce = k.nonce(5);
                let nonce = aes_gcm::Nonce::from_slice(&nonce);
                let mut buf = inner.clone();
                let tag = match suite {
                    Suite::Aes128GcmSha256 => Aes128Gcm::new_from_slice(&k.key)
                        .unwrap()
                        .encrypt_in_place_detached(nonce, &header, &mut buf),
                    Suite::Aes256GcmSha384 => Aes256Gcm::new_from_slice(&k.key)
                        .unwrap()
                        .encrypt_in_place_detached(nonce, &header, &mut buf),
                    Suite::Chacha20Poly1305Sha256 => ChaCha20Poly1305::new_from_slice(&k.key)
                        .unwrap()
                        .encrypt_in_place_detached(nonce, &header, &mut buf),
                }
                .unwrap();
                buf.extend_from_slice(&tag);
                let r = Record { at_us: 0, order: 0, header, body: buf };
                assert!(k.plausible(5, &r), "{suite:?} {len}");
                let got = k.open(5, &r).unwrap_or_else(|| panic!("{suite:?} {len}"));
                assert_eq!((got.ctype, got.data.len()), (CT_APPLICATION_DATA, len));
                assert!(k.open(4, &r).is_none(), "wrong sequence number");
            }
        }
    }

    #[test]
    fn conversation_for_the_inspector() {
        let mut s = session(9);
        assert!(s.try_secret(&rfc8448("handshake_secret")));
        let c = s.conversation(
            "10.0.2.15:40000".parse().unwrap(),
            "93.184.215.14:443".parse().unwrap(),
            Party { pid: 7, tid: 7, process: "client".into(), package: None, library: "memory".into() },
        );
        assert_eq!(c.host.as_deref(), Some("server"));
        assert_eq!(c.messages.len(), 2);
    }
}
