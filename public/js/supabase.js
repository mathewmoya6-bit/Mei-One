
/* ============================================================
   MEI ONE — SHARED SUPABASE CLIENT
   File: public/js/supabase.js
   ============================================================ */

(function (window) {
  "use strict";

  const config =
    window.MEI_CONFIG ||
    window.MEIConfig ||
    window.CONFIG ||
    {};

  /* ----------------------------------------------------------
     REUSE ANY EXISTING CLIENT
     ---------------------------------------------------------- */

  const existingClient =
    window.MEI_SUPABASE ||
    window.supabaseClient ||
    window.MEISupabase;

  if (existingClient) {
    window.supabaseClient = existingClient;
    window.MEISupabase = existingClient;
    window.MEI_SUPABASE = existingClient;

    console.info("MEI One: Shared Supabase client reused.");
    return;
  }

  /* ----------------------------------------------------------
     CHECK SUPABASE LIBRARY
     ---------------------------------------------------------- */

  if (
    !window.supabase ||
    typeof window.supabase.createClient !== "function"
  ) {
    console.error(
      "MEI One: Supabase library was not loaded. " +
      "Check the Supabase CDN script."
    );
    return;
  }

  /* ----------------------------------------------------------
     READ CONFIGURATION
     ---------------------------------------------------------- */

  const SUPABASE_URL =
    config.supabaseUrl ||
    config.SUPABASE_URL ||
    config.url;

  const SUPABASE_KEY =
    config.supabaseKey ||
    config.SUPABASE_KEY ||
    config.publishableKey ||
    config.anonKey ||
    config.SUPABASE_ANON_KEY;

  if (!SUPABASE_URL || !SUPABASE_KEY) {
    console.error(
      "MEI One: Supabase URL or publishable/anon key is missing."
    );
    return;
  }

  /* ----------------------------------------------------------
     VALIDATE PUBLIC CONFIGURATION
     ---------------------------------------------------------- */

  try {
    const parsedUrl = new URL(SUPABASE_URL);

    if (
      parsedUrl.protocol !== "https:" &&
      parsedUrl.hostname !== "localhost"
    ) {
      throw new Error("Supabase URL must use HTTPS.");
    }

    if (
      typeof SUPABASE_KEY !== "string" ||
      SUPABASE_KEY.trim().length < 10
    ) {
      throw new Error("Supabase public key is invalid.");
    }

    /* --------------------------------------------------------
       CREATE ONE SHARED CLIENT
       -------------------------------------------------------- */

    const client = window.supabase.createClient(
      SUPABASE_URL,
      SUPABASE_KEY,
      {
        auth: {
          persistSession: true,
          autoRefreshToken: true,
          detectSessionInUrl: true,
          flowType: "pkce"
        }
      }
    );

    /* --------------------------------------------------------
       REGISTER GLOBAL ALIASES
       -------------------------------------------------------- */

    window.supabaseClient = client;
    window.MEISupabase = client;
    window.MEI_SUPABASE = client;

    console.info(
      "MEI One: Shared Supabase client initialized."
    );

    if (config.debug === true) {
      console.info(
        "MEI One Supabase project:",
        parsedUrl.hostname
      );
    }

  } catch (error) {
    console.error(
      "MEI One: Supabase initialization failed.",
      error
    );
  }

})(window);
