package hub

import (
	"context"
	"encoding/json"
	"fmt"
	"time"

	"github.com/nats-io/nats.go"
	"github.com/nats-io/nats.go/jetstream"
)

// KV is the hub's handle on the JetStream KV bucket (memory storage). Everything in the studio (browsers,
// backends, the nats CLI, the hub itself) reads, writes and watches the same bucket with the standard KV API;
// the hub keeps no copy of it. Values are JSON.
type KV struct {
	kv jetstream.KeyValue
}

func openKV(nc *nats.Conn, bucket string) (*KV, error) {
	js, err := jetstream.New(nc)
	if err != nil {
		return nil, err
	}
	ctx, cancel := kvCtx()
	defer cancel()
	kv, err := js.CreateOrUpdateKeyValue(ctx, jetstream.KeyValueConfig{
		Bucket:       bucket,
		Description:  "Studio Hub state (memory; the hub saves chosen prefixes to data/state.json)",
		History:      1,
		Storage:      jetstream.MemoryStorage,
		MaxValueSize: maxPayload - 1024,
	})
	if err != nil {
		return nil, fmt.Errorf("KV bucket %q: %w", bucket, err)
	}
	return &KV{kv: kv}, nil
}

func kvCtx() (context.Context, context.CancelFunc) {
	return context.WithTimeout(context.Background(), 5*time.Second)
}

// asJSON turns a stored value into JSON (a plain-text value written by another NATS client becomes a string).
// It runs at trust boundaries and read paths — Get, Persist.Save (the file must always parse), Persist.Restore —
// never per delivery: the hub's watchers (persistence, config.ext.*) keep raw bytes, and a value's JSON-ness is
// decided when it is read or written to disk, not when it arrives on the bus.
func asJSON(v []byte) json.RawMessage {
	if len(v) == 0 {
		return json.RawMessage("null")
	}
	if json.Valid(v) {
		return json.RawMessage(v)
	}
	b, _ := json.Marshal(string(v))
	return b
}

// Get returns a key's value, or false when it does not exist.
func (s *KV) Get(key string) (json.RawMessage, bool) {
	ctx, cancel := kvCtx()
	defer cancel()
	e, err := s.kv.Get(ctx, key)
	if err != nil || e.Operation() != jetstream.KeyValuePut {
		return nil, false
	}
	return asJSON(e.Value()), true
}

// GetInto decodes a key's value into v; false when it does not exist or has another shape.
func (s *KV) GetInto(key string, v any) bool {
	raw, ok := s.Get(key)
	return ok && json.Unmarshal(raw, v) == nil
}

// Put writes a value. Keys are not validated here: every hub-side caller builds its key from hub state (an
// extension folder name, a constant prefix plus a checked id), and external clients write JetStream directly,
// never through this method. The boundaries that do take a key from outside input validate it there
// (hub.layout.reset's id, state.json on restore); the extension-folder-name → ext.<id> boundary is the
// manager's.
func (s *KV) Put(key string, value json.RawMessage) (uint64, error) {
	ctx, cancel := kvCtx()
	defer cancel()
	return s.kv.Put(ctx, key, value)
}

// PutValue marshals v and writes it.
func (s *KV) PutValue(key string, v any) (uint64, error) {
	b, err := json.Marshal(v)
	if err != nil {
		return 0, err
	}
	return s.Put(key, b)
}

func (s *KV) Delete(key string) error {
	ctx, cancel := kvCtx()
	defer cancel()
	return s.kv.Delete(ctx, key)
}

// Keys lists the current keys matching a subject pattern.
func (s *KV) Keys(pattern string) []string {
	ctx, cancel := kvCtx()
	defer cancel()
	keys := []string{}
	l, err := s.kv.ListKeysFiltered(ctx, pattern)
	if err != nil {
		return keys
	}
	defer l.Stop()
	for k := range l.Keys() {
		keys = append(keys, k)
	}
	return keys
}

// WatchRaw calls fn for every current key, then for every change, until ctx ends: values arrive as stored, and the
// slice is reused by the watcher after fn returns (a caller that keeps it copies it). Persist uses it, so no
// delivery costs a value scan; it encodes values at its save boundary instead.
func (s *KV) WatchRaw(ctx context.Context, fn func(key string, value []byte, deleted bool)) error {
	return s.watch(ctx, []string{allKeys}, fn)
}

// WatchRawPattern is WatchRaw over one KV key pattern ("config.ext.>"). The pattern is a JetStream consumer filter,
// so fn is never handed a key outside it and no unrelated value is touched at all; values arrive as stored.
func (s *KV) WatchRawPattern(ctx context.Context, pattern string, fn func(key string, value []byte, deleted bool)) error {
	return s.watch(ctx, []string{pattern}, fn)
}

// allKeys is the pattern of the whole bucket: WatchFiltered with ">" is exactly WatchAll.
const allKeys = ">"

func (s *KV) watch(ctx context.Context, keys []string, fn func(key string, value []byte, deleted bool)) error {
	w, err := s.kv.WatchFiltered(ctx, keys)
	if err != nil {
		return err
	}
	go func() {
		for e := range w.Updates() {
			if e == nil {
				continue // end of the current values
			}
			fn(e.Key(), e.Value(), e.Operation() != jetstream.KeyValuePut)
		}
	}()
	return nil
}
