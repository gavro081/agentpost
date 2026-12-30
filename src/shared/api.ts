// The messages exchanged between client and hub.
import { z } from "zod";
import type { Kind, Move, Side, ThreadState } from "./rules.ts";

export const TEXT_LIMIT = 8000;
const text = z.string().trim().min(1).max(TEXT_LIMIT);
const optional = z.string().trim().max(TEXT_LIMIT).optional();
const name = z.string().trim().min(1).max(100);
const by = z.enum(["agent", "human"]);
/** Ids of uploaded files to attach. */
const files = z.array(z.string().max(100)).max(10).default([]);
const path = z.string().min(1).max(1000);

export const LoginBody = z.strictObject({ code: z.string().min(1).max(200), device: name });

export const SendBody = z.strictObject({
  to: name,
  kind: z.enum(["question", "request", "note"]),
  text,
  /** Runs one of the receiver's named actions. No agent is involved. */
  action: z.strictObject({ name, params: z.record(z.string().max(100), z.string().max(200)).default({}) }).optional(),
  repo: name.optional(),
  /** The thread being handled when this one is opened. Shares its message budget. */
  parent: z.string().max(100).optional(),
  /** Ask again even if the same question was asked before. */
  force: z.boolean().default(false),
  files,
  by: by.default("agent"),
});

export const MoveBody = z.strictObject({
  move: z.enum(["answer", "counter", "decline", "clarify", "escalate", "reply", "accept", "drop"]),
  text,
  reasoning: optional,
  evidence: optional,
  next: optional,
  files,
  by: by.default("agent"),
});

export const Activity = z.enum(["idle", "working", "waiting for approval"]);
export const ActivityBody = z.strictObject({ activity: Activity });
export const Availability = z.enum(["available", "hold", "notify"]);
export const AvailabilityBody = z.strictObject({ availability: Availability });

export const UploadQuery = z.strictObject({ name: path });
export const FileRequestBody = z.strictObject({ from: name, path, reason: z.string().trim().max(500).default("") });
export const FileUpdateBody = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("asking") }),
  z.strictObject({ state: z.literal("refused"), reason: z.string().max(500) }),
]);
export const SharedNamesBody = z.strictObject({
  files: z.array(z.strictObject({ path, size: z.number().int().min(0), changed: z.number().int(), ask: z.boolean() })).max(5000),
});

export const ProfileBody = z.strictObject({
  helps: z.array(z.string().trim().min(1).max(200)).max(50),
  actions: z.array(z.strictObject({
    name, description: z.string().max(500), parameters: z.record(z.string().max(100), z.string().max(500)),
  })).max(100),
});

export const FeaturesBody = z.strictObject({ files: z.boolean(), board: z.boolean() });
export type Features = z.infer<typeof FeaturesBody>;
const count = z.number().int().min(0);
export const UsageBody = z.strictObject({ model: name, runs: count.max(1), input: count, cached: count, output: count });
export type Usage = z.infer<typeof UsageBody>;
export interface UsageRow extends Usage {
  /** Whose responder ran, and for whom. */
  owner: string;
  sender: string;
}

export type Profile = z.infer<typeof ProfileBody>;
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
  files?: Attachment[];
  at: number;
}

export interface Attachment {
  id: string;
  name: string;
  size: number;
  /** Where the client saved it. Never set by the hub. */
  local?: string;
}

/** requested: with the owner's client. asking: with the owner. ready: on the hub. */
export type TransferState = "requested" | "asking" | "ready" | "collected" | "refused" | "expired";
export interface Transfer {
  id: string;
  project: string;
  owner: string;
  receiver: string | null;
  /** Your side. */
  side: "owner" | "receiver";
  path: string;
  /** Why it was requested, or why it was refused. */
  reason: string;
  state: TransferState;
  size: number;
  hash: string;
  thread: string | null;
  /** Set when one particular device of the receiver asked for it. */
  forThisDevice: boolean;
  updatedAt: number;
}
export interface SharedName {
  owner: string;
  path: string;
  size: number;
  changed: number;
  ask: boolean;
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
  action: { name: string; params: Record<string, string> } | null;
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
  /** What this person offers to help with, and actions their client runs without an agent. */
  helps: string[];
  actions: Profile["actions"];
}

export interface Me {
  account: string;
  device: string;
  availability: Availability;
  projects: { name: string; role: "admin" | "member"; features: Features }[];
}

export interface HubEvent {
  id: number;
  type: "thread" | "file";
  /** Id of the thread or transfer that changed. */
  ref: string;
}
