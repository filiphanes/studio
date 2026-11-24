//go:build payload

package payload

import _ "embed"

//go:embed app.tar.gz
var archive []byte

func init() { Archive = archive }
