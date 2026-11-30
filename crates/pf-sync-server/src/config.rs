//! `~/PromptFlow-Sync/config.toml` (mode 0600) — the hub's only input besides its
//! database.
//!
//! Startup hygiene, and the reason for it: this process runs under a launchd
//! LaunchAgent with `KeepAlive = {SuccessfulExit: false}`. A config error is not
//! transient, so exiting NON-zero would have launchd relaunch it every
//! `ThrottleInterval` forever, filling the shared mini's log with the same line. On any
//! unrecoverable config problem the binary logs ONE clear line and exits **0**, which
//! stops the loop dead until a human fixes the file.

use serde::Deserialize;
use std::path::PathBuf;

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Config {
    /// Loopback only — the Cloudflare tunnel connector is the sole thing that may reach
    /// this port, and the mini is shared hardware.
    #[serde(default = "default_port")]
    pub port: u16,

    /// `~` and `$HOME` are expanded; a relative path resolves against `$HOME`. launchd
    /// starts agents with cwd `/`, so a bare relative path would otherwise mean `/`.
    #[serde(default = "default_db_path")]
    pub db_path: String,

    /// The app-level shared secret, checked in constant time. Separate from the
    /// Cloudflare Access service token: Access proves the REQUEST came through the
    /// tunnel's front door, this proves it came from PromptFlow.
    pub bearer_token: String,

    /// `https://<team>.cloudflareaccess.com` — the `iss` claim to pin. Left empty on the
    /// very first deploy, where the hub LOGS the incoming `iss` instead (it is the one
    /// Phase 0 value that could not be captured ahead of time). Never ship past the
    /// Phase 2 gate without it set.
    #[serde(default)]
    pub access_team_domain: String,

    /// The Access application's Audience tag.
    #[serde(default)]
    pub access_aud: String,

    /// The service token's Client ID, pinned as the JWT's `common_name`, so a different
    /// token in the same Access account cannot reach this origin.
    #[serde(default)]
    pub access_client_id: String,

    /// Where the Access signing keys live. Verified live: Access serves them on the
    /// APP's own hostname, so no team-domain URL is needed to fetch keys — only to pin
    /// `iss`.
    #[serde(default = "default_certs_url")]
    pub access_certs_url: String,

    /// Turn OFF only for a local run with no tunnel in front (the Phase 3 two-instance
    /// convergence gate). With it off the bearer token is the ONLY thing between the
    /// port and the outline, which is why the port binds to loopback unconditionally.
    #[serde(default = "default_true")]
    pub require_access: bool,

    /// Where the tokenless, read-only STATUS listener binds (`status.rs`): one address, or
    /// an array of them. Default `"127.0.0.1"`; on the mini, loopback plus its tailnet
    /// address, so FLEET reads it over Tailscale. Only loopback (127.0.0.0/8, ::1) and
    /// Tailscale (100.64.0.0/10, fd7a:115c:a1e0::/48) are accepted — never 0.0.0.0 or ::.
    ///
    /// Typed as a raw TOML value ON PURPOSE, and read by `status_plan`: a wrong type or a
    /// refused address logs one line and drops THAT listener, never the hub. (The key
    /// NAMES stay under `deny_unknown_fields`: relaxing that would let a mistyped `db_path`
    /// silently open a fresh database. `--check-config` is what catches a misspelt key
    /// before a restart does.)
    #[serde(default)]
    pub status_bind: Option<toml::Value>,

    /// The status listener's port. Default 9274; 0 turns it off. Refused: below 1024,
    /// 9000–9010 (SPARC's, on the shared mini) and the sync `port`.
    #[serde(default)]
    pub status_port: Option<toml::Value>,
}

/// The status listener's port when none is set.
pub const DEFAULT_STATUS_PORT: u16 = 9274;

/// Where the status listener will bind, and what was refused on the way (one line each).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StatusPlan {
    pub addrs: Vec<std::net::SocketAddr>,
    pub warnings: Vec<String>,
}

/// Whether the status listener may bind `ip`: loopback or Tailscale, nothing else.
pub fn status_address_allowed(ip: &std::net::IpAddr) -> bool {
    match ip {
        std::net::IpAddr::V4(v4) => {
            let o = v4.octets();
            v4.is_loopback() || (o[0] == 100 && (o[1] & 0xC0) == 64)
        }
        std::net::IpAddr::V6(v6) => {
            let s = v6.segments();
            v6.is_loopback() || (s[0] == 0xfd7a && s[1] == 0x115c && s[2] == 0xa1e0)
        }
    }
}

fn default_port() -> u16 {
    9273
}
fn default_db_path() -> String {
    "~/PromptFlow-Sync/sync.sqlite".into()
}
fn default_certs_url() -> String {
    "https://pf-sync.ryan-div.com/cdn-cgi/access/certs".into()
}
fn default_true() -> bool {
    true
}

impl Config {
    pub fn load(path: &std::path::Path) -> Result<Config, String> {
        let text = std::fs::read_to_string(path)
            .map_err(|e| format!("cannot read {}: {e}", path.display()))?;
        let cfg: Config =
            toml::from_str(&text).map_err(|e| format!("cannot parse {}: {e}", path.display()))?;
        cfg.validate()?;
        Ok(cfg)
    }

    fn validate(&self) -> Result<(), String> {
        if self.bearer_token.len() < 32 {
            return Err("bearer_token must be at least 32 characters \
                        (generate with `openssl rand -hex 32`)"
                .into());
        }
        if self.require_access {
            if self.access_aud.is_empty() {
                return Err("access_aud is required when require_access = true".into());
            }
            if self.access_client_id.is_empty() {
                return Err("access_client_id is required when require_access = true".into());
            }
        }
        Ok(())
    }

    /// Interpret `status_bind` / `status_port` LENIENTLY: anything wrong is a warning that
    /// drops that listener — and a refused PORT drops every status listener, since they
    /// all share it — never an error. A typo here must never stop the hub: under
    /// `KeepAlive = {SuccessfulExit: false}` an exit is a silent sync outage.
    ///
    /// The port is RESOLVED first — the default included — and only then refused: a
    /// config with `port = 9274` and no status keys used to pass `--check-config` ("status
    /// surface on 127.0.0.1:9274") while the status listener retried EADDRINUSE on the
    /// sync port forever, because the refusals sat only on an explicit `status_port`.
    pub fn status_plan(&self) -> StatusPlan {
        let mut warnings = Vec::new();
        // (the port asked for, whether it is the default) — or off / not a number.
        let wanted: Option<(i64, bool)> = match &self.status_port {
            None => Some((i64::from(DEFAULT_STATUS_PORT), true)),
            Some(toml::Value::Integer(0)) => None,
            Some(toml::Value::Integer(p)) => Some((*p, false)),
            Some(other) => {
                warnings.push(format!(
                    "status_port must be a number, not {} — no status listener",
                    other.type_str()
                ));
                None
            }
        };
        let port: Option<u16> = wanted.and_then(|(p, default)| {
            let which = if default {
                format!("status_port {p} (the default)")
            } else {
                format!("status_port {p}")
            };
            match u16::try_from(p) {
                Ok(p) if p < 1024 => {
                    warnings.push(format!("{which} is refused (below 1024) — no status listener"));
                    None
                }
                Ok(p) if (9000..=9010).contains(&p) => {
                    warnings.push(format!(
                        "{which} is refused (9000–9010 belong to SPARC on the mini) — no status listener"
                    ));
                    None
                }
                Ok(p) if p == self.port => {
                    warnings.push(format!(
                        "{which} is refused (it is the sync port) — no status listener"
                    ));
                    None
                }
                Ok(p) => Some(p),
                Err(_) => {
                    warnings.push(format!("{which} is not a port — no status listener"));
                    None
                }
            }
        });
        let entries: Vec<toml::Value> = match &self.status_bind {
            None => vec![toml::Value::String("127.0.0.1".into())],
            Some(toml::Value::Array(a)) => a.clone(),
            Some(v) => vec![v.clone()],
        };
        let mut addrs = Vec::new();
        for v in entries {
            let toml::Value::String(text) = &v else {
                warnings.push(format!(
                    "status_bind entry {v} is not an address string — that listener is dropped"
                ));
                continue;
            };
            let Ok(ip) = text.trim().parse::<std::net::IpAddr>() else {
                warnings.push(format!(
                    "status_bind {text:?} is not an IP address — that listener is dropped"
                ));
                continue;
            };
            if ip.is_unspecified() {
                warnings.push(format!(
                    "status_bind {ip} is refused (every interface) — that listener is dropped"
                ));
                continue;
            }
            if !status_address_allowed(&ip) {
                warnings.push(format!(
                    "status_bind {ip} is refused (only loopback and Tailscale addresses) — that listener is dropped"
                ));
                continue;
            }
            if let Some(port) = port {
                let addr = std::net::SocketAddr::new(ip, port);
                if !addrs.contains(&addr) {
                    addrs.push(addr);
                }
            }
        }
        StatusPlan { addrs, warnings }
    }

    /// The database path, absolute. Resolved from `$HOME` rather than the process cwd,
    /// which launchd sets to `/`.
    pub fn resolved_db_path(&self) -> PathBuf {
        expand_home(&self.db_path)
    }

    /// Default config location, honouring `PF_SYNC_CONFIG` for tests and dev runs.
    pub fn default_path() -> PathBuf {
        if let Ok(p) = std::env::var("PF_SYNC_CONFIG") {
            return expand_home(&p);
        }
        expand_home("~/PromptFlow-Sync/config.toml")
    }
}

/// `promptflow-sync --check-config`: load and validate the config the hub would start
/// with, print what it would do, and touch NOTHING else — no database is opened. Exit
/// code: 0 all good; 1 the hub would not start (a missing file, a key it does not know,
/// a weak bearer, TOML that does not parse — anything `Config::load` refuses); 2 the hub
/// would run but a status setting is refused (that listener would be dropped).
pub fn check_config(path: &std::path::Path) -> i32 {
    match Config::load(path) {
        Err(e) => {
            eprintln!("config error: {e}");
            eprintln!("the hub would NOT start with this config");
            1
        }
        Ok(cfg) => {
            let plan = cfg.status_plan();
            for w in &plan.warnings {
                eprintln!("warning: {w}");
            }
            let status = if plan.addrs.is_empty() {
                "off".to_string()
            } else {
                plan.addrs.iter().map(|a| a.to_string()).collect::<Vec<_>>().join(", ")
            };
            println!(
                "{}: ok — sync on 127.0.0.1:{}, status surface on {status}",
                path.display(),
                cfg.port
            );
            if plan.warnings.is_empty() {
                0
            } else {
                2
            }
        }
    }
}

pub fn expand_home(p: &str) -> PathBuf {
    let home = std::env::var("HOME").unwrap_or_else(|_| "/".into());
    let s = if let Some(rest) = p.strip_prefix("~/") {
        format!("{home}/{rest}")
    } else if p == "~" {
        home.clone()
    } else if let Some(rest) = p.strip_prefix("$HOME/") {
        format!("{home}/{rest}")
    } else {
        p.to_string()
    };
    let pb = PathBuf::from(&s);
    if pb.is_absolute() {
        pb
    } else {
        PathBuf::from(home).join(pb)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The field names serde's derive gave `Config` — read through a Deserializer that
    /// records the list `deserialize_struct` is handed and goes no further, so this is the
    /// list `deny_unknown_fields` enforces, renames included.
    fn config_fields() -> Vec<&'static str> {
        use serde::de::{Error as _, Visitor};
        struct Fields(std::cell::Cell<Option<&'static [&'static str]>>);
        impl<'de> serde::Deserializer<'de> for &Fields {
            type Error = serde::de::value::Error;
            fn deserialize_any<V: Visitor<'de>>(self, _: V) -> Result<V::Value, Self::Error> {
                Err(Self::Error::custom("only a struct"))
            }
            fn deserialize_struct<V: Visitor<'de>>(
                self,
                _: &'static str,
                fields: &'static [&'static str],
                _: V,
            ) -> Result<V::Value, Self::Error> {
                self.0.set(Some(fields));
                Err(Self::Error::custom("recorded"))
            }
            serde::forward_to_deserialize_any! {
                bool i8 i16 i32 i64 i128 u8 u16 u32 u64 u128 f32 f64 char str string bytes
                byte_buf option unit unit_struct newtype_struct seq tuple tuple_struct map enum
                identifier ignored_any
            }
        }
        let f = Fields(std::cell::Cell::new(None));
        let _ = Config::deserialize(&f);
        f.0.get().expect("Config deserializes as a struct").to_vec()
    }

    /// Phase 14 adds NO config key (D14.0): `Config` is `deny_unknown_fields` and a config
    /// error exits 0, which launchd never restarts — so after a deploy, the `.prev` v0.2.0
    /// binary would refuse a new key and `deploy/rollback-hub.sh` would refuse the rollback.
    /// Every live-update knob is a compile-time constant (`live.rs`). M14.18 fails here.
    #[test]
    fn the_hub_config_gains_no_key() {
        assert_eq!(
            config_fields(),
            [
                "port",
                "db_path",
                "bearer_token",
                "access_team_domain",
                "access_aud",
                "access_client_id",
                "access_certs_url",
                "require_access",
                "status_bind",
                "status_port",
            ],
            "a hub config key was added or renamed — the v0.2.0 rollback binary would refuse it"
        );
    }

    #[test]
    fn home_expansion_covers_every_shape_launchd_can_hand_us() {
        std::env::set_var("HOME", "/Users/test");
        assert_eq!(expand_home("~/a/b"), PathBuf::from("/Users/test/a/b"));
        assert_eq!(expand_home("$HOME/a"), PathBuf::from("/Users/test/a"));
        assert_eq!(expand_home("/abs/path"), PathBuf::from("/abs/path"));
        // launchd's cwd is `/`, so a bare relative path must NOT resolve against it.
        assert_eq!(expand_home("rel/path"), PathBuf::from("/Users/test/rel/path"));
    }

    #[test]
    fn a_weak_bearer_token_is_a_startup_error_not_a_warning() {
        let cfg: Config = toml::from_str(
            r#"
            bearer_token = "short"
            require_access = false
        "#,
        )
        .unwrap();
        assert!(cfg.validate().is_err());
    }

    #[test]
    fn access_settings_are_required_when_access_is_enforced() {
        let missing_aud: Config = toml::from_str(
            r#"
            bearer_token = "0123456789012345678901234567890123456789"
            access_client_id = "abc.access"
        "#,
        )
        .unwrap();
        assert!(missing_aud.validate().is_err());

        let complete: Config = toml::from_str(
            r#"
            bearer_token = "0123456789012345678901234567890123456789"
            access_aud = "deadbeef"
            access_client_id = "abc.access"
        "#,
        )
        .unwrap();
        assert!(complete.validate().is_ok());
        assert_eq!(complete.port, 9273);
    }

    fn cfg(extra: &str) -> Config {
        toml::from_str(&format!(
            "bearer_token = \"0123456789012345678901234567890123456789\"\nrequire_access = false\n{extra}"
        ))
        .unwrap()
    }

    /// The mini's config from August — no status keys — loads, and gets a loopback-only
    /// status listener on the default port.
    #[test]
    fn the_old_shape_config_still_loads() {
        let c = cfg("port = 9273\ndb_path = \"~/PromptFlow-Sync/sync.sqlite\"");
        assert!(c.validate().is_ok());
        let plan = c.status_plan();
        assert_eq!(plan.addrs, vec!["127.0.0.1:9274".parse().unwrap()]);
        assert!(plan.warnings.is_empty());
    }

    #[test]
    fn the_status_keys_accept_one_address_or_several() {
        let plan = cfg("status_bind = [\"127.0.0.1\", \"100.71.221.96\", \"::1\", \"fd7a:115c:a1e0::1\"]\nstatus_port = 9300")
            .status_plan();
        assert!(plan.warnings.is_empty(), "{plan:?}");
        assert_eq!(plan.addrs.len(), 4);
        assert!(plan.addrs.iter().all(|a| a.port() == 9300));
        let plan = cfg("status_bind = \"100.64.0.1\"").status_plan();
        assert_eq!(plan.addrs, vec!["100.64.0.1:9274".parse().unwrap()]);
        assert!(cfg("status_port = 0").status_plan().addrs.is_empty(), "0 turns it off");
        assert!(cfg("status_port = 0").status_plan().warnings.is_empty());
    }

    /// Lenient by construction: every refusal is a warning that drops a listener, and the
    /// config still LOADS — the hub never exits over a status setting.
    #[test]
    fn a_bad_status_value_drops_that_listener_and_never_the_config() {
        for (extra, addrs) in [
            ("status_bind = [\"127.0.0.1\", 42, \"0.0.0.0\", \"::\", \"192.168.1.10\", \"100.128.0.1\", \"nonsense\"]", 1),
            ("status_port = \"9274\"", 0),
            ("status_port = 80", 0),
            ("status_port = 9005", 0),
            ("status_port = 9273", 0),
            ("port = 9274", 0),
            ("port = 9300\nstatus_port = 9300", 0),
            ("status_port = 70000", 0),
            ("status_bind = 7", 0),
            ("status_bind = []", 0),
        ] {
            let c: Config = toml::from_str(&format!(
                "bearer_token = \"0123456789012345678901234567890123456789\"\nrequire_access = false\n{extra}"
            ))
            .unwrap_or_else(|e| panic!("{extra}: a status value must never fail the config: {e}"));
            assert!(c.validate().is_ok(), "{extra}");
            let plan = c.status_plan();
            assert_eq!(plan.addrs.len(), addrs, "{extra}: {plan:?}");
            if extra != "status_bind = []" {
                assert!(!plan.warnings.is_empty(), "{extra}: a refusal is said");
            }
        }
    }

    /// The DEFAULT status port is refused like an explicit one: with `port = 9274` and no
    /// status keys there is no status listener and one warning naming the default — never a
    /// listener retrying EADDRINUSE on the sync port. A sync port elsewhere leaves the
    /// default alone.
    #[test]
    fn the_default_status_port_is_refused_when_it_is_the_sync_port() {
        let plan = cfg("port = 9274").status_plan();
        assert!(plan.addrs.is_empty(), "{plan:?}");
        assert_eq!(plan.warnings.len(), 1, "{plan:?}");
        assert!(plan.warnings[0].contains("9274 (the default)") && plan.warnings[0].contains("sync port"), "{plan:?}");
        let plan = cfg("port = 9300").status_plan();
        assert_eq!(plan.addrs, vec!["127.0.0.1:9274".parse().unwrap()]);
        assert!(plan.warnings.is_empty());
    }

    /// The key NAMES stay strict: a misspelt one is a load error (which `--check-config`
    /// turns into exit 1 before a restart can turn it into an outage).
    #[test]
    fn a_misspelt_status_key_is_still_a_config_error() {
        let r: Result<Config, _> = toml::from_str(
            "bearer_token = \"0123456789012345678901234567890123456789\"\nrequire_access = false\nstatus_bnd = \"127.0.0.1\"",
        );
        assert!(r.is_err());
    }
}
