import { createClient } from 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.120.0/+esm';
import { CONFIG } from '../config.js';
import { isConfigReady } from './utils.js';

let client = null;

/**
 * Returns a singleton Supabase client configured with public settings only.
 */
export function getSupabase() {
  if (!isConfigReady(CONFIG)) {
    throw new Error(
      'Group Hub non è ancora configurato. Imposta SUPABASE_URL e SUPABASE_PUBLIC_KEY in docs/config.js.',
    );
  }

  if (!client) {
    client = createClient(CONFIG.SUPABASE_URL.trim(), CONFIG.SUPABASE_PUBLIC_KEY.trim(), {
      auth: {
        persistSession: true,
        autoRefreshToken: true,
        detectSessionInUrl: false,
      },
    });
  }

  return client;
}
