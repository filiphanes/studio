package hub

import (
	"encoding/json"
	"mime"
	"strings"
	"unicode/utf8"
)

// Bus payloads are JSON, like KV values (public/payload.js is the browser/Node half). The standard Content-Type
// header marks the exceptions: application/octet-stream is raw bytes (binary streams), text/* a string. A
// headerless payload that is not valid JSON came from a foreign client and is read leniently as text, then
// bytes, so `nats req hub.ext.restart lyrics` names the extension "lyrics".

const bytesType = "application/octet-stream"

func mediaType(contentType string) string {
	if contentType == "" {
		return ""
	}
	if mt, _, err := mime.ParseMediaType(contentType); err == nil {
		return mt
	}
	return strings.ToLower(strings.TrimSpace(strings.SplitN(contentType, ";", 2)[0]))
}

// decodePayload turns payload bytes into a value: nil, bool, float64, string, []byte, []any or map[string]any.
func decodePayload(data []byte, contentType string) any {
	if len(data) == 0 {
		return nil
	}
	switch mt := mediaType(contentType); {
	case mt == bytesType:
		return append([]byte(nil), data...)
	case strings.HasPrefix(mt, "text/"):
		return string(data)
	}
	var v any
	if json.Unmarshal(data, &v) == nil {
		return v
	}
	if utf8.Valid(data) {
		return string(data)
	}
	return append([]byte(nil), data...)
}

// payloadJSON returns a payload as JSON, for code that unmarshals into structs (bytes become base64).
func payloadJSON(data []byte, contentType string) json.RawMessage {
	if len(data) > 0 && mediaType(contentType) == "" && json.Valid(data) {
		return data
	}
	b, err := json.Marshal(decodePayload(data, contentType))
	if err != nil {
		return json.RawMessage("null")
	}
	return b
}

// payloadText returns a payload as a string: a decoded string, or the JSON text of any other value ("" for none).
func payloadText(data []byte, contentType string) string {
	switch v := decodePayload(data, contentType).(type) {
	case nil:
		return ""
	case string:
		return v
	case []byte:
		return string(v)
	default:
		b, _ := json.Marshal(v)
		return string(b)
	}
}

// mustJSON encodes a reply or event the hub builds itself (always encodable).
func mustJSON(v any) []byte {
	b, err := json.Marshal(v)
	if err != nil {
		return []byte("null")
	}
	return b
}
