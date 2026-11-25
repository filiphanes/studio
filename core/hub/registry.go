package hub

// The registry: what each enabled extension offers, written to KV for every shell.
//
//	panel.<ext>.<panel>   { module, icon? }   how to load it
//	output.<ext>.<output> { url }
//
// The key is the identity; the value is only what the shell needs to load the panel/output. Titles, descriptions and
// translations are locale keys `panel.<ext>.<id>` / `output.<ext>.<id>` (plus `.description`) in the extension's
// catalogs, so a value does not grow with the number of languages. The extension's name and translations live in its
// static manifest, its locale list and revision in ext.<id>, and public/registry.js resolves them.
// Titles, groups and per-language merging are the shell's business. Commands are not written here: a backend
// registers them at runtime under command.<ext>.<id> with ctx.commands.register(). What an extension offers another
// one is its manifest's "contributes" (read by browsers from the manifest, never written to KV). The bucket lives
// in memory, so the keys written for an extension are known exactly and nothing stale survives a restart.

type registry struct {
	kv *KV
}

// sync writes an extension's records and removes the ones it no longer declares.
func (r *registry) sync(ext *extension) {
	man := &ext.manifest
	wanted := map[string]map[string]any{}
	for _, p := range man.panels(ext.dirPath) {
		wanted["panel."+ext.id+"."+str(p, "id")] = pick(p, "module", "icon")
	}
	for _, o := range man.outputs() {
		wanted["output."+ext.id+"."+str(o, "id")] = pick(o, "url")
	}
	for key, rec := range wanted {
		if _, err := r.kv.PutValue(key, rec); err == nil {
			ext.regKeys[key] = true
		}
	}
	for key := range ext.regKeys {
		if _, ok := wanted[key]; !ok {
			r.kv.Delete(key)
			delete(ext.regKeys, key)
		}
	}
}

// pick keeps only the load facts; everything user-visible is a locale key.
func pick(m map[string]any, keys ...string) map[string]any {
	out := make(map[string]any, len(keys))
	for _, k := range keys {
		if v, ok := m[k]; ok && v != nil {
			out[k] = v
		}
	}
	return out
}

// clear removes every record of an extension.
func (r *registry) clear(ext *extension) {
	for key := range ext.regKeys {
		r.kv.Delete(key)
	}
	clear(ext.regKeys)
}
