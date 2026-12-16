import { svelte } from '@sveltejs/vite-plugin-svelte'
export default {
  plugins: [svelte()],
  build: { outDir: '../server/internal/web/dist', emptyOutDir: true },
}
