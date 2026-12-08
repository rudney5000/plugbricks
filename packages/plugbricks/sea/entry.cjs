// The entry of the single executable (D64, stage 3): what runs when the executable starts, bundled with everything it needs by
// scripts/build-standalone.mjs. Either the CLI, or, when plugbricks started the executable itself as one of its programs
// (`__internal <name>`, see src/internal.ts), that program.
"use strict";

const { useBundledPackages } = require("../dist/node-require.js");

// The packages that plugbricks loads with a `require` at run time (src/node-require.ts), each by the name the code asks for. A getter
// per package: the bundle runs a package's code when it is first required, so a platform with no subgraph never loads the composer.
useBundledPackages({
  get graphql() {
    return require("graphql");
  },
  get "@wundergraph/composition"() {
    return require("@wundergraph/composition");
  },
  get "@wundergraph/composition/package.json"() {
    return require("@wundergraph/composition/package.json");
  },
  get "@wundergraph/cosmo-shared"() {
    return require("@wundergraph/cosmo-shared");
  },
  get "@wundergraph/cosmo-connect/dist/node/v1/node_pb"() {
    return require("@wundergraph/cosmo-connect/dist/node/v1/node_pb");
  },
  get "@bufbuild/protobuf"() {
    return require("@bufbuild/protobuf");
  },
  get "@graphql-tools/utils"() {
    return require("@graphql-tools/utils");
  },
});

const args = process.argv.slice(2);
if (args[0] === "__internal") {
  const { runInternal } = require("../dist/internal.js");
  // A script of `node -e`: it is given `require` (Node's own modules), `process` and `fetch` as globals, as `-e` gives them.
  runInternal(args.slice(1), (script) => new Function("require", script)(require));
} else {
  require("../dist/bin.js");
}
