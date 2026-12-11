import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";

const PROJECT_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const FOOTBALL_KEY = Deno.env.get("API_FOOTBALL_KEY") ?? "";
const INTERNAL_SECRET = Deno.env.get("DULONBET_FEEXPAY_INTERNAL_SECRET") ?? "";
const supabase = createClient(PROJECT_URL, SERVICE_KEY, { auth: { persistSession: false, autoRefreshToken: false } });

const BOOKMAKER_ID = 11;
const MIN_CONFIDENCE = 60;
const MIN_ODD = 1.10;
const MAX_ODD = 1.80;
const MIN_MATCHES = 3;
const MAX_MATCHES = 5;
const BATCH_SIZE = 5;
const BATCH_COUNT = 4;
let lastApiCall = 0;
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });
}
function beninDate(offsetDays = 0) {
  const date = new Date(Date.now() + offsetDays * 86400000);
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Porto-Novo", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(date);
  const values = Object.fromEntries(parts.map(p => [p.type, p.value]));
  return `${values.year}-${values.month}-${values.day}`;
}
function dateLabel(date: string) {
  const [y,m,d] = date.split("-");
  return `${d}/${m}/${y}`;
}
function pct(value: unknown) {
  const n = Number.parseFloat(String(value ?? "").replace("%", "").trim());
  return Number.isFinite(n) ? n : 0;
}
async function api(path: string) {
  const pause = Math.max(0, 1400 - (Date.now() - lastApiCall));
  if (pause) await wait(pause);
  lastApiCall = Date.now();
  const response = await fetch("https://v3.football.api-sports.io/" + path, {
    headers: { "x-apisports-key": FOOTBALL_KEY, "Accept": "application/json" },
    signal: AbortSignal.timeout(18000)
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || (payload?.errors && Object.keys(payload.errors).length)) {
    throw new Error("API_FOOTBALL_" + response.status + ":" + JSON.stringify(payload?.errors ?? {}));
  }
  return payload;
}
async function predictionsFor(fixtureId: number) {
  const payload = await api("predictions?fixture=" + fixtureId);
  return payload?.response?.[0]?.predictions ?? null;
}
function uniqueByFixture(matches: any[]) {
  const seen = new Set<number>();
  return matches.filter((match) => {
    const id = Number(match?.fixture_id);
    if (!id || seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") return json({ error: "Méthode non autorisée." }, 405);
  if (!PROJECT_URL || !SERVICE_KEY || !FOOTBALL_KEY || !INTERNAL_SECRET) return json({ error: "Configuration du générateur incomplète." }, 503);
  const candidate = req.headers.get("x-dulonbet-reconcile-secret") ?? "";
  if (candidate.length < 24) return json({ error: "Accès refusé." }, 401);
  const { data: allowed, error: authError } = await supabase.rpc("dulonbet_verify_reconcile_secret", { p_candidate: candidate });
  if (authError || allowed !== true) return json({ error: "Accès refusé." }, 401);

  let body: any = {};
  try { body = await req.json(); } catch { /* cron body may be empty */ }
  const today = beninDate();
  const tomorrow = beninDate(1);
  const requestedDate = String(body?.date ?? "").trim();
  const date = requestedDate && [today, tomorrow].includes(requestedDate) ? requestedDate : today;
  const batch = Number.isInteger(Number(body?.batch)) ? Number(body?.batch) : 0;
  if (batch < 0 || batch >= BATCH_COUNT) return json({ error: "Lot de génération invalide." }, 400);

  const { data: existing, error: existingError } = await supabase.from("dulonbet_daily_coupons")
    .select("coupon,status").eq("coupon_date", date).maybeSingle();
  if (existingError) return json({ error: "Lecture du coupon du jour impossible." }, 500);
  if (existing?.status === "published" && existing?.coupon?.matches?.length >= MIN_MATCHES) {
    return json({ success: true, already_published: true, date, matches: existing.coupon.matches.length, coupon: existing.coupon });
  }

  try {
    let candidateRows: any[] = [];
    let evaluatedMatches: any[] = [];
    let completedBatches: number[] = [];

    if (batch === 0) {
      const fixturesPayload = await api("fixtures?date=" + date + "&timezone=Africa%2FPorto-Novo");
      const fixtures = Array.isArray(fixturesPayload?.response) ? fixturesPayload.response : [];
      const fixtureMap = new Map<number, any>();
      const now = Date.now();
      for (const f of fixtures) {
        const id = Number(f?.fixture?.id);
        const kickoff = Date.parse(String(f?.fixture?.date ?? ""));
        if (id && Number.isFinite(kickoff) && kickoff > now + 45 * 60 * 1000 && String(f?.fixture?.status?.short ?? "") === "NS") fixtureMap.set(id, f);
      }

      const oddsPages = [];
      for (const page of [1, 2]) oddsPages.push(await api("odds?date=" + date + "&bookmaker=" + BOOKMAKER_ID + "&page=" + page));
      const oddsRows = oddsPages.flatMap(p => Array.isArray(p?.response) ? p.response : []);
      candidateRows = oddsRows.filter((row: any) => fixtureMap.has(Number(row?.fixture?.id)))
        .map((row: any) => {
          const fixture = fixtureMap.get(Number(row.fixture.id));
          const bookmaker = (row.bookmakers ?? []).find((b: any) => Number(b?.id) === BOOKMAKER_ID);
          const market = (bookmaker?.bets ?? []).find((b: any) => /match winner/i.test(String(b?.name ?? "")));
          if (!market) return null;
          const values = market.values ?? [];
          const odds: Record<string, number> = {};
          for (const label of ["Home", "Draw", "Away"]) {
            const item = values.find((v: any) => String(v?.value ?? "").toLowerCase() === label.toLowerCase());
            const odd = Number(item?.odd);
            if (Number.isFinite(odd)) odds[label] = odd;
          }
          const doubleChance = (bookmaker?.bets ?? []).find((b: any) => /^double chance$/i.test(String(b?.name ?? "")));
          const dcValues = doubleChance?.values ?? [];
          const dcLabels: Array<[string,string]> = [["1X","Home/Draw"],["12","Home/Away"],["X2","Draw/Away"]];
          for (const [key, label] of dcLabels) {
            const item = dcValues.find((v: any) => String(v?.value ?? "").replace(/\s/g,"").toLowerCase() === label.replace(/\s/g,"").toLowerCase());
            const odd = Number(item?.odd);
            if (Number.isFinite(odd)) odds[key] = odd;
          }
          if (!Object.keys(odds).length) return null;
          const kickoff = new Date(fixture.fixture.date);
          const localTime = new Intl.DateTimeFormat("fr-FR", { timeZone: "Africa/Porto-Novo", hour: "2-digit", minute: "2-digit", hour12: false }).format(kickoff).replace(":", "H");
          return {
            fixture_id: Number(row.fixture.id),
            home: String(fixture.teams.home.name),
            away: String(fixture.teams.away.name),
            league: String(fixture.league?.name ?? "Football"),
            time: localTime,
            kickoff: kickoff.toISOString(),
            odds
          };
        }).filter(Boolean)
        .sort((a: any, b: any) => a.kickoff.localeCompare(b.kickoff))
        .slice(0, BATCH_SIZE * BATCH_COUNT);

      const draft = {
        date: dateLabel(date),
        candidateRows,
        evaluatedMatches: [],
        completedBatches: [],
        batchCount: BATCH_COUNT,
        source: "api-football-1xbet"
      };
      const { error: draftError } = await supabase.from("dulonbet_daily_coupons").upsert({
        coupon_date: date, coupon: draft, status: "draft", source: "api-football-1xbet", updated_at: new Date().toISOString()
      }, { onConflict: "coupon_date" });
      if (draftError) throw new Error("COUPON_DRAFT_SAVE_FAILED:" + draftError.message);
    } else {
      if (existing?.status !== "draft" || !Array.isArray(existing?.coupon?.candidateRows)) {
        return json({ success: false, published: false, date, batch, message: "Le premier lot n’a pas encore préparé les matchs. Aucun coupon n’a été publié." }, 409);
      }
      candidateRows = existing.coupon.candidateRows;
      evaluatedMatches = Array.isArray(existing.coupon.evaluatedMatches) ? existing.coupon.evaluatedMatches : [];
      completedBatches = Array.isArray(existing.coupon.completedBatches) ? existing.coupon.completedBatches : [];
    }

    const batchCandidates = candidateRows.slice(batch * BATCH_SIZE, (batch + 1) * BATCH_SIZE);
    let predictionErrors = 0;
    let missingPredictions = 0;
    let rejectedConfidence = 0;
    let rejectedOdds = 0;
    const batchMatches: any[] = [];

    for (const fixture of batchCandidates) {
      const prediction = await predictionsFor(Number(fixture.fixture_id)).catch(() => { predictionErrors++; return null; });
      if (!prediction?.percent) { missingPredictions++; continue; }
      const homePct = pct(prediction.percent.home);
      const drawPct = pct(prediction.percent.draw);
      const awayPct = pct(prediction.percent.away);
      const choices = [
        { label: "Home", pick: "Temps réglementaire, 1X2 : V1", pick_type: "home_win", confidence: homePct, odd: Number(fixture.odds?.Home) },
        { label: "Draw", pick: "Temps réglementaire, 1X2 : N", pick_type: "draw", confidence: drawPct, odd: Number(fixture.odds?.Draw) },
        { label: "Away", pick: "Temps réglementaire, 1X2 : V2", pick_type: "away_win", confidence: awayPct, odd: Number(fixture.odds?.Away) },
        { label: "1X", pick: "Double chance : 1X (domicile ou nul)", pick_type: "home_or_draw", confidence: Math.min(100, homePct + drawPct), odd: Number(fixture.odds?.["1X"]) },
        { label: "12", pick: "Double chance : 12 (domicile ou extérieur)", pick_type: "home_or_away", confidence: Math.min(100, homePct + awayPct), odd: Number(fixture.odds?.["12"]) },
        { label: "X2", pick: "Double chance : X2 (nul ou extérieur)", pick_type: "draw_or_away", confidence: Math.min(100, drawPct + awayPct), odd: Number(fixture.odds?.["X2"]) }
      ];
      const eligibleChoices = choices.filter((choice) =>
        Number.isFinite(choice.odd) && choice.confidence >= MIN_CONFIDENCE &&
        choice.odd >= MIN_ODD && choice.odd <= MAX_ODD
      ).sort((a, b) => b.confidence - a.confidence);
      const best = eligibleChoices[0];
      if (!best) {
        if (choices.some((choice) => choice.confidence >= MIN_CONFIDENCE)) rejectedOdds++;
        else rejectedConfidence++;
        continue;
      }
      batchMatches.push({
        fixture_id: fixture.fixture_id, home: fixture.home, away: fixture.away,
        league: fixture.league, time: fixture.time, pick: best.pick, pick_type: best.pick_type,
        odd: best.odd.toFixed(3).replace(/0+$/, "").replace(/\.$/, ""),
        confidence: Math.round(best.confidence), kickoff: fixture.kickoff
      });
    }

    const batchIds = new Set(batchCandidates.map((f: any) => Number(f.fixture_id)));
    evaluatedMatches = evaluatedMatches.filter((match: any) => !batchIds.has(Number(match.fixture_id)));
    evaluatedMatches = uniqueByFixture([...evaluatedMatches, ...batchMatches]);
    completedBatches = [...new Set([...completedBatches, batch])].sort((a, b) => a - b);

    const draftCoupon = {
      date: dateLabel(date),
      candidateRows,
      evaluatedMatches,
      completedBatches,
      batchCount: BATCH_COUNT,
      source: "api-football-1xbet"
    };
    const allBatchesComplete = Array.from({ length: BATCH_COUNT }, (_, index) => index).every(index => completedBatches.includes(index));

    if (!allBatchesComplete) {
      const { error: saveError } = await supabase.from("dulonbet_daily_coupons").upsert({
        coupon_date: date, coupon: draftCoupon, status: "draft", source: "api-football-1xbet", updated_at: new Date().toISOString()
      }, { onConflict: "coupon_date" });
      if (saveError) throw new Error("COUPON_BATCH_SAVE_FAILED:" + saveError.message);
      return json({
        success: true, published: false, date, batch, batch_count: BATCH_COUNT,
        evaluated: batchCandidates.length, qualifying_count: evaluatedMatches.length,
        missing_predictions: missingPredictions, prediction_errors: predictionErrors,
        rejected_confidence: rejectedConfidence, rejected_odds: rejectedOdds,
        message: "Analyse du coupon en cours. La publication attend la fin des quatre lots."
      });
    }

    const selected = evaluatedMatches.sort((a, b) => b.confidence - a.confidence || a.kickoff.localeCompare(b.kickoff)).slice(0, MAX_MATCHES);
    if (selected.length < MIN_MATCHES) {
      const { error: saveError } = await supabase.from("dulonbet_daily_coupons").upsert({
        coupon_date: date, coupon: draftCoupon, status: "draft", source: "api-football-1xbet", updated_at: new Date().toISOString()
      }, { onConflict: "coupon_date" });
      if (saveError) throw new Error("COUPON_DRAFT_SAVE_FAILED:" + saveError.message);
      return json({
        success: false, published: false, date, evaluated: candidateRows.length,
        qualifying_count: selected.length, missing_predictions: missingPredictions,
        prediction_errors: predictionErrors, rejected_confidence: rejectedConfidence,
        rejected_odds: rejectedOdds,
        message: "Pas assez de matchs répondant aux critères de fiabilité et de cote 1XBET. Aucun coupon n’a été publié."
      });
    }

    const totalOdd = selected.reduce((total, match) => total * Number(match.odd), 1);
    const coupon = {
      date: dateLabel(date),
      league: "Football",
      time: "heures locales du Bénin",
      matches: selected.map((match, index) => ({
        label: "MATCH " + String(index + 1).padStart(2, "0"),
        home: match.home, away: match.away, time: match.time,
        date: match.kickoff, kickoff: match.kickoff,
        pick: match.pick, pick_type: match.pick_type, odd: match.odd,
        fixture_id: match.fixture_id, confidence: match.confidence + "%"
      })),
      totalLabel: selected.length + " sélections combinées",
      totalOdd: totalOdd.toFixed(3),
      disclaimer: "Cotes issues du bookmaker 1xBet via API-Football et vérifiées au moment de la génération. Les pronostics restent incertains et aucun gain n’est garanti."
    };
    const resultRows = selected.map(match => ({
      coupon_date: date, home: match.home, away: match.away,
      pick_type: match.pick_type, fixture_id: match.fixture_id
    }));
    const { error: resultError } = await supabase.from("dulonbet_coupon_results")
      .upsert(resultRows, { onConflict: "coupon_date,home,away", ignoreDuplicates: true });
    if (resultError) throw new Error("COUPON_RESULTS_SAVE_FAILED:" + resultError.message);
    const { error: saveError } = await supabase.from("dulonbet_daily_coupons").upsert({
      coupon_date: date, coupon, status: "published", source: "api-football-1xbet", updated_at: new Date().toISOString()
    }, { onConflict: "coupon_date" });
    if (saveError) throw new Error("COUPON_SAVE_FAILED:" + saveError.message);
    return json({ success: true, published: true, date, matches: selected.length, total_odd: coupon.totalOdd, coupon });
  } catch (error) {
    console.error("COUPON_GENERATION_FAILED", String(error));
    return json({ success: false, published: false, error: "La génération du coupon a échoué. Aucun nouveau coupon n’a été publié." }, 502);
  }
});