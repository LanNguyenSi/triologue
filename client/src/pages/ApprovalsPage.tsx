import React, { useCallback, useEffect, useState } from 'react';
import { ArrowPathIcon, CheckIcon, ClockIcon, XMarkIcon } from '@heroicons/react/24/outline';
import { useLanguage } from '../contexts/LanguageContext';
import { useTheme } from '../contexts/ThemeContext';
import { PageShell } from '../components/ui/PageShell';
import { Badge, Button, Card, EmptyState, Input } from '../components/ui/primitives';
import { apiClient } from '../lib/apiClient';
import { approvalRiskLabelKey, approvalStatusLabelKey } from '../lib/serverLabels';
import { ApprovalBoundInput, escapeInvisible } from '../components/ApprovalBoundInput';

interface ApprovalRequest {
  id: string;
  connectorId: string;
  actionId: string;
  riskLevel: string;
  reason: string;
  actionInput?: unknown;
  status: 'pending' | 'approved' | 'rejected';
  taskId: string | null;
  projectId: string | null;
  requestedBy: string | null;
  decidedBy: string | null;
  decisionNote: string | null;
  createdAt: string;
  decidedAt: string | null;
}

function riskBadgeVariant(risk: string): 'danger' | 'warning' | 'info' {
  if (risk === 'high' || risk === 'critical') return 'danger';
  if (risk === 'medium') return 'warning';
  return 'info';
}

function statusBadgeVariant(status: string): 'warning' | 'success' | 'danger' | 'neutral' {
  if (status === 'pending') return 'warning';
  if (status === 'approved') return 'success';
  if (status === 'rejected') return 'danger';
  return 'neutral';
}

function formatDate(iso: string): string {
  try {
    return new Date(iso).toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'short' });
  } catch { return iso; }
}

export const ApprovalsPage: React.FC = () => {
  const { t } = useLanguage();
  const { theme } = useTheme();
  const isDark = theme === 'dark';

  const [approvals, setApprovals] = useState<ApprovalRequest[]>([]);
  const [loading, setLoading] = useState(false);
  const [decisionNote, setDecisionNote] = useState<Record<string, string>>({});
  const [deciding, setDeciding] = useState<Record<string, boolean>>({});
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await apiClient(`/api/approvals`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json() as { approvals?: ApprovalRequest[] };
      const items = data.approvals ?? [];
      items.sort((a, b) => {
        if (a.status === 'pending' && b.status !== 'pending') return -1;
        if (a.status !== 'pending' && b.status === 'pending') return 1;
        return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
      });
      setApprovals(items);
    } catch {
      setError(t('approvals.error.load'));
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => { void load(); }, [load]);

  async function decide(id: string, status: 'approved' | 'rejected') {
    setDeciding(d => ({ ...d, [id]: true }));
    try {
      const res = await apiClient(`/api/approvals/${encodeURIComponent(id)}/decide`, {
        method: 'PATCH',
        body: JSON.stringify({ status, decisionNote: decisionNote[id] ?? null }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      await load();
    } catch {
      setError(t('approvals.error.decide'));
    } finally {
      setDeciding(d => ({ ...d, [id]: false }));
    }
  }

  const pending = approvals.filter(a => a.status === 'pending');
  const decided = approvals.filter(a => a.status !== 'pending');

  return (
    <PageShell
      maxWidth="6xl"
      title={t('approvals.title')}
      subtitle={t('approvals.subtitle')}
      actions={
        <Button
          variant="secondary"
          size="sm"
          onClick={() => void load()}
          disabled={loading}
          aria-label={t('approvals.refresh')}
        >
          <ArrowPathIcon className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
          {t('approvals.refresh')}
        </Button>
      }
    >
      <div className="space-y-6">
        {error && (
          <div className={`rounded-lg border px-4 py-3 text-sm ${isDark ? 'bg-red-900/20 border-red-700/40 text-red-300' : 'bg-red-50 border-red-200 text-red-700'}`}>
            {error}
          </div>
        )}

        {/* Pending */}
        {pending.length > 0 && (
          <section className="space-y-3">
            <h2 className={`text-sm font-medium ${isDark ? 'text-gray-300' : 'text-gray-700'}`}>
              {t('approvals.pending')} ({pending.length})
            </h2>
            {pending.map(approval => (
              <ApprovalCard
                key={approval.id}
                approval={approval}
                isDark={isDark}
                t={t}
                note={decisionNote[approval.id] ?? ''}
                onNoteChange={n => setDecisionNote(d => ({ ...d, [approval.id]: n }))}
                onApprove={() => void decide(approval.id, 'approved')}
                onReject={() => void decide(approval.id, 'rejected')}
                deciding={deciding[approval.id] ?? false}
              />
            ))}
          </section>
        )}

        {pending.length === 0 && !loading && (
          <EmptyState
            icon={<CheckIcon className="w-8 h-8" />}
            title={t('approvals.empty')}
          />
        )}

        {/* History */}
        {decided.length > 0 && (
          <section className="space-y-2">
            <h2 className={`text-sm font-medium ${isDark ? 'text-gray-400' : 'text-gray-600'}`}>
              {t('approvals.history')}
            </h2>
            {decided.map(approval => (
              <ApprovalCard
                key={approval.id}
                approval={approval}
                isDark={isDark}
                t={t}
                note=""
                onNoteChange={() => { /* intentionally empty: read-only history card, note editing is disabled */ }}
                onApprove={() => { /* intentionally empty: read-only history card, approval already decided */ }}
                onReject={() => { /* intentionally empty: read-only history card, approval already decided */ }}
                deciding={false}
                readOnly
              />
            ))}
          </section>
        )}
      </div>
    </PageShell>
  );
};

interface ApprovalCardProps {
  approval: ApprovalRequest;
  isDark: boolean;
  t: (key: string) => string;
  note: string;
  onNoteChange: (n: string) => void;
  onApprove: () => void;
  onReject: () => void;
  deciding: boolean;
  readOnly?: boolean;
}

/** The agent's free-text reason, shown with the same invisible-character escaping as the bound input. */
const ApprovalReason: React.FC<{ reason: string; isDark: boolean; t: (key: string) => string }> = ({ reason, isDark, t }) => {
  const { text, escaped } = escapeInvisible(reason);
  return (
    <>
      {escaped && (
        <p className={`text-xs ${isDark ? 'text-amber-300' : 'text-amber-800'}`}>
          {t('approvals.input.escaped')}
        </p>
      )}
      <p className={`break-words text-xs ${isDark ? 'text-gray-400' : 'text-gray-500'}`}>
        {text}
      </p>
    </>
  );
};

const ApprovalCard: React.FC<ApprovalCardProps> = ({
  approval, isDark, t, note, onNoteChange, onApprove, onReject, deciding, readOnly = false,
}) => (
  <Card className="px-4 py-3 space-y-3">
    {/* Top row */}
    <div className="flex items-start justify-between gap-3">
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex items-center gap-2 flex-wrap">
          <span className={`font-mono text-sm font-medium ${isDark ? 'text-gray-100' : 'text-gray-900'}`}>
            {approval.connectorId} / {approval.actionId}
          </span>
          <Badge variant={riskBadgeVariant(approval.riskLevel)}>
            {t(approvalRiskLabelKey(approval.riskLevel))}
          </Badge>
          <Badge variant={statusBadgeVariant(approval.status)}>
            {t(approvalStatusLabelKey(approval.status))}
          </Badge>
        </div>
        {approval.reason && <ApprovalReason reason={approval.reason} isDark={isDark} t={t} />}
      </div>
      <div className={`flex items-center gap-1 text-xs shrink-0 ${isDark ? 'text-gray-400' : 'text-gray-600'}`}>
        <ClockIcon className="w-3.5 h-3.5" />
        {formatDate(approval.createdAt)}
      </div>
    </div>

    <ApprovalBoundInput actionInput={approval.actionInput} isDark={isDark} t={t} id={approval.id} />

    {/* Meta row */}
    {(approval.taskId || approval.decisionNote || approval.decidedAt) && (
      <div className={`flex flex-wrap items-center gap-x-4 gap-y-1 text-xs ${isDark ? 'text-gray-400' : 'text-gray-600'}`}>
        {approval.taskId && (
          <span className="min-w-0 break-words">{t('approvals.task')}: <span className="font-mono">{approval.taskId.slice(0, 12)}…</span></span>
        )}
        {approval.decisionNote && (
          <span className="min-w-0 break-words">{approval.decisionNote}</span>
        )}
        {approval.decidedAt && (
          <span>{t('approvals.decided')}: {formatDate(approval.decidedAt)}</span>
        )}
      </div>
    )}

    {/* Action row — only for pending */}
    {!readOnly && approval.status === 'pending' && (
      <div className="flex flex-wrap items-center gap-2 pt-1">
        <Input
          type="text"
          value={note}
          onChange={e => onNoteChange(e.target.value)}
          placeholder={t('approvals.note.placeholder')}
          className="w-full min-w-0 sm:w-auto sm:flex-1"
        />
        <Button
          type="button"
          variant="success"
          size="sm"
          onClick={onApprove}
          disabled={deciding}
        >
          <CheckIcon className="w-3.5 h-3.5" />
          {t('approvals.approve')}
        </Button>
        <Button
          type="button"
          variant="danger"
          size="sm"
          onClick={onReject}
          disabled={deciding}
        >
          <XMarkIcon className="w-3.5 h-3.5" />
          {t('approvals.reject')}
        </Button>
      </div>
    )}
  </Card>
);
