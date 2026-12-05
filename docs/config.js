export const CONFIG = {
  APP_NAME: 'Group Hub',
  SUPABASE_URL: 'https://jeghgkfbtdjicugguyux.supabase.co',
  SUPABASE_PUBLIC_KEY: 'sb_publishable_pc_p9X5hQYd_zT4bb4P4zw_z4ylzfQh',
  MAX_FILE_SIZE_BYTES: 10 * 1024 * 1024, // 10 MB
  ALLOWED_MIME_TYPES: ['application/pdf', 'image/jpeg', 'image/png'],
  DEFAULT_CURRENCY: 'EUR',
  STORAGE_BUCKET: 'event-documents',
  STORAGE_QUOTA_BYTES: 1024 * 1024 * 1024, // 1 GB Free Tier
  SIGNED_URL_TTL_SECONDS: 90,
};
