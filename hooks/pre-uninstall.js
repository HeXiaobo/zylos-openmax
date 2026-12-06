#!/usr/bin/env node
/**
 * pre-uninstall hook — tears down the embedded Agent Market module: stops
 * zylos-openmax, revokes the module's Dashboard API key, removes this
 * component's template shard declarations and quarantines market-managed
 * skills and templates, and removes the unmodified built-in skill files (see
 * hooks/lib/market-setup.js). Always exits 0 so the
 * uninstall is never blocked.
 */
import { teardownMarket } from './lib/market-setup.js';

await teardownMarket();
process.exit(0);
