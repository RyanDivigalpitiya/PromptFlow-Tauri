import type React from "react";
import { caps } from "./platform";

/** iOS keyboard traits for the app's text surfaces (mobile plan 3.2): smart punctuation,
 * autocorrect, auto-capitalisation and inline predictions OFF — prompt text is never
 * rewritten behind the user's back, as on the Mac (`macos_defaults.rs` pins autocorrect off
 * there; Q1's default). WebKit maps each attribute onto the iOS keyboard's input traits
 * (`-[WKContentView _updateTextInputTraits:]`): `spellcheck="false"` turns off smart quotes,
 * smart dashes and spell checking, `autocorrect="off"` autocorrection, `autocapitalize="none"`
 * capitalisation, and `writingsuggestions="false"` inline predictions, which would otherwise
 * write marked text into a controlled editor.
 *
 * THE DESKTOP GETS NOTHING: on the Mac `spellcheck="false"` is a hard gate that kills macOS
 * Text Replacement (see RowEditor) — on iOS the keyboard does its own substitution and reads
 * these attributes. So on the desktop this is `{}` and the DOM is byte-identical (qa pins the
 * attributes' absence). The pairing field (`PairField`, Phase 8) keeps its own. */
export const MOBILE_TEXT_TRAITS = (caps.keyboardTraits
  ? { spellCheck: false, autoCorrect: "off", autoCapitalize: "none", writingsuggestions: "false" }
  : {}) as React.HTMLAttributes<HTMLElement> & { writingsuggestions?: string };
