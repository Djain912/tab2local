import { defineConfig } from 'vitest/config';

// Many tests start real processes, which takes a while on a busy machine.
export default defineConfig({ test: { testTimeout: 30_000, hookTimeout: 30_000 } });
