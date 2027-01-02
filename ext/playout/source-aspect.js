/** `1920x1080@30` / `1920x1080` → `{ width, height, frameRate }`, or null when malformed. */
export function parseDeviceMode(value) {
  const m = /^(\d{2,4})x(\d{2,4})(?:@(\d{1,3}))?$/.exec(String(value ?? '').trim());
  if (!m) return null;
  const width = Number(m[1]);
  const height = Number(m[2]);
  const frameRate = m[3] ? Number(m[3]) : null;
  return width > 0 && height > 0 ? { width, height, frameRate } : null;
}

/** The first width/height pair in a device's caps strings. */
export function capsSize(caps) {
  for (const text of Array.isArray(caps) ? caps : []) {
    const w = /(?:^|,)\s*width=(?:\(int\))?(\d+)/.exec(String(text));
    const h = /(?:^|,)\s*height=(?:\(int\))?(\d+)/.exec(String(text));
    if (w && h) return { width: Number(w[1]), height: Number(h[1]) };
  }
  return null;
}

const dimensions = (record) =>
  isObj(record) && Number.isInteger(record.width) && Number.isInteger(record.height) && record.width > 0 && record.height > 0
    ? record.width / record.height
    : null;

/**
 * A producer's source width÷height. `channel(id)`, `input(id)` and `status(id)` return the current records;
 * `devices` is the engine's device list. An explicit capture mode wins over a stale aspect hint.
 */
const isObj = (v) => v != null && typeof v === 'object' && !Array.isArray(v);

export function sourceAspect(producer, { channel = () => null, input = () => null, status = () => null, devices = [] } = {}) {
  if (!isObj(producer)) return null;
  if (producer.type === 'page') return dimensions(producer);
  if (producer.type === 'route') return dimensions(channel(producer.channel));
  if (producer.type !== 'input' || typeof producer.input !== 'string') return null;
  const video = status(producer.input)?.video;
  if (Number.isFinite(video?.width) && Number.isFinite(video?.height) && video.width > 0 && video.height > 0) return video.width / video.height;
  const record = input(producer.input);
  if (!isObj(record)) return null;
  if (record.kind === 'device') {
    const mode = parseDeviceMode(record.deviceMode);
    if (mode) return mode.width / mode.height;
  }
  if (Number.isFinite(record.aspect) && record.aspect > 0) return record.aspect;
  if (record.kind === 'screen' && Number.isInteger(record.regionWidth) && Number.isInteger(record.regionHeight) && record.regionWidth > 0 && record.regionHeight > 0) {
    return record.regionWidth / record.regionHeight;
  }
  if (record.kind === 'color') return 16 / 9;
  if (['page', 'text', 'shader'].includes(record.kind)) return dimensions(record);
  if (record.kind === 'device') {
    const device = (Array.isArray(devices) ? devices : []).find((d) => isObj(d) && d.id === record.device);
    const size = capsSize(device?.caps);
    if (size) return size.width / size.height;
  }
  return null;
}

/** The rectangle that contains `aspect` inside `rect`, centred, without stretching it. */
export function containRect(rect, aspect, frameWidth, frameHeight) {
  if (!(aspect > 0) || !(frameWidth > 0) || !(frameHeight > 0)) return rect;
  const cellAspect = (rect.width * frameWidth) / (rect.height * frameHeight);
  if (!(cellAspect > 0)) return rect;
  let width = rect.width;
  let height = rect.height;
  if (aspect > cellAspect) height = rect.height * (cellAspect / aspect);
  else width = rect.width * (aspect / cellAspect);
  return {
    ...rect,
    x: rect.x + (rect.width - width) / 2,
    y: rect.y + (rect.height - height) / 2,
    width,
    height,
  };
}
