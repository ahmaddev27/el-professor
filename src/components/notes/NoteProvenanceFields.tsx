import { useState } from 'react';
import { useTranslation } from '../../contexts/LanguageContext';
import type { ProvenanceFormValues } from '../../utils/noteProvenance';
import { controlFrameClass } from '../ui/Input';
import { NoteLocationPicker } from './NoteLocationPicker';

/**
 * The optional part of the Notizen form that says when the event happened, when
 * it was reported, and where. Nothing in it changes the planning, and the
 * section says so before anyone fills it in.
 *
 * The fields share the design system's control frame, so they match the
 * Notizen form around them (and show the same focus ring).
 */

// Native date pickers follow the page's colour scheme only when told, as in Input.
const INPUT = `${controlFrameClass} tabular-nums [color-scheme:light] dark:[color-scheme:dark]`;
const LABEL = 'block text-xs font-medium mb-1 text-fg-muted';
const HINT = 'mt-1 text-xs text-fg-subtle';

export interface NoteProvenanceFieldsProps {
  values: ProvenanceFormValues;
  onChange: (patch: Partial<ProvenanceFormValues>) => void;
}

export function NoteProvenanceFields({ values, onChange }: NoteProvenanceFieldsProps) {
  const { t } = useTranslation();
  // Open when the note already says something here, closed otherwise; after that
  // the person decides. Held in state because a controlled `open` would close the
  // section under the cursor the moment the last field is cleared.
  const [open, setOpen] = useState(Object.values(values).some(value => value !== ''));

  return (
    <details
      open={open}
      onToggle={event => setOpen((event.currentTarget as HTMLDetailsElement).open)}
      className="rounded-control border border-line p-3"
    >
      <summary className="cursor-pointer text-sm font-medium text-fg-muted">
        {t('notes.prov.section')}
      </summary>
      <p className={HINT}>{t('notes.prov.sectionHint')}</p>

      <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div>
          <label htmlFor="note-occurred-at" className={LABEL}>{t('notes.prov.occurredAt')}</label>
          <input
            id="note-occurred-at"
            type="datetime-local"
            value={values.occurred_at}
            onChange={event => onChange({ occurred_at: event.target.value })}
            className={INPUT}
          />
          <p className={HINT}>{t('notes.prov.occurredAtHint')}</p>
        </div>
        <div>
          <label htmlFor="note-reported-at" className={LABEL}>{t('notes.prov.reportedAt')}</label>
          <input
            id="note-reported-at"
            type="datetime-local"
            value={values.reported_at}
            onChange={event => onChange({ reported_at: event.target.value })}
            className={INPUT}
          />
          <p className={HINT}>{t('notes.prov.reportedAtHint')}</p>
        </div>
      </div>

      <fieldset className="mt-3">
        <legend className="mb-1 text-xs font-medium text-fg-muted">{t('notes.prov.position')}</legend>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <div className="sm:col-span-2">
            <p className={LABEL}>{t('notes.prov.mapTitle')}</p>
            <div className="mb-2 grid grid-cols-2 gap-3">
              <div>
                <label htmlFor="note-latitude" className={LABEL}>Latitude</label>
                <input
                  id="note-latitude"
                  type="text"
                  value={values.latitude}
                  readOnly
                  onChange={event => onChange({ latitude: event.target.value })}
                  className={INPUT}
                />
              </div>
              <div>
                <label htmlFor="note-longitude" className={LABEL}>Longitude</label>
                <input
                  id="note-longitude"
                  type="text"
                  value={values.longitude}
                  readOnly
                  onChange={event => onChange({ longitude: event.target.value })}
                  className={INPUT}
                />
              </div>
            </div>
            <NoteLocationPicker
              latitude={values.latitude === '' ? null : Number(values.latitude)}
              longitude={values.longitude === '' ? null : Number(values.longitude)}
              onChange={(latitude, longitude) => onChange({ latitude: String(latitude), longitude: String(longitude) })}
            />
            {(values.latitude !== '' || values.longitude !== '') && (
              <button type="button" className="mt-2 text-xs text-fg-muted underline" onClick={() => onChange({ latitude: '', longitude: '' })}>
                {t('notes.prov.clearLocation')}
              </button>
            )}
            <p className={HINT}>{t('notes.prov.mapHint')}</p>
          </div>
          <div>
            <label htmlFor="note-accuracy" className={LABEL}>{t('notes.prov.accuracy')}</label>
            <input
              id="note-accuracy"
              type="text"
              inputMode="decimal"
              autoComplete="off"
              value={values.location_accuracy_m}
              onChange={event => onChange({ location_accuracy_m: event.target.value })}
              className={INPUT}
            />
          </div>
        </div>
        <p className={HINT}>{t('notes.prov.positionHint')}</p>
      </fieldset>
    </details>
  );
}
