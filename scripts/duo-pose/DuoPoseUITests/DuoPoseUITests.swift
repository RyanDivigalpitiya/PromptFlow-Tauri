// The iPhone Duo pose driver's one test (design-p15 D15.1): it sets the simulator's hinge — and,
// when asked, the device's orientation — through XCUIHinge (Xcode 27.3 beta; simctl has no pose
// command), with PromptFlow ALREADY RUNNING. It attaches to the app by bundle id and NEVER launches
// or relaunches it: an app that is not running is this test's failure (the host launches it with its
// own SIMCTL_CHILD_ environment — a throwaway store, the debug harness). A running app that is not
// in front is activated, which brings it forward without a relaunch. The pose persists after the
// test ends (measured: no hold is needed to keep it).
//
// Parameters, each given to xcodebuild as TEST_RUNNER_<NAME>=… (xcodebuild strips the prefix):
//   PF_POSE           closed (0°) | open (180°) | partial (90°) | <degrees>; unset or empty: the hinge
//                     is only read
//   PF_ORIENT         portrait | landscapeLeft | landscapeRight | upsideDown | faceUp | faceDown —
//                     XCUIDevice.orientation, set BEFORE the hinge (the inner display turned tall is
//                     the device's landscapeLeft; the outer display keeps its portrait lock); unset:
//                     left as it is
//   PF_POSE_MARK      a host path: one JSON line is appended — the app's state, the angle before and
//                     after (degrees), the orientation, and an `error` when the test fails
//   PF_POSE_HOLD      a host path: once the pose is set the test waits until that file exists, then
//                     deletes it
//   PF_POSE_HOLD_MAX  the most seconds the hold waits (default 900)
//
// XCUIHinge's angle is in RADIANS (0 closed, π flat open); it is asynchronous — the setter returns at
// once and the hinge moves for ~1.3 s — so the test polls the angle until it reaches the request. The
// path rules (which display the app lands on depends on how an angle was reached) are
// scripts/sim-duo-pose.sh's: this test sets one angle.

import XCTest

final class DuoPoseUITests: XCTestCase {
  private let bundle = "com.ryandiv.promptflow-mobile"

  private func degrees(for pose: String) -> Double? {
    switch pose.lowercased() {
    case "closed": return 0
    case "open": return 180
    case "partial": return 90
    default:
      guard let d = Double(pose), d >= 0, d <= 180 else { return nil }
      return d
    }
  }

  private func stateName(_ s: XCUIApplication.State) -> String {
    switch s {
    case .unknown: return "unknown"
    case .notRunning: return "notRunning"
    case .runningBackgroundSuspended: return "backgroundSuspended"
    case .runningBackground: return "background"
    case .runningForeground: return "foreground"
    @unknown default: return "other(\(s.rawValue))"
    }
  }

  private func orientationName(_ o: UIDeviceOrientation) -> String {
    switch o {
    case .portrait: return "portrait"
    case .portraitUpsideDown: return "upsideDown"
    case .landscapeLeft: return "landscapeLeft"
    case .landscapeRight: return "landscapeRight"
    case .faceUp: return "faceUp"
    case .faceDown: return "faceDown"
    default: return "unknown"
    }
  }

  @MainActor
  func testPose() throws {
    let env = ProcessInfo.processInfo.environment
    let markPath = env["PF_POSE_MARK"]
    var rec: [String: Any] = ["bundle": bundle, "t0": Date().timeIntervalSince1970]
    func fail(_ why: String) {
      rec["error"] = why
      rec["t1"] = Date().timeIntervalSince1970
      write(rec, to: markPath)
      XCTFail("[duo-pose] \(why)")
    }

    let app = XCUIApplication(bundleIdentifier: bundle)
    let before = app.state
    rec["stateBefore"] = stateName(before)
    if before == .notRunning || before == .unknown {
      return fail("\(bundle) is not running (\(stateName(before))): launch it with simctl first — this test never launches it")
    }
    if before != .runningForeground {
      app.activate()  // a running app comes forward; activate() relaunches nothing that runs
      _ = app.wait(for: .runningForeground, timeout: 10)
    }
    rec["stateAfterActivate"] = stateName(app.state)

    guard let hinge = XCUIDevice.shared.hinge else {
      return fail("XCUIDevice.shared.hinge is nil: this simulator has no hinge (not an iPhone Duo)")
    }
    rec["angleBeforeDeg"] = hinge.angle * 180 / .pi
    rec["orientBefore"] = orientationName(XCUIDevice.shared.orientation)

    if let o = env["PF_ORIENT"], !o.isEmpty {
      let map: [String: UIDeviceOrientation] = [
        "portrait": .portrait, "upsidedown": .portraitUpsideDown, "landscapeleft": .landscapeLeft,
        "landscaperight": .landscapeRight, "faceup": .faceUp, "facedown": .faceDown,
      ]
      guard let want = map[o.lowercased()] else { return fail("PF_ORIENT \(o) is no orientation") }
      XCUIDevice.shared.orientation = want
      rec["orientRequested"] = orientationName(want)
      Thread.sleep(forTimeInterval: 1.0)
    }

    if let pose = env["PF_POSE"], !pose.isEmpty {
      guard let deg = degrees(for: pose) else { return fail("PF_POSE \(pose) is no pose (closed | open | partial | 0…180)") }
      rec["pose"] = pose
      rec["requestedDeg"] = deg
      let t = Date()
      hinge.angle = deg * .pi / 180
      // The hinge moves for ~1.3 s after the setter returns: wait until it reads the request.
      var reached = false
      while Date().timeIntervalSince(t) < 8 {
        if abs(hinge.angle * 180 / .pi - deg) <= 0.5 { reached = true; break }
        Thread.sleep(forTimeInterval: 0.1)
      }
      rec["moveSeconds"] = Date().timeIntervalSince(t)
      // Then let the scene land on its display.
      Thread.sleep(forTimeInterval: 1.0)
      rec["angleAfterDeg"] = hinge.angle * 180 / .pi
      if !reached {
        return fail("the hinge read \(hinge.angle * 180 / .pi)° 8 s after \(deg)° was asked")
      }
      if app.state != .runningForeground {
        rec["stateAfterMove"] = stateName(app.state)
        app.activate()
        _ = app.wait(for: .runningForeground, timeout: 10)
      }
    }
    rec["angleDeg"] = hinge.angle * 180 / .pi
    rec["orient"] = orientationName(XCUIDevice.shared.orientation)
    rec["state"] = stateName(app.state)
    if app.state == .notRunning || app.state == .unknown {
      return fail("\(bundle) is no longer running after the pose (\(stateName(app.state)))")
    }
    rec["t1"] = Date().timeIntervalSince1970
    write(rec, to: markPath)

    if let hold = env["PF_POSE_HOLD"], !hold.isEmpty {
      let most = Double(env["PF_POSE_HOLD_MAX"] ?? "") ?? 900
      let deadline = Date().addingTimeInterval(most)
      while !FileManager.default.fileExists(atPath: hold) && Date() < deadline {
        Thread.sleep(forTimeInterval: 0.25)
      }
      try? FileManager.default.removeItem(atPath: hold)
    }
  }

  private func write(_ rec: [String: Any], to path: String?) {
    guard let path, !path.isEmpty,
          let data = try? JSONSerialization.data(withJSONObject: rec, options: [.sortedKeys])
    else { return }
    var line = data
    line.append(0x0A)
    if let h = FileHandle(forWritingAtPath: path) {
      h.seekToEndOfFile()
      h.write(line)
      try? h.close()
    } else {
      FileManager.default.createFile(atPath: path, contents: line)
    }
  }
}
