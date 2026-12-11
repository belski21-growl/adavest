import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { nodePolyfills } from "vite-plugin-node-polyfills";

// GitHub Pages project site: https://belski21-growl.github.io/adavest/
// nodePolyfills is required because @meshsdk/core (via core-cst) imports
// Node builtins (crypto for pbkdf2Sync, buffer, stream) that have no browser
// equivalent. The plugin injects browser polyfills for them at build time.
// preserveSymlinks keeps the file:../off-chain link unresolved, so the
// off-chain library resolves @meshsdk/* from frontend/node_modules (one copy)
// and the polyfill shims resolve from there too; without it Vite follows the
// symlink into off-chain/node_modules, where the shims cannot be resolved.
export default defineConfig({
  base: "/adavest/",
  plugins: [react(), nodePolyfills()],
  resolve: {
    preserveSymlinks: true,
  },
});
