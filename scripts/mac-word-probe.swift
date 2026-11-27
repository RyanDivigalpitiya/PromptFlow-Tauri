// The Mac's word boundary, asked of AppKit directly: macOS WebKit's ⌥⌫ / ⌥⌦ (deleteWordBackward: /
// deleteWordForward:) find the word with WebCore's `findNextWordFromIndex`, which on the Mac calls
// -[NSAttributedString nextWordFromIndex:forward:] on the text its iterator gathered. That text is
// what this probe hands AppKit too: for ⌥⌫ the text BEFORE the caret — and, when the character
// before the caret needs context to find a word boundary (WebCore's
// `requiresContextForWordBoundary`: Line_Break SA, ID, NS or CJ — Thai, ideographs, kana, most
// emoji), the run of such characters AFTER it as well; for ⌥⌦ the text AFTER the caret. A pure
// call: no NSApplication, no window server, no window, no event. `scripts/mac-word-corpus.mjs`
// drives it and writes the corpus `src/lib/macWordBreaks.fixture.json` from its answers.
//
//   swift scripts/mac-word-probe.swift < cases.json
//
// stdin:  JSON [{"text": String, "at": Int, "dir": "backward" | "forward"}]  (UTF-16 offsets into
//         the WHOLE text; the probe cuts it as WebKit does)
// stdout: JSON {"os": String, "results": [Int], "context": [Int]} — AppKit's answer for each case
//         as an offset into the whole text, and how many units after the caret it was shown

import AppKit
import Foundation

// Load AppKit, and with it the NSAttributedString additions, explicitly: a class reference alone
// can be optimised away, and the selector is then unrecognised.
precondition(dlopen("/System/Library/Frameworks/AppKit.framework/AppKit", RTLD_NOW) != nil)
// ICU's Line_Break, as WebCore reads it (u_getIntPropertyValue(c, UCHAR_LINE_BREAK)).
guard let icu = dlopen("/usr/lib/libicucore.A.dylib", RTLD_NOW), let sym = dlsym(icu, "u_getIntPropertyValue") else {
  fatalError("mac-word-probe: no u_getIntPropertyValue in libicucore")
}
typealias IntProperty = @convention(c) (Int32, Int32) -> Int32
let intProperty = unsafeBitCast(sym, to: IntProperty.self)
let UCHAR_LINE_BREAK: Int32 = 0x1008
/// U_LB_COMPLEX_CONTEXT (SA), U_LB_IDEOGRAPHIC (ID), U_LB_NONSTARTER (NS), U_LB_CONDITIONAL_JAPANESE_STARTER (CJ).
let CONTEXT: Set<Int32> = [24, 14, 18, 37]
func needsContext(_ c: UInt32) -> Bool { CONTEXT.contains(intProperty(Int32(c), UCHAR_LINE_BREAK)) }

/// The code point that ends at UTF-16 offset `at` (nil at 0), and the one that starts there.
func scalar(before at: Int, in u: [UInt16]) -> UInt32? {
  guard at > 0 else { return nil }
  let lo = u[at - 1]
  if (0xDC00...0xDFFF).contains(lo), at >= 2, (0xD800...0xDBFF).contains(u[at - 2]) {
    return 0x10000 + ((UInt32(u[at - 2]) - 0xD800) << 10) + (UInt32(lo) - 0xDC00)
  }
  return UInt32(lo)
}
func scalar(at i: Int, in u: [UInt16]) -> (UInt32, Int)? {
  guard i < u.count else { return nil }
  let hi = u[i]
  if (0xD800...0xDBFF).contains(hi), i + 1 < u.count, (0xDC00...0xDFFF).contains(u[i + 1]) {
    return (0x10000 + ((UInt32(hi) - 0xD800) << 10) + (UInt32(u[i + 1]) - 0xDC00), 2)
  }
  return (UInt32(hi), 1)
}

let input = FileHandle.standardInput.readDataToEndOfFile()
guard let cases = try JSONSerialization.jsonObject(with: input) as? [[String: Any]] else {
  fatalError("mac-word-probe: stdin is not a JSON array of cases")
}
var results: [Int] = []
var context: [Int] = []
for c in cases {
  guard let text = c["text"] as? String, let at = (c["at"] as? NSNumber)?.intValue, let dir = c["dir"] as? String else {
    fatalError("mac-word-probe: a case needs text, at and dir")
  }
  let u = Array(text.utf16)
  if dir == "forward" {
    let after = String(utf16CodeUnits: Array(u[at...]), count: u.count - at)
    results.append(at + NSAttributedString(string: after).nextWord(from: 0, forward: true))
    context.append(0)
  } else {
    var end = at
    if let b = scalar(before: at, in: u), needsContext(b) {
      while let (s, n) = scalar(at: end, in: u), needsContext(s) { end += n }
    }
    let shown = String(utf16CodeUnits: Array(u[..<end]), count: end)
    results.append(NSAttributedString(string: shown).nextWord(from: at, forward: false))
    context.append(end - at)
  }
}
let v = ProcessInfo.processInfo.operatingSystemVersion
let os = "macOS \(v.majorVersion).\(v.minorVersion).\(v.patchVersion) (\(ProcessInfo.processInfo.operatingSystemVersionString))"
FileHandle.standardOutput.write(try JSONSerialization.data(withJSONObject: ["os": os, "results": results, "context": context]))
