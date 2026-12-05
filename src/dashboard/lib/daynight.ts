import maplibregl from 'maplibre-gl';
import { drawNight, sunPoint } from './sun';

/**
 * Add the night side and the sun to a map, and keep them moving with the clock. `before` is the layer the shade
 * goes under (labels and dots stay on top). Returns a function that takes them off again.
 */
export function attachDayNight(map: maplibregl.Map, { rgb, alpha, before }: { rgb: [number, number, number]; alpha: number; before?: string }): () => void {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 256;
  drawNight(canvas, Date.now(), rgb, alpha);
  map.addSource('oa-night', {
    type: 'canvas',
    canvas,
    animate: false,
    coordinates: [
      [-180, 85.0511],
      [180, 85.0511],
      [180, -85.0511],
      [-180, -85.0511],
    ],
  });
  map.addLayer({ id: 'oa-night', type: 'raster', source: 'oa-night', paint: { 'raster-fade-duration': 0, 'raster-resampling': 'linear' } }, before);

  const el = document.createElement('div');
  el.className = 'oa-sun';
  el.title = 'The sun is overhead here';
  const place = () => {
    const sun = sunPoint();
    return [sun.lon, sun.lat] as [number, number];
  };
  const marker = new maplibregl.Marker({ element: el }).setLngLat(place()).addTo(map);

  const tick = setInterval(() => {
    drawNight(canvas, Date.now(), rgb, alpha);
    marker.setLngLat(place());
    // A still canvas is only read again while it is "playing": play for one frame.
    const source = map.getSource('oa-night') as maplibregl.CanvasSource | undefined;
    if (!source) return;
    source.play();
    map.once('render', () => source.pause());
  }, 60_000);

  return () => {
    clearInterval(tick);
    marker.remove();
  };
}
