import { createClient } from "npm:@supabase/supabase-js@2";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";

const allowedOrigins = new Set([
  "https://dulonbet.com",
  "https://www.dulonbet.com",
  "https://dulonbet.vercel.app",
]);

function cors(origin: string) {
  return {
    "Access-Control-Allow-Origin": allowedOrigins.has(origin) ? origin : "https://www.dulonbet.com",
    "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Vary": "Origin",
    "Cache-Control": "no-store, max-age=0",
  };
}

function json(body: unknown, status = 200, origin = "") {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...cors(origin), "Content-Type": "application/json; charset=utf-8" },
  });
}

const coupon = () => ({
  date: new Intl.DateTimeFormat("fr-FR", {
    timeZone: "Africa/Porto-Novo",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  }).format(new Date()),
  league: "Ligue des champions",
  time: "21H00",
  matches: [
    { label: "MATCH 01", home: "Arsenal", away: "Real Madrid", pick: "À vérifier", odd: "À vérifier" },
    { label: "MATCH 02", home: "Liverpool", away: "FC Porto", pick: "À vérifier", odd: "À vérifier" },
    { label: "MATCH 03", home: "Borussia Dortmund", away: "Inter", pick: "À vérifier", odd: "À vérifier" },
  ],
  totalLabel: "3 sélections combinées",
  totalOdd: "À vérifier",
  disclaimer: "Pronostics indicatifs. Les cotes doivent être vérifiées sur 1XBET avant de jouer. Aucun gain n’est garanti.",
});

Deno.serve(async (req: Request) => {
  const origin = req.headers.get("origin") ?? "";
  if (origin && !allowedOrigins.has(origin)) {
    return json({ error: "Origine non autorisée." }, 403, origin);
  }
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: cors(origin) });
  }
  if (req.method === "GET") {
    const current = coupon();
    const matches = Array.isArray(current.matches) ? current.matches : [];
    const hasRealSelections = matches.length > 0 && matches.every((match) =>
      [match.home, match.away, match.pick, match.odd].every((value) =>
        typeof value === "string" && value.trim().length > 0 && !/^à vérifier$/i.test(value.trim())
      )
    );
    const hasRealTotalOdd = typeof current.totalOdd === "string" && current.totalOdd.trim().length > 0 && !/^à vérifier$/i.test(current.totalOdd.trim());
    const available = hasRealSelections && hasRealTotalOdd;
    return json({
      available,
      message: available ? "Coupon du jour disponible." : "Aucun coupon disponible pour le moment.",
    }, 200, origin);
  }
  if (req.method !== "POST") return json({ error: "Méthode non autorisée." }, 405, origin);
  if (!SUPABASE_URL || !SERVICE_ROLE_KEY) {
    console.error("COUPON_ACCESS_CONFIGURATION_MISSING");
    return json({ error: "Vérification temporairement indisponible." }, 503, origin);
  }

  let body: { xbet_id?: unknown };
  try {
    body = await req.json();
  } catch {
    return json({ error: "Requête invalide." }, 400, origin);
  }

  const xbetId = String(body?.xbet_id ?? "").trim();
  if (!/^[A-Za-z0-9_-]{3,40}$/.test(xbetId)) {
    return json({ error: "Saisis un ID 1XBET valide." }, 400, origin);
  }

  const currentCoupon = coupon();
  const currentMatches = Array.isArray(currentCoupon.matches) ? currentCoupon.matches : [];
  const couponPublished = currentMatches.length > 0 && currentMatches.every((match) =>
    [match.home, match.away, match.pick, match.odd].every((value) =>
      typeof value === "string" && value.trim().length > 0 && !/^à vérifier$/i.test(value.trim())
    )
  ) && typeof currentCoupon.totalOdd === "string" && currentCoupon.totalOdd.trim().length > 0 && !/^à vérifier$/i.test(currentCoupon.totalOdd.trim());

  if (!couponPublished) {
    return json({
      eligible: false,
      coupon_available: false,
      message: "Aucun coupon du jour n’est disponible pour le moment. Reviens plus tard.",
    }, 200, origin);
  }

  const supabase = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  // Un accès est accordé uniquement après paiement FeexPay confirmé ET crédit 1XBET confirmé.
  // Les dépôts en attente, refusés ou nécessitant une vérification manuelle ne débloquent rien.
  const { data, error } = await supabase
    .from("dulonbet_transactions")
    .select("id")
    .eq("operation_type", "Dépôt")
    .eq("xbet_id", xbetId)
    .eq("status", "approved")
    .eq("provider_status", "SUCCESSFUL")
    .not("payment_verified_at", "is", null)
    .eq("xbet_credit_status", "credited")
    .gte("amount_fcfa", 900)
    .limit(1)
    .maybeSingle();

  if (error) {
    console.error("COUPON_ACCESS_DATABASE_ERROR", error.message);
    return json({ error: "Impossible de vérifier le dépôt pour le moment." }, 503, origin);
  }

  if (!data) {
    return json({
      eligible: false,
      message: "Aucun dépôt confirmé d’au moins 900 F n’a été trouvé pour cet ID 1XBET. Vérifie l’ID ou effectue un dépôt.",
    }, 200, origin);
  }

  return json({ eligible: true, coupon: currentCoupon }, 200, origin);
});
