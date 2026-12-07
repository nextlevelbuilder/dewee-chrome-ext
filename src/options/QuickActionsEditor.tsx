/**
 * Quick Actions manager: the built-in and custom "Ask Dewee" actions, with create, edit, turn on
 * or off, reorder, reset, and import and export as JSON. Everything stays in this browser's
 * settings; only what differs from the built-in presets is stored.
 */
import { useRef, useState } from 'react';
import { QUICK_ACTION_LIMITS as LIMITS } from '@/protocol/quick-action-limits';
import { isPresetId } from '@/protocol/quick-action-presets';
import {
  blankQuickAction,
  compactQuickActions,
  isRegistryFull,
  moveQuickAction,
  removeQuickAction,
  resetQuickAction,
  resolveQuickActions,
  restorePresets,
  upsertQuickAction,
} from '@/protocol/quick-action-registry';
import { exportQuickActions, importQuickActions, mergeImportedActions } from '@/protocol/quick-action-transfer';
import type { CustomAction } from '@/protocol/quick-actions';
import { useI18n } from '@/shared/i18n';
import { IconArrowUp, IconChevronDown, IconPlus } from '@/shared/icons';
import type { Settings } from '@/shared/settings';
import type { SettingsState } from '@/shared/use-settings';
import { ActionIcon } from './ActionIcon';
import { QuickActionForm } from './QuickActionForm';

export const EXPORT_FILE_NAME = 'dewee-quick-actions.json';

function download(text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = EXPORT_FILE_NAME;
  link.click();
  URL.revokeObjectURL(url);
}

export function QuickActionsEditor({ settings, update }: { settings: Settings; update: SettingsState['update'] }) {
  const { t, locale } = useI18n();
  const actions = resolveQuickActions(settings.quickActions, locale);
  const [editing, setEditing] = useState<{ action: CustomAction; isNew: boolean } | null>(null);
  const [status, setStatus] = useState<{ text: string; error: boolean } | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const full = isRegistryFull(actions);

  /** Applies a change to the latest stored list, not to the one on screen, and stores only what differs from the presets. */
  const change = (apply: (list: CustomAction[]) => CustomAction[]) => {
    setStatus(null);
    return update((current) => ({ ...current, quickActions: compactQuickActions(apply(resolveQuickActions(current.quickActions, locale))) }));
  };

  async function onImportFile(file: File | undefined) {
    if (!file) return;
    const fail = (text: string) => setStatus({ text, error: true });
    if (file.size > LIMITS.transferBytes) return fail(t('qa.import.too_large'));
    let text: string;
    try {
      text = await file.text();
    } catch {
      return fail(t('qa.import.read'));
    }
    const imported = importQuickActions(text);
    if (!imported.ok) return fail(t(`qa.import.${imported.code}`, { max: LIMITS.actions, detail: imported.detail ?? '' }));
    const merged = mergeImportedActions(resolveQuickActions(settings.quickActions, locale), imported.actions);
    if (!merged) return fail(t('qa.import.full', { max: LIMITS.actions }));
    await change((list) => mergeImportedActions(list, imported.actions)?.actions ?? list);
    setStatus({ text: t('qa.imported', { added: merged.added, replaced: merged.replaced }), error: false });
  }

  function onExport() {
    let json: string;
    try {
      json = exportQuickActions(actions);
    } catch (error) {
      // The list may hold more than one file can: say so instead of failing with no file and no message.
      if (!(error instanceof RangeError)) throw error;
      setStatus({ text: t('qa.export.too_large'), error: true });
      return;
    }
    download(json);
    setStatus({ text: t('qa.exported', { count: actions.length }), error: false });
  }

  return (
    <>
      <div className="section-head">
        <h2 id="qa-heading">{t('qa.title')}</h2>
        <div className="qa-toolbar">
          <button type="button" className="btn small" disabled={full || editing !== null} title={full ? t('qa.full', { max: LIMITS.actions }) : undefined} onClick={() => setEditing({ action: blankQuickAction(), isNew: true })}>
            <IconPlus size={14} /> {t('qa.add')}
          </button>
          <button type="button" className="btn small" onClick={() => fileInput.current?.click()}>
            {t('qa.import')}
          </button>
          <button type="button" className="btn small" onClick={onExport}>
            {t('qa.export')}
          </button>
          <button
            type="button"
            className="btn small"
            onClick={() => {
              if (window.confirm(t('qa.restoreConfirm'))) void change((list) => restorePresets(list, locale));
            }}
          >
            {t('qa.restore')}
          </button>
          <input
            ref={fileInput}
            type="file"
            accept="application/json,.json"
            hidden
            aria-label={t('qa.import')}
            onChange={(e) => {
              const file = e.target.files?.[0];
              // Cleared so choosing the same file again is noticed.
              e.target.value = '';
              void onImportFile(file);
            }}
          />
        </div>
      </div>
      <p className="muted small qa-intro">
        {t('qa.intro')}
        {settings.prefs.askOnSelection ? '' : ` ${t('qa.needsAsk')}`}
      </p>
      {status ? (
        <p className={status.error ? 'small text-danger' : 'small muted'} role={status.error ? 'alert' : 'status'}>
          {status.text}
        </p>
      ) : null}
      {editing ? (
        <QuickActionForm
          key={editing.action.id}
          initial={editing.action}
          isNew={editing.isNew}
          onCancel={() => setEditing(null)}
          onSave={(action) => {
            setEditing(null);
            void change((list) => upsertQuickAction(list, action));
          }}
        />
      ) : null}
      <ul className="profile-list qa-list">
        {actions.map((action, index) => {
          const preset = isPresetId(action.id);
          const changed = preset && compactQuickActions([action]).length > 0;
          return (
            <li key={action.id} className={action.enabled ? 'qa-row' : 'qa-row off'} data-action-id={action.id}>
              <span className="qa-icon">
                <ActionIcon icon={action.icon} size={18} />
              </span>
              <div className="profile-main">
                <div className="profile-title">
                  <strong className="truncate">{action.name}</strong>
                  {action.pinned ? <span className="badge">{t('qa.pinned')}</span> : null}
                  {preset ? <span className="badge qa-badge-muted">{t('qa.preset')}</span> : null}
                </div>
                <span className="muted small block truncate">
                  {t(`qa.kind.${action.execution.kind}`)} · {action.triggers.map((trigger) => t(`qa.trigger.${trigger}`)).join(', ')}
                </span>
              </div>
              <div className="profile-actions">
                <input
                  type="checkbox"
                  className="qa-toggle"
                  aria-label={t('qa.toggle', { name: action.name })}
                  checked={action.enabled}
                  onChange={(e) => {
                    const enabled = e.target.checked;
                    void change((list) => list.map((entry) => (entry.id === action.id ? { ...entry, enabled } : entry)));
                  }}
                />
                <button type="button" className="btn small icon btn-ghost" disabled={index === 0} aria-label={t('qa.moveUp', { name: action.name })} onClick={() => void change((list) => moveQuickAction(list, action.id, -1))}>
                  <IconArrowUp size={14} />
                </button>
                <button type="button" className="btn small icon btn-ghost" disabled={index === actions.length - 1} aria-label={t('qa.moveDown', { name: action.name })} onClick={() => void change((list) => moveQuickAction(list, action.id, 1))}>
                  <IconChevronDown size={14} />
                </button>
                <button type="button" className="btn small" disabled={editing !== null} onClick={() => setEditing({ action, isNew: false })}>
                  {t('qa.edit')}
                </button>
                {preset ? (
                  <button
                    type="button"
                    className="btn small"
                    disabled={!changed}
                    onClick={() => {
                      if (window.confirm(t('qa.resetConfirm', { name: action.name }))) void change((list) => resetQuickAction(list, action.id, locale));
                    }}
                  >
                    {t('qa.reset')}
                  </button>
                ) : (
                  <button
                    type="button"
                    className="btn small btn-danger"
                    onClick={() => {
                      if (window.confirm(t('qa.deleteConfirm', { name: action.name }))) void change((list) => removeQuickAction(list, action.id));
                    }}
                  >
                    {t('qa.delete')}
                  </button>
                )}
              </div>
            </li>
          );
        })}
      </ul>
    </>
  );
}
