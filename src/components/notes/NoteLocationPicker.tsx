import { MapContainer, TileLayer, CircleMarker, useMapEvents } from 'react-leaflet';
import 'leaflet/dist/leaflet.css';

const GERMANY_CENTER: [number, number] = [51.1657, 10.4515];

function LocationClick({ onChange }: { onChange: (latitude: number, longitude: number) => void }) {
  useMapEvents({
    click(event) {
      onChange(Number(event.latlng.lat.toFixed(6)), Number(event.latlng.lng.toFixed(6)));
    },
  });
  return null;
}

export interface NoteLocationPickerProps {
  latitude: number | null;
  longitude: number | null;
  onChange: (latitude: number, longitude: number) => void;
}

export function NoteLocationPicker({ latitude, longitude, onChange }: NoteLocationPickerProps) {
  const hasLocation = latitude !== null && longitude !== null;
  const center: [number, number] = hasLocation ? [latitude, longitude] : GERMANY_CENTER;

  return (
    <div className="mt-2 overflow-hidden rounded-control border border-line">
      <MapContainer center={center} zoom={hasLocation ? 15 : 6} scrollWheelZoom className="h-64 w-full">
        <TileLayer attribution="&copy; OpenStreetMap contributors" url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png" />
        <LocationClick onChange={onChange} />
        {hasLocation && <CircleMarker center={[latitude, longitude]} radius={9} />}
      </MapContainer>
    </div>
  );
}
