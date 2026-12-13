// Type into an iOS SIMULATOR as a hardware keyboard, and tap it as a finger — key combinations,
// plain text and single-finger taps — WITHOUT bringing Simulator.app to the front or needing an
// accessibility permission. Usage:
//
//   swift scripts/simkeys.swift <sim-udid> <step> [<step> …]
//
// A step is a combination like `cmd+shift+f`, `alt+up`, `shift+tab`, `ctrl+h`, `escape`,
// `enter`, or `text:Some words` (typed key by key, shift added for capitals and
// symbols), `tap:0.6,0.5` (screen ratios) or `tappx:1238,1376` (screenshot pixels; set
// SIMKEYS_SCREEN=WxH, default 2064x2752), `hold:0.6,0.5,3500` (a finger held still for that
// many ms, screen ratios), or `sleep:250` (ms). Modifiers: cmd, ctrl, alt, shift.
// `keydown:<key-or-modifier>` / `keyup:<key-or-modifier>` press or release ONE key and leave it
// so (Phase 3: a held ⌘= — `keydown:cmd keydown:= sleep:1500 keyup:= keyup:cmd` — shows key
// repeat); not `hold:` (a finger) and not `down` / `up` (the arrows).
// A MOUSE (pointerType "mouse", what the iPad's trackpad is to a page — see "a mouse" below),
// in screen POINTS (the screenshot's pixels ÷ 2): `mouse` (add it and home it), `mmove:x,y`,
// `mdown` / `mup` (left button), `mrdown` / `mrup` (secondary), `mdrag:x1,y1,x2,y2`, and
// `nomouse` (Phase 11: REMOVE the virtual mouse service, so the page's `(any-hover: none)` is a
// finger-only iPad's again — the service outlives the process that added it).
// A MOVING finger (Phase 11), in screen RATIOS like `tap:`: `fdown:x,y[,edge]` (a touch down;
// `edge` is the builder's IndigoHIDEdge, 0–4, default 0 — for record-only probes of a system edge
// gesture), `fmove:x,y,ms` (glide the SAME contact from its last point in steps 8 ms apart, each a
// touch-DOWN message at the new point, as facebook/idb drives a moving finger: the builder never
// throttles a down, while any other type sent under 16 ms after the last is freed and returns
// NULL), `fup` (the lift, at the last point), `fdrag:x1,y1,x2,y2,holdms,movems[,holdEndMs]`
// (= `fdown sleep:holdms fmove sleep:holdEndMs fup`; `holdEndMs` defaults to 150, a still end so
// the outline does not fling — 0 for a deliberate fling), `freset` (a lift at (0.5, 0.5) with no
// `fdown`: a clean-up's lift for a finger a killed run left down) and `fpinch:x1,y1,x2,y2,ms`
// (the builder's two-point form, the message Simulator.app's ⌥-pinch sends: two fingers down
// halfway between the midpoint and those points, spread to them — a 2× pinch-out with a finite
// scale). Failure modes: a NULL message lifts the
// finger (a lift at its last point) and exits 1 — never a crash with a finger down; SIGTERM and
// SIGINT lift it too; `fmove` / `fup` without an earlier `fdown` in the same run exit 2; a finger
// still down when the steps end is lifted. Key steps interleave, so a check reads the page
// mid-gesture: `fdown:… sleep:700 f10 sleep:400 fmove:… f10 sleep:400 fup`.
// Phase 12 (the soft keyboard): `hwkb:off` / `hwkb:on` sets the simulated device's HARDWARE-keyboard
// mode from the host — CoreSimulator's `-[SimDevice setHardwareKeyboardEnabled:keyboardType:error:]`,
// with the keyboard type Simulator.app's own `toggleHardwareKeyboard:` passes
// (`IndigoHIDGetKeyboardType()`, read from that method's disassembly in Xcode 26.6) — so a finger's
// focus raises the SOFT keyboard (off) or none (on); it prints what it set and exits 1 if
// CoreSimulator refused. A key step (any combination, `text:`, `keydown:`) is a HID key event, which
// may put the device back into hardware-keyboard mode: a soft-keyboard check sends none.
// `dtap:x,y` is a double tap (screen ratios): two taps whose downs are 120 ms apart.
// Phase 15 (the iPhone Duo, two displays): `SIMKEYS_SCREEN_ID=<n>` sends every finger — `tap:`,
// `hold:`, `dtap:`, `fdown` / `fmove` / `fup` / `fdrag`, `freset`, `fpinch` — to screen n
// (`simctl io <udid> enumerate`'s Screen ID; on a Duo the outer display is 1, the inner 3), its
// ratios then of THAT panel's native portrait frame; unset, every finger goes to 0x32 as before,
// which on a Duo reaches the inner display only.
// The Xcode it drives (since the App Store replaced Xcode 26.6 with 27.2 on 2026-12-03): the ACTIVE
// one — `DEVELOPER_DIR` when set (the .app or its Contents/Developer, as xcrun allows), else
// `xcode-select -p` — its SimulatorKit tried at <Xcode>/Contents/SharedFrameworks (Xcode 27 moved it
// there) first and at <Xcode>/Contents/Developer/Library/PrivateFrameworks (Xcode 26) last, and its
// developer dir the service context's. When CoreSimulator or none of those loads it exits 3, naming
// the developer dir, where it came from and every path tried with why each failed — never a crash.
// `SIMKEYS_VERBOSE=1` prints the choices (SimulatorKit, developer dir, touch target) to stderr.
//
// How: the simulator's own HID path, the one Simulator.app uses for a connected Mac
// keyboard — CoreSimulator finds the device, SimulatorKit's SimDeviceLegacyHIDClient
// takes Indigo HID messages, and IndigoHIDMessageForKeyboardArbitrary(usage, direction)
// builds a key down (1) or up (2) for a USB HID keyboard usage code. Private API, so it
// can break with an Xcode update: it was written against Xcode 26.6, and runs unchanged on
// Xcode 27.2's and Xcode 27.3 beta 2's SimulatorKit (every symbol and selector it uses is in all
// three; only SimulatorKit's place moved). Built for the
// mobile plan's simulator checks (the shortcut matrix in the iPad simulator), where a
// CGEvent or AppleScript route would steal the user's focus.

import Foundation
import ObjectiveC

let env = ProcessInfo.processInfo.environment

/// The ACTIVE Xcode's developer dir and where that came from: DEVELOPER_DIR when set (it may name the
/// .app or its Contents/Developer, as xcrun allows), else `xcode-select -p` (read, never changed).
/// Nil when neither names one.
let (xcodeDev, xcodeDevSource): (String?, String) = {
  if var dev = env["DEVELOPER_DIR"], !dev.isEmpty {
    while dev.count > 1 && dev.hasSuffix("/") { dev.removeLast() }
    if dev.hasSuffix(".app") { dev += "/Contents/Developer" }
    return (dev, "DEVELOPER_DIR")
  }
  let p = Process()
  p.executableURL = URL(fileURLWithPath: "/usr/bin/xcode-select")
  p.arguments = ["-p"]
  let pipe = Pipe()
  p.standardOutput = pipe
  p.standardError = FileHandle.nullDevice
  guard (try? p.run()) != nil else { return (nil, "xcode-select -p (could not run)") }
  let data = pipe.fileHandleForReading.readDataToEndOfFile()
  p.waitUntilExit()
  var dev = String(decoding: data, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
  guard p.terminationStatus == 0, !dev.isEmpty else {
    return (nil, "xcode-select -p (exit \(p.terminationStatus), no developer dir)")
  }
  while dev.count > 1 && dev.hasSuffix("/") { dev.removeLast() }
  return (dev, "xcode-select -p")
}()

/// Exit 3 with every reason: a load failure is this Mac's toolchain, not a crash (no SIGTRAP, no
/// crash report) — a check reads it as its helper failing, as any other non-zero exit.
func loadFailed(_ what: String, _ tried: [(String, String)]) -> Never {
  var msg = "simkeys: cannot load \(what) — developer dir \(xcodeDev ?? "(none)") (from \(xcodeDevSource))"
  msg += tried.isEmpty ? "\n" : "; tried:\n"
  for (path, why) in tried { msg += "  \(path): \(why)\n" }
  fputs(msg, stderr)
  exit(3)
}
/// dlopen PATH, or why not: absent, or dyld's own error.
func tryLoad(_ path: String) -> (UnsafeMutableRawPointer?, String) {
  guard FileManager.default.fileExists(atPath: path) else { return (nil, "no such file") }
  if let h = dlopen(path, RTLD_NOW) { return (h, "loaded") }
  return (nil, dlerror().map { String(cString: $0) } ?? "dlopen failed")
}

let coreSimulatorPath = "/Library/Developer/PrivateFrameworks/CoreSimulator.framework/Versions/A/CoreSimulator"
let (coreSimulator, coreSimulatorWhy) = tryLoad(coreSimulatorPath)
if coreSimulator == nil { loadFailed("CoreSimulator", [(coreSimulatorPath, coreSimulatorWhy)]) }

/// The active Xcode's SimulatorKit: Contents/SharedFrameworks (Xcode 27) first, Contents/Developer/
/// Library/PrivateFrameworks (Xcode 26) last — the first that loads.
let (developerDir, simulatorKitPath, sk): (String, String, UnsafeMutableRawPointer) = {
  guard let dev = xcodeDev else { loadFailed("SimulatorKit: no active Xcode", []) }
  let bin = "SimulatorKit.framework/Versions/A/SimulatorKit"
  let candidates = [
    (dev as NSString).deletingLastPathComponent + "/SharedFrameworks/" + bin,
    dev + "/Library/PrivateFrameworks/" + bin,
  ]
  var tried: [(String, String)] = []
  for path in candidates {
    let (h, why) = tryLoad(path)
    if let h { return (dev, path, h) }
    tried.append((path, why))
  }
  loadFailed("SimulatorKit from the active Xcode", tried)
}()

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
guard let ctx = ctxFn(ctxCls, ctxSel, developerDir as NSString, nil)?.takeUnretainedValue() else {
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

// MARK: touches

// IndigoHIDMessageForMouseNSEvent(CGPoint *, CGPoint *, IndigoHIDTarget, NSEventType, NSSize,
// IndigoHIDEdge) builds a touch contact; SimulatorKit has no single-touch builder, so — as
// facebook/idb's SimulatorIndigoHID.touchMessage does — the contact (IndigoTouch, 0x70 bytes at
// 0x30) is copied into a hand-built single-touch envelope. Offsets are idb's Indigo.h
// (pack 4): innerSize 0x18, eventType 0x1c, payload 0x20 { eventKind 0x20, timestamp 0x24,
// event 0x30 }, payload size 0x90, the duplicated contact's field1/field2 at 0xC0/0xC4.
typealias MouseFn = @convention(c) (
  UnsafeMutablePointer<CGPoint>?, UnsafeMutablePointer<CGPoint>?, UInt32, UInt, CGSize, UInt32
) -> UnsafeMutableRawPointer?
guard let mouseSym = dlsym(sk, "IndigoHIDMessageForMouseNSEvent") else { fatalError("simkeys: no touch builder") }
let mouseMessage = unsafeBitCast(mouseSym, to: MouseFn.self)

func sendRaw(_ msg: UnsafeMutableRawPointer) {
  let sem = DispatchSemaphore(value: 0)
  let done: @convention(block) (NSError?) -> Void = { err in
    if let err { fputs("simkeys: send failed: \(err.localizedDescription)\n", stderr) }
    sem.signal()
  }
  sendFn(client, sendSel, msg, true, queue, unsafeBitCast(done, to: AnyObject.self))
  sem.wait()
}

/// The Indigo HID target every finger goes to (Phase 15). Unset: 0x32, what every earlier check sends
/// (a single-display device's screen; on an iPhone Duo the INNER display, even while it is closed and
/// dark — a tap then reaches nothing). `SIMKEYS_SCREEN_ID=<n>`: SimulatorKit's
/// IndigoHIDTargetForScreen(n) = n | 0x40000000 — its whole body in Xcode 26.6 (`orr w0, w0,
/// #0x40000000`); Xcode 27.3 no longer exports it, so it is computed here. Measured on a Duo: screen 1
/// reaches the outer display, screen 3 the inner (the same as 0x32).
let touchTarget: UInt32 = {
  guard let s = env["SIMKEYS_SCREEN_ID"], !s.isEmpty else { return 0x32 }
  guard let n = UInt32(s), n < 0x4000_0000 else {
    fputs("simkeys: SIMKEYS_SCREEN_ID is a screen number (simctl io <udid> enumerate), not \(s)\n", stderr)
    exit(2)
  }
  return n | 0x4000_0000
}()
if env["SIMKEYS_VERBOSE"] != nil {
  fputs("simkeys: SimulatorKit \(simulatorKitPath), developer dir \(developerDir) (from \(xcodeDevSource)), touch target 0x\(String(touchTarget, radix: 16))\n", stderr)
}

/// The finger this run has down (Phase 11), as screen ratios: where a lift goes, whatever ends the
/// run — a NULL message, a signal, or the steps running out.
var fingerAt: (Double, Double)? = nil

/// One touch transition at a point given as a 0…1 ratio of the screen (top-left origin): a down
/// (also each step of a moving finger) or a lift. False when SimulatorKit built no message.
@discardableResult
func touchSend(_ x: Double, _ y: Double, down: Bool, edge: UInt32 = 0) -> Bool {
  var p = CGPoint(x: x, y: y)
  guard let src = mouseMessage(&p, nil, touchTarget, down ? 1 : 2, CGSize(width: 1, height: 1), edge) else {
    return false
  }
  src.storeBytes(of: x, toByteOffset: 0x3C, as: Double.self) // xRatio (unaligned writes: pack 4)
  src.storeBytes(of: y, toByteOffset: 0x44, as: Double.self) // yRatio
  let payload = 0x90, size = 0xB0 + payload
  guard let m = calloc(1, size) else { free(src); return false }
  m.storeBytes(of: UInt32(payload), toByteOffset: 0x18, as: UInt32.self)
  m.storeBytes(of: UInt8(2), toByteOffset: 0x1C, as: UInt8.self) // single touch
  m.storeBytes(of: UInt32(0xB), toByteOffset: 0x20, as: UInt32.self)
  m.storeBytes(of: mach_absolute_time(), toByteOffset: 0x24, as: UInt64.self)
  memcpy(m.advanced(by: 0x30), src.advanced(by: 0x30), 0x70)
  free(src)
  memcpy(m.advanced(by: 0x20 + payload), m.advanced(by: 0x20), payload)
  m.storeBytes(of: UInt32(1), toByteOffset: 0x20 + payload + 0x10, as: UInt32.self)
  m.storeBytes(of: UInt32(2), toByteOffset: 0x20 + payload + 0x14, as: UInt32.self)
  sendRaw(m)
  return true
}

/// Lift the finger this run has down, if any (direction 2 at its last point).
func liftFinger() {
  guard let (x, y) = fingerAt else { return }
  fingerAt = nil
  touchSend(x, y, down: false)
}

/// A finger transition that must not fail with the finger down: on a NULL message, lift it and
/// exit 1 (a tap's or a hold's down and up go through here too).
func touch(_ x: Double, _ y: Double, down: Bool, edge: UInt32 = 0) {
  if touchSend(x, y, down: down, edge: edge) {
    fingerAt = down ? (x, y) : nil
    return
  }
  fputs("simkeys: SimulatorKit built no touch message at (\(x), \(y)) — the finger is lifted\n", stderr)
  liftFinger()
  exit(1)
}

// SIGTERM / SIGINT (a check's clean-up killing a background finger sequence) lift the finger
// first: a finger left down would hold every later tap of the run hostage.
var signalSources: [DispatchSourceSignal] = []
for sig in [SIGTERM, SIGINT] {
  signal(sig, SIG_IGN)
  let s = DispatchSource.makeSignalSource(signal: sig, queue: DispatchQueue.global())
  s.setEventHandler {
    liftFinger()
    exit(128 + sig)
  }
  s.resume()
  signalSources.append(s)
}

/// Glide the finger this run has down to (x, y) over `ms`, a touch-DOWN message every 8 ms.
func fingerTo(_ x: Double, _ y: Double, ms: Double) {
  guard let (cx, cy) = fingerAt else { fputs("simkeys: fmove without an fdown in this run\n", stderr); exit(2) }
  let n = max(1, Int((ms / 8).rounded(.up)))
  for i in 1...n {
    let t = Double(i) / Double(n)
    touch(cx + (x - cx) * t, cy + (y - cy) * t, down: true)
    if i < n { usleep(8_000) }
  }
}

/// Two fingers (Phase 11's `two-finger` group): the builder's own two-point message, which is what
/// Simulator.app's ⌥-pinch sends — the contacts down HALFWAY between the midpoint and (x1, y1) and
/// (x2, y2), spread to those points over `ms` (a 2× pinch-out), then lifted. They start apart
/// because WebKit's gesture scale is the contacts' distance over their distance at the start: both
/// down at the midpoint, as this first did, it was 0/0 — NaN, which emptied the outline until ⌘0
/// (Phase 11 review R14). Exits 1 if SimulatorKit builds no message.
func pinch(_ x1: Double, _ y1: Double, _ x2: Double, _ y2: Double, ms: Double) {
  let (mx, my) = ((x1 + x2) / 2, (y1 + y2) / 2)
  let (s1, s2) = (CGPoint(x: (mx + x1) / 2, y: (my + y1) / 2), CGPoint(x: (mx + x2) / 2, y: (my + y2) / 2))
  func send(_ a: CGPoint, _ b: CGPoint, down: Bool) -> Bool {
    var p1 = a, p2 = b
    guard let m = mouseMessage(&p1, &p2, touchTarget, down ? 1 : 2, CGSize(width: 1, height: 1), 0) else { return false }
    sendRaw(m)
    return true
  }
  let n = max(1, Int((ms / 8).rounded(.up)))
  var last = (s1, s2)
  guard send(last.0, last.1, down: true) else { fputs("simkeys: no two-finger message\n", stderr); exit(1) }
  for i in 1...n {
    let t = Double(i) / Double(n)
    last = (CGPoint(x: s1.x + (x1 - s1.x) * t, y: s1.y + (y1 - s1.y) * t), CGPoint(x: s2.x + (x2 - s2.x) * t, y: s2.y + (y2 - s2.y) * t))
    guard send(last.0, last.1, down: true) else {
      _ = send(last.0, last.1, down: false)
      fputs("simkeys: no two-finger message mid-pinch — lifted\n", stderr); exit(1)
    }
    usleep(8_000)
  }
  _ = send(last.0, last.1, down: false)
}

/// The simulated screen in pixels, for `tappx:` (default: iPad Pro 13-inch M5).
let screenPx: (Double, Double) = {
  let s = ProcessInfo.processInfo.environment["SIMKEYS_SCREEN"] ?? "2064x2752"
  let p = s.split(separator: "x").compactMap { Double($0) }
  return p.count == 2 ? (p[0], p[1]) : (2064, 2752)
}()

// MARK: a mouse (a pointer, not a finger)

// The iPad's trackpad reaches a web page as pointerType "mouse" (measured on the real iPad,
// Phase 1 gate 1), and that is the input Phase 10 moved onto pointer events — so the
// simulator has to be driven by a POINTER too, which a tap is not. SimulatorHID offers
// two virtual pointer services: IndigoHIDMessageToCreatePointerService adds a TRACKPAD
// (service id 53, "TrackpadService.53") and IndigoHIDMessageToCreateMouseService a MOUSE
// (id 54). Measured in the iPad simulator against a page logging every event: the mouse's
// relative moves and button changes arrive exactly as the desktop's do — pointerType
// "mouse", pointerId 1, pointerdown → mousedown → pointermove(buttons 1)… → pointerup →
// mouseup → click — while the trackpad service's clicks arrived as pointerType "touch"
// (its clicks want the multitouch frames Simulator.app forwards from a real trackpad), so
// the mouse is the one used. Each report is an IOHIDEvent built with IOKit's own
// constructors — a relative pointer event (type 17) carrying a pointer child, plus a button
// child when the button mask changes — converted by SimulatorKit's
// IndigoHIDMessageForPointerEventFromHIDEventRef, whose target MUST be the service's id: an
// event for a target with no service is an assertion failure that kills backboardd
// (SimHIDVirtualServiceManager serviceForIndigoHIDData:, measured). Moves are RELATIVE and
// 1:1 in screen points; the pointer clamps at the screen's edges (and inside its rounded
// corners), which is how a step sequence starts from a known place: `mouse` homes it.
let iokit = dlopen("/System/Library/Frameworks/IOKit.framework/IOKit", RTLD_NOW)
typealias ServiceFn = @convention(c) () -> UnsafeMutableRawPointer?
typealias PointerMsgFn = @convention(c) (UnsafeRawPointer, UInt32) -> UnsafeMutableRawPointer?
typealias RelEventFn = @convention(c) (CFAllocator?, UInt64, Double, Double, Double, UInt32, UInt32) -> UnsafeRawPointer?
typealias ButtonEventFn = @convention(c) (CFAllocator?, UInt64, UInt32, UInt8, UInt8, UInt32) -> UnsafeRawPointer?
typealias AppendFn = @convention(c) (UnsafeRawPointer, UnsafeRawPointer, UInt32) -> Void
let mouseTarget: UInt32 = 54
var mouseAt: (Double, Double)? = nil
var mouseMask: UInt32 = 0

func sendPointer(_ dx: Double, _ dy: Double, mask: UInt32, button: Bool = false) {
  guard let iokit,
        let relSym = dlsym(iokit, "IOHIDEventCreateRelativePointerEvent"),
        let btnSym = dlsym(iokit, "IOHIDEventCreateButtonEvent"),
        let appSym = dlsym(iokit, "IOHIDEventAppendEvent"),
        let msgSym = dlsym(sk, "IndigoHIDMessageForPointerEventFromHIDEventRef")
  else { fatalError("simkeys: no pointer event builders") }
  let rel = unsafeBitCast(relSym, to: RelEventFn.self)
  let append = unsafeBitCast(appSym, to: AppendFn.self)
  let t = mach_absolute_time()
  guard let ev = rel(nil, t, dx, dy, 0, mask, 0), let child = rel(nil, t, dx, dy, 0, mask, 0) else {
    fatalError("simkeys: no pointer event")
  }
  append(ev, child, 0)
  // A button change carries a button child. An explicit press or release always does — a
  // release in a later invocation than its press would otherwise compare equal to the fresh
  // process's mask and go out as a plain move, leaving the button held down.
  if mask != mouseMask || button, let b = unsafeBitCast(btnSym, to: ButtonEventFn.self)(nil, t, mask, 0, mask != 0 ? 1 : 0, 0) {
    append(ev, b, 0)
  }
  mouseMask = mask
  guard let m = unsafeBitCast(msgSym, to: PointerMsgFn.self)(ev, mouseTarget) else {
    fatalError("simkeys: no pointer message")
  }
  sendRaw(m)
}

/// Add the virtual mouse (a second add of the same service is ignored) and put the pointer
/// at a known place: clamp into the top-left corner, then onto the left edge away from the
/// corner's curve (x = 0), then onto the top edge (y = 0) — leaving it at (400, 0).
func mouseHome() {
  guard let sym = dlsym(sk, "IndigoHIDMessageToCreateMouseService"),
        let msg = unsafeBitCast(sym, to: ServiceFn.self)()
  else { fatalError("simkeys: no mouse service message") }
  sendRaw(msg)
  usleep(300_000)
  for (dx, dy) in [(-4000.0, -4000.0), (0, 400), (-4000, 0), (400, 0), (0, -4000)] {
    sendPointer(dx, dy, mask: mouseMask)
    usleep(30_000)
  }
  mouseAt = (400, 0)
}

/// Remove the virtual mouse service (Phase 11): it outlives the process that added it, so a
/// finger-only check starts (and ends) with this. Forgets the saved pointer place too — a later
/// `mouse` homes afresh.
func mouseRemove() {
  guard let sym = dlsym(sk, "IndigoHIDMessageToRemoveMouseService"),
        let msg = unsafeBitCast(sym, to: ServiceFn.self)()
  else { fputs("simkeys: no remove-mouse message\n", stderr); exit(1) }
  sendRaw(msg)
  usleep(300_000)
  mouseAt = nil
  mouseMask = 0
  if let f = mouseState { try? FileManager.default.removeItem(atPath: f) }
}

/// Where the pointer was left, across invocations: `SIMKEYS_MOUSE=<file>` keeps "x,y,buttons" there,
/// so a run of separate calls homes ONCE (homing pushes the pointer into a corner and along
/// an edge, which is nothing to repeat between every step of a pass).
let mouseState = ProcessInfo.processInfo.environment["SIMKEYS_MOUSE"]
func mouseResume() {
  if mouseAt != nil { return }
  if let f = mouseState, let s = try? String(contentsOfFile: f, encoding: .utf8) {
    let v = s.trimmingCharacters(in: .whitespacesAndNewlines).split(separator: ",").compactMap { Double($0) }
    if v.count >= 2 {
      mouseAt = (v[0], v[1])
      if v.count == 3 { mouseMask = UInt32(v[2]) }  // a button still held from an earlier call
      return
    }
  }
  mouseHome()
}

/// Glide to (x, y) in screen points, in moves of at most `step` points 8 ms apart — a
/// steady drag the page sees as a stream of pointermoves, not one jump.
func mouseTo(_ x: Double, _ y: Double, step: Double = 8) {
  mouseResume()
  var (cx, cy) = mouseAt!
  let n = max(1, Int((max(abs(x - cx), abs(y - cy)) / step).rounded(.up)))
  let (sx, sy) = ((x - cx) / Double(n), (y - cy) / Double(n))
  for _ in 0..<n {
    sendPointer(sx, sy, mask: mouseMask)
    cx += sx; cy += sy
    usleep(8_000)
  }
  mouseAt = (x, y)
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

// MARK: the hardware-keyboard mode (Phase 12)

/// `-[SimDevice setHardwareKeyboardEnabled:keyboardType:error:]` (type `B32@0:8B16C20^@24`) with
/// the keyboard type `IndigoHIDGetKeyboardType()` answers — what Simulator.app's I/O ▸ Keyboard ▸
/// Connect Hardware Keyboard sends. Exits 1 when CoreSimulator refuses.
func setHardwareKeyboard(_ on: Bool) {
  typealias TypeFn = @convention(c) () -> UInt32
  let type: UInt8 = dlsym(sk, "IndigoHIDGetKeyboardType").map { UInt8(truncatingIfNeeded: unsafeBitCast($0, to: TypeFn.self)()) } ?? 0
  typealias HwFn = @convention(c) (AnyObject, Selector, Bool, UInt8, UnsafeMutablePointer<NSError?>?) -> Bool
  let sel = NSSelectorFromString("setHardwareKeyboardEnabled:keyboardType:error:")
  guard (device as? NSObject)?.responds(to: sel) == true,
        let imp = class_getMethodImplementation(object_getClass(device), sel)
  else { fputs("simkeys: this CoreSimulator has no setHardwareKeyboardEnabled:keyboardType:error:\n", stderr); exit(1) }
  var err: NSError?
  let ok = unsafeBitCast(imp, to: HwFn.self)(device, sel, on, type, &err)
  guard ok else {
    fputs("simkeys: hwkb:\(on ? "on" : "off") refused: \(err?.localizedDescription ?? "?")\n", stderr)
    exit(1)
  }
  print("hwkb:\(on ? "on" : "off") ok (keyboardType \(type))")
}

for step in args.dropFirst(2) {
  if step.hasPrefix("sleep:") {
    usleep(useconds_t((Int(step.dropFirst(6)) ?? 0) * 1000))
  } else if step == "hwkb:off" || step == "hwkb:on" {
    setHardwareKeyboard(step == "hwkb:on")
  } else if step.hasPrefix("dtap:") {
    // dtap:0.5,0.3 — a double tap (screen ratios): the downs 120 ms apart.
    let xy = step.dropFirst(5).split(separator: ",").compactMap { Double($0) }
    guard xy.count == 2 else { fputs("simkeys: bad \(step)\n", stderr); exit(2) }
    touch(xy[0], xy[1], down: true)
    usleep(50_000)
    touch(xy[0], xy[1], down: false)
    usleep(70_000)
    touch(xy[0], xy[1], down: true)
    usleep(50_000)
    touch(xy[0], xy[1], down: false)
    usleep(tap)
  } else if step == "mouse" {
    mouseHome()
  } else if step == "nomouse" {
    mouseRemove()
  } else if step.hasPrefix("fdown:") {
    // fdown:x,y[,edge] — a finger down (screen ratios), left down for fmove / fup.
    let v = step.dropFirst(6).split(separator: ",").compactMap { Double($0) }
    guard v.count == 2 || v.count == 3 else { fputs("simkeys: bad \(step)\n", stderr); exit(2) }
    if fingerAt != nil { fputs("simkeys: fdown with a finger already down\n", stderr); liftFinger(); exit(2) }
    let edge = v.count == 3 ? UInt32(max(0, min(4, v[2]))) : 0
    touch(v[0], v[1], down: true, edge: edge)
  } else if step.hasPrefix("fmove:") {
    // fmove:x,y,ms — glide the down finger there.
    let v = step.dropFirst(6).split(separator: ",").compactMap { Double($0) }
    guard v.count == 3 else { fputs("simkeys: bad \(step)\n", stderr); liftFinger(); exit(2) }
    fingerTo(v[0], v[1], ms: max(0, v[2]))
  } else if step == "fup" {
    guard fingerAt != nil else { fputs("simkeys: fup without an fdown in this run\n", stderr); exit(2) }
    let (x, y) = fingerAt!
    touch(x, y, down: false)
    usleep(tap)
  } else if step.hasPrefix("fdrag:") {
    // fdrag:x1,y1,x2,y2,holdms,movems[,holdEndMs] — down, held still, moved, held still, lifted.
    let v = step.dropFirst(6).split(separator: ",").compactMap { Double($0) }
    guard v.count == 6 || v.count == 7 else { fputs("simkeys: bad \(step)\n", stderr); exit(2) }
    if fingerAt != nil { fputs("simkeys: fdrag with a finger already down\n", stderr); liftFinger(); exit(2) }
    touch(v[0], v[1], down: true)
    usleep(useconds_t(max(0, v[4]) * 1000))
    fingerTo(v[2], v[3], ms: max(0, v[5]))
    usleep(useconds_t(max(0, v.count == 7 ? v[6] : 150) * 1000))
    touch(v[2], v[3], down: false)
    usleep(tap)
  } else if step == "freset" {
    // A lift with no fdown: the clean-up's, for a finger a killed run may have left down.
    fingerAt = nil
    if !touchSend(0.5, 0.5, down: false) { fputs("simkeys: no touch message for freset\n", stderr); exit(1) }
    usleep(tap)
  } else if step.hasPrefix("fpinch:") {
    let v = step.dropFirst(7).split(separator: ",").compactMap { Double($0) }
    guard v.count == 5 else { fputs("simkeys: bad \(step)\n", stderr); exit(2) }
    pinch(v[0], v[1], v[2], v[3], ms: max(0, v[4]))
  } else if step.hasPrefix("mmove:") || step.hasPrefix("mdrag:") {
    // mmove:x,y — glide there; mdrag:x1,y1,x2,y2 — glide to the first point, press, glide to
    // the second, release (screen points).
    let v = step.drop(while: { $0 != ":" }).dropFirst().split(separator: ",").compactMap { Double($0) }
    let drag = step.hasPrefix("mdrag:")
    guard v.count == (drag ? 4 : 2) else { fputs("simkeys: bad \(step)\n", stderr); exit(2) }
    mouseTo(v[0], v[1])
    if drag {
      usleep(80_000)
      sendPointer(0, 0, mask: 1, button: true)
      usleep(120_000)
      mouseTo(v[2], v[3], step: 4)
      usleep(120_000)
      sendPointer(0, 0, mask: 0, button: true)
      usleep(80_000)
    }
  } else if ["mdown", "mup", "mrdown", "mrup"].contains(step) {
    mouseResume()
    sendPointer(0, 0, mask: step == "mdown" ? 1 : step == "mrdown" ? 2 : 0, button: true)
    usleep(tap)
  } else if step.hasPrefix("tap:") || step.hasPrefix("tappx:") {
    // tap:0.5,0.3 (screen ratios) or tappx:1032,600 (screenshot pixels, see SIMKEYS_SCREEN)
    let px = step.hasPrefix("tappx:")
    let xy = step.drop(while: { $0 != ":" }).dropFirst().split(separator: ",").compactMap { Double($0) }
    guard xy.count == 2 else { fputs("simkeys: bad \(step)\n", stderr); exit(2) }
    let (x, y) = px ? (xy[0] / screenPx.0, xy[1] / screenPx.1) : (xy[0], xy[1])
    touch(x, y, down: true)
    usleep(60_000)
    touch(x, y, down: false)
    usleep(tap)
  } else if step.hasPrefix("hold:") {
    // hold:0.5,0.3,3500 — a finger pressed and held still for that many ms (screen ratios):
    // the SPARC Design System's Hold To Confirm Button, a long-press.
    let v = step.dropFirst(5).split(separator: ",").compactMap { Double($0) }
    guard v.count == 3 else { fputs("simkeys: bad \(step)\n", stderr); exit(2) }
    touch(v[0], v[1], down: true)
    usleep(useconds_t(max(0, v[2]) * 1000))
    touch(v[0], v[1], down: false)
    usleep(tap)
  } else if step.hasPrefix("keydown:") || step.hasPrefix("keyup:") {
    // One key or modifier, pressed or released alone: a held key repeats until its keyup.
    let down = step.hasPrefix("keydown:")
    let name = String(step.drop(while: { $0 != ":" }).dropFirst()).lowercased()
    guard let u = modifier[name] ?? usage[name] else {
      fputs("simkeys: unknown key in \(step)\n", stderr); exit(2)
    }
    send(usage: u, down: down)
    usleep(tap)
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

// A finger still down when the steps end is lifted (Phase 11): a run never leaves one behind.
liftFinger()

if let f = mouseState, let (x, y) = mouseAt {
  try? "\(x),\(y),\(mouseMask)".write(toFile: f, atomically: true, encoding: .utf8)
}
