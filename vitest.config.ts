import path from 'node:path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src/client'),
      '@shared': path.resolve(__dirname, './src/shared'),
      '@worker': path.resolve(__dirname, './src/worker'),
    },
  },
  test: {
    include: ['tests/**/*.test.ts', 'src/**/*.test.ts'],
    environment: 'node',
    // Prevent concurrent CPU-heavy Better Auth scrypt workers from starving the 500k-triangle BVH diff benchmark
    fileParallelism: false,
  },
});
