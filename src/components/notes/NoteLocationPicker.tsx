import { lazy, Suspense } from 'react';

const NoteLocationMap = lazy(() => import('./NoteLocationMap').then((module) => ({ default: module.NoteLocationMap })));

export interface NoteLocationPickerProps {
  latitude: number | null;
  longitude: number | null;
  onChange: (latitude: number, longitude: number) => void;
}

export function NoteLocationPicker({ latitude, longitude, onChange }: NoteLocationPickerProps) {
  const canRenderMap =
    import.meta.env.MODE !== 'test' &&
    typeof window !== 'undefined' &&
    typeof document !== 'undefined' &&
    Boolean(document.documentElement?.style);

  return (
    <div className="mt-2 overflow-hidden rounded-control border border-line">
      {canRenderMap ? (
        <Suspense fallback={<div className="h-64 w-full" />}>
          <NoteLocationMap latitude={latitude} longitude={longitude} onChange={onChange} />
        </Suspense>
      ) : (
        <div className="h-64 w-full" />
      )}
    </div>
  );
}
