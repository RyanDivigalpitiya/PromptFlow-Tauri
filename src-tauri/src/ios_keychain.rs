//! The sync secrets in the iOS Keychain (Phase 8.1) — the bearer token and the Cloudflare
//! Access client secret, under the SAME item names the Mac uses (`sync::keychain::service`):
//! the legacy names for the installed app, `<name>@<namespace>` for everything else.
//!
//! Raw `SecItem*` over `core-foundation-sys` (already in the tree through `iana-time-zone`),
//! because `security-framework`'s password API cannot set the accessibility class.
//!
//! Every item is `AfterFirstUnlockThisDeviceOnly`, set explicitly on every write:
//! - AFTER FIRST UNLOCK, because the background flush re-reads the bearer once the iPad has
//!   locked, and a `WhenUnlocked` item answers errSecInteractionNotAllowed exactly then;
//! - THIS DEVICE ONLY, and never synchronizable and never in an access group, so the items
//!   go neither to iCloud Keychain nor into a backup restored onto another device (the
//!   no-iCloud rule) — a restored iPad has no bearer and must be paired again, which is
//!   also when it gets a device id of its own (`sync::pair_with`).
//!
//! No cache: a read is about a millisecond, and re-reading every cycle means a new pairing
//! takes effect at the next cycle with nothing to invalidate. Compiled for iOS outside
//! tests only; `sync.rs`'s source scan pins the class and the absence of every key that
//! would let an item leave this device.
#![cfg(all(target_os = "ios", not(test)))]

use crate::sync::keychain::{service, Kind};
use core_foundation_sys::base::{kCFAllocatorDefault, CFGetTypeID, CFIndex, CFRelease, CFTypeRef, OSStatus};
use core_foundation_sys::data::{CFDataCreate, CFDataGetBytePtr, CFDataGetLength, CFDataGetTypeID, CFDataRef};
use core_foundation_sys::dictionary::{
    kCFTypeDictionaryKeyCallBacks, kCFTypeDictionaryValueCallBacks, CFDictionaryCreate, CFDictionaryRef,
};
use core_foundation_sys::number::kCFBooleanTrue;
use core_foundation_sys::string::{kCFStringEncodingUTF8, CFStringCreateWithBytes, CFStringRef};
use std::ffi::c_void;

#[link(name = "Security", kind = "framework")]
extern "C" {
    static kSecClass: CFStringRef;
    static kSecClassGenericPassword: CFStringRef;
    static kSecAttrService: CFStringRef;
    static kSecAttrAccount: CFStringRef;
    static kSecAttrAccessible: CFStringRef;
    static kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly: CFStringRef;
    static kSecValueData: CFStringRef;
    static kSecReturnData: CFStringRef;
    static kSecMatchLimit: CFStringRef;
    static kSecMatchLimitOne: CFStringRef;
    fn SecItemCopyMatching(query: CFDictionaryRef, result: *mut CFTypeRef) -> OSStatus;
    fn SecItemAdd(attributes: CFDictionaryRef, result: *mut CFTypeRef) -> OSStatus;
    fn SecItemUpdate(query: CFDictionaryRef, attributes: CFDictionaryRef) -> OSStatus;
    fn SecItemDelete(query: CFDictionaryRef) -> OSStatus;
}

/// The account every item is filed under (the service name is what tells them apart).
const ACCOUNT: &str = "promptflow";
const ERR_ITEM_NOT_FOUND: OSStatus = -25300;
const ERR_DUPLICATE_ITEM: OSStatus = -25299;
const ERR_INTERACTION_NOT_ALLOWED: OSStatus = -25308;
const ERR_MISSING_ENTITLEMENT: OSStatus = -34018;

/// A CF object this code created (+1), released when it goes out of scope.
struct Cf(CFTypeRef);

impl Drop for Cf {
    fn drop(&mut self) {
        if !self.0.is_null() {
            // SAFETY: every `Cf` holds an object this module owns one reference to.
            unsafe { CFRelease(self.0) }
        }
    }
}

fn cf_string(s: &str) -> Cf {
    // SAFETY: the bytes are valid UTF-8 for `s.len()` bytes; CF copies them.
    Cf(unsafe {
        CFStringCreateWithBytes(kCFAllocatorDefault, s.as_ptr(), s.len() as CFIndex, kCFStringEncodingUTF8, 0)
    } as CFTypeRef)
}

fn cf_data(b: &[u8]) -> Cf {
    // SAFETY: `b` is valid for `b.len()` bytes; CF copies them.
    Cf(unsafe { CFDataCreate(kCFAllocatorDefault, b.as_ptr(), b.len() as CFIndex) } as CFTypeRef)
}

/// A dictionary holding (and retaining) every pair.
fn dict(pairs: &[(CFTypeRef, CFTypeRef)]) -> Cf {
    let keys: Vec<*const c_void> = pairs.iter().map(|p| p.0).collect();
    let values: Vec<*const c_void> = pairs.iter().map(|p| p.1).collect();
    // SAFETY: both arrays hold `pairs.len()` valid CF objects; the kCFType callbacks retain
    // them for the dictionary's lifetime.
    Cf(unsafe {
        CFDictionaryCreate(
            kCFAllocatorDefault,
            keys.as_ptr(),
            values.as_ptr(),
            pairs.len() as CFIndex,
            &kCFTypeDictionaryKeyCallBacks,
            &kCFTypeDictionaryValueCallBacks,
        )
    } as CFTypeRef)
}

/// The item's identity: a generic password, this kind's service name, our account.
fn base_pairs(svc: &Cf, account: &Cf) -> Vec<(CFTypeRef, CFTypeRef)> {
    // SAFETY: the kSec* constants are immutable statics exported by Security.framework.
    unsafe {
        vec![
            (kSecClass as CFTypeRef, kSecClassGenericPassword as CFTypeRef),
            (kSecAttrService as CFTypeRef, svc.0),
            (kSecAttrAccount as CFTypeRef, account.0),
        ]
    }
}

fn explain(status: OSStatus) -> String {
    match status {
        ERR_INTERACTION_NOT_ALLOWED => {
            "the keychain is locked until this device is first unlocked after a restart".into()
        }
        ERR_MISSING_ENTITLEMENT => "this build carries no application identifier \
             (errSecMissingEntitlement) — build it signed with the team"
            .into(),
        s => format!("keychain error {s}"),
    }
}

/// The item's value: `Ok(None)` when there is none (or it is empty), `Err` when the
/// keychain could not say — locked before the first unlock, an unsigned build — which the
/// cycle reports as such rather than as "no bearer token is saved".
pub fn read_checked(kind: Kind) -> Result<Option<String>, String> {
    let (svc, account) = (cf_string(&service(kind)), cf_string(ACCOUNT));
    let mut pairs = base_pairs(&svc, &account);
    // SAFETY: immutable Security / CoreFoundation statics.
    unsafe {
        pairs.push((kSecReturnData as CFTypeRef, kCFBooleanTrue as CFTypeRef));
        pairs.push((kSecMatchLimit as CFTypeRef, kSecMatchLimitOne as CFTypeRef));
    }
    let query = dict(&pairs);
    let mut out: CFTypeRef = std::ptr::null();
    // SAFETY: `query` is a valid dictionary; `out` receives a +1 object or stays null.
    let status = unsafe { SecItemCopyMatching(query.0 as CFDictionaryRef, &mut out) };
    let out = Cf(out);
    match status {
        0 => {
            // SAFETY: `out` is a valid CF object when non-null; its type is checked before
            // it is read as CFData, and the bytes are copied before `out` is released.
            let bytes = unsafe {
                if out.0.is_null() || CFGetTypeID(out.0) != CFDataGetTypeID() {
                    return Err("the keychain answered with something that is not data".into());
                }
                let data = out.0 as CFDataRef;
                let len = CFDataGetLength(data).max(0) as usize;
                let ptr = CFDataGetBytePtr(data);
                if ptr.is_null() || len == 0 {
                    Vec::new()
                } else {
                    std::slice::from_raw_parts(ptr, len).to_vec()
                }
            };
            let text = String::from_utf8(bytes)
                .map_err(|_| "a keychain item is not text".to_string())?;
            let text = text.trim();
            Ok((!text.is_empty()).then(|| text.to_string()))
        }
        ERR_ITEM_NOT_FOUND => Ok(None),
        s => Err(explain(s)),
    }
}

pub fn read(kind: Kind) -> Option<String> {
    read_checked(kind).ok().flatten()
}

/// Create the item, or replace its value — and its class, so an item an older build
/// wrote is moved to the right one — in one call. A writer racing another (the switch and
/// a pairing, say) can see "not found" from the update and then "duplicate" from the add:
/// the update is tried once more.
pub fn write(kind: Kind, value: &str) -> Result<(), String> {
    let (svc, account) = (cf_string(&service(kind)), cf_string(ACCOUNT));
    let data = cf_data(value.as_bytes());
    for attempt in 0..2 {
        let base = base_pairs(&svc, &account);
        // SAFETY: immutable Security statics.
        let attrs: Vec<(CFTypeRef, CFTypeRef)> = unsafe {
            vec![
                (kSecValueData as CFTypeRef, data.0),
                (kSecAttrAccessible as CFTypeRef, kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly as CFTypeRef),
            ]
        };
        let (query, update) = (dict(&base), dict(&attrs));
        // SAFETY: both are valid dictionaries.
        match unsafe { SecItemUpdate(query.0 as CFDictionaryRef, update.0 as CFDictionaryRef) } {
            0 => return Ok(()),
            ERR_ITEM_NOT_FOUND => {
                let mut all = base;
                all.extend(attrs);
                let add = dict(&all);
                // SAFETY: a valid dictionary; no result is asked for.
                match unsafe { SecItemAdd(add.0 as CFDictionaryRef, std::ptr::null_mut()) } {
                    0 => return Ok(()),
                    ERR_DUPLICATE_ITEM if attempt == 0 => continue,
                    s => return Err(explain(s)),
                }
            }
            s => return Err(explain(s)),
        }
    }
    Err(explain(ERR_DUPLICATE_ITEM))
}

/// Remove the item; one that is not there is already removed. Whether there was one.
pub fn delete(kind: Kind) -> Result<bool, String> {
    let (svc, account) = (cf_string(&service(kind)), cf_string(ACCOUNT));
    let query = dict(&base_pairs(&svc, &account));
    // SAFETY: a valid dictionary.
    match unsafe { SecItemDelete(query.0 as CFDictionaryRef) } {
        0 => Ok(true),
        ERR_ITEM_NOT_FOUND => Ok(false),
        s => Err(explain(s)),
    }
}
