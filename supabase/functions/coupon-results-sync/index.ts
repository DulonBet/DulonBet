import { createClient } from "npm:@supabase/supabase-js@2";

const PROJECT_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const FOOTBALL_KEY = Deno.env.get("API_FOOTBALL_KEY") ?? "";
const INTERNAL_SECRET = Deno.env.get("DULONBET_FEEXPAY_INTERNAL_SECRET") ?? "";
const supabase = createClient(PROJECT_URL, SERVICE_KEY, { auth: { persistSession: false, autoRefreshToken: false } });
const allowedOrigins = new Set(["https://dulonbet.com", "https://www.dulonbet.com", "https://dulonbet.vercel.app"]);

function response(body: unknown, status = 200, origin = "") {
  return new Response(JSON.stringify(body), { status, headers: {
    "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store, max-age=0",
    "Access-Control-Allow-Origin": allowedOrigins.has(origin) ? origin : "https://www.dulonbet.com",
    "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info, x-dulonbet-reconcile-secret",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS", "Vary": "Origin"
  }});
}
function norm(value: unknown) {
  return String(value ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z]/g, "");
}
function sameTeam(a: unknown, b: unknown) {
  const x = norm(a), y = norm(b);
  return !!x && !!y && (x === y || x.includes(y) || y.includes(x));
}
function validDate(value: string) { return /^\d{4}-\d{2}-\d{2}$/.test(value); }
function settle(pickType: string, home: number, away: number, halfHome: number | null, halfAway: number | null) {
  switch (pickType) {
    case "home_win": return home > away ? "won" : "lost";
    case "away_win": return away > home ? "won" : "lost";
    case "draw": return home === away ? "won" : "lost";
    case "home_or_draw": return home >= away ? "won" : "lost";
    case "home_or_away": return home !== away ? "won" : "lost";
    case "draw_or_away": return home <= away ? "won" : "lost";
    case "btts_yes": return home > 0 && away > 0 ? "won" : "lost";
    case "btts_no": return home === 0 || away === 0 ? "won" : "lost";
    case "over_1_5": return home + away >= 2 ? "won" : "lost";
    case "under_1_5": return home + away <= 1 ? "won" : "lost";
    case "over_2_5": return home + away >= 3 ? "won" : "lost";
    case "under_2_5": return home + away <= 2 ? "won" : "lost";
    case "over_2_0":
    case "total_over_2": return home + away > 2 ? "won" : home + away < 2 ? "lost" : "void";
    case "home_win_any_half":
      if (!Number.isInteger(halfHome) || !Number.isInteger(halfAway)) return "pending";
      return (halfHome! > halfAway! || (home - halfHome!) > (away - halfAway!)) ? "won" : "lost";
    default: return "pending";
  }
}

Deno.serve(async (req: Request) => {
  const origin = req.headers.get("origin") ?? "";
  if (origin && !allowedOrigins.has(origin)) return response({ error: "Origine non autorisée." }, 403, origin);
  if (req.method === "OPTIONS") return new Response("ok", { headers: response({}, 200, origin).headers });
  if (!PROJECT_URL || !SERVICE_KEY) return response({ error: "Configuration Supabase manquante." }, 503, origin);

  if (req.method === "GET") {
    const date = new URL(req.url).searchParams.get("date") ?? "";
    if (!validDate(date)) return response({ error: "Date invalide." }, 400, origin);
    const { data, error } = await supabase.from("dulonbet_coupon_results")
      .select("home,away,home_goals,away_goals,fixture_status,outcome")
      .eq("coupon_date", date).order("created_at", { ascending: true });
    if (error) {
      console.error("COUPON_RESULTS_PUBLIC_READ_FAILED", error.message);
      return response({ error: "Résultats momentanément indisponibles." }, 503, origin);
    }
    return response({
      date,
      matches: (data ?? []).map((row: any) => ({
        home: row.home, away: row.away, home_goals: row.home_goals,
        away_goals: row.away_goals, fixture_status: row.fixture_status, outcome: row.outcome
      })),
      closed: !!data?.length && data.every((row: any) => ["won", "lost", "void"].includes(row.outcome))
    }, 200, origin);
  }

  if (req.method !== "POST") return response({ error: "Méthode non autorisée." }, 405, origin);
  if (!FOOTBALL_KEY || !INTERNAL_SECRET) return response({ error: "Configuration du suivi des scores incomplète." }, 503, origin);
  const candidate = req.headers.get("x-dulonbet-reconcile-secret") ?? "";
  if (candidate.length < 24) return response({ error: "Accès refusé." }, 401, origin);
  const { data: allowed, error: authError } = await supabase.rpc("dulonbet_verify_reconcile_secret", { p_candidate: candidate });
  if (authError || allowed !== true) return response({ error: "Accès refusé." }, 401, origin);

  let body: any = {};
  try { body = await req.json(); } catch { /* empty cron body */ }
  const requestedDate = String(body?.date ?? "").trim();

  const couponResponse = await fetch(`${PROJECT_URL}/functions/v1/coupon-access`, {
    headers: { "apikey": SERVICE_KEY, "x-dulonbet-reconcile-secret": candidate },
    signal: AbortSignal.timeout(10000)
  }).catch(() => null);
  if (!couponResponse || !couponResponse.ok) {
    console.error("COUPON_CONFIG_FETCH_FAILED", couponResponse?.status ?? "network");
    return response({ error: "Lecture du coupon actif impossible." }, 503, origin);
  }
  const couponPayload: any = await couponResponse.json().catch(() => ({}));
  const couponData = couponPayload?.coupon;
  if (couponData && Array.isArray(couponData.matches)) {
    const dateParts = String(couponData.date ?? "").split("/");
    const activeDate = dateParts.length === 3 ? dateParts[2] + "-" + dateParts[1] + "-" + dateParts[0] : "";
    if (!validDate(activeDate)) return response({ error: "Date du coupon invalide." }, 422, origin);
    const activeRows = couponData.matches.map((match: any) => {
      const pickType = String(match?.pick_type ?? "").trim();
      if (!["home_win", "away_win", "draw", "btts_yes", "btts_no", "over_1_5", "under_1_5", "over_2_5", "under_2_5", "over_2_0", "total_over_2", "home_win_any_half", "home_or_draw", "home_or_away", "draw_or_away"].includes(pickType)) return null;
      if (!String(match?.home ?? "").trim() || !String(match?.away ?? "").trim()) return null;
      return {
        coupon_date: activeDate, home: String(match.home).trim(), away: String(match.away).trim(),
        pick_type: pickType, fixture_id: Number(match.fixture_id) || null
      };
    }).filter(Boolean);
    if (activeRows.length) {
      const { error: importError } = await supabase.from("dulonbet_coupon_results")
        .upsert(activeRows, { onConflict: "coupon_date,home,away" });
      if (importError) {
        console.error("COUPON_CONFIG_IMPORT_FAILED", importError.message);
        return response({ error: "Enregistrement des sélections impossible." }, 500, origin);
      }
    }
  }

  const { data: pending, error: queryError } = await supabase.from("dulonbet_coupon_results")
    .select("id,coupon_date,home,away,pick_type,fixture_id,outcome")
    .eq("outcome", "pending").order("coupon_date", { ascending: true });
  if (queryError) {
    console.error("COUPON_RESULTS_QUERY_FAILED", queryError.message);
    return response({ error: "Lecture du coupon impossible." }, 500, origin);
  }
  const rows = (pending ?? []).filter((row: any) => !requestedDate || row.coupon_date === requestedDate);
  const dates = [...new Set(rows.map((row: any) => row.coupon_date))];
  const summary = { checked_dates: 0, checked_matches: 0, updated: 0, pending: 0, errors: 0 };
  for (const date of dates) {
    summary.checked_dates++;
    const api = await fetch("https://v3.football.api-sports.io/fixtures?date=" + encodeURIComponent(date), {
      headers: { "x-apisports-key": FOOTBALL_KEY, "Accept": "application/json" }, signal: AbortSignal.timeout(20000)
    }).catch((e) => { console.error("API_FOOTBALL_REQUEST_FAILED", String(e)); return null; });
    if (!api) { summary.errors++; continue; }
    const raw = await api.text();
    let payload: any;
    try { payload = JSON.parse(raw); } catch { summary.errors++; continue; }
    if (!api.ok || (payload?.errors && Object.keys(payload.errors).length)) {
      console.error("API_FOOTBALL_RESPONSE_ERROR", { status: api.status, errors: payload?.errors ?? null });
      summary.errors++; continue;
    }
    const fixtures = Array.isArray(payload?.response) ? payload.response : [];
    for (const row of rows.filter((r: any) => r.coupon_date === date)) {
      summary.checked_matches++;
      const fixture = (row.fixture_id
        ? fixtures.find((f: any) => Number(f?.fixture?.id) === Number(row.fixture_id))
        : null) ?? fixtures.find((f: any) => sameTeam(f?.teams?.home?.name, row.home) && sameTeam(f?.teams?.away?.name, row.away));
      if (!fixture) { summary.pending++; continue; }
      const fixtureStatus = String(fixture?.fixture?.status?.short ?? "");
      const fullTimeHome = fixture?.score?.fulltime?.home;
      const fullTimeAway = fixture?.score?.fulltime?.away;
      const homeGoals = Number.isInteger(fullTimeHome) ? fullTimeHome : fixture?.goals?.home;
      const awayGoals = Number.isInteger(fullTimeAway) ? fullTimeAway : fixture?.goals?.away;
      const halfHome = fixture?.score?.halftime?.home;
      const halfAway = fixture?.score?.halftime?.away;
      const settled = ["FT", "AET", "PEN"].includes(fixtureStatus) &&
        Number.isInteger(homeGoals) && Number.isInteger(awayGoals)
        ? settle(String(row.pick_type ?? ""), homeGoals, awayGoals,
            Number.isInteger(halfHome) ? halfHome : null, Number.isInteger(halfAway) ? halfAway : null)
        : "pending";
      const { error: updateError } = await supabase.from("dulonbet_coupon_results").update({
        fixture_id: Number(fixture?.fixture?.id) || row.fixture_id || null,
        home_goals: Number.isInteger(homeGoals) ? homeGoals : null,
        away_goals: Number.isInteger(awayGoals) ? awayGoals : null,
        fixture_status: fixtureStatus || null, outcome: settled, updated_at: new Date().toISOString()
      }).eq("id", row.id);
      if (updateError) { summary.errors++; console.error("COUPON_RESULTS_UPDATE_FAILED", updateError.message); }
      else if (settled === "pending") summary.pending++;
      else summary.updated++;
    }
  }
  return response({ success: summary.errors === 0, ...summary }, 200, origin);
});