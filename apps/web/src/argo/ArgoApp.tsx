import { useEffect, useMemo, useState } from 'react';
import { Check, X } from 'lucide-react';
import type { DashboardSnapshot, WsMessage } from '@agent-monitor/shared';
import { connectWs, fetchSnapshot, resolveApprovalIfPending } from '../api';
import { emptySnapshot, normalizeSnapshot } from '../agentModel';
import {
  applyLiveMessage,
  applyResolvedApproval,
  buildSessionCards,
  formatElapsed,
  normalizeCardAgents,
  providerIconPath,
  removeApproval,
  type CardQuestion,
  type SessionCard
} from './cardModel';

type ResolveAction = 'approve' | 'reject';

export function ArgoApp() {
  const [snapshot, setSnapshot] = useState<DashboardSnapshot>(emptySnapshot);
  const [connected, setConnected] = useState(false);
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState<Set<string>>(() => new Set());
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    fetchSnapshot('', 1, 0, 'all', '', false, true)
      .then((next) => setSnapshot({
        ...normalizeSnapshot(next),
        agents: normalizeCardAgents(next.agents, Date.now())
      }))
      .catch((err) => setError(err instanceof Error ? err.message : String(err)));
    return connectWs(onMessage, setConnected);
  }, []);

  function onMessage(message: WsMessage) {
    if (message.type === 'error') {
      setError(message.payload.message);
      return;
    }
    setSnapshot((current) => applyLiveMessage(current, message, Date.now()));
  }

  const cards = useMemo(
    () => buildSessionCards(snapshot.agents, snapshot.approvals),
    [snapshot.agents, snapshot.approvals]
  );

  async function onResolve(id: string, action: ResolveAction) {
    setBusy((current) => new Set(current).add(id));
    try {
      const resolved = await resolveApprovalIfPending(id, action);
      // undefined: the row was answered elsewhere, so just drop it.
      setSnapshot((current) => resolved
        ? applyResolvedApproval(current, resolved)
        : removeApproval(current, id));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy((current) => {
        const next = new Set(current);
        next.delete(id);
        return next;
      });
    }
  }

  const attentionCount = cards.filter((card) => card.tone === 'attention').length;
  const runningCount = cards.filter((card) => card.tone === 'running').length;

  return (
    <div className="argo">
      <header className="argo-header">
        <div className="argo-header-title">
          <h1>Agent sessions</h1>
          <p className="argo-summary">
            {attentionCount} need attention · {runningCount} running · {cards.length} total
          </p>
        </div>
        <div className="argo-header-actions">
          <span className={`argo-badge ${connected ? 'argo-live' : 'argo-offline'}`}>
            {connected ? 'Live' : 'Offline'}
          </span>
          <a className="argo-switch" href="?ui=classic">Classic UI</a>
        </div>
      </header>

      {error ? (
        <div className="argo-error" role="alert">
          <span>{error}</span>
          <button type="button" onClick={() => setError(undefined)}>Dismiss</button>
        </div>
      ) : null}

      {cards.length === 0 ? (
        <p className="argo-empty">No active sessions</p>
      ) : (
        <main className="argo-grid">
          {cards.map((card) => (
            <SessionCardView
              key={card.id}
              card={card}
              now={now}
              busy={busy}
              onResolve={onResolve}
            />
          ))}
        </main>
      )}
    </div>
  );
}

function SessionCardView({ card, now, busy, onResolve }: {
  card: SessionCard;
  now: number;
  busy: Set<string>;
  onResolve: (id: string, action: ResolveAction) => void;
}) {
  const icon = providerIconPath(card.provider);
  return (
    <article className={`argo-card argo-tone-${card.tone}`}>
      <div className="argo-card-head">
        {icon ? <img className="argo-card-icon" src={icon} alt="" /> : null}
        <h2 className="argo-card-title" title={card.title}>{card.title}</h2>
        <span className={`argo-pill argo-tone-${card.tone}`}>{card.statusLabel}</span>
      </div>

      <p className="argo-card-location" title={card.location}>{card.location}</p>

      <dl className="argo-card-meta">
        <dt>Task</dt>
        <dd title={card.task || 'No task'}>{card.task || 'No task'}</dd>
        <dt>Tool</dt>
        <dd>{card.tool || '-'}</dd>
        <dt>Active</dt>
        <dd>{formatElapsed(card.since, now)}</dd>
        <dt>TTFT</dt>
        <dd title={card.metricsHint}>{card.ttft}</dd>
        <dt>Out tok/s</dt>
        <dd title={card.metricsHint}>{card.outSpeed}</dd>
        <dt>Updated</dt>
        <dd>{new Date(card.updatedAt).toLocaleString()}</dd>
      </dl>

      {card.questions.length > 0 ? (
        <section className="argo-questions">
          <h3>Questions ({card.questions.length})</h3>
          {card.questions.map((question, index) => (
            <QuestionView
              key={question.kind === 'approval' ? question.approval.id : `input-${index}`}
              question={question}
              busy={busy}
              onResolve={onResolve}
            />
          ))}
        </section>
      ) : null}
    </article>
  );
}

function QuestionView({ question, busy, onResolve }: {
  question: CardQuestion;
  busy: Set<string>;
  onResolve: (id: string, action: ResolveAction) => void;
}) {
  if (question.kind === 'input') {
    return (
      <div className="argo-question argo-question-input">
        <p className="argo-question-text">{question.text}</p>
      </div>
    );
  }

  const { approval, actionable, label } = question;
  const pending = busy.has(approval.id);
  return (
    <div className="argo-question argo-question-approval">
      <div className="argo-question-tool">
        {approval.toolName}
        {label ? <span className="argo-question-agent">{label}</span> : null}
      </div>
      <p className="argo-question-summary">{approval.summary}</p>
      {actionable ? (
        <div className="argo-question-actions">
          <button
            className="argo-approve"
            type="button"
            disabled={pending}
            onClick={() => onResolve(approval.id, 'approve')}
          >
            <Check size={14} />
            Approve
          </button>
          <button
            className="argo-reject"
            type="button"
            disabled={pending}
            onClick={() => onResolve(approval.id, 'reject')}
          >
            <X size={14} />
            Reject
          </button>
        </div>
      ) : (
        <p className="argo-question-hint">Answer in the terminal</p>
      )}
    </div>
  );
}
