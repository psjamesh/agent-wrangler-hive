#!/usr/bin/env node
import { SUPPORTED_BD as bd } from '../server/beads.js';

console.log(`${bd.major}.${bd.minMinor}.${bd.minPatch}`);
