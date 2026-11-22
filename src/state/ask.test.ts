import { describe, expect, it } from "vitest";
import { answerAsk, askOpen, requestAsk, useAsk, type AskQuestion } from "./ask";

const q = (title: string): AskQuestion => ({
  title,
  message: `${title}?`,
  confirmLabel: "OK",
  tone: "confirm",
  preview: null,
});

describe("the in-app confirm's question", () => {
  it("is up until it is answered, then down", async () => {
    const p = requestAsk(q("one"));
    expect(askOpen()).toBe(true);
    expect(useAsk.getState().req?.title).toBe("one");
    answerAsk(true);
    expect(askOpen()).toBe(false);
    expect(useAsk.getState().req).toBeNull();
    await expect(p).resolves.toBe(true);
  });

  it("resolves exactly once — a second answer is a no-op", async () => {
    let calls = 0;
    const p = requestAsk(q("once")).then((v) => {
      calls++;
      return v;
    });
    answerAsk(false);
    answerAsk(true);
    await expect(p).resolves.toBe(false);
    expect(calls).toBe(1);
  });

  it("answers a pending question NO when a newer one is asked, so no caller hangs", async () => {
    const first = requestAsk(q("first"));
    const second = requestAsk(q("second"));
    await expect(first).resolves.toBe(false);
    expect(useAsk.getState().req?.title).toBe("second");
    answerAsk(true);
    await expect(second).resolves.toBe(true);
  });

  it("an answer naming a question that is gone never answers the next one", async () => {
    const first = requestAsk(q("first"));
    const firstId = useAsk.getState().req!.id;
    answerAsk(false, firstId);
    await expect(first).resolves.toBe(false);
    const second = requestAsk(q("second"));
    answerAsk(true, firstId); // a late answer from the first dialog
    expect(useAsk.getState().req?.title).toBe("second");
    answerAsk(true, useAsk.getState().req!.id);
    await expect(second).resolves.toBe(true);
  });

  it("says which question was ANSWERED in the update that takes it down (AskHost's press catcher, M1); a replaced one is not", async () => {
    const first = requestAsk(q("first"));
    const firstId = useAsk.getState().req!.id;
    const answeredBefore = useAsk.getState().answered;
    const second = requestAsk(q("second"));
    await expect(first).resolves.toBe(false);
    expect(useAsk.getState().answered).toBe(answeredBefore);
    const secondId = useAsk.getState().req!.id;
    expect(secondId).not.toBe(firstId);
    let seen: { req: unknown; answered: number } | null = null;
    const un = useAsk.subscribe((s) => {
      seen ??= { req: s.req, answered: s.answered };
    });
    answerAsk(true, secondId);
    un();
    expect(seen).toEqual({ req: null, answered: secondId });
    await expect(second).resolves.toBe(true);
  });
});
