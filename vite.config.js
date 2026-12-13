import { defineConfig } from 'vite';

// base './' lets the built app run from any folder, such as a GitHub Pages project site.
// Fixed file names (no content hash): a phone that still has last version's page cached then asks for files
// that exist, instead of old hashed names that a new deploy has removed (which left the app unstyled).
export default defineConfig({
  base: './',
  build: {
    rollupOptions: {
      output: {
        entryFileNames: 'assets/app.js',
        chunkFileNames: 'assets/[name].js',
        assetFileNames: 'assets/[name][extname]',
      },
    },
  },
});
