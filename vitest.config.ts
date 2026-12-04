import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    environment: "node",
    // Tests never reach the real LLM: a key exported in the shell is blanked here.
    // Tests that need tier 2 set their own fake key and point GROQ_BASE_URL at a local stand-in.
    env: { GROQ_API_KEY: "" },
  },
});
