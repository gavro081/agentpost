import type { OtherRequest, WorkItem } from "../../src/shared/api.ts";
import { ago, enc, useLive } from "./api.ts";
import { link } from "./main.tsx";

export function Board({ project }: { project: string }) {
  const { data, error } = useLive<WorkItem[]>(`/projects/${enc(project)}/work`, 15);
  const { data: requests = [] } = useLive<OtherRequest[]>(`/projects/${enc(project)}/requests`, 30);
  if (!data) return <p className="center">{error ? error.message : "Loading…"}</p>;
  const repos = [...new Set([...data, ...requests].map((w) => w.repo))].sort();
  return (
    <main className="page">
      {repos.length === 0 && <p className="empty">Nobody has work in progress. Changed branches appear here by themselves.</p>}
      {repos.map((repo) => (
        <section key={repo}>
          <h2>{repo}</h2>
          <ul className="people">
            {data.filter((w) => w.repo === repo).map((w) => <Item key={w.id} item={w} project={project} shared={sharedPaths(w, data)} />)}
            {requests.filter((r) => r.repo === repo).map((r) => (
              <li key={`!${r.number}`}><div className="grow">
                <p className="row"><span><b>{r.author}</b></span><span className="meta">{ago(r.updatedAt)}</span></p>
                <p>{/^https?:\/\//.test(r.url) ? <a href={r.url} rel="noreferrer noopener" target="_blank">{r.title}</a> : r.title}</p>
              </div></li>
            ))}
          </ul>
        </section>
      ))}
    </main>
  );
}

function sharedPaths(w: WorkItem, all: WorkItem[]): Map<string, string[]> {
  const result = new Map<string, string[]>();
  for (const o of all)
    if (o.repo === w.repo && o.person !== w.person && o.branch !== w.branch && !o.stale && !w.stale)
      for (const p of o.paths) if (w.paths.includes(p)) result.set(p, [...(result.get(p) ?? []), o.person]);
  return result;
}

function Item({ item: w, project, shared }: { item: WorkItem; project: string; shared: Map<string, string[]> }) {
  const paths = [...w.paths].sort((a, b) => Number(shared.has(b)) - Number(shared.has(a)));
  return (
    <li>
      <div className="grow">
        <p className="row"><span><b>{w.person}</b> <code>{w.branch}</code></span><span className="meta">{w.stale && "inactive, "}{ago(w.updatedAt)}</span></p>
        {w.goal && <p>{w.goal}</p>}
        {w.approach && <p className="extra">{w.approach}</p>}
        {w.link && /^https?:\/\//.test(w.link) && <p><a href={w.link} rel="noreferrer noopener" target="_blank">Merge request</a></p>}
        {shared.size > 0 && <p className="overlap">Also changed by {[...new Set([...shared.values()].flat())].join(", ")}: {[...shared.keys()].slice(0, 5).join(", ")}{shared.size > 5 && ` and ${shared.size - 5} more`}</p>}
        {paths.length > 0 && (
          <details><summary>{paths.length} changed {paths.length === 1 ? "file" : "files"}</summary>
            <ul className="paths">{paths.map((p) => <li key={p}><code>{p}</code></li>)}</ul></details>
        )}
        {w.notes.length > 0 && <p className="extra"><span>Notes</span>{w.notes.map((t, i) => <a key={t} href={link({ project, tab: "threads", thread: t })}>{i + 1} </a>)}</p>}
      </div>
    </li>
  );
}
