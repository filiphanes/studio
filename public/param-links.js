/**
 * Parameter links over Logic: any parameter, including a field inside a record, can follow another value or be
 * driven by a rule. Both are Logic rules (`logic/rule/<id>`, ext/logic), so one engine applies them and the Logic
 * panel lists them all.
 *
 *  - A link is a generated rule, `logic/rule/link-<hash of the target>` (link-rule.js linkRule): its one target
 *    follows its one source, and `link: { target, source }` marks it. `target` and `source` are addresses, "<key>" or
 *    "<key>#<dotted path>" (a field inside a record). Unlinking deletes the rule.
 *  - A rule drives a parameter while it follows something and writes the parameter (link-rule.js drives). It shows on
 *    the field as "ƒ <name>"; the menu opens it in the Logic panel or starts a new one.
 *
 * `createParamLinks(ctx)` watches the rules once per panel; `bag(target)` is the option bag the schema-form
 * field rows take (`fieldRow`'s and `recordForm`'s `link`): get/set/targets/validate plus drivers,
 * createFunction, openFunction, held and heldMenu (what holds the value, held.js) and subscribe.
 */
import { drives, linkRule, linkRuleId, REVEAL_CHANNEL, RULE_PREFIX } from './link-rule.js';
import { parseLink } from './link.js';
import { followHeld } from './held.js';

/** "<key>" or "<key>#<path>" → { key, path }, or null when it is not an address Logic accepts. */
export const parseParamLink = parseLink;

/** Ask the Logic panel (in any pane of this browser) to open a rule. */
export function revealFunction(id) {
  try {
    const ch = new BroadcastChannel(REVEAL_CHANNEL);
    ch.postMessage({ type: 'reveal', id });
    ch.close();
  } catch {
    /* no BroadcastChannel (Node tests): nothing to reveal */
  }
}

/**
 * The suggestions a link menu offers: every live record an extension declares linkable (schemas.js linkTargets).
 * A wildcard record (`media/*\/live`) needs its keys and channel records in this panel's cache, so they are watched.
 */
function declaredTargets(ctx) {
  const watched = new Set();
  const offs = [];
  let schemas = null; // loaded lazily: the registry is browser-only, the pure helpers here are tested in Node
  let disposed = false;
  const sync = () => {
    for (const rec of schemas.linkRecords()) {
      if (!rec.pattern.includes('*')) continue;
      for (const pattern of [rec.pattern, `channel/${rec.extId}/*`]) {
        if (watched.has(pattern)) continue;
        watched.add(pattern);
        offs.push(ctx.kv.watch(pattern, () => {}));
      }
    }
  };
  import('./schemas.js').then((m) => {
    if (disposed) return;
    schemas = m;
    sync();
    offs.push(m.onSchemasChange(sync));
  });
  return {
    targets: () => (schemas ? schemas.linkTargets(ctx.kv) : []),
    dispose: () => {
      disposed = true;
      offs.forEach((off) => off?.());
    },
  };
}

export function createParamLinks(ctx, { targets = null, t = (k) => k, onError = null } = {}) {
  const declared = targets ? null : declaredTargets(ctx);
  if (!targets) targets = declared.targets;
  const rules = ctx.kv.map(`${RULE_PREFIX}**`, () => notify()); // id → rule record
  const held = followHeld(ctx);
  const offHeld = held.on(() => notify());
  const listeners = new Set(); // { fn, el, seen }
  let queued = false;
  const notify = () => {
    if (queued) return;
    queued = true;
    queueMicrotask(() => {
      queued = false;
      for (const l of listeners) {
        if (l.el) {
          if (l.el.isConnected) l.seen = true;
          else if (l.seen) {
            listeners.delete(l); // its row left the page
            continue;
          }
        }
        l.fn();
      }
    });
  };
  const linkOf = (target) => {
    const r = rules.get(linkRuleId(target));
    return r?.link?.target === target && typeof r.link.source === 'string' ? r : null;
  };
  const driversOf = (target) => {
    const own = linkRuleId(target);
    const out = [];
    for (const [id, r] of rules) {
      if (id === own && linkOf(target)) continue; // the link itself is shown as the link
      if (drives(r, target)) out.push({ id, name: r.name || id, enabled: r.enabled !== false });
    }
    return out;
  };
  const fail = (err) => (onError ? onError(err) : console.warn(err));
  const shortName = (s, n = 80) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

  /**
   * The bag of one target. `ensure()` (optional) makes sure the target's record exists before a link or a new rule
   * writes a field of it: a form may show defaults for a record nobody has written yet.
   */
  function bag(target, { ensure = null } = {}) {
    const ready = async () => {
      if (ensure) await ensure();
    };
    return {
      address: target,
      t,
      targets,
      onError,
      validate: (s) => !!parseParamLink(s),
      get: () => linkOf(target)?.link.source ?? null,
      set: (source) => {
        const key = `${RULE_PREFIX}${linkRuleId(target)}`;
        const src = source || null;
        const write = src
          ? ready().then(() => {
              const rule = linkRule(target, src, shortName(`${t('link.ruleName')} · ${target}`));
              if (!rule) throw new Error(`"${source}" cannot be linked to "${target}"`);
              return ctx.kv.put(key, rule);
            })
          : ctx.kv.delete(key);
        return Promise.resolve(write).catch(fail);
      },
      drivers: () => driversOf(target),
      /** A new, disabled rule that writes this parameter, opened in the Logic panel to be built. */
      createFunction: async () => {
        const id = `fn-${linkRuleId(target).slice(5)}-${Date.now().toString(36)}`;
        try {
          await ready();
          await ctx.kv.put(`${RULE_PREFIX}${id}`, { name: shortName(`${t('link.functionName')} · ${target}`), enabled: false, in: {}, then: [{ to: target }] });
          revealFunction(id);
          ctx.toast?.(t('link.functionCreated'), 'info');
        } catch (err) {
          fail(err);
        }
      },
      openFunction: (d) => revealFunction(d.id),
      held: () => held.title(target),
      heldMenu: () => held.menu(target),
      /** fn() after any rule changes; `el` ends the subscription once it has left the page. */
      subscribe: (fn, el = null) => {
        const l = { fn, el, seen: false };
        listeners.add(l);
        return () => listeners.delete(l);
      },
    };
  }

  return { bag, dispose: () => (offHeld(), rules.stop(), declared?.dispose(), listeners.clear()) };
}
