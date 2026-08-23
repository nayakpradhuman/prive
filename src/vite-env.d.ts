/// <reference types="vite/client" />

// Vite's own ImportMetaEnv carries a `[key: string]: any` fallback, so without these
// declarations the app's env vars typecheck as `any`. Both are optional: utils/supabase/info.tsx
// falls back to the original Figma Make project's credentials when they're unset.
interface ImportMetaEnv {
  readonly VITE_SUPABASE_PROJECT_ID?: string;
  readonly VITE_SUPABASE_ANON_KEY?: string;
}
