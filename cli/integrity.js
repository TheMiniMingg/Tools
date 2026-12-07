#!/usr/bin/env node
// The `integrity` command. See `integrity --help`.
import { main } from './main.js';

// `integrity ledger list | head` closes the pipe early; that isn't an error.
for (const st of [process.stdout, process.stderr]) st.on('error', (e) => { if (e && e.code === 'EPIPE') process.exit(process.exitCode || 0); else throw e; });

main(process.argv.slice(2)).then((code) => { process.exitCode = code; });
