/**
 * The fields of an effect that may follow another value: those the engine changes without compiling the show. Each has a
 * stream of its own (@studio/keyexpr followKey), which a link or a rule of Logic writes and the engine uses in place of
 * the stored value:
 *
 *   dmx/effect/<id>/@follow/speedHz                          the speed
 *   dmx/effect/<id>/@follow/size                             the size of all its channels
 *   dmx/effect/<id>/@follow/size/<group>/<channel type>      of one of them, which wins over all (group 0: on its areas)
 *
 * The engine has the same list (FOLLOW in engine/src/dmx_show.c).
 */
import { followKey, isFollowKey } from '@studio/keyexpr';

/** The fields that follow: of the effect, and of its rows. */
export const FOLLOWED = { effect: ['speedHz'], row: ['size', 'curveOrigin', 'rate', 'phase', 'offset', 'swing', 'seed', 'width'] };

/** Every followed field of every effect. */
export const FOLLOWED_KEYS = 'dmx/effect/*/@follow/**';

/** What a link writes to drive a field of an effect: of all its rows, or of `row`. */
export const followTarget = (effect, field, row = null) => followKey(`dmx/effect/${effect}`, row ? `${field}/${row.group ?? 0}/${row.channelType}` : field);

/** `{ effect, field, group, channelType }` of such a key (0 and 0: every row), or null. */
export function parseFollow(key) {
  if (!isFollowKey(key)) return null;
  const [, kind, id, , field, group = 0, channelType = 0, ...rest] = key.split('/');
  const at = { effect: Number(id), field, group: Number(group), channelType: Number(channelType) };
  return kind === 'effect' && !rest.length && Object.values(at).every((v) => v === field || Number.isInteger(v)) ? at : null;
}

/** Whether a rule of Logic is there only for the fields of this effect, as its links are. */
export const linksEffect = (rule, effect) => !!rule?.link?.target?.startsWith(followTarget(effect, ''));
