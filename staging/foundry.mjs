#!/usr/bin/env node
// The `foundry` command. This launcher is checked into git, so npm can link the bin on a clean install before the
// build has written `dist/`; it only loads the built program.
import '../packages/cli/bin/foundry.mjs';