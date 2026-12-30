// The thread rules: which moves are allowed, and when a conversation has to stop.
// Pure code, with no network, database or clock, so every rule can be tested directly.

export const LIMITS = {
  /** Agent messages per family of linked threads, the opening message included. */
  messages: 6,
  clarifies: 2,
  /** New threads one person's agents may open with the same teammate, so the limits above cannot be avoided. */
  threadsPerHour: 10,
  /** Named actions cost no tokens, but still run on someone's machine. */
  actionsPerHour: 60,
  /** How long a thread may wait on an agent, and on a person. */
  agentWaitMs: 24 * 60 * 60 * 1000,
  humanWaitMs: 72 * 60 * 60 * 1000,
} as const;

export type Kind = "question" | "request" | "note";
export type Side = "sender" | "receiver";
export type Move = "answer" | "counter" | "decline" | "clarify" | "escalate" | "reply" | "accept" | "drop";
export type Outcome = "answered" | "declined" | "dropped" | "expired" | "closed" | "noted";

export type Waiting =
  /** The agent of one side has the next move. */
  | { on: "agent"; side: Side }
  /** That side's person has to decide. */
  | { on: "human"; side: Side }
  /** A limit was reached: either person may continue, agents may not. */
  | { on: "both-humans" };

export type ThreadState = { kind: Kind; since: number } & (
  | { status: "open"; waiting: Waiting }
  | { status: "closed"; outcome: Outcome }
);

/** Shared by a thread and every thread opened while handling it. */
export interface Budget {
  messages: number;
  clarifies: number;
}

export interface Actor {
  side: Side;
  by: "agent" | "human";
}

export interface Step {
  state: ThreadState;
  budget: Budget;
  /** Set when this step reached a limit and the thread went to both people. */
  limitReached?: true;
}

export class RuleError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

export const newBudget = (): Budget => ({ messages: 0, clarifies: 0 });

const RECEIVER_MOVES: readonly Move[] = ["answer", "counter", "decline", "clarify", "escalate"];
const CLOSING: Partial<Record<Move, Outcome>> = { answer: "answered", decline: "declined", drop: "dropped" };

const other = (side: Side): Side => (side === "sender" ? "receiver" : "sender");
const closed = (kind: Kind, outcome: Outcome, now: number): ThreadState => ({ kind, status: "closed", outcome, since: now });
const open = (kind: Kind, waiting: Waiting, now: number): ThreadState => ({ kind, status: "open", waiting, since: now });

export function openThread(kind: Kind, by: Actor["by"], budget: Budget, now: number): Step {
  if (by === "agent" && budget.messages >= LIMITS.messages)
    throw new RuleError("limit", "This conversation has used all its messages. Tell your user; a person has to continue it.");
  const next = by === "agent" ? { ...budget, messages: budget.messages + 1 } : budget;
  // A note asks for nothing, so it is finished as soon as it is sent.
  if (kind === "note") return { state: closed(kind, "noted", now), budget: next };
  return { state: open(kind, { on: "agent", side: "receiver" }, now), budget: next };
}

/** The moves open to this side. `lastMove` is the last move made by the other side, if any. */
export function allowedMoves(side: Side, lastMove: Move | undefined): readonly Move[] {
  if (side === "receiver") return RECEIVER_MOVES;
  return lastMove === "counter" ? ["accept", "drop", "escalate"] : ["reply", "drop", "escalate"];
}

export function applyMove(
  state: ThreadState,
  budget: Budget,
  actor: Actor,
  move: Move,
  lastOtherMove: Move | undefined,
  now: number,
): Step {
  if (state.status === "closed") throw new RuleError("closed", "This thread is closed. Do not reply to it.");
  const { waiting, kind } = state;
  if (actor.by === "agent" && waiting.on !== "agent")
    throw new RuleError("waiting-on-human", "This thread is waiting for a person. Agents cannot post to it now.");
  if (waiting.on !== "both-humans" && waiting.side !== actor.side)
    throw new RuleError("not-your-turn", "This thread is waiting on the other side.");
  const allowed = allowedMoves(actor.side, lastOtherMove);
  if (!allowed.includes(move))
    throw new RuleError("bad-move", `"${move}" is not possible here. Possible moves: ${allowed.join(", ")}.`);
  if (actor.by === "human" && move === "escalate")
    throw new RuleError("bad-move", "You are the person this would go to.");

  const next: Budget =
    actor.by === "human"
      ? budget
      : { messages: budget.messages + 1, clarifies: budget.clarifies + (move === "clarify" ? 1 : 0) };

  const outcome = CLOSING[move];
  // Closing moves always work: they are what ends a conversation.
  if (outcome) return { state: closed(kind, outcome, now), budget: next };
  // Escalating already hands the thread to a person.
  if (move === "escalate") return { state: open(kind, { on: "human", side: actor.side }, now), budget: next };
  if (actor.by === "agent" && (next.messages >= LIMITS.messages || next.clarifies > LIMITS.clarifies))
    return { state: open(kind, { on: "both-humans" }, now), budget: next, limitReached: true };
  return { state: open(kind, { on: "agent", side: other(actor.side) }, now), budget: next };
}

export function closeByHuman(state: ThreadState, now: number): ThreadState {
  if (state.status === "closed") throw new RuleError("closed", "This thread is already closed.");
  return closed(state.kind, "closed", now);
}

/** Only people can reopen. The conversation gets a fresh budget and goes back to the receiver. */
export function reopenByHuman(state: ThreadState, now: number): Step {
  if (state.status === "open") throw new RuleError("open", "This thread is already open.");
  if (state.kind === "note") throw new RuleError("bad-move", "A note has no conversation to reopen.");
  return { state: open(state.kind, { on: "agent", side: "receiver" }, now), budget: newBudget() };
}

export function expiresAt(state: ThreadState): number | undefined {
  if (state.status === "closed") return undefined;
  return state.since + (state.waiting.on === "agent" ? LIMITS.agentWaitMs : LIMITS.humanWaitMs);
}

export function expire(state: ThreadState, now: number): ThreadState | undefined {
  const at = expiresAt(state);
  return at !== undefined && now >= at ? closed(state.kind, "expired", now) : undefined;
}

/** Text used to recognise the same question asked twice. */
export const duplicateKey = (text: string): string =>
  text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

const COMMON_WORDS = new Set(
  "the and for are was with that this what which when where who how why does did can could would should you your our from have has not but its into about there their them then than also please use used using".split(" "));
/** The words that carry the meaning of a question. */
export const keywords = (text: string): string[] =>
  [...new Set(duplicateKey(text).split(" "))].filter((w) => w.length > 2 && !COMMON_WORDS.has(w));
/** Whether an earlier question is close enough to show before asking again. */
export function isSimilar(a: string, b: string): boolean {
  const [x, y] = [new Set(keywords(a)), new Set(keywords(b))];
  const common = x.intersection(y).size;
  return common >= 3 && common / x.union(y).size >= 0.5;
}

/** A repeated question returns the earlier thread, unless that one ended without an answer. */
export const blocksDuplicate = (state: ThreadState): boolean =>
  state.status === "open" || state.outcome === "answered" || state.outcome === "noted";
