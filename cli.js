#!/usr/bin/env node
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { executeCli } from './lib/cli.js';

if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){process.exitCode=executeCli(process.argv.slice(2));}
