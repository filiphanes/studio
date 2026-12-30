/**
 * YouTube and Pexels in the Library's search (`"contributes": { "shell.library": … }`, `onEnter`): Enter searches them,
 * or opens a link that was pasted. Each is its own section (`library-online.js` for YouTube, `library-pexels.js` for
 * Pexels); what it finds is this panel's own and nobody else sees it.
 *
 * A result can be previewed here in the browser, and downloaded as audio, video or an image into the media library, where it is
 * a file like any other (library-media.js) and plays without the internet. Once it is there, its button takes it on a media
 * channel, and it can be added to the Rundown.
 */
import { JOB_PREFIX, VIDEO_HEIGHTS, formatDuration, formatsForItem, isJobActive, isUrlLike, parsePexelsInput, parseYouTubeInput } from './online.js';
import { mediaChannels, urlName } from './library-media.js';
import { mediaKindOfFile, mediaTitle } from '@studio/media-channel';

const TIMEOUT = 60_000; // a long playlist takes its time
const FORMAT_ICONS = { audio: 'music', video: 'camera', image: 'media' };
const CSS = `
.on-thumb { position:relative; display:grid; place-items:center; width:100%; height:100%; color:var(--text-faint); }
.on-thumb img { position:absolute; inset:0; width:100%; height:100%; object-fit:cover; pointer-events:none; }
.on-player { display:block; box-sizing:border-box; width:100%; border:0; }
iframe.on-player, video.on-player { max-width:480px; aspect-ratio:16/9; }
video.on-player { background:#000; }
img.on-player { width:auto; max-width:min(480px,100%); max-height:480px; }
`;

function mountOnline(_el, ctx, library, service) {
  const { t } = ctx;
  const pexelsSection = service === 'pexels';
  const { h, iconEl } = ctx.ui;
  ctx.ui.injectCss('media-online', CSS);
  let playing = null; // { key, el }: the item that is listened to, and its player
  const entriesCache = new Map(); // item key → its entry, rebuilt only when that item's job or player changes
  let jobIndex = new Map(); // `${itemId}\0${format}` → the last job
  let jobsDirty = true;
  const jobItem = new Map(); // job id → item key, to know which row a removed job belonged to

  const channels = mediaChannels(ctx, () => {
    entriesCache.clear();
    library.redraw();
  });
  const jobs = ctx.kv.map(`${JOB_PREFIX}*`, (id, job) => {
    jobsDirty = true;
    const itemId = job?.itemId ?? jobItem.get(id) ?? null;
    if (job) jobItem.set(id, job.itemId);
    else jobItem.delete(id);
    if (!itemId) return;
    entriesCache.delete(itemId);
    library.redraw(itemId); // only the row of that item has changed, if it is in view
  });

  /** The last download of an item in a format, from an index built once per jobs change. */
  const jobOf = (item, format) => {
    if (jobsDirty) {
      jobsDirty = false;
      jobIndex = new Map();
      for (const job of jobs.values()) {
        const at = `${job.itemId}\u0000${job.format}`;
        const known = jobIndex.get(at);
        if (!known || job.createdAt > known.createdAt || (job.createdAt === known.createdAt && job.id > known.id)) jobIndex.set(at, job);
      }
    }
    return jobIndex.get(`${item.key}\u0000${format}`);
  };
  const fileOf = (item, format) => {
    const job = jobOf(item, format);
    return job?.status === 'done' && job.file ? job.file : (item.formats[format]?.file ?? null);
  };

  const isPexels = (item) => item.provider === 'pexels' || String(item.key ?? '').startsWith('pexels:');
  function picture(item) {
    const box = h('div', { class: 'on-thumb' }, iconEl(item.kind === 'image' ? 'media' : 'play', { size: 16 }));
    if (item.thumbnail) {
      const img = h('img', { src: item.thumbnail, alt: '', loading: 'lazy', decoding: 'async', draggable: 'false' });
      img.addEventListener('error', () => img.remove());
      box.append(img);
    }
    return box;
  }
  function player(item) {
    if (isPexels(item)) {
      if (item.kind === 'image') {
        return h('img', { class: 'on-player', title: item.title, alt: item.title, src: item.preview || item.thumbnail, draggable: 'false' });
      }
      return h('video', {
        class: 'on-player',
        title: item.title,
        src: item.preview,
        poster: item.thumbnail || undefined,
        controls: true,
        autoplay: true,
        playsinline: true,
      });
    }
    return h('iframe', {
      class: 'on-player',
      title: item.title,
      allow: 'autoplay; encrypted-media; picture-in-picture; fullscreen',
      allowfullscreen: true,
      src: `https://www.youtube-nocookie.com/embed/${encodeURIComponent(item.id)}?autoplay=1&rel=0`,
    });
  }
  function togglePreview(item) {
    const before = playing?.key ?? null;
    playing = before === item.key ? null : { key: item.key, el: player(item) };
    const ids = before && before !== item.key ? [before, item.key] : [item.key];
    for (const id of ids) entriesCache.delete(id);
    library.redraw(ids); // the old player leaves its row, the new one enters its own
  }

  const download = (item, format, more) => ctx.commands.request('media.download', { url: item.pageUrl, format, ...more });
  /** A video is asked for in a quality first; sound has only one, the best there is. */
  function pickQuality(anchor, item) {
    const items = VIDEO_HEIGHTS.map((height) => ({
      icon: 'camera',
      label: height === 2160 ? '2160p (4K)' : `${height}p`,
      onClick: () => download(item, 'video', { height }).catch((err) => ctx.toast(err.message, 'error')),
    }));
    ctx.ui.openMenu(anchor, [{ group: t('online.quality') }, ...items], { fromKeyboard: anchor.matches(':focus-visible'), detached: true });
  }

  /** One button for each format: the download, then how far it is, then (with a sign) the way to a channel. */
  function formatButton(item, format) {
    const label = t(`online.format.${format}`);
    const button = { id: format, icon: FORMAT_ICONS[format] };
    const job = jobOf(item, format);
    if (isJobActive(job)) return { ...button, title: `${label}: ${job.status === 'queued' ? t('online.stage.queued') : `${t(`online.stage.${job.stage}`)} ${job.progress}%`}`, disabled: true, progress: job.progress };
    const file = fileOf(item, format);
    if (file) {
      const [channel] = channels.list(mediaKindOfFile(file));
      return { ...button, sign: 'play', title: `${label}: ${channel ? t('playOn', { channel: channel.name }) : t('noChannel')}`, disabled: !channel, run: () => channels.take(file, channel.id) };
    }
    const again = job?.status === 'error';
    return { ...button, sign: again && 'refresh', title: t(again ? 'online.retryTitle' : 'online.downloadTitle', { format: label }), menu: format === 'video', run: (anchor) => (format === 'video' ? pickQuality(anchor, item) : download(item, format)) };
  }

  const Result = (item) => {
    const pexels = isPexels(item);
    const formats = formatsForItem(item);
    const file = [...formats].reverse().map((format) => fileOf(item, format)).find(Boolean); // the video before the sound
    const on = playing?.key === item.key;
    const previewable = !pexels || Boolean(item.preview);
    return {
      id: item.key,
      title: item.title,
      sub: [item.artist, item.live ? t('online.live') : formatDuration(item.durationMs)].filter(Boolean).join(' · '),
      thumb: () => picture(item),
      thumbKey: item.thumbnail,
      fault: [...new Set(formats.map((format) => jobOf(item, format)).filter((job) => job?.status === 'error').map((job) => job.error))].join(' · '),
      actions: [
        ...(previewable
          ? [
              pexels
                ? { id: 'preview', icon: on ? 'stop' : 'preview', title: t(on ? 'online.stop' : 'online.preview'), active: on, run: () => togglePreview(item) }
                : { id: 'listen', icon: on ? 'stop' : 'headphones', title: t(on ? 'online.stop' : 'online.listen'), active: on, run: () => togglePreview(item) },
            ]
          : []),
        ...formats.map((format) => formatButton(item, format)),
      ],
      below: on ? playing.el : null,
      cue: file ? () => channels.cue(file, mediaTitle(urlName(file))) : null,
      menu: () => [
        // The button plays a video that is here already: another quality of it is asked for in the menu.
        ...(formats.includes('video') && fileOf(item, 'video') && !isJobActive(jobOf(item, 'video')) ? [{ icon: 'download', label: t('online.otherQuality'), run: (anchor) => pickQuality(anchor, item) }] : []),
        { icon: 'external', label: t('online.page'), run: () => void window.open(item.pageUrl, '_blank', 'noopener,noreferrer') },
      ],
    };
  };

  /** An entries function for an answer, cached per item. */
  const entriesOf = (items) => {
    entriesCache.clear(); // an item of the answer before can have the same key
    return () =>
      items.map((item) => {
        let entry = entriesCache.get(item.key);
        if (!entry) entriesCache.set(item.key, (entry = Result(item)));
        return entry;
      });
  };

  library.provide({
    offer: (query) => (isUrlLike(query) ? t('online.open') : t(pexelsSection ? 'online.searchPexels' : 'online.search', { query })),
    async search(query) {
      playing = null; // its row is gone
      entriesCache.clear();
      const link = isUrlLike(query);
      if (link) {
        const own = pexelsSection ? parsePexelsInput(query) : parseYouTubeInput(query);
        if (!own) {
          // The other section opens links of its service; an unknown link is refused once, in Online.
          const other = pexelsSection ? parseYouTubeInput(query) : parsePexelsInput(query);
          if (pexelsSection || other) return { entries: [], note: '' };
        }
        const source = await ctx.commands.request('media.resolve', { input: query }, { timeout: TIMEOUT });
        return {
          title: source.kind === 'playlist' ? [source.title, source.subtitle].filter(Boolean).join(' · ') : null,
          note: source.items.length ? '' : t('online.noItems'),
          entries: entriesOf(source.items),
        };
      }
      const source = await ctx.commands.request(pexelsSection ? 'media.searchPexels' : 'media.search', { query }, { timeout: TIMEOUT });
      return {
        title: null,
        note: source.items.length ? '' : t('online.noItems'),
        entries: entriesOf(source.items),
      };
    },
  });
}

export function mount(el, ctx, library) {
  return mountOnline(el, ctx, library, 'youtube');
}

export function mountPexels(el, ctx, library) {
  return mountOnline(el, ctx, library, 'pexels');
}
