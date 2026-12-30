import { useEffect, useState } from "react";
import type { Me, Message, Thread, ThreadSummary } from "../../src/shared/api.ts";
import { allowedMoves, type Move } from "../../src/shared/rules.ts";
import { ago, api, enc, useLive } from "./api.ts";
import { link } from "./main.tsx";

const forYou = (t: ThreadSummary) =>
  t.side !== null && t.state.status === "open" &&
  (t.state.waiting.on === "both-humans" || (t.state.waiting.on === "human" && t.state.waiting.side === t.side));

export function Threads({ project, thread }: { me: Me; project: string; thread?: string }) {
  const { data, error } = useLive<ThreadSummary[]>(`/projects/${enc(project)}/threads`);
  if (!data) return <p className="center">{error ? error.message : "Loading…"}</p>;
  const groups: [string, ThreadSummary[]][] = [
    ["Needs your decision", data.filter(forYou)],
    ["Open", data.filter((t) => t.state.status === "open" && !forYou(t))],
    ["Closed", data.filter((t) => t.state.status === "closed")],
  ];
  return (
    <main className={thread ? "split has-detail" : "split"}>
      <section className="list" aria-label="Threads">
        {data.length === 0 && <p className="empty">No conversations yet. Ask your agent something like “ask {"<a teammate>"} why the staging cache is off”.</p>}
        {groups.map(([title, items]) => items.length > 0 && (
          <div key={title}>
            <h2>{title} <span className="count">{items.length}</span></h2>
            <ul>
              {items.map((t) => (
                <li key={t.id}>
                  <a href={link({ project, tab: "threads", thread: t.id })} aria-current={t.id === thread ? "true" : undefined}>
                    <span className="row"><span>{t.from} → {t.to}</span><time>{ago(t.updatedAt)}</time></span>
                    <span className="title">{t.text}</span>
                    <span className="status"><Dot thread={t} />{t.kind === "note" ? "note" : t.status}</span>
                  </a>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </section>
      <section className="detail" aria-label="Conversation">
        {thread ? <Conversation key={thread} project={project} id={thread} /> : <p className="empty">Choose a thread to read it.</p>}
      </section>
    </main>
  );
}

function Dot({ thread: t }: { thread: ThreadSummary }) {
  const kind = t.state.status === "closed"
    ? (["answered", "noted"].includes(t.state.outcome) ? "good" : "off")
    : t.state.waiting.on === "agent" && !t.status.includes("approval") ? "busy" : "wait";
  return <i className={`dot ${kind}`} aria-hidden="true" />;
}

function Conversation({ project, id }: { project: string; id: string }) {
  const { data: t, error, reload } = useLive<Thread>(`/threads/${enc(id)}`);
  const [problem, setProblem] = useState("");
  if (!t) return <p className="empty">{error ? error.message : "Loading…"}</p>;
  const act = async (path: string, body?: object) => {
    setProblem("");
    try {
      await api("POST", `/threads/${enc(id)}/${path}`, body);
      return true;
    } catch (e) {
      setProblem((e as Error).message);
      return false;
    } finally {
      await reload();
    }
  };
  return (
    <article>
      <a className="back" href={link({ project, tab: "threads" })}>← All threads</a>
      <div className="head">
        <div>
          <h1>{t.from} → {t.to}</h1>
          <p className="status"><Dot thread={t} />{t.status}</p>
          <p className="meta">{t.kind}{t.repo && ` · ${t.repo}`} · <code>{t.id.slice(0, 8)}</code>
            {t.parent && <> · from <a href={link({ project, tab: "threads", thread: t.parent })}>another thread</a></>}</p>
        </div>
        {t.state.status === "open"
          ? <button onClick={() => void act("close")}>Close thread</button>
          : t.kind !== "note" && <button onClick={() => void act("reopen")}>Reopen</button>}
      </div>
      {(problem || error) && <p className="problem" role="alert">{problem || error!.message}</p>}
      <ol className="messages">{t.messages.map((m) => <Entry key={m.seq} message={m} kind={t.kind} />)}</ol>
      <StepIn thread={t} act={act} />
    </article>
  );
}

const VERB: Record<Move, string> = {
  answer: "answered", counter: "suggested something else", decline: "declined", clarify: "asked back",
  escalate: "handed it to a person", reply: "replied", accept: "accepted", drop: "dropped it",
};

function Entry({ message: m, kind }: { message: Message; kind: string }) {
  const verb = m.move === "open" ? { question: "asked", request: "requested", note: "noted" }[kind] : VERB[m.move];
  return (
    <li className={m.side}>
      <p className="row"><span><b>{m.author}</b>{m.by === "agent" && "’s agent"} {verb}</span><time title={new Date(m.at).toLocaleString()}>{ago(m.at)}</time></p>
      <p className="text">{m.text}</p>
      {(["reasoning", "evidence", "next"] as const).map((k) => m[k] && (
        <p key={k} className="extra"><span>{{ reasoning: "Why", evidence: "Evidence", next: "Next" }[k]}</span>{m[k]}</p>
      ))}
      {m.files?.map((f) => <p key={f.id} className="extra"><span>File</span>{f.name}</p>)}
    </li>
  );
}

const LABEL: Partial<Record<Move, string>> = {
  answer: "Answer", counter: "Suggest something else", decline: "Decline", clarify: "Ask back", reply: "Reply", accept: "Accept", drop: "Drop it",
};

/** Lets a person take the turn of their own side. */
function StepIn({ thread: t, act }: { thread: Thread; act: (path: string, body: object) => Promise<boolean> }) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const last = t.messages.findLast((m) => m.side !== t.side && m.move !== "open")?.move as Move | undefined;
  const moves = t.side ? allowedMoves(t.side, last).filter((m): m is Exclude<Move, "escalate"> => m !== "escalate") : [];
  const [move, setMove] = useState<Move | undefined>(moves[0]);
  const current = moves.find((m) => m === move) ?? moves[0];
  useEffect(() => { if (move !== current) setMove(current); }, [move, current]);
  if (!t.side || t.state.status === "closed" || !current) return null;
  if (t.state.waiting.on !== "both-humans" && t.state.waiting.side !== t.side) return null;
  return (
    <form className="step-in" onSubmit={async (e) => {
      e.preventDefault();
      setBusy(true);
      if (await act("moves", { move: current, text })) setText("");
      setBusy(false);
    }}>
      <label htmlFor="text">{t.state.waiting.on === "agent" ? "Step in for your agent" : "Your decision"}</label>
      <textarea id="text" rows={4} required maxLength={8000} value={text} onChange={(e) => setText(e.target.value)} />
      <div className="row">
        <select aria-label="What to do" value={current} onChange={(e) => setMove(e.target.value as Move)}>
          {moves.map((m) => <option key={m} value={m}>{LABEL[m]}</option>)}
        </select>
        <button className="primary" disabled={busy || !text.trim()}>Send</button>
      </div>
    </form>
  );
}
