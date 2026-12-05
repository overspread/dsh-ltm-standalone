#!/usr/bin/env node
import { executeCli } from './lib/cli.js';
import { isMain } from './lib/is-main.js';

if (isMain(import.meta.url)) process.exitCode = await executeCli(process.argv.slice(2));
