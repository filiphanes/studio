// Browser entry for tweetnacl (vendored unmodified in node_modules/tweetnacl): it is a UMD script that, outside
// CommonJS, attaches itself to self.nacl. Node loads the package directly.
import './node_modules/tweetnacl/nacl-fast.js';
export default globalThis.nacl;
