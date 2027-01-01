import { useState } from "react";
import type { Me, Member } from "../../src/shared/api.ts";
import { api, enc, useLive } from "./api.ts";

const FEATURES = [
  ["files", "Files", "Agents can fetch files that are not in git from teammates’ machines."],
  ["board", "Work board", "Shows who is working on what, and warns about overlaps."],
  ["host", "Merge requests", "Shows open merge requests on the work board, and closes work when it is merged. A server admin has to add the repos first."],
  ["comments", "Notes as comments", "Notes about work with an open merge request are also posted there. Everyone who can see the merge request can read them."],
] as const;

export function People({ me, project, changed }: { me: Me; project: Me["projects"][number]; changed: () => Promise<void> }) {
  const base = `/projects/${enc(project.name)}`;
  const { data, error, reload } = useLive<Member[]>(`${base}/members`, 15);
  const [name, setName] = useState("");
  const [problem, setProblem] = useState("");
  const admin = project.role === "admin";
  if (!data) return <p className="center">{error ? error.message : "Loading…"}</p>;
  const act = async (method: string, path: string, body?: object) => {
    setProblem("");
    let ok = true;
    try {
      await api(method, base + path, body);
    } catch (e) {
      setProblem((e as Error).message);
      ok = false;
    }
    await Promise.all([reload(), changed()]);
    return ok;
  };
  return (
    <main className="page">
      {(problem || error) && <p className="problem" role="alert">{problem || error!.message}</p>}
      <h2>People in {project.name}</h2>
      <ul className="people">
        {data.map((m) => (
          <li key={m.name}>
            <div>
              <p><i className={`dot ${m.online ? "good" : "off"}`} aria-hidden="true" /><b>{m.name}</b> <span className="meta">
                {m.online ? "online" : "offline"}{m.availability !== "available" && ", answers personally"}{m.role === "admin" && " · admin"}</span></p>
              {m.helps.length > 0 && <p className="extra"><span>Helps with</span>{m.helps.join(", ")}</p>}
              {m.actions.map((a) => <p key={a.name} className="extra"><span>Action</span><code>{a.name}</code> {a.description}</p>)}
            </div>
            {admin && m.name !== me.account && (
              <div className="row">
                <select aria-label={`Role of ${m.name}`} value={m.role} onChange={(e) => void act("PUT", `/members/${enc(m.name)}`, { role: e.target.value })}>
                  <option value="member">Member</option><option value="admin">Admin</option>
                </select>
                <button onClick={() => { if (confirm(`Remove ${m.name} from ${project.name}? They lose access to all its threads.`)) void act("DELETE", `/members/${enc(m.name)}`); }}>Remove</button>
              </div>
            )}
          </li>
        ))}
      </ul>
      {admin && (
        <>
          <form className="row" onSubmit={(e) => { e.preventDefault(); void act("POST", `/members/${enc(name.trim())}`).then((ok) => { if (ok) setName(""); }); }}>
            <input aria-label="Account name" placeholder="Account name" required value={name} onChange={(e) => setName(e.target.value)} />
            <button>Add to project</button>
          </form>
          <h2>Features</h2>
          {FEATURES.map(([key, title, text]) => (
            <label key={key} className="feature">
              <input type="checkbox" checked={project.features[key]} onChange={(e) => void act("PUT", "/features", { ...project.features, [key]: e.target.checked })} />
              <span><b>{title}</b><br />{text}</span>
            </label>
          ))}
        </>
      )}
    </main>
  );
}
