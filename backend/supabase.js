
const { createClient } = require("@supabase/supabase-js");

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

function validateSupabaseUrl() {
  if (!SUPABASE_URL) {
    throw new Error("Missing SUPABASE_URL environment variable");
  }

  try {
    new URL(SUPABASE_URL);
  } catch {
    throw new Error("SUPABASE_URL must be a valid URL");
  }
}

function getAdminClient() {
  validateSupabaseUrl();

  if (!SUPABASE_SERVICE_ROLE_KEY) {
    throw new Error(
      "Missing SUPABASE_SERVICE_ROLE_KEY environment variable"
    );
  }

  return createClient(
    SUPABASE_URL,
    SUPABASE_SERVICE_ROLE_KEY,
    {
      auth: {
        autoRefreshToken: false,
        persistSession: false,
        detectSessionInUrl: false
      }
    }
  );
}

function getUserClient(accessToken) {
  validateSupabaseUrl();

  if (!SUPABASE_ANON_KEY) {
    throw new Error(
      "Missing SUPABASE_ANON_KEY environment variable"
    );
  }

  if (!accessToken || typeof accessToken !== "string") {
    throw new Error("A valid user access token is required");
  }

  return createClient(
    SUPABASE_URL,
    SUPABASE_ANON_KEY,
    {
      global: {
        headers: {
          Authorization: `Bearer ${accessToken}`
        }
      },
      auth: {
        autoRefreshToken: false,
        persistSession: false,
        detectSessionInUrl: false
      }
    }
  );
}

module.exports = {
  getAdminClient,
  getUserClient
};
