/**
 * Layer/source keys: a stable, human-readable identifier for one RenderTarget.
 *
 * The key is the source's name slugified (`Lead vocals` → `lead-vocals`). It is what bus subjects
 * and presenter targets address (`ograf.<renderer>.<key>.data.text`), so external apps keep working
 * when the source changes layer. The numeric layer is a property of the source (its draw order), and
 * the OGraf Server API keeps using RenderTargets `{ "layer": n }` for specification compatibility.
 */
import { idFrom } from '../../public/subject.js';

const MAX = 48;
const OPTIONS = { max: MAX, fallback: 'layer', numericPrefix: 'layer' };

/** Slugify a display name into a NATS-subject-safe key (ASCII, lower case, dashes). */
export const slugify = (name) => idFrom(name, [], OPTIONS);

/** `slug`, or `slug-2`, `slug-3`… when another source already uses it. */
export const uniqueKey = (name, used) => idFrom(name, used, OPTIONS);
