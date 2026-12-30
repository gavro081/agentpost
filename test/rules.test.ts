import { describe, expect, it } from "vitest";
import {
  LIMITS, RuleError, applyMove, blocksDuplicate, closeByHuman, duplicateKey, expire, newBudget, openThread, reopenByHuman,
  type Actor, type Move, type Side, type Step,
} from "../src/shared/rules.ts";

const agent = (side: Side): Actor => ({ side, by: "agent" });
const human = (side: Side): Actor => ({ side, by: "human" });
const start = () => openThread("question", "agent", newBudget(), 0);

/** Plays moves in order, tracking the last move of each side. */
function play(steps: [Actor, Move][], from: Step = start()): Step {
  const last: Partial<Record<Side, Move>> = {};
  return steps.reduce((s, [actor, move]) => {
    const next = applyMove(s.state, s.budget, actor, move, last[actor.side === "sender" ? "receiver" : "sender"], 1);
    last[actor.side] = move;
    return next;
  }, from);
}
const code = (f: () => unknown) => {
  try { f(); } catch (e) { return (e as RuleError).code; }
  return "no error";
};

describe("moves", () => {
  it("a question waits on the receiver, a note is finished at once", () => {
    expect(start().state).toMatchObject({ status: "open", waiting: { on: "agent", side: "receiver" } });
    expect(openThread("note", "agent", newBudget(), 0).state).toMatchObject({ status: "closed", outcome: "noted" });
  });
  it.each([["answer", "answered"], ["decline", "declined"]] as const)("%s closes the thread", (move, outcome) => {
    expect(play([[agent("receiver"), move]]).state).toMatchObject({ status: "closed", outcome });
  });
  it("clarify goes to the sender, whose reply goes back", () => {
    const s = play([[agent("receiver"), "clarify"]]);
    expect(s.state).toMatchObject({ waiting: { on: "agent", side: "sender" } });
    expect(play([[agent("receiver"), "clarify"], [agent("sender"), "reply"]]).state).toMatchObject({ waiting: { side: "receiver" } });
  });
  it("a counter can be accepted and carried out, or dropped", () => {
    const counter: [Actor, Move] = [agent("receiver"), "counter"];
    expect(play([counter, [agent("sender"), "accept"]]).state).toMatchObject({ status: "open", waiting: { side: "receiver" } });
    expect(play([counter, [agent("sender"), "drop"]]).state).toMatchObject({ outcome: "dropped" });
    expect(code(() => play([counter, [agent("sender"), "reply"]]))).toBe("bad-move");
  });
  it("only the side being waited on can move, with its own moves", () => {
    expect(code(() => play([[agent("sender"), "reply"]]))).toBe("not-your-turn");
    expect(code(() => play([[agent("receiver"), "accept"]]))).toBe("bad-move");
  });
  it("escalate waits for that side's person, not for an agent or the other person", () => {
    const esc: [Actor, Move] = [agent("receiver"), "escalate"];
    expect(code(() => play([esc, [agent("receiver"), "answer"]]))).toBe("waiting-on-human");
    expect(code(() => play([esc, [human("sender"), "reply"]]))).toBe("not-your-turn");
    expect(play([esc, [human("receiver"), "answer"]]).state).toMatchObject({ outcome: "answered" });
  });
});

describe("limits", () => {
  it("nobody can post to a closed thread, and only a person's reopen changes that", () => {
    const s = play([[agent("receiver"), "answer"]]);
    expect(code(() => play([[agent("receiver"), "answer"]], s))).toBe("closed");
    expect(reopenByHuman(s.state, 2)).toMatchObject({ state: { status: "open" }, budget: newBudget() });
    expect(code(() => closeByHuman(s.state, 2))).toBe("closed");
  });
  it("the third clarify goes to both people", () => {
    const round: [Actor, Move][] = [[agent("receiver"), "clarify"], [agent("sender"), "reply"]];
    const s = play([...round, ...round, [agent("receiver"), "clarify"]]);
    expect(s).toMatchObject({ limitReached: true, state: { waiting: { on: "both-humans" } } });
  });
  it("two agents that never stop are stopped, whatever they try", () => {
    let runs = 0;
    const loop = (s: Step, last: Partial<Record<Side, Move>>, depth: number) => {
      runs++;
      expect(s.budget.messages).toBeLessThanOrEqual(LIMITS.messages);
      if (s.state.status === "closed" || s.state.waiting.on !== "agent") return;
      const side = s.state.waiting.side;
      const otherSide = side === "sender" ? "receiver" : "sender";
      for (const move of ["answer", "counter", "decline", "clarify", "escalate", "reply", "accept", "drop"] as const) {
        let next: Step;
        try { next = applyMove(s.state, s.budget, agent(side), move, last[otherSide], 1); } catch { continue; }
        loop(next, { ...last, [side]: move }, depth + 1);
      }
    };
    loop(start(), {}, 0);
    expect(runs).toBeGreaterThan(20);
  });
  it("a thread opened while handling another shares its budget", () => {
    let budget = newBudget();
    for (let i = 0; i < LIMITS.messages; i++) budget = openThread("question", "agent", budget, 0).budget;
    expect(code(() => openThread("question", "agent", budget, 0))).toBe("limit");
    expect(code(() => openThread("note", "agent", budget, 0))).toBe("limit");
    expect(openThread("question", "human", budget, 0).state.status).toBe("open");
  });
  it("an answer still works when the budget is used up, so work is not lost", () => {
    const full = { messages: LIMITS.messages, clarifies: LIMITS.clarifies };
    expect(applyMove(start().state, full, agent("receiver"), "answer", undefined, 1).state.status).toBe("closed");
    expect(applyMove(start().state, full, agent("receiver"), "counter", undefined, 1).limitReached).toBe(true);
  });
  it("people are not limited, but still take turns at a limit", () => {
    const limited = { ...start(), state: { ...start().state, waiting: { on: "both-humans" } } } as Step;
    expect(code(() => play([[agent("receiver"), "answer"]], limited))).toBe("waiting-on-human");
    expect(play([[human("receiver"), "answer"]], limited).state).toMatchObject({ outcome: "answered" });
    expect(play([[human("sender"), "drop"]], limited).state).toMatchObject({ outcome: "dropped" });
  });
  it("threads expire, later when they wait for a person", () => {
    const s = start().state;
    expect(expire(s, LIMITS.agentWaitMs - 1)).toBeUndefined();
    expect(expire(s, LIMITS.agentWaitMs)).toMatchObject({ outcome: "expired" });
    const e = applyMove(s, newBudget(), agent("receiver"), "escalate", undefined, 0).state;
    expect(expire(e, LIMITS.agentWaitMs)).toBeUndefined();
    expect(expire(e, LIMITS.humanWaitMs)).toMatchObject({ outcome: "expired" });
  });
});

describe("duplicates", () => {
  it("ignores case, spacing and punctuation, but not words", () => {
    expect(duplicateKey("Which env var turns on  the cache?")).toBe(duplicateKey("which ENV var turns on the cache"));
    expect(duplicateKey("restart staging")).not.toBe(duplicateKey("restart production"));
  });
  it("an answered question blocks a repeat, a declined or expired one does not", () => {
    expect(blocksDuplicate(start().state)).toBe(true);
    expect(blocksDuplicate(play([[agent("receiver"), "answer"]]).state)).toBe(true);
    expect(blocksDuplicate(play([[agent("receiver"), "decline"]]).state)).toBe(false);
  });
});
