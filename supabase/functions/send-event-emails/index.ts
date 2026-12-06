import { createClient } from 'npm:@supabase/supabase-js@2.120.0';
import { createSendEventEmailsHandler } from './handler.js';

const supabaseUrl = Deno.env.get('SUPABASE_URL') ?? '';
const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
const allowedOrigin = Deno.env.get('ALLOWED_ORIGIN') || '*';
const gmailUser = Deno.env.get('GMAIL_USER') ?? '';
const gmailAppPassword = Deno.env.get('GMAIL_APP_PASSWORD') ?? '';
const cronSecret = Deno.env.get('EMAIL_CRON_SECRET') ?? '';
const siteUrl = Deno.env.get('SITE_URL') ?? '';

const supabaseAdmin =
  supabaseUrl && serviceRoleKey
    ? createClient(supabaseUrl, serviceRoleKey, {
        auth: {
          autoRefreshToken: false,
          persistSession: false,
        },
      })
    : null;

const handler = supabaseAdmin
  ? createSendEventEmailsHandler({
      supabaseAdmin,
      allowedOrigin,
      gmailUser,
      gmailAppPassword,
      cronSecret,
      siteUrl,
      connectTls: ({ hostname, port }) => Deno.connectTls({ hostname, port }),
    })
  : (req: Request) => {
      const headers = {
        'Access-Control-Allow-Origin': allowedOrigin,
        'Access-Control-Allow-Headers':
          'authorization, x-client-info, apikey, content-type, x-cron-secret',
        'Access-Control-Allow-Methods': 'POST, OPTIONS',
        'Vary': 'Origin',
        'Cache-Control': 'no-store',
      };

      if (req.method === 'OPTIONS') {
        return new Response(null, { status: 204, headers });
      }

      return new Response(JSON.stringify({ error: 'Server configuration error' }), {
        status: 500,
        headers: {
          ...headers,
          'Content-Type': 'application/json; charset=utf-8',
        },
      });
    };

Deno.serve(handler);
