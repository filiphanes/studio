/** Fake yt-dlp: answers fixtures, writes a file for downloads, and fails one video on purpose. */
export const FAKE_YTDLP = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const last = args[args.length - 1] || '';
const video = (id, title, channel, live = false) => ({
  id, title, channel, duration: live ? null : 125, live_status: live ? 'is_live' : 'not_live', is_live: live,
});
if (args.includes('--dump-single-json')) {
  if (last.startsWith('ytsearch')) {
    console.log(JSON.stringify({
      _type: 'playlist', id: 'search',
      entries: [
        video('abc12345678', 'Test Song', 'Test Channel'),
        video('live1234567', 'Live Now', 'Live Channel', true),
        video('fail1234567', 'Broken Song', 'Test Channel'),
      ],
    }));
    process.exit(0);
  }
  if (last.includes('watch?v=')) {
    console.log(JSON.stringify(video('abc12345678', 'Resolved Video', 'Test Channel')));
    process.exit(0);
  }
  console.error('ERROR: Unsupported URL');
  process.exit(1);
}
if (args.includes('-P') && args.includes('-o')) {
  if (last.includes('fail1234567')) {
    console.error('ERROR: Video unavailable');
    process.exit(1);
  }
  const dir = args[args.indexOf('-P') + 1];
  const format = args.includes('--merge-output-format') ? 'video' : 'audio';
  const ext = format === 'video' ? 'mp4' : 'mp3';
  process.stdout.write('[download]  50.0% of 1.00MiB at 1.00MiB/s\\n');
  process.stdout.write(format === 'video' ? '[Merger] Merging formats into "video.mp4"\\n' : '[ExtractAudio] Destination: audio.mp3\\n');
  fs.writeFileSync(path.join(dir, format + '.' + ext), 'fake-' + format + '-bytes' + (/height<=(?!720)(\\d+)/.exec(args.join(' '))?.[1] ?? ''));
  process.exit(0);
}
console.error('ERROR: unexpected fake yt-dlp arguments: ' + args.join(' '));
process.exit(1);
`;
