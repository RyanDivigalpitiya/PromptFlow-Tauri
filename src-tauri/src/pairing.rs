//! The pairing code (Phase 8.2, design D8.5–D8.6): how the Mac hands the iPad its hub — the
//! URL, the hub's identity, the bearer and the Cloudflare Access pair — as ONE string the
//! user copies on the Mac and pastes on the iPad. Pure: no store, no network, no keychain,
//! no clock (the caller stamps `t`). `encode` applies no policy (a test or the playground
//! can make any code); `url_policy`, `keychain::check_url` and `may_issue` are what the Mac
//! and the iPad apply around it (`sync::pairing_code_for`, `sync::pair_with`).
//!
//! **v1, byte for byte:** `pfpair1-` + lowercase, unpadded RFC 4648 base32 of
//! `json ‖ SHA-256("pfpair1\0" ‖ json)[0..5]`, where `json` is `Payload` serialized compactly
//! in its field order (u, h, b, [ci], [cs], fs, t) — a JSON OBJECT, so every body opens with
//! `pmr`, the base32 of `{"` (the decoder takes nothing else). Base32 has no punctuation, so the code
//! survives smart dashes and autocapitalisation (decoding folds case and drops whitespace
//! and zero-width characters); the 40-bit check catches truncation and any changed
//! character. The golden vector is the first test below.

use crate::store::SyncPhase;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

/// What every v1 code starts with.
pub const PREFIX: &str = "pfpair1-";
const CHECK_TAG: &[u8] = b"pfpair1\0";
const CHECK_LEN: usize = 5;
/// Anything longer is not a code (a real one is about 485 characters).
pub const MAX_INPUT: usize = 8 * 1024;
const ALPHABET: &[u8; 32] = b"abcdefghijklmnopqrstuvwxyz234567";

/// What a code carries. The serde field order IS the canonical encoding.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Payload {
    /// The hub's URL (`store::normalized_url`: trimmed, no trailing '/').
    pub u: String,
    /// The `hubId` the issuing Mac recorded — the Join is pinned to it (D8.6).
    pub h: String,
    /// The bearer.
    pub b: String,
    /// The Cloudflare Access client id ("" for a hub with no Access in front).
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub ci: String,
    /// The Cloudflare Access client secret.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub cs: String,
    /// The issuer's FIELD_SET (the encoder always writes it).
    #[serde(default)]
    pub fs: u32,
    /// Issued at, epoch ms — informational; codes do not expire (Q8-10).
    #[serde(default)]
    pub t: i64,
}

/// Names whether each secret is there, never what it is (attack-security m10).
impl std::fmt::Debug for Payload {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Payload")
            .field("u", &self.u)
            .field("h", &self.h)
            .field("b", &crate::sync::redacted(&self.b))
            .field("ci", &self.ci)
            .field("cs", &crate::sync::redacted(&self.cs))
            .field("fs", &self.fs)
            .field("t", &self.t)
            .finish()
    }
}

/// Why a pasted string is not a usable code. Its words never echo the input.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DecodeError {
    NotACode,
    Damaged,
    Newer(u32),
}

impl std::fmt::Display for DecodeError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            DecodeError::NotACode => write!(
                f,
                "That isn't a pairing code. On the Mac, open Settings ▸ Sync and choose Copy pairing code, then paste it here."
            ),
            DecodeError::Damaged => write!(f, "This pairing code is damaged or incomplete — copy it again on the Mac."),
            DecodeError::Newer(_) => write!(f, "This pairing code comes from a newer PromptFlow — update this app first."),
        }
    }
}

fn check(json: &[u8]) -> [u8; CHECK_LEN] {
    let mut h = Sha256::new();
    h.update(CHECK_TAG);
    h.update(json);
    let d = h.finalize();
    let mut out = [0u8; CHECK_LEN];
    out.copy_from_slice(&d[..CHECK_LEN]);
    out
}

fn base32(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 8 / 5 + 1);
    let (mut acc, mut bits) = (0u32, 0u32);
    for &b in bytes {
        acc = (acc << 8) | u32::from(b);
        bits += 8;
        while bits >= 5 {
            bits -= 5;
            out.push(ALPHABET[((acc >> bits) & 31) as usize] as char);
        }
    }
    if bits > 0 {
        out.push(ALPHABET[((acc << (5 - bits)) & 31) as usize] as char);
    }
    out
}

/// Lowercase unpadded base32 back to bytes — `None` for a character outside the
/// alphabet, a length no encoder produces (≡ 1, 3 or 6 mod 8), or non-zero leftover bits.
fn unbase32(s: &str) -> Option<Vec<u8>> {
    if matches!(s.len() % 8, 1 | 3 | 6) {
        return None;
    }
    let mut out = Vec::with_capacity(s.len() * 5 / 8);
    let (mut acc, mut bits) = (0u32, 0u32);
    for c in s.bytes() {
        let v = ALPHABET.iter().position(|&a| a == c)? as u32;
        acc = (acc << 5) | v;
        bits += 5;
        if bits >= 8 {
            bits -= 8;
            out.push(((acc >> bits) & 0xff) as u8);
        }
    }
    if acc & ((1 << bits) - 1) != 0 {
        return None;
    }
    Some(out)
}

/// The code for `p`. Pure: no policy is applied here.
pub fn encode(p: &Payload) -> String {
    let mut bytes = serde_json::to_vec(p).expect("a payload always serializes");
    let c = check(&bytes);
    bytes.extend_from_slice(&c);
    format!("{PREFIX}{}", base32(&bytes))
}

/// Characters a paste can carry that are not part of the code: whitespace (a line break
/// from a wrapping text field) and the zero-width ones.
fn ignorable(c: char) -> bool {
    c.is_whitespace() || matches!(c, '\u{200B}'..='\u{200D}' | '\u{2060}' | '\u{FEFF}')
}

/// Header values: visible ASCII, no spaces.
fn header_safe(s: &str) -> bool {
    s.bytes().all(|b| (0x21..=0x7e).contains(&b))
}

/// The payload a pasted string carries — or why it carries none.
pub fn decode(raw: &str) -> Result<Payload, DecodeError> {
    if raw.len() > MAX_INPUT {
        return Err(DecodeError::NotACode);
    }
    let s: String = raw.chars().filter(|&c| !ignorable(c)).collect::<String>().to_ascii_lowercase();
    let rest = s.strip_prefix("pfpair").ok_or(DecodeError::NotACode)?;
    let digits = rest.bytes().take_while(u8::is_ascii_digit).count();
    if !(1..=4).contains(&digits) || rest.as_bytes().get(digits) != Some(&b'-') {
        return Err(DecodeError::NotACode);
    }
    let version: u32 = rest[..digits].parse().map_err(|_| DecodeError::NotACode)?;
    match version {
        1 => {}
        v if v > 1 => return Err(DecodeError::Newer(v)),
        _ => return Err(DecodeError::NotACode),
    }
    let bytes = unbase32(&rest[digits + 1..]).ok_or(DecodeError::Damaged)?;
    if bytes.len() < CHECK_LEN + 1 {
        return Err(DecodeError::Damaged);
    }
    let (json, sum) = bytes.split_at(bytes.len() - CHECK_LEN);
    if sum != check(json) {
        return Err(DecodeError::Damaged);
    }
    // A JSON object, its first key straight after the brace — what `encode` writes. serde
    // would also read the struct from an ARRAY (`["http://","x","y"]`, a 39-character
    // body), and the paste guard keys on the shortest body this accepts and on its `pmr`.
    if !json.starts_with(b"{\"") {
        return Err(DecodeError::Damaged);
    }
    let p: Payload = serde_json::from_slice(json).map_err(|_| DecodeError::Damaged)?;
    let ok = (1..=2048).contains(&p.u.len())
        && (p.u.starts_with("http://") || p.u.starts_with("https://"))
        && (1..=4096).contains(&p.b.len())
        && header_safe(&p.b)
        && (1..=128).contains(&p.h.len())
        && p.ci.len() <= 4096
        && p.cs.len() <= 4096
        && header_safe(&p.ci)
        && header_safe(&p.cs)
        && (p.ci.is_empty() || !p.cs.is_empty());
    if !ok {
        return Err(DecodeError::Damaged);
    }
    Ok(p)
}

/// Whether a code's URL may be paired with, on both ends (`keychain::check_url` is applied
/// in addition): plain http only to a hub on this device; and a RELEASE build on a real
/// device refuses a loopback hub — such a code came from a development build, and only a
/// development build (or the simulator) can use it (attack-platform minor 4).
pub fn url_policy(u: &str, release_device: bool) -> Result<(), String> {
    let loopback = crate::sync::keychain::url_is_loopback(u);
    if u.trim().to_ascii_lowercase().starts_with("http://") && !loopback {
        return Err("pairing needs https for a hub that is not on this device".into());
    }
    if release_device && loopback {
        return Err("This code came from a development build — only a development build can use it.".into());
    }
    Ok(())
}

/// Whether THIS build, running on a device, is a release one (`url_policy`'s second rule):
/// never the simulator, never a debug build, never the Mac.
pub const RELEASE_DEVICE: bool =
    !cfg!(debug_assertions) && cfg!(target_os = "ios") && !crate::sync::keychain::IN_SIMULATOR;

/// Whether the Mac may hand out a code now. Only a Seeded or Joined Mac that is switched on
/// and holds a bearer (Q8-2: refuse while sync is off — a device that joins then would not
/// get this Mac's later edits).
pub fn may_issue(phase: SyncPhase, enabled: bool, has_bearer: bool, ci_set: bool, cs_set: bool) -> Result<(), String> {
    match phase {
        SyncPhase::Unconfigured => return Err("This Mac isn't syncing yet — seed the hub first.".into()),
        SyncPhase::SeedPending => return Err("Wait for the first sync — the hub is still being seeded.".into()),
        SyncPhase::JoinPending => return Err("Wait for this Mac's join to finish.".into()),
        SyncPhase::NeedsAttention => return Err("Sync is stopped — see Settings ▸ Sync.".into()),
        SyncPhase::Seeded | SyncPhase::Joined => {}
    }
    if !enabled {
        return Err("Turn sync on first — a device that joins now would not get this Mac's later edits.".into());
    }
    if !has_bearer {
        return Err("No bearer token is saved for this hub.".into());
    }
    if ci_set && !cs_set {
        return Err("The Cloudflare Access client secret is missing.".into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const GOLDEN_JSON: &str = r#"{"u":"http://127.0.0.1:47011","h":"0b9d6c1e-5a44-4f0e-9a57-2f1f6f0c7a11","b":"test-bearer","fs":5,"t":1763000000000}"#;
    const GOLDEN: &str = "pfpair1-pmrhkir2ejuhi5dqhixs6mjsg4xdalrqfyytunbxgaytcirmejuceorcgbrdszbwmmywkljvme2diljumyygkljzme2toljsmyywmntggbrtoyjrgercyitcei5ce5dfon2c2ytfmfzgk4rcfqrgm4zchi2syituei5dcnzwgmydambqgaydambqpvbby7k52e";

    fn golden() -> Payload {
        Payload {
            u: "http://127.0.0.1:47011".into(),
            h: "0b9d6c1e-5a44-4f0e-9a57-2f1f6f0c7a11".into(),
            b: "test-bearer".into(),
            ci: String::new(),
            cs: String::new(),
            fs: 5,
            t: 1763000000000,
        }
    }

    /// The written record of v1 (computed independently with Python's hashlib and base64).
    #[test]
    fn the_golden_v1_code_decodes_to_its_payload_and_encodes_back_byte_for_byte() {
        assert_eq!(serde_json::to_string(&golden()).unwrap(), GOLDEN_JSON);
        assert_eq!(GOLDEN_JSON.len(), 116);
        assert_eq!(check(GOLDEN_JSON.as_bytes()), [0x42, 0x1c, 0x7d, 0x5d, 0xd1]);
        assert_eq!(encode(&golden()), GOLDEN);
        assert_eq!(GOLDEN.len(), 202);
        assert_eq!(decode(GOLDEN), Ok(golden()));
        // A tunnelled hub's code carries the Access pair, and round-trips.
        let tunnel = Payload { ci: "id.access".into(), cs: "s3cret".into(), ..golden() };
        assert_eq!(decode(&encode(&tunnel)), Ok(tunnel));
    }

    #[test]
    fn a_code_survives_whitespace_line_breaks_zero_width_and_upper_case() {
        let mangled: String = GOLDEN
            .chars()
            .enumerate()
            .flat_map(|(i, c)| {
                let mut v = vec![if i % 3 == 0 { c.to_ascii_uppercase() } else { c }];
                if i % 40 == 39 {
                    v.push('\n');
                }
                if i % 57 == 0 {
                    v.push('\u{200B}');
                }
                v
            })
            .collect();
        assert_eq!(decode(&format!("  \u{FEFF}{mangled}\r\n ")), Ok(golden()));
        assert_eq!(decode(&GOLDEN.to_uppercase()), Ok(golden()));
    }

    /// Every changed character anywhere in the base32 body, and every truncation, is
    /// "damaged" — never another payload. (The prefix is the format's own name.)
    #[test]
    fn every_one_character_change_and_every_truncation_of_the_golden_code_is_damaged() {
        let body_start = PREFIX.len();
        for i in body_start..GOLDEN.len() {
            for &a in ALPHABET.iter() {
                if a == GOLDEN.as_bytes()[i] {
                    continue;
                }
                let mut b = GOLDEN.as_bytes().to_vec();
                b[i] = a;
                let changed = String::from_utf8(b).unwrap();
                assert_eq!(decode(&changed), Err(DecodeError::Damaged), "changed at {i}");
            }
        }
        for n in body_start..GOLDEN.len() {
            assert_eq!(decode(&GOLDEN[..n]), Err(DecodeError::Damaged), "cut at {n}");
        }
        let mut long = GOLDEN.to_string();
        long.push('a');
        assert_eq!(decode(&long), Err(DecodeError::Damaged));
    }

    /// A correct checksum is not enough: the payload must have what a pairing needs, and
    /// carry it in a shape that can be a URL and header values.
    #[test]
    fn a_valid_checksum_over_a_payload_missing_a_field_is_damaged() {
        let raw = |json: &str| {
            let mut b = json.as_bytes().to_vec();
            b.extend_from_slice(&check(json.as_bytes()));
            format!("{PREFIX}{}", base32(&b))
        };
        assert_eq!(decode(&raw(GOLDEN_JSON)), Ok(golden()));
        for bad in [
            r#"{"h":"x","b":"y"}"#,
            r#"{"u":"http://127.0.0.1:1","b":"y"}"#,
            r#"{"u":"http://127.0.0.1:1","h":"x"}"#,
            r#"{"u":"ftp://127.0.0.1:1","h":"x","b":"y"}"#,
            r#"{"u":"http://127.0.0.1:1","h":"x","b":"a b"}"#,
            r#"{"u":"http://127.0.0.1:1","h":"","b":"y"}"#,
            r#"{"u":"http://127.0.0.1:1","h":"x","b":"y","ci":"id"}"#,
            r#"{"u":"http://127.0.0.1:1","h":"x","b":"y","ci":"i d","cs":"s"}"#,
            r#"{"u":"http://127.0.0.1:1","h":"x","b":"y","ci":"id","cs":"s\nx"}"#,
            r#"{"u":"http://127.0.0.1:1","h":"x","b":"y","fs":"five"}"#,
            r#"not json"#,
        ] {
            assert_eq!(decode(&raw(bad)), Err(DecodeError::Damaged), "{bad}");
        }
    }

    /// The smallest payload the decoder accepts: every required field at its least (`u` the
    /// bare scheme its rule demands, `h` and `b` one character), nothing optional.
    const SHORTEST_JSON: &str = r#"{"u":"http://","h":"x","b":"y"}"#;
    /// …its code, which `src/lib/pairingCode.test.ts` carries byte for byte.
    const SHORTEST: &str = "pfpair1-pmrhkir2ejuhi5dqhixs6irmejuceorcparcyitcei5ce6jcpw5sgc3634";

    /// The paste guard (`src/lib/pairingCode.ts`) refuses a run after `pfpair1-` only when it
    /// opens with `pmr` and is at least `MIN_V1_BODY` = 58 characters — this decoder's real
    /// minimum, not a guess. A JSON object is required (an array decoded too, at 39), and
    /// every character of the shortest payload is load-bearing.
    #[test]
    fn the_shortest_code_the_decoder_accepts_is_58_characters_and_opens_pmr() {
        let raw = |json: &str| {
            let mut b = json.as_bytes().to_vec();
            b.extend_from_slice(&check(json.as_bytes()));
            format!("{PREFIX}{}", base32(&b))
        };
        assert_eq!(raw(SHORTEST_JSON), SHORTEST);
        assert_eq!(SHORTEST.len() - PREFIX.len(), 58);
        let p = decode(SHORTEST).expect("the shortest payload decodes");
        assert_eq!((p.u.as_str(), p.h.as_str(), p.b.as_str()), ("http://", "x", "y"));
        for i in 0..SHORTEST_JSON.len() {
            let mut shorter = SHORTEST_JSON.to_string();
            shorter.remove(i);
            assert!(decode(&raw(&shorter)).is_err(), "without byte {i}: {shorter}");
        }
        // The same payload as an array, or with a space before its first key, is not v1.
        assert_eq!(decode(&raw(r#"["http://","x","y"]"#)), Err(DecodeError::Damaged));
        assert_eq!(decode(&raw(r#"{ "u":"http://","h":"x","b":"y"}"#)), Err(DecodeError::Damaged));
        assert_eq!(decode(&raw(&format!(" {SHORTEST_JSON}"))), Err(DecodeError::Damaged));
        // Every body the decoder takes opens with the base32 of `{"`.
        for code in [SHORTEST, GOLDEN] {
            assert!(code[PREFIX.len()..].starts_with("pmr"), "{code}");
        }
    }

    #[test]
    fn unknown_keys_are_ignored_within_v1() {
        let json = r#"{"u":"http://127.0.0.1:47011","h":"0b9d6c1e-5a44-4f0e-9a57-2f1f6f0c7a11","b":"test-bearer","fs":5,"t":1763000000000,"later":{"x":1}}"#;
        let mut b = json.as_bytes().to_vec();
        b.extend_from_slice(&check(json.as_bytes()));
        assert_eq!(decode(&format!("{PREFIX}{}", base32(&b))), Ok(golden()));
    }

    #[test]
    fn a_newer_format_says_update_and_anything_else_is_not_a_code() {
        assert_eq!(decode("pfpair2-abcd"), Err(DecodeError::Newer(2)));
        assert_eq!(decode("PFPAIR12-zz"), Err(DecodeError::Newer(12)));
        for not in ["", "hello world", "pfpair0-aaaa", "pfpair-aaaa", "pfpair12345-aaaa", "pfpair1", "xpfpair1-aaaa", "https://pf-sync.example.com"] {
            assert_eq!(decode(not), Err(DecodeError::NotACode), "{not:?}");
        }
        // The words never echo what was pasted.
        for e in [DecodeError::NotACode, DecodeError::Damaged, DecodeError::Newer(3)] {
            assert!(!e.to_string().contains("pfpair1-"), "{e}");
        }
    }

    #[test]
    fn input_over_8_kib_is_not_a_code() {
        let mut big = GOLDEN.to_string();
        big.push_str(&" ".repeat(MAX_INPUT));
        assert_eq!(decode(&big), Err(DecodeError::NotACode));
    }

    #[test]
    fn the_url_policy_refuses_plain_http_off_this_device_and_loopback_on_a_release_phone() {
        assert!(url_policy("http://127.0.0.1:47011", false).is_ok());
        assert!(url_policy("https://pf-sync.ryan-div.com", false).is_ok());
        assert!(url_policy("https://pf-sync.ryan-div.com", true).is_ok());
        assert_eq!(
            url_policy("http://pf-sync.example.com", false),
            Err("pairing needs https for a hub that is not on this device".into())
        );
        assert!(url_policy("HTTP://10.0.0.5:8787", false).is_err());
        assert!(url_policy("http://localhost:47011", true).unwrap_err().contains("development build"));
        assert!(!RELEASE_DEVICE, "the tests are a debug build on the Mac");
    }

    #[test]
    fn issuing_refuses_every_phase_but_seeded_and_joined_and_a_switched_off_mac() {
        use SyncPhase::*;
        for p in [Unconfigured, SeedPending, JoinPending, NeedsAttention] {
            assert!(may_issue(p, true, true, false, false).is_err(), "{p:?}");
        }
        for p in [Seeded, Joined] {
            assert!(may_issue(p, true, true, false, false).is_ok(), "{p:?}");
            assert!(may_issue(p, true, true, true, true).is_ok(), "{p:?} with Access");
        }
        assert!(may_issue(Seeded, false, true, false, false).unwrap_err().starts_with("Turn sync on first"));
        assert!(may_issue(Seeded, true, false, false, false).unwrap_err().contains("bearer"));
        assert!(may_issue(Seeded, true, true, true, false).unwrap_err().contains("client secret"));
    }

    /// attack-security m10: a payload's Debug names neither secret.
    #[test]
    fn a_payload_never_prints_its_secrets() {
        let p = Payload { b: "BEARER-CANARY".into(), ci: "id".into(), cs: "CS-CANARY".into(), ..golden() };
        for text in [format!("{p:?}"), format!("{p:#?}")] {
            assert!(!text.contains("CANARY"), "{text}");
        }
    }
}
