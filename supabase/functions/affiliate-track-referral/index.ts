import { createClient } from "npm:@supabase/supabase-js@2";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const supabase = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});

const ALLOWED_ORIGINS = new Set([
  "https://dulonbet.com",
  "https://www.dulonbet.com",
  "https://dulonbet.vercel.app",
]);

function cors(origin: string) {
  const allowed = ALLOWED_ORIGINS.has(origin) ||
    /^https:\/\/dulonbet-[a-z0-9-]+\.vercel\.app$/.test(origin);
  return {
    "Access-Control-Allow-Origin": allowed ? origin : "https://www.dulonbet.com",
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Vary": "Origin",
  };
}

function json(body: unknown, status: number, origin: string) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...cors(origin), "Content-Type": "application/json; charset=utf-8" },
  });
}

Deno.serve(async (req) => {
  const origin = req.headers.get("origin") ?? "";
  const originAllowed = !origin || ALLOWED_ORIGINS.has(origin) ||
    /^https:\/\/dulonbet-[a-z0-9-]+\.vercel\.app$/.test(origin);

  if (req.method === "OPTIONS") {
    if (!originAllowed) return json({ error: "Origin non autorisée." }, 403, origin);
    return new Response("ok", { headers: cors(origin || "https://www.dulonbet.com") });
  }
  if (req.method !== "POST") return json({ error: "Méthode non autorisée." }, 405, origin);
  if (!originAllowed) return json({ error: "Origin non autorisée." }, 403, origin);
  if (!SUPABASE_URL || !SERVICE_ROLE_KEY) {
    return json({ error: "Service temporairement indisponible." }, 503, origin);
  }

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return json({ error: "Requête invalide." }, 400, origin);
  }

  const reference = String(body.reference ?? "").trim();
  const referralCode = String(body.referral_code ?? "").trim().toUpperCase();
  if (!/^[A-Za-z0-9_-]{8,100}$/.test(reference)) {
    return json({ error: "Référence de transaction invalide." }, 400, origin);
  }
  if (!/^[A-Z0-9]{5,16}$/.test(referralCode)) {
    return json({ error: "Code affilié invalide." }, 400, origin);
  }

  const { data, error } = await supabase.rpc("dulonbet_attach_affiliate_referral", {
    p_transaction_reference: reference,
    p_referral_code: referralCode,
  });

  if (error) {
    const known = [
      "Transaction introuvable",
      "Code affilié invalide ou inactif",
      "Ce numéro est déjà attribué à un autre affilié",
      "Auto-parrainage interdit",
      "Ce client a déjà effectué une opération validée",
    ];
    const message = known.find((item) => error.message.includes(item));
    if (message) return json({ error: message }, 409, origin);
    console.error("AFFILIATE_ATTRIBUTION_FAILED", { reference, message: error.message });
    return json({ error: "Attribution impossible pour le moment." }, 500, origin);
  }

  return json({ success: true, attribution: data }, 200, origin);
});
