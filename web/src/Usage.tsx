import { useState } from "react";
import type { UsageRow } from "../../src/shared/api.ts";
import { enc, useLive } from "./api.ts";

const n = (x: number) => x.toLocaleString();

export function Usage({ project }: { project: string }) {
  const [days, setDays] = useState(30);
  const { data, error } = useLive<UsageRow[]>(`/projects/${enc(project)}/usage?days=${days}`, 30);
  return (
    <main className="page">
      <div className="head">
        <h2>Responder runs</h2>
        <select aria-label="Period" value={days} onChange={(e) => setDays(Number(e.target.value))}>
          <option value={1}>Today</option><option value={7}>Last 7 days</option><option value={30}>Last 30 days</option>
        </select>
      </div>
      {!data ? <p className="empty">{error ? error.message : "Loading…"}</p> : data.length === 0 ? <p className="empty">No runs in this period.</p> : (
        <div className="scroll">
          <table>
            <thead><tr><th>Answered by</th><th>For</th><th>Model</th><th>Runs</th><th>Input tokens</th><th>From cache</th><th>Output tokens</th></tr></thead>
            <tbody>{data.map((r) => (
              <tr key={`${r.owner} ${r.sender} ${r.model}`}><td>{r.owner}</td><td>{r.sender}</td><td>{r.model}</td><td>{n(r.runs)}</td><td>{n(r.input)}</td><td>{n(r.cached)}</td><td>{n(r.output)}</td></tr>
            ))}</tbody>
          </table>
        </div>
      )}
    </main>
  );
}
