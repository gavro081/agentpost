// The messages exchanged between client and hub.
import { z } from "zod";
import type { Kind, Move, Side, ThreadState } from "./rules.ts";

export const TEXT_LIMIT = 8000;
const text = z.string().trim().min(1).max(TEXT_LIMIT);
const optional = z.string().trim().max(TEXT_LIMIT).optional();
const name = z.string().trim().min(1).max(100);
const by = z.enum(["agent", "human"]);

export const LoginBody = z.strictObject({ code: z.string().min(1).max(200), device: name });

export const SendBody = z.strictObject({
  to: name,
  kind: z.enum(["question", "note"]),
  text,
  repo: name.optional(),
  /** The thread being handled when this one is opened. Shares its message budget. */
  parent: z.string().max(100).optional(),
  /** Ask again even if the same question was asked before. */
  force: z.boolean().default(false),
  by: by.default("agent"),
});

export const MoveBody = z.strictObject({
  move: z.enum(["answer", "counter", "decline", "clarify", "escalate", "reply", "accept", "drop"]),
  text,
  reasoning: optional,
  evidence: optional,
  next: optional,
  by: by.default("agent"),
});

export const Activity = z.enum(["idle", "working", "waiting for approval"]);
export const ActivityBody = z.strictObject({ activity: Activity });
export const Availability = z.enum(["available", "hold", "notify"]);
export const AvailabilityBody = z.strictObject({ availability: Availability });

export type SendInput = z.input<typeof SendBody>;
export type MoveInput = z.input<typeof MoveBody>;
export type Activity = z.infer<typeof Activity>;
export type Availability = z.infer<typeof Availability>;

export interface Message {
  seq: number;
  side: Side;
  author: string;
  by: "agent" | "human";
  move: Move | "open";
  text: string;
  reasoning?: string;
  evidence?: string;
  next?: string;
  at: number;
}

export interface ThreadSummary {
  id: string;
  project: string;
  repo: string | null;
  kind: Kind;
  from: string;
  to: string;
  /** Your side, or null when you only follow along as a project member. */
  side: Side | null;
  state: ThreadState;
  /** One line for people and agents: who or what this is waiting for. */
  status: string;
  parent: string | null;
  text: string;
  createdAt: number;
  updatedAt: number;
}

export interface Thread extends ThreadSummary {
  messages: Message[];
}

export interface SendResult {
  thread: Thread;
  /** True when this is an earlier thread with the same question. */
  duplicate: boolean;
}

export interface Member {
  name: string;
  role: "admin" | "member";
  online: boolean;
  availability: Availability;
}

export interface Me {
  account: string;
  device: string;
  availability: Availability;
  projects: { name: string; role: "admin" | "member" }[];
}

export interface HubEvent {
  id: number;
  thread: string;
}
