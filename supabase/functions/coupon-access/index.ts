import { createClient } from "npm:@supabase/supabase-js@2";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const SUPABASE_ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY") ?? "";
const COUPON_ADMIN_CODE = Deno.env.get("COUPON_ADMIN_CODE")?.trim() ?? "";

function constantTimeEqual(a: string, b: string) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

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

function beninDayRange(now = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Africa/Porto-Novo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  const dayStartUtc = Date.UTC(Number(values.year), Number(values.month) - 1, Number(values.day)) - 60 * 60 * 1000;
  return {
    start: new Date(dayStartUtc).toISOString(),
    end: new Date(dayStartUtc + 24 * 60 * 60 * 1000).toISOString(),
  };
}

async function getCurrentCoupon() {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Africa/Porto-Novo", year: "numeric", month: "2-digit", day: "2-digit"
  }).formatToParts(new Date());
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  const date = `${values.year}-${values.month}-${values.day}`;
  const db = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data, error } = await db.from("dulonbet_daily_coupons")
    .select("coupon,status").eq("coupon_date", date).eq("status", "published").maybeSingle();
  if (error) {
    console.error("COUPON_DAILY_READ_FAILED", error.message);
    return null;
  }
  return data?.coupon ?? null;
}

async function withCouponResults(currentCoupon: any) {
  try {
    const parts = String(currentCoupon?.date ?? "").split("/");
    const date = parts.length === 3 ? parts[2] + "-" + parts[1] + "-" + parts[0] : "";
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return currentCoupon;
    const db = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data, error } = await db.from("dulonbet_coupon_results")
      .select("home,away,home_goals,away_goals,outcome")
      .eq("coupon_date", date);
    if (error) {
      console.error("COUPON_RESULTS_ATTACH_FAILED", error.message);
      return currentCoupon;
    }
    const normalize = (value: unknown) => String(value ?? "").normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]/g, "");
    const matches = (currentCoupon.matches ?? []).map((match: any) => {
      const home = normalize(match.home), away = normalize(match.away);
      const row = (data ?? []).find((item: any) => {
        const h = normalize(item.home), a = normalize(item.away);
        return (h === home || h.includes(home) || home.includes(h)) &&
          (a === away || a.includes(away) || away.includes(a));
      });
      return { ...match, result: row ? {
        outcome: row.outcome, home_goals: row.home_goals, away_goals: row.away_goals
      } : { outcome: "pending", home_goals: null, away_goals: null } };
    });
    const closed = matches.length > 0 && matches.every((match: any) =>
      match.result?.outcome === "won" || match.result?.outcome === "lost" || match.result?.outcome === "void"
    );
    return { ...currentCoupon, matches, closed };
  } catch (error) {
    console.error("COUPON_RESULTS_ATTACH_ERROR", String(error));
    return currentCoupon;
  }
}

Deno.serve(async (req: Request) => {
  const origin = req.headers.get("origin") ?? "";
  if (origin && !allowedOrigins.has(origin)) {
    return json({ error: "Origine non autorisée." }, 403, origin);
  }
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: cors(origin) });
  }
  if (req.method === "GET") {
    const activeCoupon = await getCurrentCoupon();
    const internalCandidate = req.headers.get("x-dulonbet-reconcile-secret") ?? "";
    if (internalCandidate.length >= 24) {
      const internalClient = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, {
        auth: { persistSession: false, autoRefreshToken: false },
      });
      const { data: internalAllowed, error: internalError } = await internalClient.rpc(
        "dulonbet_verify_reconcile_secret",
        { p_candidate: internalCandidate },
      );
      if (!internalError && internalAllowed === true) {
        return json({ available: !!activeCoupon, coupon: activeCoupon }, 200, origin);
      }
    }
    if (!activeCoupon) {
      return json({ available: false, closed: false, message: "Aucun coupon du jour n’est disponible pour le moment." }, 200, origin);
    }
    const current = await withCouponResults(activeCoupon);
    const matches = Array.isArray(current.matches) ? current.matches : [];
    const hasRealSelections = matches.length > 0 && matches.every((match) =>
      [match.home, match.away, match.pick, match.odd].every((value) =>
        typeof value === "string" && value.trim().length > 0 && !/^à vérifier$/i.test(value.trim())
      )
    );
    const hasRealTotalOdd = typeof current.totalOdd === "string" && current.totalOdd.trim().length > 0 && !/^à vérifier$/i.test(current.totalOdd.trim());
    const couponFinished = matches.length > 0 && matches.every((match: any) =>
      match.result?.outcome === "won" || match.result?.outcome === "lost" || match.result?.outcome === "void"
    );
    const available = hasRealSelections && hasRealTotalOdd && !couponFinished;
    return json({
      available,
      closed: couponFinished,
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
  const currentCoupon = await getCurrentCoupon();

  // Code secret vérifié exclusivement côté serveur. Accès administrateur même sans coupon publié.
  if (COUPON_ADMIN_CODE && constantTimeEqual(xbetId, COUPON_ADMIN_CODE)) {
    return json({ eligible: true, admin_access: true, coupon: currentCoupon ? await withCouponResults(currentCoupon) : null }, 200, origin);
  }

  if (!/^[A-Za-z0-9_-]{3,40}$/.test(xbetId)) {
    return json({ error: "Saisis un ID 1XBET valide." }, 400, origin);
  }

  const currentMatches = Array.isArray(currentCoupon?.matches) ? currentCoupon.matches : [];
  const couponPublished = currentMatches.length > 0 && currentMatches.every((match) =>
    [match.home, match.away, match.pick, match.odd].every((value) =>
      typeof value === "string" && value.trim().length > 0 && !/^à vérifier$/i.test(value.trim())
    )
  ) && typeof currentCoupon.totalOdd === "string" && currentCoupon.totalOdd.trim().length > 0 && !/^à vérifier$/i.test(currentCoupon.totalOdd.trim());

  const supabase = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  // Exception administrateur : session Supabase valide + entrée correspondante dans admin_users.
  // Le contrôle est effectué côté serveur ; aucun code secret n'est exposé dans le navigateur.
  const authorization = req.headers.get("authorization") ?? "";
  if (authorization.startsWith("Bearer ") && SUPABASE_ANON_KEY) {
    const accessToken = authorization.slice(7).trim();
    const authClient = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
      global: { headers: { Authorization: authorization } },
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data: authData, error: authError } = await authClient.auth.getUser(accessToken);
    if (!authError && authData.user && String(authData.user.email ?? "").toLowerCase() === "entreprise.fpimi@gmail.com") {
      const { data: adminRecord, error: adminLookupError } = await supabase
        .from("admin_users")
        .select("user_id,email")
        .eq("user_id", authData.user.id)
        .eq("email", "entreprise.fpimi@gmail.com")
        .maybeSingle();
      if (adminLookupError) {
        console.error("COUPON_ADMIN_LOOKUP_ERROR", adminLookupError.message);
        return json({ error: "Vérification administrateur momentanément indisponible." }, 503, origin);
      }
      if (adminRecord) {
        return json({ eligible: true, admin_access: true, coupon: await withCouponResults(currentCoupon) }, 200, origin);
      }
    }
  }

  if (!couponPublished) {
    return json({
      eligible: false,
      coupon_available: false,
      message: "Aucun coupon du jour n’est disponible pour le moment. Reviens plus tard.",
    }, 200, origin);
  }

  // L'accès exige un dépôt créé aujourd'hui au Bénin, confirmé par FeexPay et crédité sur 1XBET.
  // Un dépôt d'un jour précédent ne débloque jamais le coupon du jour suivant.
  const { start: dayStart, end: dayEnd } = beninDayRange();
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
    .gte("created_at", dayStart)
    .lt("created_at", dayEnd)
    .limit(1)
    .maybeSingle();

  if (error) {
    console.error("COUPON_ACCESS_DATABASE_ERROR", error.message);
    return json({ error: "Impossible de vérifier le dépôt pour le moment." }, 503, origin);
  }

  if (!data) {
    return json({
      eligible: false,
      message: "Aucun dépôt confirmé d’au moins 900 F effectué aujourd’hui n’a été trouvé pour cet ID 1XBET. Effectue un nouveau dépôt aujourd’hui pour débloquer le coupon.",
    }, 200, origin);
  }

  return json({ eligible: true, coupon: await withCouponResults(currentCoupon) }, 200, origin);
});
