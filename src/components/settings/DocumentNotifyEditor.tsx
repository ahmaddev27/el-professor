import React from 'react';
import { useSuperAdmin } from '../../contexts/SuperAdminContext';
import { useTranslation } from '../../contexts/LanguageContext';
import {
  canSaveSetting,
  notifyEmailFromForm,
  notifyEmailToForm,
  parseNotifyEmail,
  type NotifyEmail,
  type NotifyEmailForm,
} from '../../lib/platformSettings';
import { Card } from '../ui';
import { EditorShell, Field, Note, SaveRow, useSettingEditor, type SettingEditorConfig } from './settingsEditorKit';

/** Who is told that a customer requested its monthly documents. Empty: nobody. */
const NOTIFY_EDITOR: SettingEditorConfig<NotifyEmail, NotifyEmailForm> = {
  key: 'documents.request_notify_email',
  read: record => parseNotifyEmail(record.value),
  toForm: notifyEmailToForm,
  fromForm: notifyEmailFromForm,
};

const DocumentNotifyEditor: React.FC = () => {
  const { platformAccess } = useSuperAdmin();
  const { t } = useTranslation();
  const maySave = canSaveSetting(platformAccess, 'documents.request_notify_email');
  const { loading, problem, detail, loaded, form, setForm, saving, load, save } =
    useSettingEditor(NOTIFY_EDITOR);

  return (
    <EditorShell
      loading={loading}
      problem={problem}
      detail={detail}
      onReload={() => void load()}
      version={loaded?.version ?? null}
      updatedAt={loaded?.updatedAt ?? null}
    >
      {form && (
        <>
          <Note textKey="admin.settings.documents.hint" />
          {!maySave && <Note textKey="admin.settings.readOnly" />}

          <Card className="space-y-4 p-5 font-ui">
            <h2 className="font-semibold text-fg">{t('admin.settings.documents.title')}</h2>
            <div className="max-w-md">
              <Field
                labelKey="admin.settings.documents.email"
                type="email"
                value={form.email}
                disabled={!maySave}
                onChange={email => setForm({ email })}
              />
            </div>
          </Card>

          {maySave && <SaveRow saving={saving} onSave={() => void save()} />}
        </>
      )}
    </EditorShell>
  );
};

export default DocumentNotifyEditor;
