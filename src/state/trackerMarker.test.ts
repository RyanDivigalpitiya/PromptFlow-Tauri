import { afterEach, describe, expect, it, vi } from "vitest";
import { abortMarkerDrag, endMarkerDrag, markerDrag, moveMarkerDrag, startMarkerDrag, subscribeMarkerDrag } from "./trackerMarker";

// A drag of Presentation Mode's current marker in progress (Project Tracker step 5.8, D15): one per window, its
// press's abort the one way it ends early.
afterEach(() => abortMarkerDrag());

/** An abort as a press's is: it ends the press, which ends its drag. */
const pressAbort = () => {
  const abort: () => void = vi.fn(() => endMarkerDrag(abort));
  return abort;
};

describe("the marker's drag in progress", () => {
  it("starts under the pressed marker's phase, moves, and ends with its press", () => {
    const seen = vi.fn();
    const off = subscribeMarkerDrag(seen);
    const abort = pressAbort();
    startMarkerDrag("pa", "p2", abort);
    expect(markerDrag()).toEqual({ projectId: "pa", phaseId: "p2" });
    expect(seen).toHaveBeenCalledTimes(1);
    const at = markerDrag();
    moveMarkerDrag("p2");
    expect(markerDrag()).toBe(at);
    expect(seen).toHaveBeenCalledTimes(1);
    moveMarkerDrag("p4");
    expect(markerDrag()).toEqual({ projectId: "pa", phaseId: "p4" });
    expect(seen).toHaveBeenCalledTimes(2);
    endMarkerDrag(abort);
    expect(markerDrag()).toBe(null);
    expect(seen).toHaveBeenCalledTimes(3);
    expect(abort).not.toHaveBeenCalled();
    off();
  });

  it("is ended by a stale press's late end only if it is still that press's", () => {
    const first = pressAbort();
    startMarkerDrag("pa", "p1", first);
    const second = pressAbort();
    startMarkerDrag("pb", "q1", second);
    // A new press aborted the live one first.
    expect(first).toHaveBeenCalledTimes(1);
    expect(markerDrag()).toEqual({ projectId: "pb", phaseId: "q1" });
    endMarkerDrag(first);
    expect(markerDrag()).toEqual({ projectId: "pb", phaseId: "q1" });
    endMarkerDrag(second);
    expect(markerDrag()).toBe(null);
  });

  it("is aborted through its press, storing nothing; with none live an abort or a move does nothing", () => {
    const abort = pressAbort();
    startMarkerDrag("pa", "p1", abort);
    abortMarkerDrag();
    expect(abort).toHaveBeenCalledTimes(1);
    expect(markerDrag()).toBe(null);
    abortMarkerDrag();
    expect(abort).toHaveBeenCalledTimes(1);
    const seen = vi.fn();
    const off = subscribeMarkerDrag(seen);
    moveMarkerDrag("p3");
    expect(markerDrag()).toBe(null);
    expect(seen).not.toHaveBeenCalled();
    off();
  });
});
