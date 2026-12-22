import { defineConfig } from "astro/config";
import cloudflare from "@astrojs/cloudflare";

export default defineConfig({
  session: false,
  vite: { cacheDir: "./.verification-vite-cache" },
  adapter: cloudflare(),
  output: "server",
});
