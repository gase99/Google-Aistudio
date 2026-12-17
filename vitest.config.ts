import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';

// The tgcloud platform provides `sdk` (and `sdk/*`) at runtime; in tests it is
// the in-memory stub in tests/stubs/sdk.ts.
const sdkStub = fileURLToPath(new URL('./tests/stubs/sdk.ts', import.meta.url));

export default defineConfig({
  resolve: {
    alias: [
      { find: /^sdk$/, replacement: sdkStub },
      { find: /^sdk\/.+$/, replacement: sdkStub },
    ],
  },
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    restoreMocks: true,
  },
});
