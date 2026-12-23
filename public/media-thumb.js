/**
 * The small picture of a media file, wherever a panel shows one: the Media library's cards, the Rundown's cues.
 * An image is itself, a video a frame of it (media-play.js probePoster), a sound the icon of its kind. Import-mapped as
 * `@studio/media-thumb`; its look is `.sc-thumb` in styles.css, its size and shape the panel's.
 */
import { mediaKindOfFile } from './media-channel.js';
import { probePoster } from './media-play.js';
import { iconEl } from './ui-kit.js';

const ICON = { image: 'media', video: 'play', audio: 'lyrics' };

const seen = new WeakMap(); // element → what to do once it is on screen
let observer = null;
/** Calls `fn` once, when `el` is on screen or nearly: what a long list shows is fetched as it is scrolled to. */
export function whenSeen(el, fn) {
  if (typeof IntersectionObserver !== 'function') return fn();
  observer ??= new IntersectionObserver(
    (entries) => {
      for (const { target, isIntersecting } of entries) {
        if (!isIntersecting) continue;
        observer.unobserve(target);
        seen.get(target)?.();
        seen.delete(target);
      }
    },
    { rootMargin: '200px', scrollMargin: '200px' },
  );
  seen.set(el, fn);
  observer.observe(el);
}

/**
 * The thumbnail of a file by its address: an element with its picture, or with an icon until there is one (and when there
 * will be none). `icon` replaces the icon of its kind, `size` is the icon's. `onPoster` is called once a video has been
 * looked at: its length is known then (media-play.js knownDuration).
 */
export function mediaThumb(url, { kind = mediaKindOfFile(url), icon = ICON[kind] ?? 'media', size = 22, onPoster = () => {} } = {}) {
  const box = Object.assign(document.createElement('span'), { className: 'sc-thumb' });
  const sign = Object.assign(document.createElement('span'), { className: 'sc-thumb-icon' });
  sign.append(iconEl(icon, { size }));
  const show = (src) => {
    const img = Object.assign(document.createElement('img'), { alt: '', loading: 'lazy', decoding: 'async', draggable: false });
    img.onerror = () => img.replaceWith(sign); // the file is gone, or no picture a browser reads
    img.src = src;
    sign.replaceWith(img);
  };
  box.append(sign);
  if (kind === 'image') show(url);
  else if (kind === 'video') {
    whenSeen(box, () =>
      probePoster(url, () => box.isConnected).then((src) => {
        if (src) show(src);
        onPoster();
      }),
    );
  }
  return box;
}
