/**
 * Render-requirement checks shared by the OGraf backend and panels (pure, no DOM, no bus).
 *
 * The graphics specification's `renderRequirements` is a list of alternatives: at least one entry
 * must be met for the graphic to be expected to work. An entry is a conjunction of the fields it
 * declares (resolution width/height, frame rate, internet access, engine). `ideal` values are
 * preferences and never cause a failure; `exact`, `min` and `max` are hard constraints.
 *
 * `sourceWarnings(graphic, renderer)` is what a source row uses: it reports a render type the
 * graphic does not support and unmet render requirements. Renderer objects are the live renderer
 * state (`width`, `height`, `frameRate`, `renderType`) or the Server API's `renderCharacteristics`.
 */

const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

/** Does a number satisfy a NumberConstraint (exact/min/max; ideal is only a preference)? */
export function numberMatches(constraint, value) {
  if (!isObject(constraint)) return true;
  if (!Number.isFinite(value)) return false;
  if (Number.isFinite(constraint.exact) && value !== constraint.exact) return false;
  if (Number.isFinite(constraint.min) && value < constraint.min) return false;
  if (Number.isFinite(constraint.max) && value > constraint.max) return false;
  return true;
}

/** Does a boolean satisfy a BooleanConstraint (exact; ideal is only a preference)? */
export function booleanMatches(constraint, value) {
  if (!isObject(constraint)) return true;
  if (typeof constraint.exact === 'boolean' && value !== constraint.exact) return false;
  return true;
}

/** Engine requirements need a reported engine; until the renderer reports one, they cannot be met. */
function engineMatches(engines, engine) {
  if (!Array.isArray(engines) || !engines.length) return true;
  if (!isObject(engine) || typeof engine.type !== 'string') return false;
  return engines.some((req) => {
    if (!isObject(req) || req.type !== engine.type) return false;
    const min = req.version?.min;
    if (min == null || !Number.isFinite(engine.version)) return true;
    const wanted = parseFloat(min);
    return !Number.isFinite(wanted) || engine.version >= wanted;
  });
}

/** One `renderRequirements` entry against a renderer/renderCharacteristics object. */
export function requirementMatches(requirement, renderer = {}) {
  if (!isObject(requirement)) return false;
  const width = renderer.width ?? renderer.resolution?.width;
  const height = renderer.height ?? renderer.resolution?.height;
  const frameRate = renderer.frameRate;
  if (requirement.resolution?.width && !numberMatches(requirement.resolution.width, width)) return false;
  if (requirement.resolution?.height && !numberMatches(requirement.resolution.height, height)) return false;
  if (requirement.frameRate && !numberMatches(requirement.frameRate, frameRate)) return false;
  if (requirement.accessToPublicInternet && !booleanMatches(requirement.accessToPublicInternet, renderer.accessToPublicInternet !== false)) return false;
  if (requirement.engine && !engineMatches(requirement.engine, renderer.engine)) return false;
  return true;
}

/** At least one declared requirement must match; no requirements means no restriction. */
export function requirementsMet(manifest, renderer = {}) {
  const list = Array.isArray(manifest?.renderRequirements) ? manifest.renderRequirements : [];
  return !list.length || list.some((requirement) => requirementMatches(requirement, renderer));
}

/** The render type (realtime or non-realtime) a renderer runs; defaults to realtime. */
export const renderTypeOf = (renderer) => (renderer?.renderType === 'non-realtime' ? 'non-realtime' : 'realtime');

/** Does the graphic declare support for this render type? Missing flags are treated as realtime-only. */
export function renderTypeSupported(manifest, renderer) {
  if (!manifest) return false;
  if (renderTypeOf(renderer) === 'non-realtime') return manifest.supportsNonRealTime === true;
  return manifest.supportsRealTime !== false;
}

/**
 * Warnings for one source row. Codes only (the panel translates them):
 *   { code: 'renderType', type: 'realtime' | 'non-realtime' }
 *   { code: 'requirements' }
 */
export function sourceWarnings(manifest, renderer = {}) {
  if (!manifest) return [];
  const out = [];
  if (!renderTypeSupported(manifest, renderer)) out.push({ code: 'renderType', type: renderTypeOf(renderer) });
  if (!requirementsMet(manifest, renderer)) out.push({ code: 'requirements' });
  return out;
}
