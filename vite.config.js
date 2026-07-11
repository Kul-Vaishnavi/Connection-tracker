import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  // relative base so the built assets resolve correctly under a GitHub Pages
  // project subpath (https://<user>.github.io/<repo>/) without hardcoding the repo name
  base: './',
})
