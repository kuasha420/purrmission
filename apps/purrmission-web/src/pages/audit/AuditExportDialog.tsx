import { useId, useState } from 'react';
import type { FormEvent } from 'react';
import { isApiError } from '../../api/client.js';
import { exportAuditLogs } from '../../api/vault.api.js';
import { useAuth } from '../../auth/AuthContext.js';
import { ModalDialog } from '../../components/primitives/ModalDialog.js';
import { useToast } from '../../components/primitives/ToastRegion.js';
import shared from '../vaultShared.module.css';

export interface AuditExportDialogProps {
  open: boolean;
  scopeType: 'PROJECT' | 'RESOURCE' | 'SUBJECT';
  scopeId: string;
  eventFamily?: string;
  decisionCode?: string;
  correlationId?: string;
  onClose: () => void;
}

export function AuditExportDialog({
  open,
  scopeType,
  scopeId,
  eventFamily,
  decisionCode,
  correlationId,
  onClose,
}: AuditExportDialogProps) {
  const { api } = useAuth();
  const { notify } = useToast();
  const formatGroupName = useId();

  const [format, setFormat] = useState<'json' | 'ndjson'>('json');
  const [exporting, setExporting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const handleExport = async (event: FormEvent) => {
    event.preventDefault();
    setErrorMessage(null);
    setExporting(true);

    try {
      const result = await exportAuditLogs(api, {
        scopeType,
        scopeId,
        format,
        eventFamily: eventFamily || undefined,
        decisionCode: decisionCode || undefined,
        correlationId: correlationId || undefined,
      });

      const blob = new Blob([result.content], { type: result.contentType });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = result.filename;
      document.body.append(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);

      onClose();
      notify({
        message: `Exported redacted audit log (${result.filename}). This export was recorded in the audit log.`,
        tone: 'approved',
        durationMs: 5000,
      });
    } catch (error: unknown) {
      setErrorMessage(
        isApiError(error) ? error.message : 'Unable to export audit records for this scope.'
      );
    } finally {
      setExporting(false);
    }
  };

  return (
    <ModalDialog
      open={open}
      title="Export audit log"
      closedBy="closerequest"
      onClose={() => {
        setErrorMessage(null);
        onClose();
      }}
      footer={
        <>
          <button
            type="button"
            className={shared.buttonSecondary}
            disabled={exporting}
            onClick={onClose}
          >
            Cancel
          </button>
          <button
            type="submit"
            form="audit-export-form"
            className={shared.buttonPrimary}
            disabled={exporting}
          >
            {exporting ? 'Exporting...' : 'Download export'}
          </button>
        </>
      }
    >
      <form id="audit-export-form" className={shared.form} onSubmit={handleExport}>
        <p className={shared.hint}>
          Exports include only redacted records authorized for this exact scope. The export action
          is audited and delivered with no-store cache headers.
        </p>

        <dl className={shared.definitionGrid}>
          <div className={shared.definitionItem}>
            <dt className={shared.definitionTerm}>Scope type</dt>
            <dd className={shared.definitionValue}>{scopeType}</dd>
          </div>
          <div className={shared.definitionItem}>
            <dt className={shared.definitionTerm}>Scope ID</dt>
            <dd className={`${shared.definitionValue} ${shared.mono}`}>{scopeId}</dd>
          </div>
        </dl>

        <div className={shared.field}>
          <span className={shared.label}>Export format</span>
          <div className={shared.segmented} role="radiogroup" aria-label="Export format">
            <label className={shared.segmentedOption}>
              <input
                type="radio"
                name={formatGroupName}
                value="json"
                checked={format === 'json'}
                onChange={() => setFormat('json')}
                className={shared.segmentedInput}
              />
              <span className={shared.segmentedLabel}>JSON</span>
            </label>
            <label className={shared.segmentedOption}>
              <input
                type="radio"
                name={formatGroupName}
                value="ndjson"
                checked={format === 'ndjson'}
                onChange={() => setFormat('ndjson')}
                className={shared.segmentedInput}
              />
              <span className={shared.segmentedLabel}>NDJSON</span>
            </label>
          </div>
        </div>

        {errorMessage ? (
          <div className={`${shared.inlineAlert} ${shared.inlineAlertError}`} role="alert">
            {errorMessage}
          </div>
        ) : null}
      </form>
    </ModalDialog>
  );
}
