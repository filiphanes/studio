/**
 * Pexels in the Library's search (`"contributes": { "shell.library": … }`, `onEnter`): its own section beside Online,
 * sharing the result rows, previews and downloads in `library-online.js`.
 */
import { mountPexels } from './library-online.js';

export function mount(el, ctx, library) {
  return mountPexels(el, ctx, library);
}
