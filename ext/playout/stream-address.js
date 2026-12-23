/**
 * The address (`uri`) of a network stream: an input `playout/input/<i>` or an output `playout/<c>/output/<o>` of kind
 * `stream`. Pure: the panels and the backend share it.
 *
 * One field says where the picture comes from or goes to, as cameras, encoders and players write it. Its scheme says how,
 * and its host which side opens the connection: `0.0.0.0` (or none) is this machine, which waits; any other is called.
 *
 *                                     input                              output
 *   srt://0.0.0.0:9000                wait for a sender on this port     wait for receivers on this port
 *   srt://192.168.1.20:9000           call a sender                      call a receiver
 *   rtsp://user:pass@192.168.1.30/live   an IP camera                    publish to an RTSP server
 *   rtsp://0.0.0.0/program            -                                  served by the engine at /program
 *   ndi://HOST (Camera)               a source by its name (or by its    ndi://Program: published under this name
 *                                     address, ndi://192.168.1.20:5961)
 *   udp://239.0.0.1:5000              MPEG-TS                            MPEG-TS
 *   rtmp://host/app                   as GStreamer opens it              publish, with the record's stream key
 *   http://, …                        HLS, …                             -
 */

/** The scheme of an address in lower case, or null for a text without one. */
export const streamScheme = (uri) => /^([a-z][a-z0-9+.-]*):\/\//i.exec(String(uri ?? '').trim())?.[1].toLowerCase() ?? null;

/** Whether an address names this machine (`0.0.0.0`, `[::]` or no host): it waits there instead of calling out. */
export const isOwnAddress = (uri) => {
  const [, host = ''] = /^[a-z][a-z0-9+.-]*:\/\/(?:[^@/?#]*@)?(\[[^\]]*\]|[^:/?#]*)/i.exec(String(uri ?? '').trim()) ?? [];
  return ['', '0.0.0.0', '[::]'].includes(host);
};

/**
 * The connection mode of an SRT address: the record's `mode` (unless `auto`), else the address's own `?mode=`, else what
 * its host can only mean: this machine's port is listened on, another machine is called.
 */
export function srtModeOf({ uri, mode } = {}) {
  if (mode && mode !== 'auto') return mode;
  return /[?&]mode=([^&#]+)/.exec(String(uri ?? ''))?.[1] ?? (isOwnAddress(uri) ? 'listener' : 'caller');
}

/** Whether an input waits for its sender: it runs all the time, or nobody could reach it. */
export const isListening = (record) => record?.kind === 'stream' && streamScheme(record.uri) === 'srt' && srtModeOf(record) === 'listener';
