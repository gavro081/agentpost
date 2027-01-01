// Projects, accounts and access. Used by commands on the server.
import { createHash, randomBytes } from "node:crypto";
import type { HostRepo } from "./git-host.ts";
import type { Store } from "./store.ts";

const INVITE_MS = 7 * 24 * 60 * 60 * 1000;

export class HubError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export const hash = (secret: string) => createHash("sha256").update(secret).digest("hex");
export const secret = (prefix: string) => `${prefix}_${randomBytes(24).toString("base64url")}`;

export class Admin {
  private readonly store: Store;
  private readonly now: () => number;
  constructor(store: Store, now: () => number = Date.now) {
    this.store = store;
    this.now = now;
  }

  private id(table: "accounts" | "projects", name: string): number {
    const row = this.store.one(`SELECT id FROM ${table} WHERE name = ?`, name);
    if (!row) throw new HubError(404, "not-found", `There is no ${table.slice(0, -1)} called "${name}".`);
    return row.id;
  }
  private create(table: "accounts" | "projects", name: string) {
    if (!/^[\p{L}\p{N}][\p{L}\p{N}._ -]{0,99}$/u.test(name))
      throw new HubError(400, "bad-name", "A name starts with a letter or number and may contain spaces, dots, - and _.");
    if (this.store.one(`SELECT 1 FROM ${table} WHERE name = ?`, name))
      throw new HubError(409, "exists", `There is already a ${table.slice(0, -1)} called "${name}".`);
    this.store.run(`INSERT INTO ${table} (name) VALUES (?)`, name);
  }

  createProject(name: string) {
    this.create("projects", name);
  }
  /** Returns the one-time invite code. */
  createAccount(name: string): string {
    this.create("accounts", name);
    return this.invite(name);
  }
  invite(account: string): string {
    const code = secret("invite");
    this.store.run("INSERT INTO invites (hash, account, expires) VALUES (?, ?, ?)", hash(code), this.id("accounts", account), this.now() + INVITE_MS);
    return code;
  }
  /** Without a role, someone who is already in the project keeps theirs. Returns the role they had before. */
  addMember(project: string, account: string, role?: "admin" | "member"): "admin" | "member" | undefined {
    const p = this.id("projects", project), a = this.id("accounts", account);
    return this.store.transaction(() => {
      const before = this.role(p, a);
      if (before === undefined) this.store.run("INSERT INTO memberships (project, account, role) VALUES (?, ?, ?)", p, a, role ?? "member");
      else if (role !== undefined) this.store.run("UPDATE memberships SET role = ? WHERE project = ? AND account = ?", role, p, a);
      if (before === "admin") this.keepAnAdmin(p);
      return before;
    });
  }
  removeMember(project: string, account: string) {
    const p = this.id("projects", project), a = this.id("accounts", account);
    this.store.transaction(() => {
      const before = this.role(p, a);
      this.store.run("DELETE FROM memberships WHERE project = ? AND account = ?", p, a);
      if (before === "admin") this.keepAnAdmin(p);
    });
  }
  private role(project: number, account: number): "admin" | "member" | undefined {
    return this.store.one("SELECT role FROM memberships WHERE project = ? AND account = ?", project, account)?.role;
  }
  /** Call it inside a transaction, after the change, so that refusing undoes it. */
  private keepAnAdmin(project: number) {
    if (!this.store.one("SELECT 1 FROM memberships WHERE project = ? AND role = 'admin'", project))
      throw new HubError(409, "last-admin", "A project needs at least one admin.");
  }
  /** Its name is the last part of the address, which is also how clients name a checkout. */
  addRepo(project: string, r: HostRepo): string {
    const name = r.path.split("/").at(-1)!;
    const id = this.id("projects", project);
    if (this.store.one("SELECT 1 FROM repos WHERE project = ? AND name = ?", id, name)) throw new HubError(409, "exists", `There is already a repo called ${name} in ${project}.`);
    this.store.run("INSERT INTO repos (id, project, name, kind, origin, path) VALUES (?, ?, ?, ?, ?, ?)", this.store.nextId("repos"), id, name, r.kind, r.origin, r.path);
    return name;
  }
  removeRepo(project: string, name: string) {
    if (!this.store.run("DELETE FROM repos WHERE project = ? AND name = ?", this.id("projects", project), name).changes)
      throw new HubError(404, "not-found", `There is no repo called ${name} in ${project}.`);
  }
  /** Revokes one device, or all of an account's devices and unused invites. */
  revoke(account: string, device?: string): number {
    const id = this.id("accounts", account);
    return this.store.transaction(() => {
      if (device === undefined) {
        this.store.run("DELETE FROM invites WHERE account = ?", id);
        this.store.run("DELETE FROM web_access WHERE account = ?", id);
      }
      const devices = this.store.all("SELECT id FROM devices WHERE account = ? AND name = coalesce(?, name)", id, device ?? null);
      for (const d of devices) this.dropDevice(id, d.id);
      return devices.length;
    });
  }
  private dropDevice(account: number, device: number) {
    // Web pages opened from it end as well. Older ones do not say where they were opened.
    this.store.run("DELETE FROM web_access WHERE account = ? AND coalesce(device, ?) = ?", account, device, device);
    // Another device may take over its turns at once.
    this.store.run("UPDATE threads SET claim_device = NULL, claim_until = 0, activity = 'idle' WHERE claim_device = ?", device);
    for (const table of ["profiles", "shared_names", "seen_on"]) this.store.run(`DELETE FROM ${table} WHERE device = ?`, device);
    this.store.run("DELETE FROM devices WHERE id = ?", device);
  }
  /** A device signs itself out. `successor` is the same machine, signed in again to the same account: it continues what this one had. */
  signOut(device: number, successor?: number) {
    this.store.transaction(() => {
      if (successor !== undefined && successor !== device) {
        this.store.run("UPDATE threads SET claim_device = ? WHERE claim_device = ?", successor, device);
        this.store.run("UPDATE transfers SET receiver_device = ? WHERE receiver_device = ?", successor, device);
        for (const table of ["profiles", "shared_names", "seen_on", "collected"])
          this.store.run(`UPDATE OR IGNORE ${table} SET device = ? WHERE device = ?`, successor, device);
      }
      this.dropDevice(this.store.one("SELECT account FROM devices WHERE id = ?", device)!.account, device);
    });
  }
  list() {
    return {
      projects: this.store.all("SELECT name FROM projects ORDER BY name").map((p) => ({
        name: p.name as string,
        members: this.store.all(
          `SELECT a.name, m.role FROM memberships m JOIN accounts a ON a.id = m.account JOIN projects p ON p.id = m.project
           WHERE p.name = ? ORDER BY a.name`, p.name) as { name: string; role: string }[],
        repos: this.store.all("SELECT r.* FROM repos r JOIN projects p ON p.id = r.project WHERE p.name = ? ORDER BY r.name", p.name)
          .map((r) => ({ address: `${r.origin}/${r.path}`, problem: r.problem as string | null })),
      })),
      accounts: this.store.all("SELECT id, name FROM accounts ORDER BY name").map((a) => ({
        name: a.name as string,
        devices: this.store.all("SELECT name FROM devices WHERE account = ?", a.id).map((d) => d.name as string),
      })),
    };
  }

  login(code: string, device: string): { token: string; account: string } {
    return this.store.transaction(() => {
      const invite = this.store.one(
        "SELECT i.account, a.name FROM invites i JOIN accounts a ON a.id = i.account WHERE i.hash = ? AND i.expires > ?", hash(code), this.now());
      if (!invite) throw new HubError(401, "bad-invite", "This invite code is wrong, used or expired. Ask an admin for a new one.");
      this.store.run("DELETE FROM invites WHERE hash = ?", hash(code));
      const token = secret("agentpost");
      this.store.run("INSERT INTO devices (id, account, name, hash, created) VALUES (?, ?, ?, ?, ?)", this.store.nextId("devices"), invite.account, device, hash(token), this.now());
      return { token, account: invite.name };
    });
  }
}
