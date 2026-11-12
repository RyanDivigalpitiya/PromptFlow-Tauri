//! What a prompt template IS, shared by the hub and every client so they cannot disagree:
//! the id alphabet, the name and body limits, the body's text conventions, and the clock
//! a shipped default is stamped with.
//!
//! The rules live here rather than in the app because the hub has to enforce them too.
//! If the two sides validated differently, a template one of them accepted would be
//! `rejected/invalid` by the other, which carries no `current` to converge from — the
//! local row would sit divergent and never sync. So the hub refuses exactly what a client
//! would refuse to save, a client skips (on apply) exactly what it would refuse, and
//! "valid" means the same bytes everywhere.

use crate::wire::WireTemplate;

/// Larger than this is not a prompt, and it all lands in a single node's text. Counted in
/// BYTES of the normalized body.
pub const MAX_BODY_BYTES: usize = 256 * 1024;
/// Long enough for "New Feature: Discuss + Plan" several times over, short enough that one
/// name cannot stretch a menu across the screen.
pub const MAX_NAME_CHARS: usize = 80;
/// A UUID is 36; a shipped default's file stem is a few words.
pub const MAX_ID_LEN: usize = 128;

/// The clock every shipped default is seeded at, on every device: `createdAt` and
/// `updatedAt` both. Two stores' untouched defaults are then the SAME record — same id
/// (the file stem), same compiled body, same heading-derived name, same clock — and since
/// strictly-newer wins, a freshly seeded default can never beat an edited copy or
/// resurrect one deleted elsewhere. Seeding at `now` would do both.
pub const DEFAULT_TEMPLATE_CLOCK: i64 = 1;

/// `[A-Za-z0-9._-]{1,128}`. Colon-free by construction, which is the part that matters
/// most: template ids reach native menu item ids that the app splits on ':'.
pub fn is_safe_template_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= MAX_ID_LEN
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'_' || b == b'-')
}

/// Text conventions that must not reach a node. `\r` would land in text the line-based
/// markdown renderer and the caret offsets both treat as `\n`-separated; a BOM would stop
/// a first-line `# ` reading as a heading; and a trailing newline would be a blank last
/// line in every prompt the template fills. Only `\n` is trimmed, because a trailing space
/// can be meaningful (`- ` waiting to be filled in).
pub fn normalize_body(raw: &str) -> String {
    raw.strip_prefix('\u{feff}')
        .unwrap_or(raw)
        .replace("\r\n", "\n")
        .replace('\r', "\n")
        .trim_end_matches('\n')
        .to_string()
}

/// The rules a save must pass, returning the name and body as stored (trimmed name,
/// normalized body). The editor checks the same things before it lets Save be pressed;
/// this is the backstop, and the hub's rule.
pub fn validate(name: &str, body: &str) -> Result<(String, String), String> {
    let name = name.trim();
    if name.is_empty() {
        return Err("A template needs a name.".into());
    }
    if name.chars().count() > MAX_NAME_CHARS {
        return Err(format!("A name can be at most {MAX_NAME_CHARS} characters."));
    }
    let body = normalize_body(body);
    // A blank template can only wipe the prompt it is applied to.
    if body.trim().is_empty() {
        return Err("A template needs some text.".into());
    }
    if body.len() > MAX_BODY_BYTES {
        return Err("A template can be at most 256 KB.".into());
    }
    Ok((name.to_string(), body))
}

/// Whether a template that arrived over the wire is one a client could have stored: a
/// safe id, and a name and body that `validate` passes UNCHANGED (a client only ever
/// stores the normalized form, so anything else came from somewhere that skipped it).
/// The hub answers `rejected/invalid` to a push that fails this; a client skips a pulled
/// template that fails it.
pub fn check(t: &WireTemplate) -> Result<(), String> {
    if !is_safe_template_id(&t.id) {
        return Err(format!("unsafe template id {:?}", t.id));
    }
    let (name, body) = validate(&t.name, &t.body)?;
    if name != t.name || body != t.body {
        return Err("the name or body is not in its stored form".into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tpl(id: &str, name: &str, body: &str) -> WireTemplate {
        WireTemplate {
            id: id.into(),
            name: name.into(),
            body: body.into(),
            created_at: 1,
            updated_at: 1,
        }
    }

    #[test]
    fn safe_ids_are_the_stem_and_uuid_alphabet_and_nothing_else() {
        for ok in ["New-Feature-Plan", "a.b_c-1", "5f0e7f3c-3a43-4c38-9a37-0d1f4f6d2b11"] {
            assert!(is_safe_template_id(ok), "{ok}");
        }
        let long = "x".repeat(MAX_ID_LEN + 1);
        for bad in ["", "a:b", "a b", "a/b", "é", long.as_str()] {
            assert!(!is_safe_template_id(bad), "{bad:?}");
        }
        assert!(is_safe_template_id(&"x".repeat(MAX_ID_LEN)));
    }

    #[test]
    fn text_conventions_do_not_reach_the_body() {
        assert_eq!(normalize_body("\u{feff}# T\r\nline\rend\n\n"), "# T\nline\nend");
        assert_eq!(normalize_body("no newline"), "no newline");
        // Blank lines inside are content, and so is an item's trailing space.
        assert_eq!(normalize_body("a\n\nb\n- \n"), "a\n\nb\n- ");
    }

    #[test]
    fn validate_refuses_what_a_template_cannot_be() {
        assert!(validate("   ", "body").is_err());
        assert!(validate("Name", " \n\n ").is_err());
        assert!(validate(&"n".repeat(MAX_NAME_CHARS + 1), "b").is_err());
        assert!(validate(&"n".repeat(MAX_NAME_CHARS), "b").is_ok());
        assert!(validate("Big", &"x".repeat(MAX_BODY_BYTES + 1)).is_err());
        assert!(validate("Max", &"x".repeat(MAX_BODY_BYTES)).is_ok());
        assert_eq!(
            validate("  Launch ", "- ship\n\n").unwrap(),
            ("Launch".to_string(), "- ship".to_string())
        );
    }

    /// The hub's rule and a client's: what `validate` would change was never stored by a
    /// client, so it is refused rather than silently rewritten.
    #[test]
    fn check_accepts_only_what_a_client_could_have_stored() {
        assert!(check(&tpl("New-Feature-Plan", "Plan", "# Plan")).is_ok());
        assert!(check(&tpl("a:b", "Plan", "# Plan")).is_err(), "colon in the id");
        assert!(check(&tpl("a", " Plan", "# Plan")).is_err(), "untrimmed name");
        assert!(check(&tpl("a", "Plan", "# Plan\n")).is_err(), "trailing newline");
        assert!(check(&tpl("a", "Plan", "  ")).is_err(), "blank body");
        assert!(check(&tpl("a", "Plan", &"x".repeat(MAX_BODY_BYTES + 1))).is_err());
    }
}
