// Type into an iOS SIMULATOR as a hardware keyboard — key combinations with modifiers,
// and plain text — WITHOUT bringing Simulator.app to the front or needing an
// accessibility permission. Usage:
//
//   swift scripts/simkeys.swift <sim-udid> <step> [<step> …]
//
// A step is a combination like `cmd+shift+f`, `alt+up`, `shift+tab`, `ctrl+h`, `escape`,
// `enter`, or `text:Some words` (typed key by key, shift added for capitals and
// symbols), or `sleep:250` (milliseconds). Modifiers: cmd, ctrl, alt (opt), shift.
//
// How: the simulator's own HID path, the one Simulator.app uses for a connected Mac
// keyboard — CoreSimulator finds the device, SimulatorKit's SimDeviceLegacyHIDClient
// takes Indigo HID messages, and IndigoHIDMessageForKeyboardArbitrary(usage, direction)
// builds a key down (1) or up (2) for a USB HID keyboard usage code. Private API, so it
// can break with an Xcode update: it was written against Xcode 26.6. Built for the
// mobile plan's simulator checks (the shortcut matrix in the iPad simulator), where a
// CGEvent or AppleScript route would steal the user's focus.

import Foundation
import ObjectiveC

let xcodeDev = "/Applications/Xcode.app/Contents/Developer"
guard dlopen("/Library/Developer/PrivateFrameworks/CoreSimulator.framework/Versions/A/CoreSimulator", RTLD_NOW) != nil,
      let sk = dlopen(xcodeDev + "/Library/PrivateFrameworks/SimulatorKit.framework/Versions/A/SimulatorKit", RTLD_NOW)
else { fatalError("simkeys: cannot load CoreSimulator / SimulatorKit") }

let args = CommandLine.arguments
guard args.count >= 3, let udid = UUID(uuidString: args[1]) else {
  fputs("usage: simkeys <sim-udid> <combo|text:…|sleep:ms> …\n", stderr)
  exit(2)
}

// MARK: the device

func classCall<T>(_ cls: AnyClass, _ name: String, as _: T.Type) -> (Selector, T) {
  let sel = NSSelectorFromString(name)
  guard let m = class_getClassMethod(cls, sel) else { fatalError("simkeys: no +\(name)") }
  return (sel, unsafeBitCast(method_getImplementation(m), to: T.self))
}
func instCall<T>(_ obj: AnyObject, _ name: String, as _: T.Type) -> (Selector, T) {
  let sel = NSSelectorFromString(name)
  guard let imp = class_getMethodImplementation(object_getClass(obj), sel) else {
    fatalError("simkeys: no -\(name)")
  }
  return (sel, unsafeBitCast(imp, to: T.self))
}

guard let ctxCls = NSClassFromString("SimServiceContext") else { fatalError("simkeys: no SimServiceContext") }
typealias CtxFn = @convention(c) (AnyClass, Selector, NSString, UnsafeMutablePointer<NSError?>?) -> Unmanaged<AnyObject>?
let (ctxSel, ctxFn) = classCall(ctxCls, "sharedServiceContextForDeveloperDir:error:", as: CtxFn.self)
guard let ctx = ctxFn(ctxCls, ctxSel, xcodeDev as NSString, nil)?.takeUnretainedValue() else {
  fatalError("simkeys: no service context")
}
typealias SetFn = @convention(c) (AnyObject, Selector, UnsafeMutablePointer<NSError?>?) -> Unmanaged<AnyObject>?
let (setSel, setFn) = instCall(ctx, "defaultDeviceSetWithError:", as: SetFn.self)
guard let deviceSet = setFn(ctx, setSel, nil)?.takeUnretainedValue(),
      let byUDID = (deviceSet as? NSObject)?.value(forKey: "devicesByUDID") as? NSDictionary,
      let device = byUDID[udid] as AnyObject?
else { fatalError("simkeys: no simulator \(udid.uuidString)") }

// MARK: the HID client

guard let hidCls = NSClassFromString("SimulatorKit.SimDeviceLegacyHIDClient") else {
  fatalError("simkeys: no SimDeviceLegacyHIDClient")
}
typealias AllocFn = @convention(c) (AnyClass, Selector) -> Unmanaged<AnyObject>
let (allocSel, allocFn) = classCall(hidCls, "alloc", as: AllocFn.self)
let raw = allocFn(hidCls, allocSel).takeRetainedValue()
typealias InitFn = @convention(c) (AnyObject, Selector, AnyObject, UnsafeMutablePointer<NSError?>?) -> Unmanaged<AnyObject>?
let (initSel, initFn) = instCall(raw, "initWithDevice:error:", as: InitFn.self)
var initErr: NSError?
guard let client = initFn(raw, initSel, device, &initErr)?.takeUnretainedValue() else {
  fatalError("simkeys: HID client init failed: \(initErr?.localizedDescription ?? "?")")
}

typealias KbFn = @convention(c) (UInt32, UInt32) -> UnsafeMutableRawPointer?
guard let kbSym = dlsym(sk, "IndigoHIDMessageForKeyboardArbitrary") else { fatalError("simkeys: no keyboard builder") }
let keyboardMessage = unsafeBitCast(kbSym, to: KbFn.self)

typealias SendFn = @convention(c) (AnyObject, Selector, UnsafeMutableRawPointer, Bool, AnyObject?, AnyObject?) -> Void
let (sendSel, sendFn) = instCall(client, "sendWithMessage:freeWhenDone:completionQueue:completion:", as: SendFn.self)
let queue = DispatchQueue(label: "simkeys")

func send(usage: UInt32, down: Bool) {
  guard let msg = keyboardMessage(usage, down ? 1 : 2) else { fatalError("simkeys: no message for \(usage)") }
  let sem = DispatchSemaphore(value: 0)
  let done: @convention(block) (NSError?) -> Void = { err in
    if let err { fputs("simkeys: send failed: \(err.localizedDescription)\n", stderr) }
    sem.signal()
  }
  sendFn(client, sendSel, msg, true, queue, unsafeBitCast(done, to: AnyObject.self))
  sem.wait()
}

// MARK: USB HID usage codes (keyboard page 0x07)

var usage: [String: UInt32] = [
  "enter": 0x28, "return": 0x28, "escape": 0x29, "esc": 0x29, "backspace": 0x2A,
  "tab": 0x2B, "space": 0x2C, "minus": 0x2D, "-": 0x2D, "equal": 0x2E, "=": 0x2E,
  "[": 0x2F, "]": 0x30, "\\": 0x31, ";": 0x33, "'": 0x34, "`": 0x35, ",": 0x36,
  ".": 0x37, "/": 0x38, "delete": 0x4C, "right": 0x4F, "left": 0x50, "down": 0x51,
  "up": 0x52, "home": 0x4A, "end": 0x4D, "pageup": 0x4B, "pagedown": 0x4E,
]
for (i, c) in "abcdefghijklmnopqrstuvwxyz".enumerated() { usage[String(c)] = 0x04 + UInt32(i) }
for i in 1...12 { usage["f\(i)"] = 0x3A + UInt32(i - 1) }
usage["numpadadd"] = 0x57; usage["numpadsubtract"] = 0x56; usage["numpad0"] = 0x62
usage["numpadenter"] = 0x58
for (i, c) in "1234567890".enumerated() { usage[String(c)] = 0x1E + UInt32(i) }
let modifier: [String: UInt32] = ["ctrl": 0xE0, "shift": 0xE1, "alt": 0xE2, "opt": 0xE2, "cmd": 0xE3]
// Characters that need shift on a US layout, and the unshifted key that types them.
let shifted: [Character: String] = [
  "!": "1", "@": "2", "#": "3", "$": "4", "%": "5", "^": "6", "&": "7", "*": "8",
  "(": "9", ")": "0", "_": "-", "+": "=", "{": "[", "}": "]", "|": "\\", ":": ";",
  "\"": "'", "~": "`", "<": ",", ">": ".", "?": "/",
]

let tap: useconds_t = 25_000

func press(_ mods: [UInt32], _ key: UInt32) {
  for m in mods { send(usage: m, down: true) }
  send(usage: key, down: true)
  usleep(tap)
  send(usage: key, down: false)
  for m in mods.reversed() { send(usage: m, down: false) }
  usleep(tap)
}

for step in args.dropFirst(2) {
  if step.hasPrefix("sleep:") {
    usleep(useconds_t((Int(step.dropFirst(6)) ?? 0) * 1000))
  } else if step.hasPrefix("text:") {
    for ch in step.dropFirst(5) {
      if ch == " " { press([], usage["space"]!); continue }
      if ch == "\n" { press([], usage["enter"]!); continue }
      if let base = shifted[ch], let u = usage[base] { press([modifier["shift"]!], u); continue }
      let lower = String(ch).lowercased()
      guard let u = usage[lower] else { fputs("simkeys: cannot type \(ch)\n", stderr); continue }
      press(ch.isUppercase ? [modifier["shift"]!] : [], u)
    }
  } else {
    let parts = step.lowercased().split(separator: "+").map(String.init)
    guard let keyName = parts.last, let key = usage[keyName] else {
      fputs("simkeys: unknown key in \(step)\n", stderr); exit(2)
    }
    let mods = parts.dropLast().map { m -> UInt32 in
      guard let u = modifier[m] else { fputs("simkeys: unknown modifier \(m)\n", stderr); exit(2) }
      return u
    }
    press(mods, key)
  }
}
