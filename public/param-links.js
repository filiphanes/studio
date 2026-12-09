/**
 * Parameter links over Logic: any parameter, including a field inside a record, can follow another value or be
 * driven by a function. Both are Logic functions (`logic/rule/<id>`, ext/logic), so one engine applies them and
 * the Logic panel lists them all.
 *
 *  - A link is a generated function, `logic/rule/link-<hash of the target>` (linkRule):
 *      { name, enabled: true, in: { src: '<source key>' }, out: { dst: '<target key>' }, code: 'out.dst = inp.src;',
 *        link: { target, source } }
 *    `target` and `source` are addresses, "<kv key>" or "<kv key>#<dotted path>" (a field inside a record). A source
 *    path is read in the code; a target path merges the field into the record, read as the input `cur` (so the
 *    record must exist: a link never creates one). Unlinking deletes the function.
 *  - A function drives a parameter when one of its outputs is the target's key (a link only drives its own
 *    target). It shows on the field as "ƒ <name>"; the menu opens it in the Logic panel or starts a new one.
 *
 * `createParamLinks(ctx)` watches the functions once per panel; `bag(target)` is the option bag the schema-form
 * field rows take (`fieldRow`'s and `recordForm`'s `link`): get/set/targets/validate plus drivers,
 * createFunction, openFunction and subscribe.
 */
import { drives, linkRule, linkRuleId, REVEAL_CHANNEL, RULE_PREFIX } from './link-rule.js';
import { kvKeyOf, kvWire } from './keyexpr.js';
import { parseLink, formatLink } from './link.js';

/** "<key>" or "<key>#<path>" → { key, path }, or null when it is not an address Logic accepts. */
export const parseParamLink = parseLink;

/** Ask the Logic panel (in any pane of this browser) to open a function. */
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
  const rules = new Map(); // id → rule record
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
  const off = ctx.kv.watch(`${RULE_PREFIX}**`, (key, value) => {
    const id = key.slice(RULE_PREFIX.length);
    if (value === undefined) rules.delete(id);
    else rules.set(id, value);
    notify();
  });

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
   * The bag of one target. `ensure()` (optional) makes sure the target's record exists before a link or a new
   * function writes into it: Logic merges a field into a record but never creates one, and a form may show
   * defaults for a record nobody has written yet.
   */
  function bag(target, { ensure = null } = {}) {
    // Addresses are wire keys (kv/<key>): a caller that holds the KV key of a field gets the same bag.
    const at = (s) => {
      const p = parseLink(s);
      return p && kvKeyOf(p.key) == null ? formatLink(kvWire(p.key), p.path) : s;
    };
    target = at(target);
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
        const src = source ? at(source) : null;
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
      /** A new, disabled function that writes this parameter, opened in the Logic panel to be written. */
      createFunction: async () => {
        const id = `fn-${linkRuleId(target).slice(5)}-${Date.now().toString(36)}`;
        const dst = parseParamLink(target);
        const code = `// ${t('link.functionHint')}\nout.dst = inp.x;`;
        try {
          await ready();
          await ctx.kv.put(`${RULE_PREFIX}${id}`, { name: shortName(`${t('link.functionName')} · ${target}`), enabled: false, in: {}, out: { dst: dst?.key ?? target }, code });
          revealFunction(id);
          ctx.toast?.(t('link.functionCreated'), 'info');
        } catch (err) {
          fail(err);
        }
      },
      openFunction: (d) => revealFunction(d.id),
      /** fn() after any function changes; `el` ends the subscription once it has left the page. */
      subscribe: (fn, el = null) => {
        const l = { fn, el, seen: false };
        listeners.add(l);
        return () => listeners.delete(l);
      },
    };
  }

  return { bag, dispose: () => (off?.(), declared?.dispose(), listeners.clear()) };
}
