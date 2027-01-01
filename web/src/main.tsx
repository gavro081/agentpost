import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import type { Me } from "../../src/shared/api.ts";
import { ApiError, api, enc, useLive } from "./api.ts";
import { Board } from "./Board.tsx";
import { People } from "./People.tsx";
import { Threads } from "./Threads.tsx";
import { Usage } from "./Usage.tsx";
import "./style.css";

const TABS = ["threads", "board", "people", "usage"] as const;
type Tab = (typeof TABS)[number];
export interface Place {
  project: string;
  tab: Tab;
  thread?: string;
}

/** The address holds the place, so links and the back button work: #/shop/threads/<id> */
function parse(): Partial<Place> {
  const [project, tab, thread] = location.hash.replace(/^#\/?/, "").split("/").map((s) => { try { return decodeURIComponent(s); } catch { return ""; } });
  return { ...(project && { project }), ...(TABS.includes(tab as Tab) && { tab: tab as Tab }), ...(thread && { thread }) };
}
export const link = (p: Place) => `#/${enc(p.project)}/${p.tab}${p.thread ? `/${enc(p.thread)}` : ""}`;

function App() {
  const [place, setPlace] = useState(parse);
  const { data: me, error, reload } = useLive<Me>("/me", 30);
  useEffect(() => {
    const go = () => setPlace(parse());
    addEventListener("hashchange", go);
    return () => removeEventListener("hashchange", go);
  }, []);

  if (error?.status === 401) return <SignIn />;
  if (!me) return <p className="center">{error ? error.message : "Loading…"}</p>;
  const project = me.projects.find((p) => p.name === place.project) ?? me.projects[0];
  if (!project) return <p className="center">You are not in any project yet. Ask an admin to add you.</p>;
  const tab = place.tab ?? "threads";

  return (
    <>
      <header>
        <strong className="brand">agentpost</strong>
        {me.projects.length > 1 ? (
          <select aria-label="Project" value={project.name} onChange={(e) => { location.hash = link({ project: e.target.value, tab }); }}>
            {me.projects.map((p) => <option key={p.name}>{p.name}</option>)}
          </select>
        ) : <span>{project.name}</span>}
        <nav>
          {TABS.filter((t) => t !== "board" || project.features.board).map((t) => (
            <a key={t} href={link({ project: project.name, tab: t })} aria-current={t === tab ? "page" : undefined}>{t[0]!.toUpperCase() + t.slice(1)}</a>
          ))}
        </nav>
        <span className="who">
          {me.account}
          <button className="quiet" onClick={() => void api("DELETE", "/session").finally(() => location.reload())}>Sign out</button>
        </span>
      </header>
      {error && <p className="problem" role="alert">Not up to date: {error.message}</p>}
      {tab === "threads" && <Threads me={me} project={project.name} {...(place.thread && { thread: place.thread })} />}
      {tab === "board" && <Board project={project.name} />}
      {tab === "people" && <People me={me} project={project} changed={reload} />}
      {tab === "usage" && <Usage project={project.name} />}
    </>
  );
}

function SignIn() {
  return (
    <main className="center">
      <h1>Sign in</h1>
      <p>Run this in a terminal on a machine where you use agentpost:</p>
      <pre>agentpost web</pre>
    </main>
  );
}

const loginCode = () => /^#login=([\w-]+)$/.exec(location.hash)?.[1];

/** Exchanges the one-time code from `agentpost web`, and removes it from the address right away. */
async function start() {
  const root = createRoot(document.getElementById("root")!);
  // A link pasted into an open tab only changes the fragment. Starting over uses it as at page load,
  // and leaves nothing of whoever was signed in before.
  addEventListener("hashchange", () => { if (loginCode()) location.reload(); });
  const code = loginCode();
  if (code) {
    history.replaceState(null, "", "/");
    try {
      await api("POST", "/session", { code });
    } catch (e) {
      root.render(<main className="center"><h1>Could not sign in</h1><p>{(e as ApiError).message}</p></main>);
      return;
    }
  }
  root.render(<StrictMode><App /></StrictMode>);
}
void start();
