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

func (s *KV) Put(key string, value json.RawMessage) (uint64, error) {
	if !isValidKVKey(key) {
		return 0, fmt.Errorf("invalid KV key %q", key)
	}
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

// Watch calls fn for every current key, then for every change, until ctx ends.
func (s *KV) Watch(ctx context.Context, fn func(key string, value json.RawMessage, deleted bool)) error {
	w, err := s.kv.WatchAll(ctx)
	if err != nil {
		return err
	}
	go func() {
		for e := range w.Updates() {
			if e == nil {
				continue // end of the current values
			}
			fn(e.Key(), asJSON(e.Value()), e.Operation() != jetstream.KeyValuePut)
		}
	}()
	return nil
}
